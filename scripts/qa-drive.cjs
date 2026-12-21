// Real-machine QA driver for the release build (Phase 4 item 4).
// Drives the shipped binary through CDP and asserts on real UI state.
// NOTE: the release build serves the bundled dist, so there is no `/src/...`
// module to import. Everything here must go through the actual UI.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { assertProductionExe } = require('./assert-production.cjs');

const PORT = 9334;

/* ------------------------------------------------------------ paths (no hard-coding)
 *
 * Second-round audit P2-5 flagged the old constants
 *   D:/sample/_qa4, D:/sample/_qa4b, C:\Temp\qa4run\md-reader.exe
 * as machine-specific. They are now derived from the repo location, with env
 * overrides for the case where the app was already started somewhere else:
 *
 *   QA_DIR      the single directory the running app was launched with
 *               (default <tmp>/md-reader-qa/fixtures/_qa4)
 *   QA_EXE      release exe to launch for the single-instance check in 4.9
 *               (default <repo>/src-tauri/target/release/md-reader.exe)
 *
 * `ensureFixtures()` copies `<repo>/fixtures` into QA_DIR when it is missing, so
 * a fresh clone can run this after just starting the app on that directory.
 */
const REPO = path.resolve(__dirname, '..');
const QA_ROOT = process.env.QA_RUN_DIR || path.join(os.tmpdir(), 'md-reader-qa');
const QA = process.env.QA_DIR || path.join(QA_ROOT, 'fixtures', '_qa4');
const QA2 = path.join(path.dirname(QA), '_qa4b');
const EXE_SRC = process.env.QA_EXE || path.join(REPO, 'src-tauri', 'target', 'release', 'md-reader.exe');
const FIXTURES_SRC = path.join(REPO, 'fixtures');

// iconv-lite is only needed to *decode* narrow-charset fixtures for assertion.
// It is a devDependency; if it is missing we degrade to shape-only checks rather
// than crashing the whole run.
let iconv = null;
try {
  iconv = require('iconv-lite');
} catch {
  iconv = null;
}

/**
 * Decode a buffer with the encoding an N06 fixture is supposed to be in.
 *
 * Why this exists: the old 4.4 check only compared *byte shape* (BOM / CRLF /
 * length). A save path that mangles every CJK character into U+FFFD while
 * keeping the same length and BOM would pass silently. The audit (P2-5) asks
 * for real character validation after decode.
 */
function decodeFor(f, buf) {
  if (!iconv) return null;
  try {
    if (f === '07-gb18030.md') return iconv.decode(buf, 'gb18030');
    if (f === '07b-shift-jis.md') return iconv.decode(buf, 'shift_jis');
  } catch {
    return null;
  }
  return null;
}

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((res, rej) => {
    http
      .get(url, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => {
          try {
            res(JSON.parse(d));
          } catch (e) {
            rej(e);
          }
        });
      })
      .on('error', rej);
  });
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    ws.on('message', (buf) => {
      const m = JSON.parse(buf.toString());
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      } else if (m.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(m.params.exceptionDetails?.exception?.description || 'unknown');
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout ${method}`));
        }
      }, 45000);
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(
        r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails),
      );
    }
    return r.result?.value;
  }
}

async function waitFor(cdp, expr, label, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await cdp.eval(expr)) return true;
    } catch {
      /* page may be mid-reload */
    }
    if (Date.now() - t0 > timeoutMs) {
      rec(`wait:${label}`, false, `timeout after ${timeoutMs}ms`);
      return false;
    }
    await sleep(200);
  }
}

// ---------- page helpers (all real UI / real DOM) ----------
const H = {
  clickIcon: (label) =>
    `(() => { const b = document.querySelector('button[aria-label=' + JSON.stringify(${JSON.stringify(
      label,
    )}) + ']'); if(!b) return 'no-button'; b.click(); return 'ok'; })()`,
  text: (sel) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? e.textContent.trim() : null; })()`,
  count: (sel) => `document.querySelectorAll(${JSON.stringify(sel)}).length`,
  exists: (sel) => `!!document.querySelector(${JSON.stringify(sel)})`,
};

/**
 * Switch the sidebar back to the 文件 tab.
 *
 * The sidebar has three tabs (文件 / 搜索 / 最近) and 4.7 leaves it on 搜索 after
 * running a workspace search — `.tree-item` then has **zero** nodes because the
 * tree is not rendered at all. Every later section that locates a file must
 * call this first, otherwise it reports `no item <name>` and looks like a
 * product bug when it is really just a hidden panel.
 */
async function goFilesTab(cdp) {
  const r = await cdp.eval(`(async () => {
    const tabs = [...document.querySelectorAll('.side-tabs [role=tab]')];
    const t = tabs.find(e => e.textContent.trim() === '文件');
    if (!t) return { err: 'no 文件 tab' };
    if (t.getAttribute('aria-selected') !== 'true') {
      t.click();
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (document.querySelectorAll('.tree-item').length > 0) break;
      }
    }
    return { selected: t.getAttribute('aria-selected'), treeItems: document.querySelectorAll('.tree-item').length };
  })()`);
  return r;
}

/** Open a document by its visible `.tree-name` (no extension), from the 文件 tab. */
async function openTreeDoc(cdp, bareName) {
  const info = await goFilesTab(cdp);
  if (!info || info.err || info.treeItems === 0) return { err: 'tree empty', info };
  return cdp.eval(`(async () => {
    const want = ${JSON.stringify(bareName)};
    const items = [...document.querySelectorAll('.tree-item')];
    const t = items.find(el => ((el.querySelector('.tree-name')||{}).textContent||'').trim() === want);
    if (!t) return { err: 'no item ' + want, have: items.map(e => ((e.querySelector('.tree-name')||{}).textContent||'').trim()).slice(0, 30) };
    t.click();
    for (let i = 0; i < 140; i++) {
      await new Promise(r => setTimeout(r, 150));
      if ((document.title||'').includes(want)) break;
    }
    return { title: document.title, ok: (document.title||'').includes(want) };
  })()`);
}

/** Unlock (if needed) and enter edit mode; waits until `.cm-content` is up. */
async function enterEditing(cdp) {
  return cdp.eval(`(async () => {
    const lock = document.querySelector('button[aria-label="解锁"]');
    if (lock) { lock.click(); await new Promise(r => setTimeout(r, 350)); }
    const ed = document.querySelector('button[aria-label="编辑模式"]');
    if (ed) { ed.click(); }
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 150));
      if (document.querySelector('.cm-content')) break;
    }
    return { editing: !!document.querySelector('.cm-content'), locked: !!document.querySelector('.edit-locked') };
  })()`);
}

/** Leave edit mode, answering 「丢弃修改」 if the dirty guard shows up. */
async function leaveEditing(cdp) {
  // Ctrl+E is a TOGGLE: pressing it when already out of edit mode would enter
  // the editor instead, so guard on the current state first.
  const inEditor = await cdp.eval(`!!document.querySelector('.cm-content')`);
  if (!inEditor) return { skipped: true };
  await cdp.eval(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key:'e', ctrlKey:true, bubbles:true, cancelable:true})); return true; })()`);
  await sleep(700);
  await clickModalButton(cdp, '/丢弃修改|放弃|不保存/');
  await sleep(600);
  return { left: true };
}

/** Dismiss any modal still on screen by button text. Returns true if it clicked one. */
async function clickModalButton(cdp, re) {
  return cdp.eval(`(() => {
    const m = document.querySelector('.modal[role=dialog]');
    if (!m) return false;
    const b = [...m.querySelectorAll('button')].find(x => ${re}.test(x.textContent.trim()));
    if (!b) return false;
    b.click();
    return true;
  })()`);
}

/**
 * Make sure the directory the app was launched on actually contains the
 * fixtures. The old driver assumed a hand-prepared `D:/sample/_qa4`; a fresh
 * clone has nothing there, so seed it from `<repo>/fixtures`.
 *
 * Only seeds when the directory is missing or empty -- if it already has
 * content we leave it alone, because the running app is already reading it and
 * rewriting files under a live watcher would fire a burst of fs-changed events.
 */
function ensureFixtures() {
  let existing = [];
  try {
    existing = fs.readdirSync(QA);
  } catch {
    existing = [];
  }
  if (existing.length > 0) return { seeded: false, dir: QA, count: existing.length };
  if (!fs.existsSync(FIXTURES_SRC)) {
    throw new Error(
      `夹具目录既不存在也没法补齐：${QA} 是空的，而且仓库里找不到 ${FIXTURES_SRC}`,
    );
  }
  fs.mkdirSync(QA, { recursive: true });
  fs.cpSync(FIXTURES_SRC, QA, { recursive: true });
  return { seeded: true, dir: QA, count: fs.readdirSync(QA).length };
}

async function connect() {
  let page = null;
  let lastUrls = [];
  for (let i = 0; i < 60; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      lastUrls = list.filter((t) => t.type === 'page').map((t) => t.url);
      // A production build serves its embedded frontend from
      // http://tauri.localhost/. A dev-mode binary (cargo build/test --release
      // overwrites the same exe path without the custom-protocol feature)
      // navigates to http://localhost:1420 and renders a blank window when no
      // Vite server is running -- every assertion below would then fail for a
      // reason unrelated to the code under test. Fail loudly instead.
      page = list.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url || ''));
      if (page) break;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  if (!page) {
    throw new Error(
      'CDP page not found on http://tauri.localhost/. ' +
        `pages seen: ${JSON.stringify(lastUrls)}. ` +
        'If that shows http://localhost:1420/ you started a dev-mode binary; ' +
        'rebuild with: powershell -NoProfile -File scripts\\build-nsis.ps1',
    );
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
  });
  const cdp = new Cdp(ws);
  await cdp.send('Runtime.enable');
  return { ws, cdp };
}

async function main() {
  ensureFixtures();
  // 4.9 spawns EXE_SRC a second time to prove single-instance works. If that
  // exe is a dev-mode artifact the check passes for the wrong reason (both
  // windows stay blank), so validate the bytes up front and abort instead of
  // reporting a bogus pass.
  if (fs.existsSync(EXE_SRC)) {
    assertProductionExe(EXE_SRC);
  }
  // ---- locate the page ----
  const { ws, cdp } = await connect();

  await waitFor(cdp, `!!document.querySelector('.shell')`, 'shell ready', 30000);

  // =====================================================================
  // 4.1 workspace opened from the command line (the .bat path)
  // =====================================================================
  const treeCount = await cdp.eval(H.count('.tree-item'));
  rec('4.1 命令行传入目录 → 文件树有内容', treeCount >= 16, `treeItem=${treeCount}`);
  // `.side-root-select` 的 value 是根 id，显示名在 option 文本里。
  const rootName = await cdp.eval(
    `(() => { const s = document.querySelector('.side-root-select'); if (!s) return null;
       const o = s.selectedOptions && s.selectedOptions[0];
       return o ? o.textContent.trim() : s.textContent.trim(); })()`,
  );
  rec('4.1 根目录显示为 _qa4', !!rootName && rootName.includes('_qa4'), `root=${rootName}`);

  // =====================================================================
  // 4.1b 代码高亮在**发布包**里真的落地（CSP 允许 WebAssembly 编译）
  // =====================================================================
  // 这一段存在的唯一理由：这是曾经被漏掉的回归。
  //
  // `tauri.conf.json` 的 CSP 原本是 `script-src 'self'`，它把
  // `WebAssembly.instantiate()` 直接判为违规（CSP 把 WASM 编译算作 eval 类操作），
  // 于是 Shiki 的 oniguruma WASM 引擎建不起来，`shiki-lite.ts` 的
  // `catch { return null }` 把错误静默吞掉，所有代码块退回纯文本。
  //
  // 为什么以前所有测试都是绿的：Playwright 跑的是 Vite dev server
  // （`http://localhost:1420`），那里根本没有 CSP；而 `qa-drive` /
  // `qa-drive2` 虽然跑发布包，却一条高亮断言都没有。dev 绿、包坏，没人发现。
  //
  // 所以这里必须做两件事：
  //   1) 直接问 WebAssembly 能不能编译（最贴近根因，与 Shiki 无关）；
  //   2) 再看真实 UI 里代码块有没有着色（证明整条链路通，不是只有 CSP 通）。
  const wasmCsp = await cdp.eval(`(() => {
    try {
      // 最小的合法 WASM 模块：magic + version，8 字节。
      new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));
      return { ok: true };
    } catch (e) {
      return { ok: false, err: String(e && e.message ? e.message : e) };
    }
  })()`);
  rec(
    '4.1b CSP 允许 WebAssembly 编译（Shiki 的 oniguruma 引擎依赖它）',
    !!wasmCsp && wasmCsp.ok === true,
    JSON.stringify(wasmCsp).slice(0, 300),
  );

  const hl = await cdp.eval(`(async () => {
    const items = [...document.querySelectorAll('.tree-item')];
    const t = items.find(el => (el.getAttribute('title')||'').includes('08-nested-fence'));
    if (!t) return { err: 'no 08-nested-fence item' };
    t.click();
    // 高亮是逐块异步的，所以不能「看到第一个 token 就收工」——
    // 必须等所有块的 token 数**连续多轮不再变化**才算渲染完。
    const snap = () => [...document.querySelectorAll('.doc .codeblock')].map(b => {
      const code = b.querySelector('code');
      const pre = b.querySelector('pre');
      return {
        lang: (b.querySelector('.cb-lang')||{}).textContent || '',
        spans: code ? code.querySelectorAll('span').length : 0,
        // code.ts 把 Shiki 的配色搬到我们自己的 <pre> 上（见 MINOR-2 注释）
        styled: !!(pre && pre.getAttribute('style')),
      };
    });
    let prev = '';
    let stable = 0;
    for (let i = 0; i < 150; i++) {
      await new Promise(r => setTimeout(r, 200));
      const s = JSON.stringify(snap());
      if (s === prev) {
        stable++;
        if (stable >= 8) break;
      } else {
        stable = 0;
        prev = s;
      }
    }
    const stat = snap();
    const colored = stat.filter(s => s.spans >= 5 && s.styled);
    return { blocks: stat.length, colored: colored.length, langs: colored.map(s => s.lang), all: stat };
  })()`);
  // 这个夹具里有 6 个围栏：markdown / (无标记) / (无标记) / ts / rust / c。
  // 无标记的按纯文本处理，rust 不在 BUNDLED 白名单里，所以应着色的正好 3 个。
  rec(
    '4.1b 发布包里代码块真的有语法着色（不是纯文本）',
    !!hl && !hl.err && hl.colored >= 3,
    JSON.stringify(hl).slice(0, 400),
  );

  // =====================================================================
  // 4.2 relative-path images render through the asset protocol
  // =====================================================================
  // The PNG lives in 第二篇 笔记.md (`![一个 1x1 的测试图](./图片/像素.png)`),
  // and that path itself goes through a Chinese directory — a better probe than 第一篇.
  const imgOk = await cdp.eval(`(async () => {
    const items = [...document.querySelectorAll('.tree-item')];
    const t = items.find(el => (el.getAttribute('title')||'').includes('第二篇 笔记'));
    if (!t) return { err: 'no 第二篇 item' };
    t.click();
    for (let i = 0; i < 100; i++) {
      await new Promise(r => setTimeout(r, 150));
      const doc = document.querySelector('.doc');
      if (doc && doc.querySelector('img')) break;
    }
    const img = document.querySelector('.doc img');
    if (!img) return { err: 'no img in doc', title: document.title };
    // wait for actual decode (asset:// round-trip is async)
    for (let i = 0; i < 80; i++) {
      if (img.complete && img.naturalWidth > 0) break;
      await new Promise(r => setTimeout(r, 100));
    }
    return { src: img.getAttribute('src'), naturalWidth: img.naturalWidth, complete: img.complete };
  })()`);
  rec(
    '4.2 相对路径图片真的解码出来',
    imgOk && imgOk.naturalWidth > 0,
    JSON.stringify(imgOk),
  );

  // =====================================================================
  // 4.3 links: internal .md navigates, external does not navigate the app
  // =====================================================================
  const linkInfo = await cdp.eval(`(async () => {
    const items = [...document.querySelectorAll('.tree-item')];
    const t = items.find(el => (el.getAttribute('title')||'').includes('15-links'));
    if (!t) return { err: 'no 15-links' };
    t.click();
    for (let i = 0; i < 80; i++) {
      await new Promise(r => setTimeout(r, 150));
      if (document.querySelector('.doc a')) break;
    }
    const as = [...document.querySelectorAll('.doc a')];
    return as.slice(0, 12).map(a => ({
      href: a.getAttribute('href'),
      text: (a.textContent||'').trim().slice(0, 24),
      cls: a.className,
    }));
  })()`);
  rec('4.3 链接文档渲染出 <a>', Array.isArray(linkInfo) && linkInfo.length > 0, `${Array.isArray(linkInfo) ? linkInfo.length : 0} links`);

  // click an internal markdown link and confirm the reader switched docs
  const innerNav = await cdp.eval(`(async () => {
    const before = document.querySelector('.doc')?.getAttribute('data-doc-path') ||
                   (document.querySelector('.tab.active .tab-name')||{}).textContent || '';
    const as = [...document.querySelectorAll('.doc a')];
    const internal = as.find(a => {
      const h = (a.getAttribute('href')||'');
      return /\\.(md|markdown|mdown|mkd)(#.*)?$/i.test(h) && !/^https?:/i.test(h);
    });
    if (!internal) return { err: 'no internal md link' };
    const href = internal.getAttribute('href');
    internal.click();
    await new Promise(r => setTimeout(r, 2500));
    const tabNames = [...document.querySelectorAll('.tab-name')].map(e => e.textContent.trim());
    return { href, before, tabNames, title: document.title };
  })()`);
  rec(
    '4.3 站内 .md 链接会切到那篇文档',
    innerNav && !innerNav.err && innerNav.tabNames && innerNav.tabNames.length >= 1 && innerNav.title.includes('.md'),
    JSON.stringify(innerNav).slice(0, 220),
  );

  // Dangerous protocols. Verified real behaviour (probe-qa2/probe-qa3):
  //   * markdown-it's own `validateLink` rejects `javascript:` / `file:` /
  //     `vbscript:` / `data:`, so `[file 协议](file:///...)` is NOT turned into
  //     an <a> at all — it stays escaped literal text in the <li>. That is the
  //     safe outcome: nothing clickable, nothing to leak.
  //   * so the assertion is "no anchor exists whose href uses one of those
  //     schemes", not "an anchor exists but is inert".
  const dangerLinks = await cdp.eval(`(async () => {
    const items = [...document.querySelectorAll('.tree-item')];
    const t = items.find(el => (el.getAttribute('title')||'').includes('15-links'));
    if (t) t.click();
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 150));
      if (document.querySelector('.doc a')) break;
    }
    const doc = document.querySelector('.doc');
    const bad = [...doc.querySelectorAll('a')]
      .map(a => a.getAttribute('href') || '')
      .filter(h => /^(javascript|vbscript|file|data):/i.test(h));
    return {
      badHrefs: bad,
      // the literal text survives, escaped — proof the link was rejected
      literalStays: /\\[file 协议\\]\\(file:/i.test(doc.innerHTML),
      url: location.href,
      alive: !!doc,
    };
  })()`);
  rec(
    '4.3 危险协议（javascript:/file:）不生成可点击链接',
    dangerLinks && dangerLinks.badHrefs.length === 0 && dangerLinks.literalStays === true,
    JSON.stringify(dangerLinks).slice(0, 240),
  );

  // Raw-HTML XSS payloads must be neutralised by DOMPurify.
  const xss = await cdp.eval(`(async () => {
    const items = [...document.querySelectorAll('.tree-item')];
    const t = items.find(el => (el.getAttribute('title')||'').includes('16-raw-html'));
    if (!t) return { err: 'no 16-raw-html' };
    t.click();
    for (let i = 0; i < 80; i++) {
      await new Promise(r => setTimeout(r, 150));
      if ((document.title||'').includes('16-raw-html')) break;
    }
    await new Promise(r => setTimeout(r, 600));
    const doc = document.querySelector('.doc');
    if (!doc) return { err: 'no doc' };
    return {
      pwned: typeof window.__PWNED__ !== 'undefined',
      scripts: doc.querySelectorAll('script').length,
      iframes: doc.querySelectorAll('iframe').length,
      onerrorAttrs: doc.querySelectorAll('[onerror],[onclick],[onload]').length,
      jsHrefs: [...doc.querySelectorAll('a')].filter(a => /^javascript:/i.test(a.getAttribute('href')||'')).length,
      // the harmless raw HTML must still survive
      keepsDetails: doc.querySelectorAll('details').length,
      keepsDiv: doc.querySelectorAll('div.note').length,
      title: document.title,
    };
  })()`);
  rec(
    '4.3 原始 HTML 注入被净化（script/iframe/onerror/javascript: 全无）',
    xss && !xss.err && xss.pwned === false && xss.scripts === 0 && xss.iframes === 0 &&
      xss.onerrorAttrs === 0 && xss.jsHrefs === 0,
    JSON.stringify(xss).slice(0, 260),
  );
  rec(
    '4.3 无害原始 HTML 仍然保留',
    xss && !xss.err && xss.keepsDetails >= 1 && xss.keepsDiv >= 1,
    JSON.stringify({ details: xss && xss.keepsDetails, div: xss && xss.keepsDiv }).slice(0, 120),
  );
  // dismiss any leftover toast so later assertions start clean
  await cdp.eval(`(() => { document.querySelectorAll('.toasts .toast').forEach(e => e.remove()); return true; })()`);
  await sleep(300);

  // =====================================================================
  // 4.4 encoding round-trip: open each fixture, save, confirm bytes identical
  // =====================================================================
  // 07b-shift-jis.md is the narrow-charset sample added for the second-round
  // audit (MAJOR-8 (2)): GB18030 is a superset of GBK and covers all of
  // Unicode, so typing an emoji into 07-gb18030.md can never lose a character
  // and never triggers the N06 warning. Shift_JIS really cannot represent an
  // emoji, which is what makes MANUAL_QA 5.5 reproducible.
  const encCases = [
    '03-crlf.md',
    '04-utf8-bom.md',
    '05-utf16le.md',
    '06-utf16be.md',
    '07-gb18030.md',
    '07b-shift-jis.md',
  ];
  const before = {};
  for (const f of encCases) before[f] = fs.readFileSync(path.join(QA, f));
  for (const f of encCases) {
    const r = await cdp.eval(`(async () => {
      const items = [...document.querySelectorAll('.tree-item')];
      // The tree item's title attribute is "<display title>\\n<rel path>", and
      // the visible .tree-name is stripMdExt(name). Match the FILE NAME through
      // .tree-name, not the title's first line (that's the doc heading).
      const want = ${JSON.stringify(f)};
      const t = items.find(el => {
        const nm = ((el.querySelector('.tree-name') || {}).textContent || '').trim();
        const title = el.getAttribute('title') || '';
        const rel = title.split('\\n')[1] || '';
        return nm + '.md' === want || rel === want || rel.endsWith('/' + want);
      });
      if (!t) return { err: 'not found ' + want, names: items.map(e => ((e.querySelector('.tree-name')||{}).textContent||'').trim()) };
      t.click();
      for (let i = 0; i < 100; i++) {
        await new Promise(r => setTimeout(r, 150));
        if ((document.title||'').includes(stripExt(want))) break;
      }
      function stripExt(s) { return s.replace(/\\.(md|markdown|mdown|mkd)$/i, ''); }
      return { title: document.title };
    })()`);
    if (r && r.err) {
      rec(`4.4 打开 ${f}`, false, JSON.stringify(r));
      continue;
    }
    // unlock + edit + save through the real UI so the save path really runs
    await cdp.eval(`(async () => {
      // unlock
      const lock = document.querySelector('button[aria-label="解锁"]');
      if (lock) lock.click();
      await new Promise(r => setTimeout(r, 300));
      // enter edit mode
      const ed = document.querySelector('button[aria-label="编辑模式"]');
      if (ed) ed.click();
      await new Promise(r => setTimeout(r, 900));
      return true;
    })()`);
    // add one space at end of the first text line, then save
    const saved = await cdp.eval(`(async () => {
      const area = document.querySelector('.cm-content');
      if (!area) return { err: 'no cm-content' };
      area.focus();
      // move to end of first line and type a trailing space
      const sel = window.getSelection();
      const ev = (type, opts) => area.dispatchEvent(new KeyboardEvent(type, Object.assign({bubbles:true, cancelable:true}, opts)));
      // simplest: use insertText through CDP-less path -> use execCommand fallback
      document.execCommand('insertText', false, ' ');
      await new Promise(r => setTimeout(r, 400));
      const dirty = !!document.querySelector('.edit-dirty');
      return { dirty };
    })()`);
    // Ctrl+S through the real keyboard path
    await cdp.eval(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key:'s', ctrlKey:true, bubbles:true, cancelable:true})); return true; })()`);
    await sleep(1800);
    const after = fs.readFileSync(path.join(QA, f));
    // we inserted a space, so after = before + 1 encoded space somewhere; the key
    // property is that the file is still valid in its ORIGINAL encoding and the
    // leading BOM / CRLF style survived. Re-save without our edit is not possible,
    // so compare on the invariants that matter:
    const bomBefore = before[f].slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const bomAfter = after.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
    const crlfBefore = before[f].includes(Buffer.from('\r\n'));
    const crlfAfter = after.includes(Buffer.from('\r\n'));
    const utf16 = /\.?utf16/.test(f);
    let sameShape;
    if (f === '03-crlf.md') sameShape = crlfAfter === crlfBefore;
    else if (f === '04-utf8-bom.md') sameShape = bomAfter === bomBefore;
    else if (utf16) sameShape = after.slice(0, 2).equals(before[f].slice(0, 2));
    else sameShape = !after.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));

    // P2-5: for the two narrow-charset fixtures, also decode with the ORIGINAL
    // encoding and prove the CJK characters are still real characters. Same
    // length + same BOM is not enough -- the save path could rewrite every
    // character to U+FFFD and the byte-shape checks above would still pass.
    const encText = decodeFor(f, after);
    const encBefore = decodeFor(f, before[f]);
    let charsOk = true;
    let charDetail = 'n/a';
    if (encText !== null && encBefore !== null) {
      const bad = /\uFFFD/.test(encText);
      // Sample substrings that must survive verbatim.
      const samples =
        f === '07-gb18030.md'
          ? ['示例笔记', '中文内容必须正常显示', '往返保存后字节应当完全一致']
          : ['こんにちは、世界', '漢字も表示できます', 'Round trip keeps the bytes identical'];
      const missing = samples.filter((s) => encText.includes(s) === false);
      charsOk = !bad && missing.length === 0;
      charDetail = `bad=${bad} missing=${JSON.stringify(missing)}`;
    }

    rec(
      `4.4 ${f} 保存后仍是原编码形态`,
      sameShape && after.length >= before[f].length,
      `before=${before[f].length}B after=${after.length}B bom${bomBefore}->${bomAfter} crlf${crlfBefore}->${crlfAfter} saved=${JSON.stringify(saved)}`,
    );
    if (encText !== null) {
      rec(`4.4 ${f} 按原编码解码后中文/日文仍是真字符`, charsOk, charDetail);
    }
    // leave edit mode without saving again
    await cdp.eval(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key:'e', ctrlKey:true, bubbles:true, cancelable:true})); return true; })()`);
    await sleep(700);
    const m = await cdp.eval(`(() => { const m = document.querySelector('.modal[role=dialog]'); return m ? m.textContent.trim().slice(0,80) : null; })()`);
    if (m) {
      await clickModalButton(cdp, '/丢弃修改|放弃|不保存/');
      await sleep(500);
    }
  }

  // =====================================================================
  // 4.5 unsaved-close interception
  // =====================================================================
  const dirtyGuard = await cdp.eval(`(async () => {
    const lock2 = document.querySelector('button[aria-label="解锁"]');
    if (lock2) lock2.click();
    await new Promise(r => setTimeout(r, 300));
    const ed = document.querySelector('button[aria-label="编辑模式"]');
    if (ed) ed.click();
    await new Promise(r => setTimeout(r, 900));
    const area = document.querySelector('.cm-content');
    if (!area) return { err: 'no editor' };
    area.focus();
    document.execCommand('insertText', false, 'X');
    await new Promise(r => setTimeout(r, 400));
    const dirty = !!document.querySelector('.edit-dirty');
    // try to switch to another doc -> should be intercepted
    const items = [...document.querySelectorAll('.tree-item')];
    const other = items.find(el => !(el.className||'').includes('active') && (el.getAttribute('title')||'').includes('09-tables'));
    if (other) other.click();
    await new Promise(r => setTimeout(r, 1000));
    const modal = document.querySelector('.modal[role=dialog]');
    return { dirty, modal: !!modal, modalText: modal ? modal.textContent.trim().slice(0,140) : null, stillEditing: !!document.querySelector('.cm-content') };
  })()`);
  rec(
    '4.5 未保存时切文档被拦截',
    dirtyGuard && dirtyGuard.dirty && dirtyGuard.modal,
    JSON.stringify(dirtyGuard).slice(0, 240),
  );
  // choose 丢弃修改 to get back to a clean state.
  // NOTE: the dirty guard's real button text is 丢弃修改 — the first version of
  // this driver matched /放弃|不保存/, neither of which exists, so the modal
  // stayed on screen and silently broke every later section (5.5 / 5.6 saw the
  // leftover dialog instead of their own).
  await clickModalButton(cdp, '/丢弃修改|放弃|不保存/');
  await sleep(900);
  await leaveEditing(cdp);
  await clickModalButton(cdp, '/丢弃修改|放弃|不保存/');
  await sleep(600);

  // =====================================================================
  // 4.6 extension recognition: .mdown / .mkd / .markdown must be Markdown
  // =====================================================================
  // `src/app/paths.ts` is the single source of truth for the 4 extensions.
  // If the tree or the renderer treated these as unknown files, they simply
  // would not appear / not render.
  const extInfo = await cdp.eval(`(async () => {
    const names = [...document.querySelectorAll('.tree-item .tree-name')].map(e => e.textContent.trim());
    const want = ['17-mdown', '18-mkd', '19-markdown'];
    const found = want.filter(w => names.includes(w));
    // open each through the real UI and check a heading actually rendered
    const rendered = [];
    for (const w of found) {
      const item = [...document.querySelectorAll('.tree-item')]
        .find(el => ((el.querySelector('.tree-name')||{}).textContent||'').trim() === w);
      if (!item) { rendered.push({ w, ok: false, why: 'no item' }); continue; }
      item.click();
      let ok = false;
      for (let i = 0; i < 80; i++) {
        await new Promise(r => setTimeout(r, 120));
        const h = document.querySelector('.doc h1, .doc h2');
        if (h && document.title.includes(w)) { ok = true; break; }
      }
      rendered.push({ w, ok, title: document.title });
    }
    return { names: names.slice(0, 30), found, rendered };
  })()`);
  rec(
    '4.6 侧栏识别 .mdown/.mkd/.markdown',
    extInfo && extInfo.found.length === 3,
    JSON.stringify(extInfo && extInfo.found),
  );
  rec(
    '4.6 三种扩展名都能渲染成 Markdown',
    extInfo && extInfo.rendered.length === 3 && extInfo.rendered.every((r) => r.ok),
    JSON.stringify(extInfo && extInfo.rendered).slice(0, 240),
  );

  // =====================================================================
  // 4.7 global workspace search (Ctrl+Shift+F) really returns hits
  // =====================================================================
  // Adding a SECOND root needs a native folder picker, which CDP cannot drive —
  // so multi-root itself stays a human step in docs/MANUAL_QA.md 4.1. What can
  // regress silently is the workspace search plumbing, and that we do check.
  const wsSearch = await cdp.eval(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 900));
    const input = document.querySelector('.sp-input');
    if (!input) return { err: 'no sp-input' };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '大文件样本');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 150));
      const hits = document.querySelectorAll('.sp-hit');
      if (hits.length) break;
    }
    const hits = [...document.querySelectorAll('.sp-hit')].map(e => e.textContent.trim().slice(0, 70));
    const summary = (document.querySelector('.sp-summary') || {}).textContent || '';
    return { hitCount: hits.length, hits: hits.slice(0, 3), summary: summary.trim().slice(0, 90) };
  })()`).catch((e) => ({ err: String(e) }));
  rec(
    '4.7 工作区全局搜索（Ctrl+Shift+F）能找到正文命中',
    wsSearch && !wsSearch.err && wsSearch.hitCount >= 1,
    JSON.stringify(wsSearch).slice(0, 260),
  );
  await cdp.eval(`(() => { document.querySelectorAll('.sp-input').forEach(i => { const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; s.call(i,''); i.dispatchEvent(new Event('input',{bubbles:true})); }); return true; })()`);
  await sleep(400);
  // Ctrl+Shift+F switched the sidebar to its 搜索 tab; put it back on 文件 so
  // the later sections can find `.tree-item` nodes again.
  await goFilesTab(cdp);

  // =====================================================================
  // 4.8 pan/zoom/theme sanity — the app still renders after all that
  // =====================================================================
  const alive = await cdp.eval(`(() => ({
    doc: !!document.querySelector('.doc'),
    title: document.title,
    theme: document.documentElement.dataset.theme,
    tabs: document.querySelectorAll('.tab').length,
  }))()`);
  rec('4.8 应用仍正常（无白屏/崩溃）', alive && alive.doc && alive.tabs >= 1, JSON.stringify(alive));

  // =====================================================================
  // 4.9 single instance: a second launch must forward its argument and exit
  // =====================================================================
  // This is the "double-click another .md while the app is open" path from
  // docs/MANUAL_QA.md 1.4. The second process is expected to hand the path to
  // the first one through Tauri's single-instance plugin and quit immediately.
  const { spawnSync } = require('child_process');
  const target = `${QA}/11-math.md`;
  const beforeTitle = await cdp.eval('document.title');
  const spawnRes = spawnSync(EXE_SRC, [target], {
    timeout: 25000,
    windowsHide: true,
  });
  // A second instance normally exits by itself; a non-zero/no exit code here is
  // not proof of failure (the plugin may kill it), so the real assertion is the
  // title change below.
  let afterTitle = beforeTitle;
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    afterTitle = await cdp.eval('document.title');
    if ((afterTitle || '').includes('11-math')) break;
  }
  // Real page count, not `cdp.eval('1')` (which the first-round audit caught as
  // a fake assertion: it proves nothing about the app). A second window would
  // show up as a second `type=page` target on the same CDP port.
  const pages = await getJson(`http://127.0.0.1:${PORT}/json/list`).catch(() => []);
  const pageCount = (pages || []).filter((p) => p.type === 'page' && /tauri\.localhost/.test(p.url || '')).length;
  rec(
    '4.9 单实例：第二次启动把参数转给已开窗口',
    (afterTitle || '').includes('11-math') && pageCount === 1,
    JSON.stringify({
      before: beforeTitle,
      after: afterTitle,
      spawnStatus: spawnRes.status,
      pages: pageCount,
    }).slice(0, 220),
  );

  // =====================================================================
  // 5.5 narrow charset (Shift_JIS) cannot hold an emoji -> must ask, not mangle
  // =====================================================================
  // MANUAL_QA 5.5 used 07-gb18030.md, which can never trigger this: GB18030 is
  // a superset of GBK covering all of Unicode, so an emoji saves fine and the
  // user sees "nothing happened". 07b-shift-jis.md is the sample that actually
  // reproduces the N06 warning.
  const sjisOpen = await openTreeDoc(cdp, '07b-shift-jis');
  const sjisEdit = await enterEditing(cdp);
  const sjisTyped = await cdp.eval(`(async () => {
    const area = document.querySelector('.cm-content');
    if (!area) return { err: 'no editor' };
    area.focus();
    document.execCommand('insertText', false, '\\u{1F600}');
    await new Promise(r => setTimeout(r, 500));
    return { dirty: !!document.querySelector('.edit-dirty'), meta: (document.querySelector('.edit-meta')||{}).textContent || '' };
  })()`);
  await cdp.eval(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key:'s', ctrlKey:true, bubbles:true, cancelable:true})); return true; })()`);
  await sleep(1800);
  const encModal = await cdp.eval(`(() => {
    const m = document.querySelector('.modal[role=dialog]');
    if (!m) return { modal: false };
    const btns = [...m.querySelectorAll('button')].map(b => b.textContent.trim());
    return { modal: true, title: (m.querySelector('h3')||{}).textContent || '', text: m.textContent.trim().slice(0, 160), btns };
  })()`);
  rec(
    '5.5 Shift_JIS 装不下 emoji 时弹编码确认（不静默替换）',
    !!sjisOpen && sjisOpen.ok === true && !!sjisEdit && sjisEdit.editing === true
      && encModal && encModal.modal === true
      && /编码无法表示/.test(encModal.title || '')
      && (encModal.btns || []).includes('另存为 UTF-8')
      && (encModal.btns || []).includes('取消'),
    JSON.stringify({ open: sjisOpen, edit: sjisEdit, typed: sjisTyped, modal: encModal }).slice(0, 340),
  );
  // dismiss with 取消 — we only wanted to see that the guard exists, and the
  // fixture file must stay byte-identical for the next run.
  await clickModalButton(cdp, '/^取消$/');
  await sleep(500);
  await leaveEditing(cdp);

  // =====================================================================
  // 5.6 external modification while editing -> structured conflict + MergeView
  // =====================================================================
  const CONFLICT_DOC = '09-tables';
  let conflictPath = path.join(QA, CONFLICT_DOC + '.md');
  const conflictOpen = await openTreeDoc(cdp, CONFLICT_DOC);
  const conflictEdit = await enterEditing(cdp);
  // The app is the authority on which file is open. If the exe was launched on a
  // different workspace than this script's QA dir (easy to do by hand), the
  // "external modification" below lands on a file the app never reads, the save
  // succeeds, and this section fails for a reason that has nothing to do with the
  // product. Trust `data-doc-path`, and say so loudly when the two disagree.
  const openPath = await cdp.eval(
    `(() => document.querySelector('.doc')?.getAttribute('data-doc-path') || '')()`,
  );
  const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase();
  const pathMismatch = !!openPath && norm(openPath) !== norm(conflictPath);
  if (openPath && !pathMismatch) conflictPath = String(openPath).replace(/\//g, '\\');
  if (pathMismatch) {
    rec(
      '5.6 驱动与被测应用指向同一个工作区',
      false,
      `脚本写入 ${conflictPath}，应用实际打开 ${openPath}；` +
        '请用同一个工作区启动应用（QA_DIR / qa-drive 的 --ws 参数必须一致），' +
        '否则本节的「外部修改」改的是应用看不见的文件，冲突永远不会触发。',
    );
    throw new Error('qa-drive: workspace mismatch, aborting before conflict section');
  }
  const conflictOriginal = fs.readFileSync(conflictPath);
  // Timeline tracer: a failure here is otherwise unreadable. It records, every
  // 150 ms, the editor text length + dirty flag + visible toasts, so we can see
  // whether the typed text ever reached the editor and whether a refresh wiped it.
  await cdp.eval(`(() => {
    window.__trace = [];
    window.__traceTimer = setInterval(() => {
      const area = document.querySelector('.cm-content');
      window.__trace.push({
        t: Date.now(),
        len: area ? area.innerText.length : -1,
        head: area ? area.innerText.slice(0, 6) : '',
        dirty: !!document.querySelector('.edit-dirty'),
        toasts: [...document.querySelectorAll('.toast')].map(t => (t.textContent||'').trim().slice(0, 24)),
        modal: !!document.querySelector('.modal[role=dialog]'),
      });
    }, 150);
    return true;
  })()`);
  const conflictTyped = await cdp.eval(`(async () => {
    const area = document.querySelector('.cm-content');
    if (!area) return { err: 'no editor' };
    area.focus();
    document.execCommand('insertText', false, 'ZZ');
    await new Promise(r => setTimeout(r, 400));
    return { dirty: !!document.querySelector('.edit-dirty') };
  })()`);
  // Touch the file behind the app's back, then save *immediately* so our Ctrl+S
  // wins the race against the watcher (debounce 350ms + push 400ms).
  fs.writeFileSync(conflictPath, Buffer.concat([conflictOriginal, Buffer.from('\n<!-- external -->\n')]));
  await cdp.eval(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key:'s', ctrlKey:true, bubbles:true, cancelable:true})); return true; })()`);
  await sleep(1800);
  // The diagnostic fields (toasts / dirty / saving) are what tells apart the two
  // ways this section can fail: "the save never ran" (dirty stays true, a
  // warning toast is up) versus "the save ran and overwrote the file" (dirty
  // cleared, no conflict modal). Without them a failure here is unreadable.
  const conflictModal = await cdp.eval(`(() => {
    const m = document.querySelector('.modal[role=dialog]');
    const diag = {
      toasts: [...document.querySelectorAll('.toast')].map(t => (t.textContent||'').trim()).slice(0, 6),
      dirty: !!document.querySelector('.edit-dirty'),
      saving: !!document.querySelector('.edit-head button[disabled]'),
      docTitle: document.title,
    };
    if (!m) return { modal: false, ...diag };
    return {
      modal: true,
      title: (m.querySelector('h3')||{}).textContent || '',
      btns: [...m.querySelectorAll('button')].map(b => b.textContent.trim()),
      text: m.textContent.trim().slice(0, 200),
      ...diag,
    };
  })()`);
  const diskAfterSave = fs.readFileSync(conflictPath);
  const trace = await cdp.eval(`(() => { clearInterval(window.__traceTimer); return (window.__trace || []).slice(-28); })()`);
  rec(
    '5.6 磁盘被外部改动后保存 → 弹结构化冲突框（三选一）',
    !!conflictOpen && conflictOpen.ok === true && !!conflictEdit && conflictEdit.editing === true
      && conflictModal && conflictModal.modal === true
      && /文件冲突/.test(conflictModal.title || '')
      && (conflictModal.btns || []).includes('查看差异')
      && (conflictModal.btns || []).includes('强制覆盖')
      && (conflictModal.btns || []).includes('取消'),
    JSON.stringify({
      open: conflictOpen,
      edit: conflictEdit,
      typed: conflictTyped,
      modal: conflictModal,
      disk: {
        bytes: diskAfterSave.length,
        hasExternal: diskAfterSave.includes('<!-- external -->'),
        hasZZ: diskAfterSave.includes('ZZ'),
        pristine: diskAfterSave.equals(conflictOriginal),
      },
      trace,
    }).slice(0, 900),
  );
  // 查看差异 -> the in-app CodeMirror MergeView, NOT a window.open popup
  const diffView = await cdp.eval(`(async () => {
    const m = document.querySelector('.modal[role=dialog]');
    if (!m) return { err: 'no conflict modal' };
    const b = [...m.querySelectorAll('button')].find(x => x.textContent.trim() === '查看差异');
    if (!b) return { err: 'no 查看差异 button' };
    b.click();
    for (let i = 0; i < 140; i++) {
      await new Promise(r => setTimeout(r, 150));
      if (document.querySelector('.diff-host .cm-editor')) break;
    }
    const host = document.querySelector('.diff-host');
    const dm = document.querySelector('.modal.diff-modal');
    return {
      diffHost: !!host,
      editors: host ? host.querySelectorAll('.cm-editor').length : 0,
      legend: !!document.querySelector('.diff-legend'),
      ariaLabel: dm ? dm.getAttribute('aria-label') : null,
      dialogCount: document.querySelectorAll('.modal[role=dialog]').length,
    };
  })()`);
  rec(
    '5.6 差异视图是应用内 @codemirror/merge 双栏（不是 window.open）',
    !!diffView && !diffView.err && diffView.diffHost === true && diffView.editors >= 2
      && diffView.ariaLabel === '差异对比',
    JSON.stringify(diffView).slice(0, 260),
  );
  // close the diff, then the conflict dialog with 取消 — nothing must be written
  await cdp.eval(`(() => { const m=document.querySelector('.modal.diff-modal'); if(m){ const b=[...m.querySelectorAll('button')].find(x=>/关闭|取消/.test(x.textContent)); if(b) b.click(); } return true; })()`);
  await sleep(700);
  await clickModalButton(cdp, '/^取消$/');
  await sleep(500);
  await leaveEditing(cdp);
  // restore the fixture byte-for-byte so re-runs start clean
  fs.writeFileSync(conflictPath, conflictOriginal);

  // =====================================================================
  // 6.2 closing a dirty tab must be intercepted
  // =====================================================================
  const CLOSE_DOC = '08-nested-fence';
  const tabCloseOpen = await openTreeDoc(cdp, CLOSE_DOC);
  const tabCloseEdit = await enterEditing(cdp);
  const tabClose = await cdp.eval(`(async () => {
    const area = document.querySelector('.cm-content');
    if (!area) return { err: 'no editor' };
    area.focus();
    document.execCommand('insertText', false, 'YY');
    await new Promise(r => setTimeout(r, 500));
    const dirty = !!document.querySelector('.edit-dirty');
    const tabsBefore = document.querySelectorAll('.tab').length;
    // click the × on the ACTIVE tab — the real close path
    const x = document.querySelector('.tab.on .tab-x') || document.querySelector('.tab.on button[aria-label="关闭标签"]');
    if (!x) return { err: 'no close button', dirty, tabsBefore };
    x.click();
    await new Promise(r => setTimeout(r, 1400));
    const m = document.querySelector('.modal[role=dialog]');
    return {
      dirty, tabsBefore,
      tabsAfter: document.querySelectorAll('.tab').length,
      modal: !!m,
      title: m ? (m.querySelector('h3')||{}).textContent || '' : null,
      btns: m ? [...m.querySelectorAll('button')].map(b => b.textContent.trim()) : [],
    };
  })()`);
  rec(
    '6.2 关掉有未保存修改的标签被拦截',
    !!tabCloseOpen && tabCloseOpen.ok === true && !!tabCloseEdit && tabCloseEdit.editing === true
      && !!tabClose && !tabClose.err && tabClose.dirty === true && tabClose.modal === true
      && /没保存/.test(tabClose.title || '')
      && (tabClose.btns || []).includes('保存并继续')
      && (tabClose.btns || []).includes('丢弃修改'),
    JSON.stringify({ open: tabCloseOpen, edit: tabCloseEdit, close: tabClose }).slice(0, 340),
  );
  // 取消 -> tab must still be there
  const afterCancel = await cdp.eval(`(async () => {
    const m = document.querySelector('.modal[role=dialog]');
    if (!m) return { err: 'no modal' };
    const b = [...m.querySelectorAll('button')].find(x => x.textContent.trim() === '取消');
    if (!b) return { err: 'no 取消' };
    b.click();
    await new Promise(r => setTimeout(r, 900));
    return { tabs: document.querySelectorAll('.tab').length, stillEditing: !!document.querySelector('.cm-content') };
  })()`);
  rec(
    '6.2 取消后标签还在、仍在编辑',
    !!afterCancel && !afterCancel.err && afterCancel.stillEditing === true
      && afterCancel.tabs === (tabClose ? tabClose.tabsBefore : -1),
    JSON.stringify(afterCancel).slice(0, 200),
  );
  await clickModalButton(cdp, '/丢弃修改|放弃|不保存/');
  await sleep(700);
  await leaveEditing(cdp);

  // =====================================================================
  // 6.4 locked means locked: no typing, no save, no draft loss
  // =====================================================================
  const LOCK_DOC = '10-mermaid';
  const lockPath = path.join(QA, LOCK_DOC + '.md');
  const lockBytesBefore = fs.readFileSync(lockPath);
  const lockOpen = await openTreeDoc(cdp, LOCK_DOC);
  const lockEdit = await enterEditing(cdp);
  const lockTyped = await cdp.eval(`(async () => {
    const area = document.querySelector('.cm-content');
    if (!area) return { err: 'no editor' };
    area.focus();
    document.execCommand('insertText', false, 'QQ');
    await new Promise(r => setTimeout(r, 500));
    return { dirty: !!document.querySelector('.edit-dirty') };
  })()`);
  // Ctrl+L while editing -> stays in the editor but becomes read-only
  const lockStep = await cdp.eval(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 900));
    const area = document.querySelector('.cm-content');
    const before = area ? area.textContent : null;
    if (area) {
      area.focus();
      document.execCommand('insertText', false, 'XXXX');
      await new Promise(r => setTimeout(r, 400));
    }
    return {
      stillEditing: !!document.querySelector('.cm-content'),
      contentEditable: area ? area.getAttribute('contenteditable') : null,
      lockedBadge: !!document.querySelector('.edit-locked'),
      title: (document.querySelector('.edit-title')||{}).textContent || '',
      changed: area ? area.textContent !== before : null,
      draftKept: !!document.querySelector('.edit-dirty'),
    };
  })()`);
  rec(
    '6.4 Ctrl+L 锁回去之后仍然停在编辑器、且真的打不进字',
    !!lockOpen && lockOpen.ok === true && !!lockEdit && lockEdit.editing === true
      && !!lockStep && lockStep.stillEditing === true && lockStep.contentEditable === 'false'
      && lockStep.lockedBadge === true && lockStep.changed === false,
    JSON.stringify({ open: lockOpen, edit: lockEdit, typed: lockTyped, lock: lockStep }).slice(0, 340),
  );
  rec(
    '6.4 锁回去不会顺手把未保存草稿丢掉',
    !!lockStep && lockStep.draftKept === true && /已锁定/.test(lockStep.title || ''),
    JSON.stringify({ draftKept: lockStep && lockStep.draftKept, title: lockStep && lockStep.title }).slice(0, 160),
  );
  // Ctrl+S while locked must warn and must not touch the file
  await cdp.eval(`(() => { window.dispatchEvent(new KeyboardEvent('keydown', {key:'s', ctrlKey:true, bubbles:true, cancelable:true})); return true; })()`);
  await sleep(1800);
  const lockSaved = await cdp.eval(`(() => {
    const t = [...document.querySelectorAll('.toast')].map(e => e.textContent.trim());
    return { toasts: t.slice(0, 4), dirty: !!document.querySelector('.edit-dirty') };
  })()`);
  const lockBytesAfter = fs.readFileSync(lockPath);
  rec(
    '6.4 锁定时 Ctrl+S 不写盘、只给提示',
    lockBytesAfter.equals(lockBytesBefore) && /锁定为只读|解锁后才能保存/.test(JSON.stringify(lockSaved || {})),
    JSON.stringify({ bytesSame: lockBytesAfter.equals(lockBytesBefore), ui: lockSaved }).slice(0, 260),
  );
  // clean up: discard the draft and leave the editor
  await leaveEditing(cdp);
  fs.writeFileSync(lockPath, lockBytesBefore);

  // =====================================================================
  // exceptions
  // =====================================================================
  const ex = cdp.exceptions.filter((e) => !/ResizeObserver loop|Script error/i.test(e));
  rec('4.10 无未捕获 JS 异常', ex.length === 0, ex.slice(0, 3).join(' | '));

  // ---- summary ----
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== ${pass}/${results.length} passed =====`);
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.log('FAILURES:');
    for (const f of failed) console.log(`  - ${f.name} :: ${f.detail}`);
  }
  process.exitCode = failed.length ? 1 : 0;
}

main()
  .catch((e) => {
    console.error('CRASH: ' + (e && e.stack ? e.stack : e));
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 400).unref());
