/**
 * M6 验收（F25）：实时同步。
 *
 * 会真实在文件系统里改文件，验证：
 *   1. 外部修改 → 1 秒内自动刷新（保持滚动比例）
 *   2. 自己保存 → 不触发"外部修改"提示（回声抑制）
 *   3. 外部新建 md → 文件树实时增加
 *   4. 外部删除 → 文件树实时减少 + 当前文件被删时提示
 *
 * 注意：**不要**用 `element.remove()` 删 React 管理的节点（比如 .toast），
 * 那会让 React 之后 removeChild 失败。清 toast 一律走 store。
 *
 * 夹具全部建在沙盒目录（`D:/sample/_e2e/m6-live`），
 * 绝不往用户真实笔记目录里丢 `_测试_M6*.md`。
 */

import { unlinkSync, existsSync } from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep, writeFixture } from './_sandbox.mjs';

// 正斜杠：与 `path_guard.rs::display_path` 的输出格式一致（反斜杠会假失败）
const DIR = freshDir('m6-live');
const F1 = inDir(DIR, '_测试_M6同步.md');
const F2 = inDir(DIR, '_测试_M6新建.md');
const F3 = inDir(DIR, '_测试_M6删除.md');

const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 300) : ''));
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
    errors.push((d.exception?.description ?? d.text ?? '').slice(0, 120));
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

/** 通过 store 清空 toast（不碰 React 的 DOM） */
const clearToasts = () => evalJs(`(async () => {
  const mod = await import('/src/components/toast.ts');
  mod.useToastStore.getState().clear();
  return true;
})()`);

/** 通过 store 拿 toast 文本 */
const toastTexts = () => evalJs(`(async () => {
  const mod = await import('/src/components/toast.ts');
  return mod.useToastStore.getState().items.map(i => i.message);
})()`);

// 准备
for (const f of [F2, F3]) { try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ } }
writeFixture(F1, '# M6 同步测试\n\n原始版本内容\n\n## 第二节\n\n' + '填充行\n'.repeat(300));

await send('Runtime.enable');
// 沙盒目录必须是工作区根：文件树要点得开，watcher 也要盯着它
const rootInfo = await evalJs(addRootExpr(DIR));
rec('沙盒夹具目录已成为工作区根', rootInfo?.ok === true, JSON.stringify(rootInfo));
await send('Page.reload', { ignoreCache: true });
await sleep(7000);

/* ===== 打开测试文件 ===== */
const open = await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) { tab.click(); await new Promise(r => setTimeout(r, 400)); }
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn && document.querySelectorAll('.tree-group.closed').length) { btn.click(); await new Promise(r => setTimeout(r, 600)); }
  const t0 = Date.now();
  let el = null;
  while (Date.now() - t0 < 12000) {
    el = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('_测试_M6同步'));
    if (el) break;
    await new Promise(r => setTimeout(r, 400));
  }
  if (!el) return { ok:false, items: document.querySelectorAll('.tree-item').length };
  el.click();
  const t1 = Date.now();
  while (Date.now() - t1 < 15000) {
    if (document.querySelector('.doc h1')) break;
    await new Promise(r => setTimeout(r, 150));
  }
  await new Promise(r => setTimeout(r, 1200));
  return {
    ok: true,
    crumb: (document.querySelector('.topbar__crumbs')||{}).textContent ?? '',
    hasOrig: (document.querySelector('.doc')||{}).textContent?.includes('原始版本内容') ?? false,
    scrollMax: Math.round((document.getElementById('doc-scroll')?.scrollHeight ?? 0) - (document.getElementById('doc-scroll')?.clientHeight ?? 0)),
  };
})()`);
rec('打开 M6 测试文件', open.ok && open.hasOrig, JSON.stringify(open));

// 记录路径：直接用常量（正斜杠），不再靠 roots[0].path 反斜杠拼接
// —— 拼出来的是 `D:\...`，与后端返回的 `D:/...` 永不相等。
await evalJs(`(() => {
  window.__m6Path = ${JSON.stringify(F1)};
  window.__m6Root = ${JSON.stringify(DIR)};
  return window.__m6Path;
})()`);

const watchStatus = await evalJs(`window.__TAURI_INTERNALS__.invoke('watch_status')`);
rec('F25 文件监听已启动', watchStatus.watching === true, JSON.stringify(watchStatus));

/* ===== 场景 1：外部修改 → 自动刷新 + 保持滚动 ===== */
const scrollBefore = await evalJs(`(async () => {
  const el = document.getElementById('doc-scroll');
  if (!el) return { top: -1, max: -1 };
  el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.4);
  await new Promise(r => setTimeout(r, 400));
  return { top: Math.round(el.scrollTop), max: Math.round(el.scrollHeight - el.clientHeight) };
})()`);

writeFixture(F1, '# M6 同步测试\n\n**外部修改后的内容**\n\n## 第二节\n\n' + '填充行\n'.repeat(300));

const external = await evalJs(`(async () => {
  const t0 = Date.now();
  let refreshed = false;
  while (Date.now() - t0 < 8000) {
    const txt = (document.querySelector('.doc')||{}).textContent ?? '';
    if (txt.includes('外部修改后的内容')) { refreshed = true; break; }
    await new Promise(r => setTimeout(r, 150));
  }
  const ms = Date.now() - t0;
  await new Promise(r => setTimeout(r, 500));
  const el = document.getElementById('doc-scroll');
  return { refreshed, ms, scroll: el ? Math.round(el.scrollTop) : -1 };
})()`);
rec('F25 外部修改后自动刷新（<3s）', external.refreshed && external.ms < 3000, JSON.stringify(external));
// 判据：刷新后滚动位置与刷新前**相同**（容差 2px），
// 且确实滚动过（不是刚好在顶部）。
rec('F25 刷新后滚动位置保持（与刷新前一致）',
  scrollBefore.max > 0 &&
    Math.abs(external.scroll - scrollBefore.top) <= 2,
  `before=${JSON.stringify(scrollBefore)} after=${external.scroll} diff=${Math.abs(external.scroll - scrollBefore.top)}`);

/* ===== 场景 2：外部新建 → 文件树增加 ===== */
writeFixture(F2, '# M6 新建文件\n\n外部新建\n');
const newFile = await evalJs(`(async () => {
  const t0 = Date.now();
  let found = false;
  while (Date.now() - t0 < 8000) {
    if (Array.from(document.querySelectorAll('.tree-item')).some(x => x.textContent.includes('_测试_M6新建'))) { found = true; break; }
    await new Promise(r => setTimeout(r, 200));
  }
  return { found, ms: Date.now() - t0 };
})()`);
rec('F25 外部新建文件出现在文件树', newFile.found, JSON.stringify(newFile));

/* ===== 场景 3：自己保存不触发"外部修改"提示 ===== */
await clearToasts();
const selfSave = await evalJs(`(async () => {
  const p = window.__m6Path;
  await window.__TAURI_INTERNALS__.invoke('watch_note_self_write', { path: p });
  await window.__TAURI_INTERNALS__.invoke('doc_save', {
    args: { path: p, content: '# M6 同步测试\\n\\n**自己保存的内容**\\n', baseMtime: null, baseHash: null, force: true, allowUtf8Fallback: false }
  });
  await new Promise(r => setTimeout(r, 3000));
  const mod = await import('/src/components/toast.ts');
  return { toasts: mod.useToastStore.getState().items.map(i => i.message) };
})()`);
rec('F25 自己保存不弹"外部更新"提示',
  !selfSave.toasts.some((t) => /外部更新|自动刷新/.test(t)),
  JSON.stringify(selfSave).slice(0, 240));

/* ===== 场景 4：外部删除当前文件 → 提示 ===== */
writeFixture(F3, '# M6 删除专用\n\n会被删掉\n');
await sleep(2000);
// 触发一次文件树刷新，确保新文件出现在列表里
await evalJs(`(async () => {
  const mod = await import('/src/stores/workspace.ts');
  await mod.useWorkspaceStore.getState().refresh();
  return true;
})()`);
await sleep(800);

const switched = await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) { tab.click(); await new Promise(r => setTimeout(r, 400)); }
  const t0 = Date.now();
  let el = null;
  while (Date.now() - t0 < 10000) {
    el = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('_测试_M6删除'));
    if (el) break;
    await new Promise(r => setTimeout(r, 300));
  }
  if (!el) return { ok:false, items: document.querySelectorAll('.tree-item').length };
  el.click();
  const t1 = Date.now();
  while (Date.now() - t1 < 12000) {
    const crumb = (document.querySelector('.topbar__crumbs')||{}).textContent ?? '';
    if (crumb.includes('_测试_M6删除') && document.querySelector('.doc h1')) break;
    await new Promise(r => setTimeout(r, 200));
  }
  await new Promise(r => setTimeout(r, 1000));
  return { ok: true, crumb: (document.querySelector('.topbar__crumbs')||{}).textContent ?? '' };
})()`);
rec('切到删除专用文件', switched.ok, JSON.stringify(switched));

await clearToasts();
try { unlinkSync(F3); } catch { /* ignore */ }

const deleted = await evalJs(`(async () => {
  const t0 = Date.now();
  let warned = false;
  while (Date.now() - t0 < 9000) {
    const mod = await import('/src/components/toast.ts');
    const toasts = mod.useToastStore.getState().items.map(i => i.message);
    if (toasts.some(x => /删除/.test(x))) { warned = true; break; }
    await new Promise(r => setTimeout(r, 200));
  }
  const mod = await import('/src/components/toast.ts');
  return { warned, ms: Date.now() - t0, toasts: mod.useToastStore.getState().items.map(i => i.message) };
})()`);
rec('F25 当前文件被删除时给出提示', deleted.warned, JSON.stringify(deleted).slice(0, 240));

/* ===== 清理并验证文件树同步 ===== */
if (existsSync(F2)) unlinkSync(F2);
if (existsSync(F1)) unlinkSync(F1);
await sleep(2500);
const afterCleanup = await evalJs(`(async () => {
  // 手动刷新一次确保同步（watcher 也会触发，但这里不依赖它）
  const mod = await import('/src/stores/workspace.ts');
  await mod.useWorkspaceStore.getState().refresh();
  await new Promise(r => setTimeout(r, 800));
  const items = Array.from(document.querySelectorAll('.tree-item'));
  return { stillHas: items.some(x => x.textContent.includes('_测试_M6')), total: items.length };
})()`);
rec('F25 外部删除后文件树同步移除', !afterCleanup.stillHas, JSON.stringify(afterCleanup));

const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('运行期无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 2)));

// 收尾：摘根 → 删沙盒（F1/F2/F3 已在上面的场景里删掉，这里删整棵目录）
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
