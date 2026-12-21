/**
 * P1-5 验收：编辑保存的冲突处理、还原按钮、历史版本载入、编码状态同步。
 *
 * 审计（md_reader_audit_and_fix_plan.md:161-163）点名的缺陷：
 *   1. 冲突对话框的「查看差异」用 `window.open` 输出一坨裸 <pre>；
 *      在 Tauri 里那是个独立 WebView，主题字体全对不上，也没有行内差异标记。
 *   2. `.edit-head` 里没有「还原」按钮 —— 改错了只能一个个手动撤。
 *   3. 历史版本「载入编辑器」改的是 doc.content，但编辑器的换文件 effect
 *      只依赖 `doc.path`，路径没变 → 编辑器正文一动不动，看起来像点了没反应。
 *   4. 冲突靠 `AppError::Other(serde_json 串)` 传递，前端得自己解析字符串。
 *   5. `doc_save` 另存为 UTF-8 之后，`.edit-meta` 仍然显示旧的 gb18030。
 *
 * 这个套件要证明的：
 *   一、冲突 save 返回结构化 `error.conflict`（不是 JSON 串），且字段齐备；
 *   二、冲突对话框出现在应用内，且没有新开窗口；
 *   三、「查看差异」打开 `.diff-modal`，里面真的渲染出 CodeMirror 两栏；
 *   四、「还原」按钮脏时才可用，点了正文回到上次保存的内容、脏标记消失；
 *   五、历史版本「载入编辑器」之后编辑器正文真的变了，且脏标记保留（不会白载入）；
 *   六、Shift_JIS 文件里输入日文外的字符 → 保存弹「另存为 UTF-8」，
 *       确认后 `.edit-meta` 显示 UTF-8（编码状态跟着刷新）；
 *   七、全程零 JS 异常。
 *
 * 数据安全：
 *   一、夹具放 `D:/sample/_p15`，跑完 rootRemove + 删目录；
 *   二、所有写入都发生在夹具文件里，用户的笔记一个字节都不碰；
 *   三、冲突场景用「在页面外改文件 mtime/hash」制造，不依赖时序巧合；
 *   四、`doc_save` 的强制覆盖会写备份，跑完连夹具一起删掉。
 *
 * 用法：node e2e/p1-5-conflict.mjs（需要 dev 已启动且 CDP 9333 可连）
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const http = require('node:http');
const iconv = require('iconv-lite');

// P1-2 起所有 IPC 出口都是「正斜杠 + 大写盘符」（src-tauri/src/path_guard.rs::display_path）
const ROOT = 'D:/sample/_p15';
const DOC_MAIN = `${ROOT}/P15-正文.md`;
const DOC_SJIS = `${ROOT}/P15-日文.md`;
const DOC_HIST = `${ROOT}/P15-历史.md`;

const MAIN_V1 = '# P15 正文\n\n第一版正文内容。\n\n- [ ] 待办一\n';
const SJIS_V1 = '# 日本語のテスト\n\nこれは日本語の文章です。ひらがなとカタカナと漢字。\n';
const HIST_V1 = '# P15 历史\n\n历史版本第一版。\n';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const failures = [];

function fmt(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}${detail === undefined ? '' : `  — ${fmt(detail)}`}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : `  — ${fmt(detail)}`}`);
  }
}

function ensureFixtures() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(DOC_MAIN, MAIN_V1, 'utf8');
  fs.writeFileSync(DOC_SJIS, iconv.encode(SJIS_V1, 'shift_jis'));
  fs.writeFileSync(DOC_HIST, HIST_V1, 'utf8');
}

function cleanupFixtures() {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* WebView 短暂占用时忽略：下次开跑先清一遍 */
  }
}

function httpGetJson(p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: 9333, path: p }, (res) => {
      let d = '';
      res.on('data', (c) => {
        d += c;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(d));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('CDP 请求超时')));
  });
}

async function findPage() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await httpGetJson('/json/list');
      const hit = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
      if (hit) return hit;
    } catch {
      /* CDP 还没起来 */
    }
    await sleep(500);
  }
  throw new Error('找不到 WebView 页面（CDP 9333 未就绪）');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error)));
        else resolve(m.result);
        return;
      }
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description ?? d?.text ?? 'unknown');
      }
    });
  }

  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 30000);
    });
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description ?? d.text ?? 'evaluate 失败');
    }
    return r.result.value;
  }
}

async function connect() {
  const page = await findPage();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')));
  });
  const cdp = new Cdp(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return cdp;
}

async function waitFor(cdp, expr, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const ok = await cdp.evaluate(`(() => { try { return !!(${expr}); } catch { return false; } })()`);
    if (ok) return Date.now() - start;
    if (Date.now() - start > timeoutMs) return -1;
    await sleep(250);
  }
}

async function reload(cdp) {
  await cdp.send('Page.reload', { ignoreCache: false });
  const ok = await waitFor(
    cdp,
    `document.querySelector('.shell') || document.querySelector('.welcome')`,
    25000,
  );
  if (ok < 0) throw new Error('页面重载后没有出现主界面');
  await sleep(1800);
}

async function cleanLeftoverRoots(cdp) {
  return cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const before = await be.rootList();
    const stale = before.filter((r) => r.path.replace(/\\\\/g, '/').includes('/_p15'));
    for (const r of stale) await be.rootRemove(r.id);
    const after = await be.rootList();
    return { removed: stale.map((r) => r.path), before: before.length, after: after.length };
  })()`);
}

/**
 * 打开某个夹具并进入编辑模式（解锁 + 点顶栏铅笔）。
 *
 * 开头先「清脏」：只要编辑器里还有未保存修改，`open()` 就会走 P0-5 的
 * `confirmLeave` 三选一，弹窗等人点 → 页内 `await` 永远不返回 →
 * CDP 的 Runtime.evaluate 一路挂到超时。所以每次开新文档前先把脏状态消掉。
 */
const OPEN_AND_EDIT = (path) => `(async () => {
  const doc = await import('/src/stores/doc.ts');
  const be = (await import('/src/backend/index.ts')).backend;
  const revertBtn = [...document.querySelectorAll('.edit-head .mini-btn')].find(
    (b) => (b.textContent ?? '').trim().startsWith('还原'),
  );
  if (revertBtn && !revertBtn.disabled) {
    revertBtn.click();
    await new Promise((r) => setTimeout(r, 300));
  }
  if (document.querySelector('.modal')) {
    return { error: '拦截弹窗没有关闭', modal: document.querySelector('.modal')?.querySelector('h3')?.textContent ?? null };
  }
  const d = await doc.useDocStore.getState().open(${JSON.stringify(path)});
  if (!d) return { error: '打开失败' };
  doc.useDocStore.getState().setUnlocked(true);
  doc.useDocStore.getState().setEditMode(true);
  for (let i = 0; i < 80 && !document.querySelector('.edit-pane .cm-content'); i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 500));
  return {
    path: d.path,
    encoding: doc.useDocStore.getState().doc?.encoding ?? null,
    eol: doc.useDocStore.getState().doc?.eol ?? null,
    editor: !!document.querySelector('.edit-pane .cm-content'),
    meta: document.querySelector('.edit-meta')?.textContent ?? null,
    dirty: !!document.querySelector('.edit-dirty'),
  };
})()`;

/** 把编辑器正文整体替换成 text（走 execCommand，和真实键入同一条路径）。 */
const SET_EDITOR_TEXT = (text) => `(async () => {
  const content = document.querySelector('.edit-pane .cm-content');
  if (!content) return { error: '没有编辑器' };
  content.focus();
  document.execCommand('selectAll');
  document.execCommand('insertText', false, ${JSON.stringify(text)});
  await new Promise((r) => setTimeout(r, 400));
  return {
    text: content.innerText,
    dirty: !!document.querySelector('.edit-dirty'),
    clean: !!document.querySelector('.edit-clean'),
  };
})()`;

/** 点 .edit-head 里文案为 label 的按钮。 */
const CLICK_HEAD_BTN = (label) => `(() => {
  const btns = [...document.querySelectorAll('.edit-head .mini-btn')];
  const hit = btns.find((b) => (b.textContent ?? '').trim().startsWith(${JSON.stringify(label)}));
  if (!hit) return { clicked: false, all: btns.map((b) => (b.textContent ?? '').trim()) };
  hit.click();
  return { clicked: true, disabled: hit.disabled };
})()`;

async function main() {
  ensureFixtures();
  const cdp = await connect();
  const J = (v) => JSON.stringify(v);

  console.log('\n--- 0、就绪与清场 ---');
  await reload(cdp);
  const cleaned = await cleanLeftoverRoots(cdp);
  check('清掉上次残留的临时根', cleaned.after === cleaned.before - cleaned.removed.length, cleaned);
  const ready = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    return { shell: !!document.querySelector('.shell'), roots: ws.useWorkspaceStore.getState().roots.length };
  })()`);
  check('主界面已就绪', ready.shell === true, ready);
  const seeded = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    const root = await ws.useWorkspaceStore.getState().addRootByPath(${J(ROOT)}, true);
    if (!root) return { error: '加根失败' };
    for (let i = 0; i < 40 && ws.useWorkspaceStore.getState().files.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return { rootId: root.id, files: ws.useWorkspaceStore.getState().files.map((f) => f.rel) };
  })()`);
  check('夹具根加成功且树里有 3 个文件', seeded.rootId && seeded.files?.length === 3, seeded);

  console.log('\n--- 一、结构化冲突错误（不是 JSON 串）---');
  // 顺序很关键：**先**打开拿到基线，**再**改磁盘，这样基线才是过期的。
  // 反过来先改文件再打开，读到的 mtime/hash 就是新的，保存根本不冲突。
  const baseline = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const d = await doc.useDocStore.getState().open(${J(DOC_MAIN)});
    return d ? { mtime: d.mtime, hash: d.hash } : { error: '打开失败' };
  })()`);
  check('先拿到磁盘基线', typeof baseline.hash === 'string' && baseline.hash.length > 0, baseline);
  fs.writeFileSync(DOC_MAIN, '# P15 正文\n\n磁盘版本被别人改过了。\n', 'utf8');
  await sleep(60);
  const conflict = await cdp.evaluate(`(async () => {
    const t = await import('/src/backend/index.ts');
    // 用第一轮 open() 拿到的那份**已经过期**的基线去保存（不是重新 open 一遍 ——
    // 重新打开会读到新 mtime/hash，那就永远不冲突了）
    try {
      await t.backend.docSave({
        path: ${J(DOC_MAIN)},
        content: '# P15 正文\\n\\n我的版本。\\n',
        baseMtime: ${JSON.stringify(baseline.mtime)},
        baseHash: ${JSON.stringify(baseline.hash)},
        force: false,
        allowUtf8Fallback: false,
      });
      return { threw: false };
    } catch (e) {
      const err = t.toBackendError(e);
      return {
        threw: true,
        code: err.code,
        message: err.message,
        hasJsonInMessage: err.message.includes('{') || err.message.includes('conflict'),
        conflict: err.conflict
          ? {
              currentHash: err.conflict.currentHash,
              encoding: err.conflict.encoding,
              eol: err.conflict.eol,
              hasContent: typeof err.conflict.currentContent === 'string',
              contentHead: (err.conflict.currentContent ?? '').slice(0, 18),
              mtimeIsNumber: typeof err.conflict.currentMtime === 'number',
            }
          : null,
      };
    }
  })()`);
  check('冲突确实抛出', conflict.threw === true, conflict);
  check('错误码是 conflict', conflict.code === 'conflict', conflict.code);
  check('message 里没有 JSON 串残渣', conflict.hasJsonInMessage === false, conflict.message);
  check('带结构化 conflict 载荷', !!conflict.conflict, conflict.conflict);
  check('载荷里有磁盘版内容（preview）', conflict.conflict?.hasContent === true, conflict.conflict?.contentHead);
  check('载荷里的内容是磁盘上那份', (conflict.conflict?.contentHead ?? '').includes('磁盘版本'), conflict.conflict?.contentHead);
  check('载荷里有编码与换行', typeof conflict.conflict?.encoding === 'string' && conflict.conflict.encoding.length > 0, {
    encoding: conflict.conflict?.encoding,
    eol: conflict.conflict?.eol,
  });
  check('载荷里有 mtime 数字', conflict.conflict?.mtimeIsNumber === true, conflict.conflict);

  console.log('\n--- 二、还原按钮 ---');
  const editMain = await cdp.evaluate(OPEN_AND_EDIT(DOC_MAIN));
  check('进入编辑模式且编辑器就绪', editMain.editor === true, editMain);
  check('.edit-meta 显示编码与换行', /UTF-8 · LF/.test(editMain.meta ?? ''), editMain.meta);
  const revertClean = await cdp.evaluate(CLICK_HEAD_BTN('还原'));
  check('没改动时「还原」是禁用的', revertClean.clicked === true && revertClean.disabled === true, revertClean);
  const typed = await cdp.evaluate(SET_EDITOR_TEXT('# P15 正文\n\n我改了一大段新内容。\n'));
  check('键入后脏标记出现', typed.dirty === true, typed);
  const revertDirty = await cdp.evaluate(CLICK_HEAD_BTN('还原'));
  check('有改动时「还原」可用', revertDirty.clicked === true && revertDirty.disabled === false, revertDirty);
  await sleep(600);
  const afterRevert = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    return {
      editorText: document.querySelector('.edit-pane .cm-content')?.innerText ?? null,
      dirty: !!document.querySelector('.edit-dirty'),
      clean: !!document.querySelector('.edit-clean'),
      docContent: doc.useDocStore.getState().doc?.content ?? null,
      toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
    };
  })()`);
  check('还原后正文回到磁盘版', (afterRevert.editorText ?? '').includes('磁盘版本被别人改过了'), afterRevert.editorText);
  check('还原后脏标记消失', afterRevert.dirty === false && afterRevert.clean === true, afterRevert);
  check('还原有提示', afterRevert.toasts.some((t) => (t ?? '').includes('还原')), afterRevert.toasts);

  console.log('\n--- 三、冲突对话框 + 应用内 CodeMirror 差异视图 ---');
  const windowsBefore = await cdp.evaluate(`(() => {
    window.__p15OpenCount = 0;
    const orig = window.open;
    window.open = function (...a) { window.__p15OpenCount += 1; return orig.apply(this, a); };
    return { patched: true };
  })()`);
  check('安装 window.open 计数器', windowsBefore.patched === true, windowsBefore);
  // 改正文 → 外部再改一次 → 保存 → 冲突对话框
  await cdp.evaluate(SET_EDITOR_TEXT('# P15 正文\n\n我的新版本内容，等着被覆盖。\n'));
  fs.writeFileSync(DOC_MAIN, '# P15 正文\n\n第二次被外部改掉。\n', 'utf8');
  await sleep(120);
  const saveNow = await cdp.evaluate(`(async () => {
    const btns = [...document.querySelectorAll('.edit-head .mini-btn')];
    const hit = btns.find((b) => (b.textContent ?? '').trim().startsWith('保存'));
    if (!hit) return { error: '没有保存按钮' };
    hit.click();
    for (let i = 0; i < 60 && !document.querySelector('.modal h3'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const modal = document.querySelector('.modal');
    return {
      modal: !!modal,
      title: modal?.querySelector('h3')?.textContent ?? null,
      body: modal?.querySelector('.m-body')?.textContent ?? null,
      foot: [...(modal?.querySelectorAll('.m-foot .mini-btn') ?? [])].map((b) => (b.textContent ?? '').trim()),
    };
  })()`);
  check('保存冲突后弹出应用内对话框', saveNow.modal === true, saveNow);
  check('对话框标题是「文件冲突」', saveNow.title === '文件冲突', saveNow.title);
  check('对话框里给出磁盘版本摘要', /磁盘版本/.test(saveNow.body ?? ''), saveNow.body);
  check('三个选项都在（取消/查看差异/强制覆盖）', 
    saveNow.foot?.includes('取消') && saveNow.foot?.includes('查看差异') && saveNow.foot?.includes('强制覆盖'),
    saveNow.foot);

  const diffOpen = await cdp.evaluate(`(async () => {
    const btns = [...document.querySelectorAll('.modal .m-foot .mini-btn')];
    const hit = btns.find((b) => (b.textContent ?? '').trim() === '查看差异');
    if (!hit) return { error: '没有查看差异按钮' };
    hit.click();
    for (let i = 0; i < 120 && !document.querySelector('.diff-modal .cm-mergeView'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const m = document.querySelector('.diff-modal');
    const mv = m?.querySelector('.cm-mergeView');
    const editors = m ? m.querySelectorAll('.cm-mergeViewEditor') : [];
    const lines = m ? m.querySelectorAll('.cm-line') : [];
    return {
      modal: !!m,
      role: m?.getAttribute('role') ?? null,
      aria: m?.getAttribute('aria-label') ?? null,
      mergeView: !!mv,
      // 有差异就该有改动标记
      changed: m ? m.querySelectorAll('.cm-changedLine, .cm-changedText, .cm-deletedLine, .cm-insertedLine').length : 0,
      editors: editors.length,
      leftText: editors[0]?.textContent ?? null,
      rightText: editors[1]?.textContent ?? null,
      lines: lines.length,
      sides: [...(m?.querySelectorAll('.diff-side') ?? [])].map((s) => s.textContent),
      diffModalStillThere: !!document.querySelector('.modal:not(.diff-modal)'),
      openCount: window.__p15OpenCount ?? 0,
    };
  })()`);
  check('差异视图在应用内模态框里', diffOpen.modal === true && diffOpen.role === 'dialog', diffOpen);
  check('模态框带无障碍标签', diffOpen.aria === '差异对比', diffOpen.aria);
  check('渲染出 CodeMirror mergeView', diffOpen.mergeView === true, diffOpen);
  check('左右两栏都在', diffOpen.editors === 2, diffOpen.editors);
  check('左栏是磁盘版本', (diffOpen.leftText ?? '').includes('第二次被外部改掉'), (diffOpen.leftText ?? '').slice(0, 40));
  check('右栏是我编辑的内容', (diffOpen.rightText ?? '').includes('我的新版本内容'), (diffOpen.rightText ?? '').slice(0, 40));
  check('差异有高亮标记', diffOpen.changed > 0, diffOpen.changed);
  check('两栏标题齐全', (diffOpen.sides ?? []).length === 2, diffOpen.sides);
  check('没有走 window.open 开新窗口', diffOpen.openCount === 0, diffOpen.openCount);
  check('原冲突对话框已让位（不叠加）', diffOpen.diffModalStillThere === false, diffOpen.diffModalStillThere);

  const closeDiff = await cdp.evaluate(`(async () => {
    const hit = [...document.querySelectorAll('.diff-modal .m-foot .mini-btn')].find(
      (b) => (b.textContent ?? '').trim() === '关闭',
    );
    if (!hit) return { error: '没有关闭按钮' };
    hit.click();
    for (let i = 0; i < 60 && document.querySelector('.diff-modal'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const modal = document.querySelector('.modal');
    return {
      closed: !document.querySelector('.diff-modal'),
      backToConflict: modal?.querySelector('h3')?.textContent ?? null,
      foot: [...(modal?.querySelectorAll('.m-foot .mini-btn') ?? [])].map((b) => (b.textContent ?? '').trim()),
    };
  })()`);
  check('关闭差异视图', closeDiff.closed === true, closeDiff);
  check('关掉后回到冲突对话框', closeDiff.backToConflict === '文件冲突', closeDiff.backToConflict);

  console.log('\n--- 四、强制覆盖真的把内容写下去 ---');
  const forced = await cdp.evaluate(`(async () => {
    const btns = [...document.querySelectorAll('.modal .m-foot .mini-btn')];
    const hit = btns.find((b) => (b.textContent ?? '').trim() === '强制覆盖');
    if (!hit) return { error: '没有强制覆盖按钮' };
    hit.click();
    for (let i = 0; i < 80 && document.querySelector('.modal'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 600));
    const doc = await import('/src/stores/doc.ts');
    return {
      modalGone: !document.querySelector('.modal'),
      dirty: !!document.querySelector('.edit-dirty'),
      clean: !!document.querySelector('.edit-clean'),
      docHash: doc.useDocStore.getState().doc?.hash ?? null,
      editorText: document.querySelector('.edit-pane .cm-content')?.innerText ?? null,
    };
  })()`);
  check('强制覆盖后对话框关闭', forced.modalGone === true, forced);
  check('强制覆盖后变成已保存', forced.dirty === false && forced.clean === true, forced);
  const diskAfterForce = fs.readFileSync(DOC_MAIN, 'utf8');
  check('磁盘上真的是我强制写入的内容', diskAfterForce.includes('我的新版本内容'), diskAfterForce.slice(0, 60));

  console.log('\n--- 五、历史版本载入编辑器 ---');
  const hist = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const be = (await import('/src/backend/index.ts')).backend;
    const d = await doc.useDocStore.getState().open(${J(DOC_HIST)});
    if (!d) return { error: '打开失败' };
    doc.useDocStore.getState().setUnlocked(true);
    doc.useDocStore.getState().setEditMode(true);
    for (let i = 0; i < 80 && !document.querySelector('.edit-pane .cm-content'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const contentB = '# P15 历史\\n\\n这是第二版，会留下历史备份。\\n';
    const r = await be.docSave({
      path: ${J(DOC_HIST)},
      content: contentB,
      baseMtime: d.mtime,
      baseHash: d.hash,
      force: true,
      allowUtf8Fallback: false,
    });
    const list = await be.historyList(${J(DOC_HIST)});
    // 关键：上面那次 docSave 是绕过编辑器直接写盘的，store 与 baseRef 还停在
    // 第一版。重新 open 一次让编辑器/基准都对齐到「第二版」，这样后面点
    // 「载入编辑器」时正文**真的会变**（路径没变，靠 contentToken 触发刷新）。
    const d2 = await doc.useDocStore.getState().open(${J(DOC_HIST)});
    doc.useDocStore.getState().setUnlocked(true);
    doc.useDocStore.getState().setEditMode(true);
    for (let i = 0; i < 80; i += 1) {
      const now = document.querySelector('.edit-pane .cm-content')?.innerText ?? '';
      if (now.includes('第二版')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 400));
    return {
      saved: r.ok === true,
      backups: list.length,
      newest: list[0]?.file ?? null,
      firstBackupText: list.length > 0 ? (await be.historyRead(list[list.length - 1].file)).slice(0, 40) : null,
      editorHead: (document.querySelector('.edit-pane .cm-content')?.innerText ?? '').slice(0, 30),
      reopened: !!d2,
    };
  })()`);
  check('写入第二版并产生历史备份', hist.saved === true && hist.backups > 0, hist);
  check('编辑器已切到第二版（才有「载入历史」可对比）', hist.reopened === true && (hist.editorHead ?? '').includes('第二版'), hist.editorHead);
  check('最早那份备份是第一版内容', (hist.firstBackupText ?? '').includes('第一版正文') || (hist.firstBackupText ?? '').includes('历史版本第一版'), hist.firstBackupText);

  // 打开历史面板
  const histPanel = await cdp.evaluate(`(async () => {
    const btn = [...document.querySelectorAll('.topbar__actions .icon-btn')].find(
      (b) => (b.getAttribute('aria-label') ?? '') === '历史版本',
    );
    if (!btn) return { error: '没有历史按钮' };
    btn.click();
    for (let i = 0; i < 80 && !document.querySelector('.history-panel'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      panel: !!document.querySelector('.history-panel'),
      items: document.querySelectorAll('.history-item').length,
    };
  })()`);
  check('历史面板打开', histPanel.panel === true, histPanel);
  check('面板里至少有一个历史条目', (histPanel.items ?? 0) > 0, histPanel.items);

  const loadHist = await cdp.evaluate(`(async () => {
    const before = document.querySelector('.edit-pane .cm-content')?.innerText ?? '';
    const item = document.querySelector('.history-item');
    if (!item) return { error: '没有历史条目' };
    item.click();
    for (let i = 0; i < 80 && !document.querySelector('.preview-box'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const previewText = document.querySelector('.preview-box')?.textContent ?? '';

    const loadBtn = [...document.querySelectorAll('.modal .m-foot .mini-btn')].find(
      (b) => (b.textContent ?? '').trim() === '载入编辑器',
    );
    if (!loadBtn) return { error: '没有载入编辑器按钮', previewText };
    loadBtn.click();
    // P1-5 的核心：路径没变，编辑器也必须换成历史内容
    for (let i = 0; i < 100; i += 1) {
      const now = document.querySelector('.edit-pane .cm-content')?.innerText ?? '';
      if (now.includes('第一版正文') || now.includes('历史版本第一版')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const after = document.querySelector('.edit-pane .cm-content')?.innerText ?? '';
    const doc = await import('/src/stores/doc.ts');
    return {
      beforeHead: before.slice(0, 30),
      previewHead: previewText.slice(0, 30),
      afterHead: after.slice(0, 40),
      changed: after !== before,
      docContentHead: (doc.useDocStore.getState().doc?.content ?? '').slice(0, 40),
      dirty: !!document.querySelector('.edit-dirty'),
      paneStillThere: !!document.querySelector('.edit-pane'),
      panelGone: !document.querySelector('.history-panel'),
      toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent),
    };
  })()`);
  check('历史拉到了编辑器内容（路径没变也刷新）', loadHist.changed === true, loadHist);
  check('编辑器正文换成历史版本', (loadHist.afterHead ?? '').includes('第一版') || (loadHist.afterHead ?? '').includes('历史版本第一版'), loadHist.afterHead);
  check('store 里的正文也同步了', (loadHist.docContentHead ?? '').includes('第一版') || (loadHist.docContentHead ?? '').includes('历史版本第一版'), loadHist.docContentHead);
  check('载入历史后保留脏标记（不会白载入）', loadHist.dirty === true, loadHist);
  check('仍停留在编辑模式', loadHist.paneStillThere === true, loadHist.paneStillThere);
  check('历史面板已关闭', loadHist.panelGone === true, loadHist.panelGone);
  check('载入历史有提示', (loadHist.toasts ?? []).some((t) => (t ?? '').includes('历史')), loadHist.toasts);

  console.log('\n--- 六、另存为 UTF-8 后编码状态跟着刷新 ---');
  // 上一段故意留下 dirty=true（那是「载入历史不会白载入」的证据）。
  // 这里必须先把脏状态清掉：否则 open() 会走 P0-5 的 confirmLeave 三选一，
  // 弹窗等人点，CDP 的 Runtime.evaluate 会一直挂到超时。
  const resetDirty = await cdp.evaluate(`(async () => {
    const head = [...document.querySelectorAll('.edit-head .mini-btn')].find(
      (b) => (b.textContent ?? '').trim().startsWith('还原'),
    );
    if (head && !head.disabled) head.click();
    await new Promise((r) => setTimeout(r, 400));
    const doc = await import('/src/stores/doc.ts');
    doc.useDocStore.getState().setEditMode(false);
    await new Promise((r) => setTimeout(r, 300));
    return {
      dirty: !!document.querySelector('.edit-dirty'),
      modal: !!document.querySelector('.modal'),
      editMode: doc.useDocStore.getState().editMode,
    };
  })()`);
  check('开跑前已清掉未保存状态（不会卡在拦截弹窗）', resetDirty.dirty === false && resetDirty.modal === false, resetDirty);
  const sjisEdit = await cdp.evaluate(OPEN_AND_EDIT(DOC_SJIS));
  check('Shift_JIS 文件被正确识别', String(sjisEdit.encoding).toLowerCase() === 'shift_jis', sjisEdit.encoding);
  check('.edit-meta 显示 SHIFT_JIS', /SHIFT_JIS/.test((sjisEdit.meta ?? '').toUpperCase()), sjisEdit.meta);
  // 键入 Shift_JIS 表示不了的字符 → 保存必须是 encodingLossy
  const lossy = await cdp.evaluate(`(async () => {
    const content = document.querySelector('.edit-pane .cm-content');
    if (!content) return { error: '没有编辑器' };
    content.focus();
    document.execCommand('selectAll');
    document.execCommand('insertText', false, '# 日本語のテスト\\n\\n絵文字を追加：\\u{1F600}\\n');
    await new Promise((r) => setTimeout(r, 500));
    const btns = [...document.querySelectorAll('.edit-head .mini-btn')];
    const hit = btns.find((b) => (b.textContent ?? '').trim().startsWith('保存'));
    if (!hit) return { error: '没有保存按钮' };
    hit.click();
    for (let i = 0; i < 80 && !document.querySelector('.modal h3'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const modal = document.querySelector('.modal');
    return {
      modal: !!modal,
      title: modal?.querySelector('h3')?.textContent ?? null,
      body: modal?.querySelector('.m-body')?.textContent ?? null,
      foot: [...(modal?.querySelectorAll('.m-foot .mini-btn') ?? [])].map((b) => (b.textContent ?? '').trim()),
    };
  })()`);
  check('表示不了的字符触发编码确认', lossy.modal === true, lossy);
  check('对话框标题是「编码无法表示某些字符」', lossy.title === '编码无法表示某些字符', lossy.title);
  check('提供「另存为 UTF-8」选项', (lossy.foot ?? []).includes('另存为 UTF-8'), lossy.foot);

  const savedUtf8 = await cdp.evaluate(`(async () => {
    const btn = [...document.querySelectorAll('.modal .m-foot .mini-btn')].find(
      (b) => (b.textContent ?? '').trim() === '另存为 UTF-8',
    );
    if (!btn) return { error: '没有另存为 UTF-8 按钮' };
    btn.click();
    for (let i = 0; i < 100 && document.querySelector('.modal'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 800));
    const doc = await import('/src/stores/doc.ts');
    return {
      modalGone: !document.querySelector('.modal'),
      meta: document.querySelector('.edit-meta')?.textContent ?? null,
      docEncoding: doc.useDocStore.getState().doc?.encoding ?? null,
      dirty: !!document.querySelector('.edit-dirty'),
      clean: !!document.querySelector('.edit-clean'),
      editorText: document.querySelector('.edit-pane .cm-content')?.innerText ?? null,
    };
  })()`);
  check('编码确认后对话框关闭', savedUtf8.modalGone === true, savedUtf8);
  check('保存成功（变成已保存）', savedUtf8.dirty === false && savedUtf8.clean === true, savedUtf8);
  check(
    'store 里的编码换成 utf-8',
    String(savedUtf8.docEncoding).toLowerCase() === 'utf-8',
    savedUtf8.docEncoding,
  );
  check('.edit-meta 跟着显示 UTF-8（不是旧编码）', /UTF-8/.test(savedUtf8.meta ?? ''), savedUtf8.meta);
  check('.edit-meta 不再显示 SHIFT_JIS', !/SHIFT_JIS/i.test(savedUtf8.meta ?? ''), savedUtf8.meta);
  // 磁盘上真的变 UTF-8 了
  const sjisBytes = fs.readFileSync(DOC_SJIS);
  const isUtf8Now = (() => {
    try {
      const s = sjisBytes.toString('utf8');
      return s.includes('日本語のテスト') && s.includes('\u{1F600}');
    } catch {
      return false;
    }
  })();
  check('磁盘文件真的写成 UTF-8 且保住了 emoji', isUtf8Now === true, sjisBytes.length);

  console.log('\n--- 七、收尾与零异常 ---');
  const tidy = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const doc = await import('/src/stores/doc.ts');
    const t = await import('/src/components/toast.ts');
    doc.useDocStore.getState().setEditMode(false);
    doc.useDocStore.getState().close();
    t.useToastStore.getState().clear();
    const roots = await be.rootList();
    for (const r of roots.filter((x) => x.path.replace(/\\\\/g, '/').includes('/_p15'))) {
      await be.rootRemove(r.id);
    }
    const left = await be.rootList();
    return { roots: left.length, leftovers: left.filter((x) => x.path.includes('_p15')).length };
  })()`);
  check('临时根已移除', tidy.leftovers === 0, tidy);
  check('收尾后仍有用户自己的工作区根', tidy.roots > 0, tidy.roots);
  check('全程零 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 5));

  cleanupFixtures();

  console.log(`\n===== P1-5：${passed}/${passed + failed} 通过 =====`);
  if (failures.length > 0) {
    console.log('失败项：');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error('\n运行出错：', e);
    process.exitCode = 1;
  })
  .finally(async () => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
