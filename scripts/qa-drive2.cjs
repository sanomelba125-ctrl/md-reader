// Release-build QA driver #2 — the checks that need the app launched with
// DIFFERENT arguments than the default "open one workspace" case.
//
// `scripts/qa-drive.cjs` drives one long-lived app instance started with a
// single directory. Several MANUAL_QA rows can only be reached by starting the
// app differently:
//
//   2.1  standalone-file image   -> launch with a .md path and NO workspace
//   4.2  cross-root search       -> launch with two directories
//   4.3  multi-root quick open   -> same two-root session
//   4.4  cross-root backlinks    -> same two-root session
//   7.1  migration keeps hashes  -> launch on a folder with _tools/state
//
// So this driver owns the process lifecycle: for each scenario it kills any
// running instance, copies the release exe into a private run dir with a
// `portable.flag` (so the user's real %APPDATA%\MDReader is never touched),
// spawns the app with that scenario's argv, drives it over CDP, then kills it.
//
// The exe is deliberately run from a scratch directory: that is what makes the
// data dir local (`<run dir>\data`) and keeps every write inside the sandbox.
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { assertProductionExe, checkProductionExe } = require('./assert-production.cjs');

const PORT = 9335; // qa-drive.cjs uses 9334; keep them separable

/* ------------------------------------------------------------ paths (no hard-coding)
 *
 * Second-round audit P2-5 flagged this driver for hard-coding
 *   C:/Temp/qa4run/md-reader.exe, C:/Temp/qa-run2, D:/sample/_qa4{,_qa4b,_qa4mig}
 * which only worked on one machine. Everything is now derived from the repo
 * location or from environment variables, so a fresh clone can run it:
 *
 *   QA_EXE      release exe to drive        (default <repo>/src-tauri/target/release/md-reader.exe)
 *   QA_RUN_DIR  scratch dir for run dirs    (default <tmp>/md-reader-qa2)
 *
 * The fixture roots are *rebuilt from `<repo>/fixtures`* on every run, inside
 * QA_RUN_DIR. That kills two birds: no more dependency on a hand-prepared
 * `D:/sample/_qa4`, and every run starts from pristine bytes even though
 * qa-drive.cjs edits some of those files in place.
 */
const REPO = path.resolve(__dirname, '..');
const EXE_SRC = process.env.QA_EXE || path.join(REPO, 'src-tauri', 'target', 'release', 'md-reader.exe');
const RUN_ROOT = process.env.QA_RUN_DIR || path.join(os.tmpdir(), 'md-reader-qa2');
// Leaf names are `_qa4*` on purpose: docs/MANUAL_QA.md quotes the observed
// `roots:["_qa4","_qa4b"]`, and assertion 4.1 in qa-drive.cjs matches on `_qa4`.
const FIX_ROOT = path.join(RUN_ROOT, 'fixtures');
const FIX_A = path.join(FIX_ROOT, '_qa4'); // copy of <repo>/fixtures + cross-root probes
const FIX_B = path.join(FIX_ROOT, '_qa4b'); // second root, cross-root fixtures
const FIXTURES_SRC = path.join(REPO, 'fixtures');
const MIG = path.join(FIX_ROOT, '_qa4mig'); // folder with a fake legacy _tools/state

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* --------------------------------------------------------------- CDP plumbing */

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
        this.exceptions.push(
          m.params.exceptionDetails?.exception?.description || 'unknown',
        );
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
      }, 40000);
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
  while (Date.now() - t0 < timeoutMs) {
    try {
      if (await cdp.eval(expr)) return Date.now() - t0;
    } catch {
      /* page still booting */
    }
    await sleep(200);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

/* ------------------------------------------------------------ app lifecycle */

function killApp() {
  spawnSync('taskkill', ['/F', '/IM', 'md-reader.exe'], { stdio: 'ignore' });
  // 只杀本应用自己的 WebView2 子进程。
  // 原来无条件 `/IM msedgewebview2.exe` 会连 Windows 搜索（SearchHost.exe 下面的
  // 那 6 个 WebView2 进程）一起杀掉 —— 那跟本应用毫无关系，实测每次杀完
  // 几秒后又重生，纯属误伤。WebView2 的命令行里一定带本应用的 user-data-dir。
  spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | " +
        "Where-Object { $_.CommandLine -match 'md-reader' } | " +
        'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
    ],
    { stdio: 'ignore', windowsHide: true },
  );
}

/**
 * `taskkill /F` 是**异步**的：它把终止请求发出去就返回了，进程真正退出、
 * exe 文件映射真正解除还要几十到几百毫秒。以前 `prepareRunDir` 紧接着就
 * `rmSync`，撞上还没释放的映射 → `EBUSY: resource busy or locked` →
 * 整个脚本在第一条断言之前 FATAL 退出。
 * 这里轮询等进程真的消失（最多 ~10s），再交给 `rmSync` 的重试去兜底。
 */
function waitForAppExit(timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const out = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "@(Get-CimInstance Win32_Process -Filter \"Name='md-reader.exe'\").Count",
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    const n = Number.parseInt((out.stdout || '0').trim(), 10);
    if (!Number.isFinite(n) || n === 0) return;
    spawnSync('taskkill', ['/F', '/IM', 'md-reader.exe'], { stdio: 'ignore' });
    spawnSync(
      'powershell',
      ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 250'],
      { stdio: 'ignore', windowsHide: true },
    );
  }
}

/**
 * 等 CDP 端口真正空闲下来。
 *
 * 踩过的坑：`killApp()` 只发终止请求，WebView2 的渲染进程往往还要几百毫秒
 * 才退出，这期间 `127.0.0.1:<port>/json/list` **仍在应答**，返回的是马上就要
 * 消失的那个 page。`startApp()` 拿到它去连 WebSocket，于是挂在已死的心跳上：
 * `Runtime.evaluate` 一路等到 40 秒超时，整个套件在 `scenarioRestoredSession`
 * 的第 2 轮（重启同一 run 目录）FATAL —— 前面 15 条断言全 PASS 也白搭。
 *
 * 判据用 `/json/version`：进程还活着就一定有响应；连不上/超时就说明端口空了。
 */
async function waitForPortFree(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let alive = false;
    try {
      await getJson(`http://127.0.0.1:${PORT}/json/version`);
      alive = true;
    } catch {
      alive = false;
    }
    if (!alive) return true;
    await sleep(250);
  }
  return false;
}

/**
 * Copy the release exe into a fresh run dir with an empty `portable.flag`.
 * `portable.flag` is what flips the app into portable layout, so the data dir
 * becomes `<run dir>/data` and the real user library is untouched.
 *
 * 删目录前必须先杀进程：上一轮场景的应用可能还活着，它的 exe 就锁在这个目录里
 * （Windows 上删除正被映射的 exe 会 `EBUSY: resource busy or locked`，
 * 而这个错发生在断言计数之前，整个脚本会 FATAL 退出）。
 */
function prepareRunDir(name) {
  let dir = `${RUN_ROOT}/${name}`;
  killApp();
  waitForAppExit();
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch (e) {
    // An orphaned handle can pin one of these exes forever: no md-reader.exe is
    // running (waitForAppExit already proved that) yet the directory still
    // refuses to disappear. Observed on C:\Temp\md-reader-qa2\standalone, where
    // every retry hit EBUSY and the whole suite died before its first
    // assertion -- a stale scratch dir must never fail a test run.
    //
    // Falling back to a uniquely named sibling is safe: nothing outside this
    // script knows the run dir's name, the caller only gets it via the return
    // value, and the data dir is derived from it. Old corpses are left alone
    // rather than fought over.
    const fallback = `${dir}-${Date.now().toString(36)}`;
    console.warn(
      `WARN  无法清理旧 run 目录（${e.code || e.message}），改用 ${path.basename(fallback)}`,
    );
    dir = fallback;
  }
  fs.mkdirSync(dir, { recursive: true });
  const exe = `${dir}/md-reader.exe`;
  fs.copyFileSync(EXE_SRC, exe);
  fs.writeFileSync(`${dir}/portable.flag`, '');
  return { dir, exe, data: `${dir}/data` };
}

async function startApp(run, args) {
  killApp();
  // 等旧 WebView2 真的把 9334 让出来，否则下面 /json/list 会命中它的尸体。
  await waitForPortFree();
  await sleep(1200);
  const env = {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
  };
  const child = spawn(run.exe, args, { cwd: run.dir, env, detached: true, stdio: 'ignore' });
  child.unref();

  let page = null;
  for (let i = 0; i < 120; i++) {
    await sleep(300);
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      page = list.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url || ''));
      if (page) break;
    } catch {
      /* not listening yet */
    }
  }
  if (!page) throw new Error(`app did not expose a CDP page (args=${JSON.stringify(args)})`);
  // 连上之后仍要给一次重试：即便端口刚才是空的，WebView2 也可能在这一刻重启
  // 渲染进程，第一次 Runtime.enable 打到已消失的 target 上会立刻抛
  // "Inspected target navigated or closed"。重连一次比让整套 FATAL 划算。
  let ws = null;
  let cdp = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const sock = new WebSocket(page.webSocketDebuggerUrl);
    try {
      await new Promise((res, rej) => {
        sock.on('open', res);
        sock.on('error', rej);
      });
      const probe = new Cdp(sock);
      await probe.send('Runtime.enable');
      ws = sock;
      cdp = probe;
      break;
    } catch (e) {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      if (attempt === 2) throw e;
      await waitForPortFree(5_000);
      await sleep(600);
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`).catch(() => []);
      const again = list.find((t) => t.type === 'page' && /tauri\.localhost/.test(t.url || ''));
      if (again) page = again;
    }
  }
  await waitFor(cdp, `!!document.querySelector('.shell')`, 'shell ready', 40000);
  return { child, ws, cdp, page };
}

/* --------------------------------------------------------------- page helpers */

/** Sidebar tabs: 文件 / 搜索 / 最近. Ctrl+Shift+F leaves it on 搜索. */
async function filesTab(cdp) {
  return cdp.eval(`(async () => {
    const t = [...document.querySelectorAll('.side-tabs [role=tab]')]
      .find(e => (e.textContent || '').trim() === '文件');
    if (!t) return false;
    if (t.getAttribute('aria-selected') !== 'true') {
      t.click();
      await new Promise(r => setTimeout(r, 700));
    }
    return true;
  })()`);
}

/** Click a sidebar tree item by its visible (extension-stripped) name. */
function openTreeExpr(bareName) {
  return `(async () => {
    const t = [...document.querySelectorAll('.tree-item')]
      .find(el => ((el.querySelector('.tree-name') || {}).textContent || '').trim() === ${JSON.stringify(bareName)});
    if (!t) return { ok: false, err: 'no tree item', names: [...document.querySelectorAll('.tree-name')].slice(0, 8).map(e => e.textContent) };
    t.click();
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 150));
      if ((document.title || '').includes(${JSON.stringify(bareName)})) break;
    }
    return { ok: (document.title || '').includes(${JSON.stringify(bareName)}), title: document.title };
  })()`;
}

/* ------------------------------------------------------------- fixture setup */

function setupFixtureRoots() {
  // Root A: the checked-in fixtures, copied fresh so this driver never depends
  // on a pre-seeded folder and never inherits edits made by qa-drive.cjs (it
  // appends a space to several encoding samples in place).
  if (!fs.existsSync(FIXTURES_SRC)) {
    throw new Error(`fixtures folder not found: ${FIXTURES_SRC}`);
  }
  fs.rmSync(FIX_ROOT, { recursive: true, force: true });
  fs.mkdirSync(FIX_A, { recursive: true });
  fs.cpSync(FIXTURES_SRC, FIX_A, { recursive: true });
  // Two clearly-named probes so quick-open / search assertions can be exact.
  fs.writeFileSync(
    `${FIX_A}/P2-甲独有.md`,
    '# 甲独有\n\n甲独有标记词在根 A 里。\n',
    'utf8',
  );

  fs.mkdirSync(FIX_B, { recursive: true });
  fs.writeFileSync(
    `${FIX_B}/P2-乙独有.md`,
    '# 乙独有\n\n乙独有标记词在根 B 里。\n',
    'utf8',
  );
  // Cross-root backlink source: points at a file that lives in root A.
  fs.writeFileSync(
    `${FIX_B}/P2-乙引用.md`,
    '# 乙引用\n\n这里引用根 A 的文件：[[01-basic]]\n',
    'utf8',
  );
}

/**
 * Legacy layout the migrator understands:
 *   <root>/_tools/state/state.json      progress / recent / annt
 *   <root>/_tools/state/history/<rel with __ turned into dirs>/*.bak
 * Relative paths inside state.json are resolved against <root>.
 */
function setupMigrationFixture() {
  fs.rmSync(MIG, { recursive: true, force: true });
  fs.mkdirSync(`${MIG}/_tools/state/history/P3-旧笔记.md`, { recursive: true });
  fs.writeFileSync(`${MIG}/P3-旧笔记.md`, '# 旧笔记\n\n旧版时代读过的内容。\n', 'utf8');
  fs.writeFileSync(`${MIG}/P3-另一篇.md`, '# 另一篇\n\n第二篇。\n', 'utf8');

  const state = {
    version: 2,
    progress: {
      'P3-旧笔记.md': { ratio: 0.62, reads: 3, read: false, at: 1794714828752 },
      'P3-另一篇.md': { ratio: 0.15, reads: 1, read: true, at: 1794714828753 },
    },
    recent: ['P3-旧笔记.md'],
    annt: {
      'P3-旧笔记.md': [
        {
          id: 'old1',
          text: '旧版时代读过的内容',
          prefix: '',
          suffix: '',
          start: 8,
          note: '旧批注',
          color: 'yellow',
          at: 1794714828752,
          updated: 1794714828752,
        },
      ],
    },
  };
  fs.writeFileSync(
    `${MIG}/_tools/state/state.json`,
    JSON.stringify(state, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    `${MIG}/_tools/state/history/P3-旧笔记.md/20261116-012345-678.bak`,
    '# 旧笔记\n\n更早的一个版本。\n',
    'utf8',
  );
}

/** Snapshot every file under the legacy folder: bytes + sha256 + mtime. */
function hashTree(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const buf = fs.readFileSync(p);
        out.push({
          rel: path.relative(root, p).replace(/\\/g, '/'),
          bytes: buf.length,
          sha: crypto.createHash('sha256').update(buf).digest('hex'),
          mtime: fs.statSync(p).mtimeMs,
        });
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/* ----------------------------------------------------------------- scenarios */

/** 2.1 standalone file mode (no workspace) + 3.2 external link does not navigate. */
async function scenarioStandalone() {
  const run = prepareRunDir('standalone');
  // A relative image in a document that is NOT inside any workspace root:
  //   ![一个 1x1 的测试图](./图片/像素.png)
  const doc = `${FIX_A}/02-中文目录/笔记/第二篇 笔记.md`;
  // 3.2 needs a document that actually contains links, and this scenario
  // deliberately has no workspace (that is the point of 2.1), so the tree
  // cannot be used to reach one. Pass it on the command line instead: the CLI
  // loop opens every markdown argument as a tab, and the LAST one becomes the
  // active document — so listing the link sample first keeps 2.1 pointing at
  // the image document.
  const linksDoc = `${FIX_A}/15-links.md`;
  const { ws, cdp } = await startApp(run, [linksDoc, doc]);

  const boot = await cdp.eval(`(async () => {
    // CLI hand-off is asynchronous: startupPaths() runs after restoreTabs() and
    // the document only appears once docRead() resolves. Waiting for '.shell'
    // alone is not enough — first run asserted on the welcome page.
    for (let i = 0; i < 120; i++) {
      if ((document.title || '').includes('第二篇')) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const roots = document.querySelectorAll('.tree-item').length;
    return { treeItems: roots, title: document.title, welcome: !!document.querySelector('.welcome') };
  })()`);
  rec(
    '2.1 单文件模式：没有工作区但文档已打开',
    boot.treeItems === 0 && String(boot.title).includes('第二篇'),
    JSON.stringify(boot),
  );

  const img = await cdp.eval(`(async () => {
    for (let i = 0; i < 120; i++) {
      const im = document.querySelector('.doc img');
      if (im && im.complete && im.naturalWidth > 0) {
        return { src: im.getAttribute('src'), w: im.naturalWidth };
      }
      await new Promise(r => setTimeout(r, 100));
    }
    const im = document.querySelector('.doc img');
    return { src: im ? im.getAttribute('src') : null, w: im ? im.naturalWidth : 0 };
  })()`);
  rec(
    '2.1 单文件模式下相对路径图片也能解码（没有根目录也要能算对）',
    img && img.w > 0,
    JSON.stringify(img),
  );

  // 3.2: an external HTTPS link must be handed to the system browser — the app
  // itself must not navigate away, and it must not show an error toast.
  //
  // What is NOT assertable from CDP: whether the OS really launched a browser.
  // `window.__TAURI_INTERNALS__` and `__TAURI_INTERNALS__.invoke` are both
  // non-writable and non-configurable (Tauri hardens IPC against exactly this),
  // so the call cannot be observed from the page. Instead we assert everything
  // the app itself owns: the anchor is decorated as an external link, the click
  // is intercepted (no navigation), and the IPC round-trip reports no error —
  // an error would surface as a red toast from `openExternalUrl`'s catch.
  const link = await cdp.eval(`(async () => {
    // Switch to the link sample tab (opened via CLI, so no workspace needed).
    const tabs = [...document.querySelectorAll('.tabbar .tab')];
    const tab = tabs.find(t => ((t.querySelector('.tab-name') || {}).textContent || '').includes('15-links'));
    if (!tab) return { skipped: 'no 15-links tab', tabs: tabs.map(t => (t.querySelector('.tab-name') || {}).textContent) };
    tab.click();
    for (let i = 0; i < 120; i++) {
      if ((document.title || '').includes('15-links')) break;
      await new Promise(r => setTimeout(r, 150));
    }
    const before = location.href;
    const anchors = [...document.querySelectorAll('.doc a')];
    const a = anchors.find(x => /^https?:/i.test(x.getAttribute('href') || ''));
    if (!a) return { skipped: 'no external link in this doc', hrefs: anchors.map(x => x.getAttribute('href')).slice(0, 12) };

    // The decoration the app applies to a classified-external anchor.
    const decorated = {
      ext: a.classList.contains('ext'),
      rel: a.getAttribute('rel') || '',
      href: a.getAttribute('href'),
    };

    const toastsBefore = document.querySelectorAll('.toast').length;
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 2000));
    const toasts = [...document.querySelectorAll('.toast')].map(t => (t.textContent || '').trim());
    return {
      before,
      after: location.href,
      stillHere: location.href === before,
      decorated,
      toastsBefore,
      toasts,
      errToast: toasts.filter(t => /失败|错误|无法|打不开/.test(t)),
    };
  })()`);
  rec(
    '3.2 外链被识别成外链（class=ext、rel=noopener）',
    link && link.decorated && link.decorated.ext === true && /noopener/.test(link.decorated.rel),
    JSON.stringify(link && link.decorated),
  );
  rec(
    '3.2 点外链后应用没有把自己导航走',
    link && link.stillHere === true && String(link.before).includes('tauri.localhost'),
    JSON.stringify({ before: link && link.before, after: link && link.after }),
  );
  rec(
    '3.2 交给系统浏览器时没有报错提示（IPC 成功返回）',
    link && link.errToast && link.errToast.length === 0,
    JSON.stringify({ toasts: link && link.toasts, errToast: link && link.errToast }),
  );

  const ex = cdp.exceptions.filter((e) => !/ResizeObserver loop|Script error/i.test(e));
  rec('2.1 场景无未捕获异常', ex.length === 0, ex.slice(0, 3).join(' | '));

  try {
    ws.close();
  } catch {
    /* ignore */
  }
  killApp();
  await sleep(1200);
}

/** 4.2 cross-root search + 4.3 multi-root quick open + 4.4 cross-root backlinks. */
async function scenarioMultiRoot() {
  const run = prepareRunDir('multiroot');
  const { ws, cdp } = await startApp(run, [FIX_A, FIX_B]);

  const mounted = await cdp.eval(`(async () => {
    // Two roots are mounted by the CLI loop, one after another; each
    // rootAddByPath() hits the filesystem. Poll instead of sampling once.
    for (let i = 0; i < 120; i++) {
      const sel0 = document.querySelector('.side-root-select');
      if (sel0 && sel0.options.length >= 2 && document.querySelectorAll('.tree-item').length > 0) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const sel = document.querySelector('.side-root-select');
    const opts = sel ? [...sel.options].map(o => o.textContent.trim()) : [];
    return { roots: opts, count: opts.length, treeItems: document.querySelectorAll('.tree-item').length };
  })()`);
  rec(
    '4.2 两个目录都挂成了根',
    mounted.count === 2 && mounted.treeItems > 0,
    JSON.stringify(mounted),
  );

  // root-scope search must not see the other root, workspace-scope must see both
  const search = await cdp.eval(`(async () => {
    const open = [...document.querySelectorAll('.side-tabs [role=tab]')].find(e => (e.textContent||'').trim() === '搜索');
    if (open) { open.click(); }
    for (let i = 0; i < 80; i++) { await new Promise(r => setTimeout(r, 150)); if (document.querySelector('.sp-input')) break; }
    const inp = document.querySelector('.sp-input');
    const sel = document.querySelector('.sp-select');
    const setVal = (el, v) => {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      d.set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const type = async (q) => {
      setVal(inp, q);
      await new Promise(r => setTimeout(r, 1600));
      const meta = document.querySelector('.sp-meta');
      const files = [...document.querySelectorAll('.sp-file .sp-file-head')].map(e => e.textContent.trim());
      return { meta: meta ? meta.textContent.trim() : '', files };
    };
    const setScope = async (v) => {
      setVal(sel, v);
      await new Promise(r => setTimeout(r, 900));
    };

    await setScope('workspace');
    const wsA = await type('甲独有标记词');
    const wsB = await type('乙独有标记词');
    // Which root is active? The CLI loop adds A then B, and each add makes the
    // new root active, so the active root is B. "当前文件夹" must therefore see
    // B's word and must NOT see A's. (First draft searched B's word and asserted
    // "no hit", which is backwards.)
    const activeName = (() => {
      const s = document.querySelector('.side-root-select');
      return s && s.selectedOptions[0] ? s.selectedOptions[0].textContent.trim() : '';
    })();
    await setScope('root');
    const rootOwn = await type('乙独有标记词');
    const rootOther = await type('甲独有标记词');
    return { wsA, wsB, rootOwn, rootOther, activeName };
  })()`);
  rec(
    '4.2 工作区搜索能命中根 A 独有的词',
    /命中\s*1\s*处/.test(search.wsA.meta),
    search.wsA.meta,
  );
  rec(
    '4.2 工作区搜索能命中根 B 独有的词',
    /命中\s*1\s*处/.test(search.wsB.meta),
    search.wsB.meta,
  );
  rec(
    '4.2 当前文件夹范围只看得到当前根',
    /命中\s*1\s*处/.test(search.rootOwn.meta) &&
      (/没有找到/.test(search.rootOther.meta) || /命中\s*0\s*处/.test(search.rootOther.meta)),
    `${search.activeName} own=${search.rootOwn.meta} other=${search.rootOther.meta}`,
  );

  // 4.3 quick open candidates must cover both roots and label their owner
  const qo = await cdp.eval(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true, cancelable: true }));
    for (let i = 0; i < 80; i++) { await new Promise(r => setTimeout(r, 150)); if (document.querySelector('.qo-input')) break; }
    const inp = document.querySelector('.qo-input');
    if (!inp) return { err: 'no quick open' };
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(inp), 'value');
    const set = (v) => { d.set.call(inp, v); inp.dispatchEvent(new Event('input', { bubbles: true })); };
    set('P2-');
    await new Promise(r => setTimeout(r, 900));
    const items = [...document.querySelectorAll('.qo-item')].map(el => ({
      name: (el.querySelector('.qo-name') || {}).textContent || '',
      dir: (el.querySelector('.qo-dir') || {}).textContent || '',
    }));
    set('');
    await new Promise(r => setTimeout(r, 700));
    const all = [...document.querySelectorAll('.qo-item')].map(el => ({
      name: (el.querySelector('.qo-name') || {}).textContent || '',
      dir: (el.querySelector('.qo-dir') || {}).textContent || '',
    }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 500));
    return { items, all };
  })()`);
  const names = (qo.items || []).map((i) => i.name);
  const dirs = (qo.all || []).map((i) => i.dir);
  rec(
    '4.3 快速打开能同时列出两个根的文件',
    names.some((n) => n.includes('甲独有')) && names.some((n) => n.includes('乙独有') || n.includes('乙引用')),
    JSON.stringify(names),
  );
  rec(
    '4.3 快速打开会给候选标上所属根目录（不再都显示根名）',
    new Set(dirs.filter(Boolean)).size >= 2,
    JSON.stringify(dirs.slice(0, 8)),
  );

  // 4.4 backlinks must reach across roots. The tree only shows files of the
  // *active* root, and after the CLI loop that is B — 01-basic.md lives in A.
  // So switch the root selector to A first, and get back to the 文件 tab (the
  // search assertions above left the sidebar on 搜索, where there are no
  // .tree-item nodes at all).
  await filesTab(cdp);
  const bl = await cdp.eval(`(async () => {
    const sel = document.querySelector('.side-root-select');
    if (!sel) return { err: 'no root selector' };
    const wantIdx = [...sel.options].findIndex(o => o.textContent.trim() === '_qa4');
    if (wantIdx < 0) return { err: 'root A not in selector', opts: [...sel.options].map(o => o.textContent.trim()) };
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(sel), 'value');
    d.set.call(sel, sel.options[wantIdx].value);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 1500));

    let t = null;
    for (let i = 0; i < 100; i++) {
      t = [...document.querySelectorAll('.tree-item')]
        .find(el => ((el.querySelector('.tree-name') || {}).textContent || '').trim() === '01-basic');
      if (t) break;
      await new Promise(r => setTimeout(r, 200));
    }
    if (!t) return { err: 'no 01-basic', names: [...document.querySelectorAll('.tree-name')].map(e => e.textContent).slice(0, 12) };
    t.click();
    for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 150)); if ((document.title||'').includes('01-basic')) break; }
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 200));
      if (document.querySelector('.m8-bl-item, .m8-bl-empty')) break;
    }
    const items = [...document.querySelectorAll('.m8-bl-item')].map(e => e.textContent.trim());
    const names = [...document.querySelectorAll('.m8-bl-name')].map(e => e.textContent.trim());
    const count = (document.querySelector('.m8-bl-count') || {}).textContent || '';
    return { title: document.title, items, names, count };
  })()`);
  rec(
    '4.4 根 B 里引用根 A 文件的反链能查到（跨根）',
    (bl.names || []).some((n) => n.includes('P2-乙引用')) || (bl.items || []).some((n) => n.includes('P2-乙引用')),
    JSON.stringify({ count: bl.count, names: bl.names, items: bl.items }).slice(0, 400),
  );

  const ex = cdp.exceptions.filter((e) => !/ResizeObserver loop|Script error/i.test(e));
  rec('4.2–4.4 场景无未捕获异常', ex.length === 0, ex.slice(0, 3).join(' | '));

  try {
    ws.close();
  } catch {
    /* ignore */
  }
  killApp();
  await sleep(1200);
}

/**
 * Blocker-1 的原始验收条件：**先留一个标签退出，再带参冷启动**。
 *
 * 审计原文：`docs/ARCHITECTURE.md:140-142` 约定 `restoreTabs` 在
 * `startupPaths` 之前；但旧代码写的是
 *   `if (!restored && !openedFromCli) { await openDoc(...) }`
 * —— 只要上次留过标签，`restored` 就是真，双击/命令行传进来的目标只被
 * 授权或加根，**本身不打开**，表现成「双击没反应」。
 *
 * 这个场景和前面几个的区别是**它必须复用同一个 run 目录**：只有让上一次
 * 退出时真的把 session 留在自己 `data\` 里，下次启动才会走到
 * 「restoreTabs 恢复出标签」那条分支。前面每个场景都用全新 run 目录，
 * 所以这条验收条件从来没被真正跑到过。
 *
 * 两轮：
 *   round 1  无参启动 → 打开一篇 → 等 session 落库（persist 有 600ms 防抖）
 *   round 2  同一个 run 目录，带参启动，断言目标**直接激活**
 * 文件与目录各验一次（审计两种都要）。
 */
async function scenarioRestoredSession() {
  const run = prepareRunDir('restored-session');
  const otherDoc = `${FIX_A}/11-math.md`;

  // 注意：这里全程只能用 DOM 断言。release 产物里**没有** `/src/...` 模块，
  // `import('/src/stores/doc.ts')` 会 Failed to fetch dynamically imported
  // module —— 这是构建产物与 dev server 的根本区别（同 qa-drive.cjs）。

  // ---- round 1: 带一篇文档启动，让它留在 session 里再退出 ----
  //
  // 第一版这里传的是**单文件**（`P2-甲独有.md`，走 fileAllowStandalone）。
  // 那次实测 1.4b 只看到 1 个标签：恢复出来的那篇被当成死标签摘掉了。
  // 原因不是缺陷 —— `file_allow_standalone` 的白名单是进程内内存里的，
  // 重启后没了，于是 `readInto()` 读不到、`restore()` 按设计把它摘掉
  // （`src/stores/tabs.ts:290-304` 的「死标签隔离」）。要测「带参启动
  // 顶不顶掉恢复的标签」，恢复的那篇必须**重启后仍然可读**，
  // 所以改成传目录：根会落库，重启后 `initWorkspace()` 恢复根，文件可读。
  const first = await startApp(run, [FIX_A]);
  const seeded = await first.cdp.eval(`(async () => {
    for (let i = 0; i < 200; i++) {
      if (document.querySelectorAll('.tabbar .tab').length > 0 && (document.title || '').includes('.md')) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const title = document.title;
    const tabs = document.querySelectorAll('.tabbar .tab').length;
    // persist() 有 600ms 防抖（src/App.tsx 的持久化 effect），必须等它写库。
    await new Promise(r => setTimeout(r, 2500));
    return { title, tabs };
  })()`);
  rec(
    '1.4a 第一轮：打开一篇并留下标签',
    (seeded.title || '').includes('.md') && (seeded.tabs ?? 0) > 0,
    JSON.stringify(seeded).slice(0, 300),
  );
  try {
    first.ws.close();
  } catch {
    /* ignore */
  }
  killApp();
  await sleep(1800);

  // ---- round 2a: 同一个 run 目录，带「另一个文件」参数冷启动 ----
  // 关键：这里**不能**再 prepareRunDir —— 那会连同 data\ 一起删掉，
  // restoreTabs 就没有东西可恢复，等于把被测条件抹掉。
  const second = await startApp(run, [otherDoc]);
  const afterFile = await second.cdp.eval(`(async () => {
    for (let i = 0; i < 150; i++) {
      if ((document.title || '').includes('11-math')) break;
      await new Promise(r => setTimeout(r, 200));
    }
    const names = [...document.querySelectorAll('.tabbar .tab')].map(
      (e) => ((e.querySelector('.tab-name') || e).textContent || '').trim(),
    );
    return { title: document.title, tabs: names, tabCount: names.length };
  })()`);
  rec(
    '1.4b 上次留过标签时，命令行传外部 .md 也会直接激活',
    (afterFile.title || '').includes('11-math'),
    JSON.stringify(afterFile).slice(0, 320),
  );
  rec(
    '1.4b 恢复出来的标签还在（带参启动没有把会话清掉）',
    (afterFile.tabCount ?? 0) >= 2,
    JSON.stringify(afterFile).slice(0, 320),
  );
  try {
    second.ws.close();
  } catch {
    /* ignore */
  }
  killApp();
  await sleep(1800);

  // ---- round 2b: 同一个 run 目录，带「文件夹」参数冷启动 ----
  // 目录这条路先 addRootByPath 加根，再 openFirstOfFolder 打开第一篇；
  // 审计要求「焦点切到该根并展开/打开首个可读文档」。
  const third = await startApp(run, [FIX_B]);
  const afterFolder = await third.cdp.eval(`(async () => {
    // 注意：不能只等「有根 + 有 tree-item」—— 上一轮恢复出来的 _qa4 根
    // 立刻就满足这两个条件，于是会在 _qa4b 还没加完时就采样（实测就是这样
    // 误报了一次）。必须等到 _qa4b 出现在选项里且被选中为止。
    const wanted = '_qa4b';
    let rootReady = false;
    for (let i = 0; i < 250; i++) {
      const sel = document.querySelector('.side-root-select');
      if (sel) {
        const opts = [...sel.options].map((o) => (o.textContent || '').trim());
        const act = sel.selectedIndex >= 0 ? opts[sel.selectedIndex] : '';
        if (opts.includes(wanted) && act === wanted && document.querySelectorAll('.tree-item').length > 0) {
          rootReady = true;
          break;
        }
      }
      await new Promise(r => setTimeout(r, 200));
    }
    // 再加一轮等正文：切根是同步的，但「打开该根的第一篇」是
    // \`await open()\` 之后的事，会晚一点。原来只等根切好就采样，
    // 于是偶尔抓到的是恢复出来的那篇旧文档（实测踩到过一次
    // title=01-basic.md）。这里给它 12 秒，超时就如实记录没等到。
    let docReady = false;
    for (let i = 0; i < 60; i++) {
      if (/^P2-乙/.test((document.title || '').replace(/\\s*·\\s*MD 阅读器\\s*$/, ''))) {
        docReady = true;
        break;
      }
      await new Promise(r => setTimeout(r, 200));
    }
    const sel = document.querySelector('.side-root-select');
    const opts = sel ? [...sel.options].map((o) => (o.textContent || '').trim()) : [];
    const active = sel && sel.selectedIndex >= 0 ? opts[sel.selectedIndex] : null;
    return {
      title: document.title,
      roots: opts,
      activeRoot: active,
      treeItems: document.querySelectorAll('.tree-item').length,
      rootReady,
      docReady,
    };
  })()`);
  const roots = afterFolder.roots || [];
  rec(
    '1.4c 上次留过标签时，命令行传文件夹也会加根并切到它',
    roots.includes('_qa4b') && afterFolder.activeRoot === '_qa4b',
    JSON.stringify(afterFolder).slice(0, 320),
  );
  // P2-5: the old assertion here was `treeItems > 0 && title.includes('.md')`,
  // which the *restored* document from the previous round also satisfies — so it
  // could pass without the folder argument doing anything. Tighten it to the
  // actual file name: FIX_B holds exactly two documents, both named `P2-乙*`,
  // so the opened document must be one of them (and must not be `01-basic.md`,
  // which is what the restored session was showing).
  const openedName = (afterFolder.title || '').replace(/\s*·\s*MD 阅读器\s*$/, '').trim();
  const openedIsFromB = /^P2-乙/.test(openedName);
  rec(
    '1.4c 传文件夹后打开的是那个根里的文档（不是恢复出来的那篇）',
    (afterFolder.treeItems ?? 0) > 0 && openedIsFromB,
    `title=${afterFolder.title} opened=${openedName} treeItems=${afterFolder.treeItems}`,
  );

  const ex = third.cdp.exceptions.filter((e) => !/ResizeObserver loop|Script error/i.test(e));
  rec('1.4 场景无未捕获异常', ex.length === 0, ex.slice(0, 3).join(' | '));

  try {
    third.ws.close();
  } catch {
    /* ignore */
  }
  killApp();
  await sleep(1200);
}

/** 7.1–7.3 migration imports old records but leaves the old files byte-identical. */
async function scenarioMigration() {
  const run = prepareRunDir('migrate');
  const before = hashTree(MIG);
  rec('7.1 迁移前记下旧数据哈希', before.length >= 4, `files=${before.length}`);

  const { ws, cdp } = await startApp(run, [MIG]);

  // Startup probes for _tools/state/state.json and offers a toast with 导入.
  const offered = await cdp.eval(`(async () => {
    for (let i = 0; i < 150; i++) {
      const t = [...document.querySelectorAll('.toast')].map(e => e.textContent.trim());
      const hit = t.find(x => x.includes('旧版阅读记录') && x.includes('导入'));
      if (hit) return { found: true, text: hit };
      await new Promise(r => setTimeout(r, 200));
    }
    return { found: false, toasts: [...document.querySelectorAll('.toast')].map(e => e.textContent.trim()) };
  })()`);
  rec(
    '7.2 启动时探测到旧版数据并给出导入入口',
    offered && offered.found === true,
    JSON.stringify(offered).slice(0, 300),
  );

  const imported = await cdp.eval(`(async () => {
    const btn = [...document.querySelectorAll('.toast button')].find(b => (b.textContent || '').trim() === '导入');
    if (!btn) return { err: 'no 导入 button' };
    btn.click();
    for (let i = 0; i < 150; i++) {
      await new Promise(r => setTimeout(r, 200));
      const t = [...document.querySelectorAll('.toast')].map(e => e.textContent.trim());
      const done = t.find(x => x.includes('已导入') || x.includes('已经全部导入过'));
      if (done) return { done };
    }
    return { err: 'no toast after import', toasts: [...document.querySelectorAll('.toast')].map(e => e.textContent.trim()) };
  })()`);
  rec(
    '7.2 点「导入」后真的执行了迁移',
    !!imported && !imported.err,
    JSON.stringify(imported).slice(0, 300),
  );

  // The imported progress must show up in the app: the tree marks the file as
  // read/partially-read, which only happens if the rows landed in SQLite.
  const applied = await cdp.eval(`(async () => {
    const t = [...document.querySelectorAll('.tree-item')]
      .find(el => ((el.querySelector('.tree-name') || {}).textContent || '').trim() === 'P3-旧笔记');
    if (!t) return { err: 'no P3-旧笔记 in tree', names: [...document.querySelectorAll('.tree-name')].map(e => e.textContent).slice(0, 10) };
    t.click();
    for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 150)); if ((document.title||'').includes('P3-旧笔记')) break; }
    // welcome page shows a 继续阅读 card driven by the progress table
    return { title: document.title };
  })()`);
  rec(
    '7.2 导入后旧笔记能在工作区里打开',
    applied && String(applied.title).includes('P3-旧笔记'),
    JSON.stringify(applied).slice(0, 300),
  );

  const hd = await cdp.eval(`(async () => {
    // 7.2 history panel: there is NO keyboard shortcut for it — Ctrl+Shift+O is
    // 大纲 (view.outline). The only way in is the topbar button, and that button
    // is disabled until the document is unlocked — the app boots locked by
    // default, so unlock first or the click silently does nothing.
    const lock = document.querySelector('button.lock-btn[aria-label="解锁"]')
      || document.querySelector('button[aria-label="解锁"]');
    if (lock) {
      lock.click();
      await new Promise(r => setTimeout(r, 500));
    }
    const btn = document.querySelector('button[aria-label="历史版本"]');
    if (!btn) return { err: 'no 历史版本 button' };
    if (btn.disabled) return { err: '历史版本 button still disabled' };
    btn.click();
    for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 200)); if (document.querySelector('.history-item') || document.querySelector('.outline-empty')) break; }
    return {
      items: document.querySelectorAll('.history-item').length,
      times: [...document.querySelectorAll('.history-time')].map(e => e.textContent.trim()),
      empty: (document.querySelector('.outline-empty') || {}).textContent || '',
    };
  })()`);
  rec(
    '7.2 旧历史备份也一起导入了',
    (hd.items || 0) >= 1,
    JSON.stringify({ items: hd.items, times: hd.times, empty: hd.empty, err: hd.err }).slice(0, 260),
  );

  const ex = cdp.exceptions.filter((e) => !/ResizeObserver loop|Script error/i.test(e));
  rec('7.1–7.3 场景无未捕获异常', ex.length === 0, ex.slice(0, 3).join(' | '));

  try {
    ws.close();
  } catch {
    /* ignore */
  }
  killApp();
  await sleep(1500);

  // THE POINT OF THE WHOLE SCENARIO: the legacy folder must be untouched.
  const after = hashTree(MIG);
  const sameFiles = before.length === after.length;
  const sameBytes = sameFiles && before.every((b, i) => after[i].sha === b.sha && after[i].bytes === b.bytes);
  const sameMtime = sameFiles && before.every((b, i) => after[i].mtime === b.mtime);
  rec('7.3 旧数据文件数没变', sameFiles, `before=${before.length} after=${after.length}`);
  rec(
    '7.3 旧数据每个文件字节完全相同（sha256）',
    sameBytes,
    sameFiles
      ? before
          .filter((b, i) => after[i].sha !== b.sha)
          .map((b) => b.rel)
          .join(', ') || 'all match'
      : 'file list changed',
  );
  rec(
    '7.3 旧数据每个文件 mtime 没变（迁移只读）',
    sameMtime,
    sameFiles
      ? before
          .filter((b, i) => after[i].mtime !== b.mtime)
          .map((b) => b.rel)
          .join(', ') || 'all match'
      : 'file list changed',
  );
  // And it must not have written anything new into the legacy folder either.
  rec(
    '7.3 没有往旧文件夹里新增任何文件',
    after.length === before.length &&
      after.every((a) => before.some((b) => b.rel === a.rel)),
    after
      .filter((a) => !before.some((b) => b.rel === a.rel))
      .map((a) => a.rel)
      .join(', ') || 'none added',
  );
}

/**
 * 一个场景崩掉不该让整份报告消失。
 *
 * 实测过一次：前 15 条断言全 PASS，`scenarioRestoredSession` 里 CDP 连接
 * 撞上任上一轮的尸体渲染进程，`Runtime.evaluate` 等到 40 秒超时抛错，
 * `main()` 的 catch 只打印 FATAL —— 已经跑完的 PASS 一条都没进 summary，
 * 门外的人只看到「FATAL」而不知道到底验过什么。现在把它记成一条失败断言，
 * 继续跑后面的场景；真正的异常仍然打到 stderr 方便定位。
 */
async function runScenario(name, fn) {
  const before = results.length;
  try {
    await fn();
  } catch (e) {
    console.error(`SCENARIO_CRASH ${name}: ${e && e.stack ? e.stack : e}`);
    rec(`${name} 场景未跑完`, false, String((e && e.message) || e).slice(0, 300));
  }
  if (results.length === before) {
    rec(`${name} 场景没有产出任何断言`, false, 'scenario produced zero assertions');
  }
}

/* --------------------------------------------------------------------- main */

async function main() {
  if (!fs.existsSync(EXE_SRC)) {
    throw new Error(`release exe not found: ${EXE_SRC}`);
  }
  fs.mkdirSync(RUN_ROOT, { recursive: true });

  setupFixtureRoots();
  setupMigrationFixture();

  // Size alone is a false assertion: a `cargo build --release` artifact is
  // ~6.3 MB and still passes `> 1_000_000`, yet it has no embedded frontend and
  // its WebView loads http://localhost:1420 (a blank window without a dev
  // server). Check the bytes, record the verdict, then abort with the reason.
  const exeCheck = checkProductionExe(EXE_SRC);
  rec(
    '环境：release exe 是 production 构建',
    exeCheck.ok,
    `${exeCheck.sizeMb} MB, missing=[${exeCheck.missing.join(',')}]`,
  );
  if (!exeCheck.ok) {
    assertProductionExe(EXE_SRC); // throws the actionable message
  }

  await runScenario('2.1', scenarioStandalone);
  await runScenario('4.2', scenarioMultiRoot);
  await runScenario('1.4', scenarioRestoredSession);
  await runScenario('7.1', scenarioMigration);

  // ---- summary ----
  console.log('\n===== summary =====');
  const failed = results.filter((r) => !r.ok);
  for (const f of failed) console.log(`FAILED: ${f.name} :: ${f.detail || ''}`);
  console.log(`\n===== ${results.length - failed.length}/${results.length} passed =====`);
  process.exitCode = failed.length ? 1 : 0;
}

main()
  .catch((e) => {
    console.error('FATAL', e && e.stack ? e.stack : e);
    process.exitCode = 1;
  })
  .finally(() => {
    killApp();
    setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
  });
