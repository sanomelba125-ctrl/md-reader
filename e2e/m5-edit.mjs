/**
 * M5 验收（F27–F29 + F09）：编辑模式 / 保存 / 冲突 / 历史 / 大纲。
 *
 * 会真实修改文件 —— 所以夹具建在沙盒里（`D:/sample/_e2e/m5-edit`），
 * 绝不碰用户真实笔记目录。跑完整棵目录删掉，不需要"测完恢复"那套。
 */

import { readFileSync } from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep, writeFixture } from './_sandbox.mjs';

// 正斜杠 + 大写盘符：与 `path_guard.rs::display_path` 的输出格式一致，
// 这样和 root_list/doc 的返回值比较才相等（用反斜杠会假失败）。
const DIR = freshDir('m5-edit');
const TEST_FILE = inDir(DIR, '_测试_M5编辑.md');
const ORIG = '# M5 测试文件\n\n第一行内容\n\n第二行内容\n\n- [ ] 待办\n';

const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 340) : ''));
};

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
if (!page) { console.log('NO_PAGE'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
let id = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error)));
    else resolve(m.result);
    return;
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails ?? {};
    errors.push(d.exception?.description ?? d.text ?? '');
  }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const myId = ++id;
  pending.set(myId, { resolve, reject });
  ws.send(JSON.stringify({ id: myId, method, params }));
  setTimeout(() => { if (pending.has(myId)) { pending.delete(myId); reject(new Error('timeout ' + method)); } }, 60000);
});
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 准备测试文件（目录由 freshDir 建好）
writeFixture(TEST_FILE, ORIG);

await send('Runtime.enable');
// 沙盒目录必须是工作区根：后面要在文件树里点开它，编辑保存也要过 ScopeGuard
const rootInfo = await evalJs(addRootExpr(DIR));
rec('沙盒夹具目录已成为工作区根', rootInfo?.ok === true, JSON.stringify(rootInfo));
await send('Page.reload', { ignoreCache: true });
await sleep(6000);

/* ===== 在文件树里找到测试文件并打开 ===== */
const open = await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) { tab.click(); await new Promise(r => setTimeout(r, 300)); }
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn && document.querySelectorAll('.tree-group.closed').length) { btn.click(); await new Promise(r => setTimeout(r, 500)); }
  // 等文件列表刷新带上新文件
  const t0 = Date.now();
  let el = null;
  while (Date.now() - t0 < 8000) {
    el = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('_测试_M5编辑'));
    if (el) break;
    await new Promise(r => setTimeout(r, 400));
  }
  if (!el) return { ok:false, names: Array.from(document.querySelectorAll('.tree-item')).slice(-5).map(x=>x.textContent) };
  el.click();
  const t1 = Date.now();
  while (Date.now() - t1 < 15000) {
    if (document.querySelector('.doc h1')) break;
    await new Promise(r => setTimeout(r, 150));
  }
  await new Promise(r => setTimeout(r, 800));
  return { ok: true, crumb: (document.querySelector('.topbar__crumbs')||{}).textContent ?? '' };
})()`);
rec('打开 M5 测试文件', open.ok, JSON.stringify(open).slice(0, 200));

// 记录测试文件的绝对路径，供后续 invoke 使用。
// 直接用常量（正斜杠），不再靠 roots[0].path 反斜杠拼接：
// 拼接出来的 `D:\...\_测试_M5编辑.md` 与后端返回的 `D:/...` 永不相等。
await evalJs(`window.__m5Path = ${JSON.stringify(TEST_FILE)}`);

/* ===== F09 大纲面板 =====
 * P1-3 之后大纲是 Ctrl+Shift+O（Ctrl+O 让给「打开文件」了），这里跟着改。 */
const outlineTest = await evalJs(`(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'o', ctrlKey:true, shiftKey:true, bubbles:true, cancelable:true }));
  await new Promise(r => setTimeout(r, 800));
  const items = document.querySelectorAll('.ol-item');
  return {
    open: document.querySelector('.shell__right')?.classList.contains('open'),
    items: items.length,
    first: items[0]?.textContent ?? '',
    hasActive: document.querySelectorAll('.ol-item.on').length,
  };
})()`);
rec('F09 Ctrl+Shift+O 打开大纲面板', outlineTest.open && outlineTest.items > 0, JSON.stringify(outlineTest));
rec('F09 大纲有当前项高亮', outlineTest.hasActive >= 1, `active=${outlineTest.hasActive}`);

/* ===== F26 解锁 + F27 进入编辑模式 ===== */
const enterEdit = await evalJs(`(async () => {
  const btn = document.querySelector('.lock-btn');
  if (btn.className.includes('locked')) { btn.click(); await new Promise(r => setTimeout(r, 400)); }
  // 关掉大纲，腾出空间
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'o', ctrlKey:true, shiftKey:true, bubbles:true, cancelable:true }));
  await new Promise(r => setTimeout(r, 400));
  // 点编辑按钮
  const editBtn = Array.from(document.querySelectorAll('.topbar__actions .icon-btn')).find(b => b.textContent.includes('✏️'));
  if (!editBtn) return { ok:false, why:'no edit btn' };
  editBtn.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (document.querySelector('.cm-editor')) break;
    await new Promise(r => setTimeout(r, 200));
  }
  await new Promise(r => setTimeout(r, 1500));
  const cm = document.querySelector('.cm-editor');
  return {
    ok: !!cm,
    hasEditor: !!document.querySelector('.md-editor'),
    hasLineNumbers: !!document.querySelector('.cm-lineNumbers'),
    previewDoc: !!document.querySelector('.edit-preview-scroll .doc'),
    dirtyLabel: (document.querySelector('.edit-clean')||{}).textContent ?? '',
    editorText: cm ? (cm.querySelector('.cm-content')?.textContent ?? '').slice(0, 40) : '',
  };
})()`);
rec('F27 进入编辑模式（CodeMirror 加载）', enterEdit.ok && enterEdit.hasEditor, JSON.stringify(enterEdit));
rec('F27 行号已渲染', enterEdit.hasLineNumbers, '');
rec('F27 分屏预览存在', enterEdit.previewDoc, '');
rec('F27 编辑器载入原文', enterEdit.editorText.includes('M5 测试文件'), enterEdit.editorText);

/* ===== F27 修改内容 → 脏标记 + 实时预览 ===== */
const modify = await evalJs(`(async () => {
  const content = document.querySelector('.cm-content');
  if (!content) return { ok:false };
  // 用 CodeMirror 的命令式接口改内容（模拟真实输入）
  content.focus();
  // 全选 + 输入新内容
  document.execCommand('selectAll');
  await new Promise(r => setTimeout(r, 100));
  document.execCommand('insertText', false, '# M5 测试文件\\n\\n修改后的第一行\\n\\n- [ ] 待办\\n');
  await new Promise(r => setTimeout(r, 1200));
  return {
    ok: true,
    dirty: (document.querySelector('.edit-dirty')||{}).textContent ?? '',
    editorText: (document.querySelector('.cm-content')?.textContent ?? '').slice(0, 40),
  };
})()`);
rec('F27 修改后显示未保存标记', String(modify.dirty).includes('未保存'), JSON.stringify(modify));

/* ===== F27 实时预览生效（防抖 500ms）===== */
const previewTest = await evalJs(`(async () => {
  await new Promise(r => setTimeout(r, 1200));
  const doc = document.querySelector('.edit-preview-scroll .doc');
  return {
    text: doc ? doc.textContent.slice(0, 60) : '',
    hasNew: doc ? doc.textContent.includes('修改后的第一行') : false,
  };
})()`);
rec('F27 实时预览已更新', previewTest.hasNew, JSON.stringify(previewTest));

/* ===== F28 Ctrl+S 保存 ===== */
const saved = await evalJs(`(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key:'s', ctrlKey:true, bubbles:true }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'s', ctrlKey:true, bubbles:true }));
  await new Promise(r => setTimeout(r, 3000));
  return {
    dirtyLabel: (document.querySelector('.edit-dirty')||{}).textContent ?? '',
    cleanLabel: (document.querySelector('.edit-clean')||{}).textContent ?? '',
    toast: Array.from(document.querySelectorAll('.toast')).map(x=>x.textContent).slice(-1)[0] ?? '',
  };
})()`);
rec('F28 Ctrl+S 保存成功', String(saved.cleanLabel).includes('已保存'), JSON.stringify(saved));

// 校验磁盘
const disk = readFileSync(TEST_FILE, 'utf8');
rec('F28 磁盘内容已更新', disk.includes('修改后的第一行'), JSON.stringify(disk.slice(0, 60)));
rec('F28 编码/换行保持（LF）', !disk.includes('\r'), `crlf=${(disk.match(/\r\n/g) ?? []).length}`);

/* ===== F28 冲突检测 ===== */
const conflictTest = await evalJs(`(async () => {
  // 故意把 baseMtime 改错，模拟"文件被别人改了"
  const docPath = window.__m5Path || '';
  if (!docPath) return { ok:false, why:'no path' };
  try {
    await window.__TAURI_INTERNALS__.invoke('doc_save', {
      args: { path: docPath, content: '冲突测试内容\\n', baseMtime: 1, baseHash: 'wronghash', force: false, allowUtf8Fallback: false }
    });
    return { ok: false, why: 'should have conflicted' };
  } catch (e) {
    // 后端把冲突 JSON 塞在 error message 里（AppError::Other(serde_json)），
    // 序列化到前端时是 {code, message} 对象
    const msg = typeof e === 'object' && e !== null
      ? String((e).message ?? JSON.stringify(e))
      : String(e);
    return {
      ok: true,
      conflicted: msg.includes('conflict') || msg.includes('改过') || msg.includes('conflict":true'),
      msg: msg.slice(0, 200),
    };
  }
})()`);
rec('F28 冲突检测生效', conflictTest.ok && conflictTest.conflicted, JSON.stringify(conflictTest));

/* ===== F28 强制覆盖可用 ===== */
const forceTest = await evalJs(`(async () => {
  const docPath = window.__m5Path || '';
  if (!docPath) return { ok:false, why:'no path' };
  try {
    const r = await window.__TAURI_INTERNALS__.invoke('doc_save', {
      args: { path: docPath, content: '# M5 测试文件\\n\\n强制覆盖后的内容\\n', baseMtime: 1, baseHash: 'wrong', force: true, allowUtf8Fallback: false }
    });
    return { ok: r.ok, mtime: r.mtime, backup: r.backup.slice(0, 40) };
  } catch (e) { return { ok: false, msg: String(e).slice(0,120) }; }
})()`);
rec('F28 强制覆盖可用', forceTest.ok, JSON.stringify(forceTest));

/* ===== F29 历史版本 ===== */
const historyTest = await evalJs(`(async () => {
  const docPath = window.__m5Path || '';
  if (!docPath) return { count: 0, readOk: false, head: 'no path' };
  const list = await window.__TAURI_INTERNALS__.invoke('history_list', { path: docPath });
  let readOk = false;
  let head = '';
  if (list.length > 0) {
    head = await window.__TAURI_INTERNALS__.invoke('history_read', { file: list[0].file });
    readOk = typeof head === 'string' && head.length > 0;
  }
  return { count: list.length, readOk, head: String(head).slice(0, 40) };
})()`);
rec('F29 历史版本可列出', historyTest.count > 0, JSON.stringify(historyTest));
rec('F29 历史版本可读取', historyTest.readOk, historyTest.head);

/* ===== 退出编辑模式 ===== */
const exitEdit = await evalJs(`(async () => {
  const btn = Array.from(document.querySelectorAll('.edit-head .mini-btn')).find(b => b.textContent.includes('退出'));
  if (btn) btn.click();
  await new Promise(r => setTimeout(r, 1500));
  return { hasEditor: !!document.querySelector('.md-editor'), hasReader: !!document.querySelector('#doc-scroll') };
})()`);
rec('F27 退出编辑模式', !exitEdit.hasEditor && exitEdit.hasReader, JSON.stringify(exitEdit));

const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('运行期无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 3)));

// ---------- 收尾：摘根 → 删沙盒 ----------
// 不再"测完恢复原文再删文件"：整个沙盒目录一起删，
// 用户真实笔记目录全程只读。
try {
  await evalJs(removeRootExpr(DIR));
} catch {
  /* 页面已经崩了也要继续收尾 */
}
sweep(DIR);

const failed = results.filter((r) => !r.ok);
console.log('\n===== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
ws.close();
if (failed.length) { failed.forEach((f) => console.log('  FAILED: ' + f.n + ' :: ' + f.d)); process.exit(1); }
process.exit(0);
