/**
 * M7 验收：收尾功能。
 *
 * 覆盖 F05 图片灯箱、F30 导出、F31 快捷键帮助、F32 拖放、
 *      N01 多标签、N03 命令面板、N06 设置页。
 *
 * 注意：一律通过 store / 组件里的按钮操作，**不要**用 element.remove()
 * 删 React 管理的节点（会让 React 之后 removeChild 失败）。
 */

const ROOT = 'D:\\sample\\notes';

const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 280) : ''));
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
    errors.push((d.exception?.description ?? d.text ?? '').slice(0, 130));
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
const key = (k, opts = {}) => evalJs(`(async () => {
  const o = ${JSON.stringify(opts)};
  window.dispatchEvent(new KeyboardEvent('keydown', { key: o.key, ctrlKey: !!o.ctrlKey, shiftKey: !!o.shiftKey, altKey: !!o.altKey, bubbles: true }));
  await new Promise(r => setTimeout(r, o.wait ?? 500));
  return true;
})()`.replace('"__KEY__"', JSON.stringify(k))).catch(() => null);

await send('Runtime.enable');
await send('Page.reload', { ignoreCache: true });
await sleep(7000);

/* ============ 0. 准备：打开一个文件 ============ */
const setup = await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) { tab.click(); await new Promise(r => setTimeout(r, 400)); }
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn && document.querySelectorAll('.tree-group.closed').length) { btn.click(); await new Promise(r => setTimeout(r, 600)); }
  const t0 = Date.now();
  let el = null;
  while (Date.now() - t0 < 12000) {
    el = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('Week1'));
    if (el) break;
    await new Promise(r => setTimeout(r, 300));
  }
  if (el) { el.click(); }
  const t1 = Date.now();
  while (Date.now() - t1 < 15000) {
    if (document.querySelector('.doc h1, .doc h2')) break;
    await new Promise(r => setTimeout(r, 200));
  }
  await new Promise(r => setTimeout(r, 1200));
  return {
    ok: !!document.querySelector('.doc'),
    tabs: document.querySelectorAll('.tab').length,
    crumb: (document.querySelector('.topbar__crumbs')||{}).textContent ?? '',
  };
})()`);
rec('准备：打开一个文件', setup.ok, JSON.stringify(setup));

/* ============ 1. N01 多标签 ============ */
const tabsInitial = await evalJs(`document.querySelectorAll('.tab').length`);
rec('N01 打开文件后有标签', tabsInitial >= 1, `tabs=${tabsInitial}`);

// 打开第二个文件 → 应有 2 个标签
const two = await evalJs(`(async () => {
  const items = Array.from(document.querySelectorAll('.tree-item'));
  if (items.length < 2) return { ok:false, reason:'too few items', n: items.length };
  const activeName = document.querySelector('.tab.on .tab-name')?.textContent ?? '';
  const second = items.find(x => (x.textContent || '').trim() !== activeName && x.textContent.includes('.md')) || items[1];
  second.click();
  await new Promise(r => setTimeout(r, 3500));
  return {
    ok: true,
    tabs: document.querySelectorAll('.tab').length,
    names: Array.from(document.querySelectorAll('.tab-name')).map(x => x.textContent),
  };
})()`);
rec('N01 打开第二个文件后有两个标签', two.ok && two.tabs >= 2, JSON.stringify(two));

// 点第一个标签切回去
const switchBack = await evalJs(`(async () => {
  const tabs = Array.from(document.querySelectorAll('.tab'));
  if (tabs.length < 2) return { ok:false };
  const first = tabs[0];
  const firstName = first.querySelector('.tab-name')?.textContent ?? '';
  first.click();
  await new Promise(r => setTimeout(r, 2500));
  return {
    ok: true,
    activeName: document.querySelector('.tab.on .tab-name')?.textContent ?? '',
    same: (document.querySelector('.tab.on .tab-name')?.textContent ?? '') === firstName,
  };
})()`);
rec('N01 点击标签能切换', switchBack.ok && switchBack.same, JSON.stringify(switchBack));

// Ctrl+W 关闭一个标签
await evalJs(`(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true }));
  await new Promise(r => setTimeout(r, 2000));
  return true;
})()`);
const afterClose = await evalJs(`document.querySelectorAll('.tab').length`);
rec('N01 Ctrl+W 关闭标签（且阅读区不清空）', afterClose === two.tabs - 1 && (await evalJs('!!document.querySelector(".doc")')), `tabs: ${two.tabs} → ${afterClose}`);

/* ============ 2. N03 命令面板 ============ */
const cmdOpen = await evalJs(`(async () => {
  const before = document.querySelectorAll('.cmd-box').length;
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true, bubbles: true }));
  await new Promise(r => setTimeout(r, 800));
  const box = document.querySelector('.cmd-box');
  return {
    opened: !!box && before === 0,
    items: document.querySelectorAll('.cmd-item').length,
    groups: document.querySelectorAll('.cmd-group').length,
    focused: document.activeElement?.className === 'cmd-input',
  };
})()`);
rec('N03 Ctrl+Shift+P 打开命令面板', cmdOpen.opened, JSON.stringify(cmdOpen));
rec('N03 命令有分组和条目', cmdOpen.items >= 25 && cmdOpen.groups >= 5, `items=${cmdOpen.items} groups=${cmdOpen.groups}`);
rec('N03 输入框自动聚焦', cmdOpen.focused === true, `focused=${cmdOpen.focused}`);

// 搜索命令
const cmdFilter = await evalJs(`(async () => {
  const input = document.querySelector('.cmd-input');
  if (!input) return { ok:false };
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, '主题');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise(r => setTimeout(r, 400));
  return {
    ok: true,
    items: Array.from(document.querySelectorAll('.cmd-title')).map(x => x.textContent),
  };
})()`);
rec('N03 命令可搜索', cmdFilter.ok && cmdFilter.items.some((t) => t.includes('主题')), JSON.stringify(cmdFilter).slice(0, 200));

// Esc 关闭
const cmdClose = await evalJs(`(async () => {
  const input = document.querySelector('.cmd-input');
  input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  return { closed: !document.querySelector('.cmd-box') };
})()`);
rec('N03 Esc 关闭命令面板', cmdClose.closed, JSON.stringify(cmdClose));

/* ============ 3. F31 快捷键帮助 ============ */
const help = await evalJs(`(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }));
  await new Promise(r => setTimeout(r, 700));
  const modal = document.querySelector('.shortcuts-modal');
  return {
    opened: !!modal,
    groups: document.querySelectorAll('.sc-group').length,
    rows: document.querySelectorAll('.sc-row').length,
  };
})()`);
rec('F31 ? 打开快捷键帮助', help.opened, JSON.stringify(help));
rec('F31 帮助内容完整', help.groups >= 4 && help.rows >= 20, `groups=${help.groups} rows=${help.rows}`);

await evalJs(`(async () => {
  const btn = Array.from(document.querySelectorAll('.shortcuts-modal .mini-btn')).find(b => b.textContent.includes('知道'));
  btn?.click();
  await new Promise(r => setTimeout(r, 400));
  return true;
})()`);
const helpClosed = await evalJs(`!document.querySelector('.shortcuts-modal')`);
rec('F31 帮助可关闭', helpClosed === true, String(helpClosed));

/* ============ 4. N06 设置页 ============ */
const settings = await evalJs(`(async () => {
  const btn = Array.from(document.querySelectorAll('.icon-btn')).find(b => b.title === '设置');
  if (!btn) return { ok:false };
  btn.click();
  await new Promise(r => setTimeout(r, 700));
  const modal = document.querySelector('.settings-modal');
  return {
    ok: !!modal,
    rows: document.querySelectorAll('.set-row').length,
    switches: document.querySelectorAll('.switch').length,
    sliders: document.querySelectorAll('.set-control input[type=range]').length,
  };
})()`);
rec('N06 打开设置页', settings.ok, JSON.stringify(settings));
rec('N06 设置项齐全', settings.rows >= 5 && settings.sliders >= 3 && settings.switches >= 2, `rows=${settings.rows} sliders=${settings.sliders} switches=${settings.switches}`);

// 调字号 → 应生效
const fontChange = await evalJs(`(async () => {
  const before = getComputedStyle(document.documentElement).getPropertyValue('--fs').trim();
  const slider = Array.from(document.querySelectorAll('.set-control input[type=range]'))[0];
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(slider, '20');
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  slider.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 700));
  const after = getComputedStyle(document.documentElement).getPropertyValue('--fs').trim();
  return { before, after, changed: before !== after };
})()`);
rec('N06 设置即时生效（字号）', fontChange.changed, JSON.stringify(fontChange));

// 恢复字号
await evalJs(`(async () => {
  const slider = Array.from(document.querySelectorAll('.set-control input[type=range]'))[0];
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(slider, '15');
  slider.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise(r => setTimeout(r, 400));
  const btn = Array.from(document.querySelectorAll('.settings-modal .mini-btn')).find(b => b.textContent.includes('完成'));
  btn?.click();
  await new Promise(r => setTimeout(r, 400));
  return true;
})()`);
rec('N06 设置页可关闭', await evalJs(`!document.querySelector('.settings-modal')`) === true, '');

/* ============ 5. F30 导出 ============ */
const exportDlg = await evalJs(`(async () => {
  const btn = Array.from(document.querySelectorAll('.icon-btn')).find(b => b.title === '导出');
  if (!btn) return { ok:false };
  btn.click();
  await new Promise(r => setTimeout(r, 700));
  return {
    ok: !!document.querySelector('.export-modal'),
    opts: document.querySelectorAll('.exp-opt').length,
    desc: !!document.querySelector('.exp-desc'),
  };
})()`);
rec('F30 打开导出对话框', exportDlg.ok, JSON.stringify(exportDlg));
rec('F30 四种导出选项', exportDlg.opts === 4, `opts=${exportDlg.opts}`);

// 实际导出 markdown（不改源文件）
const exportMd = await evalJs(`(async () => {
  const opt = Array.from(document.querySelectorAll('.exp-opt')).find(b => b.textContent.includes('Markdown'));
  if (!opt) return { ok:false };
  opt.click();
  await new Promise(r => setTimeout(r, 300));
  // 拦截 a.click 以避免真的弹下载框
  const downloads = [];
  const origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { downloads.push({ name: this.download, href: this.href.slice(0, 40) }); };
  const go = Array.from(document.querySelectorAll('.export-modal .mini-btn')).find(b => b.textContent.trim() === '导出');
  go?.click();
  await new Promise(r => setTimeout(r, 1500));
  HTMLAnchorElement.prototype.click = origClick;
  return { ok: true, downloads, closed: !document.querySelector('.export-modal') };
})()`);
rec('F30 导出 Markdown 真的触发了下载', exportMd.ok && exportMd.downloads.length === 1, JSON.stringify(exportMd));

/* ============ 6. F05 图片灯箱 ============ */
// 确保有文档在阅读区（前面的 Ctrl+W 可能已关闭全部标签）
await evalJs(`(async () => {
  if (document.querySelector('.doc')) return true;
  const el = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('.md'));
  el?.click();
  await new Promise(r => setTimeout(r, 3500));
  return true;
})()`);
// 造一篇带图片的 md，用 data URI 保证一定能显示
const withImg = await evalJs(`(async () => {
  const p = await window.__TAURI_INTERNALS__.invoke('root_list').then(r => r[0].path);
  window.__m7Root = p;
  return p;
})()`);

const lbTest = await evalJs(`(async () => {
  // 往当前文档注入图片（不写盘，只测交互）
  const doc = document.querySelector('.doc');
  if (!doc) return { ok:false, reason:'no .doc' };
  const svg = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="#4a9eff"/><text x="8" y="36" fill="#fff" font-size="14">test</text></svg>');
  const img = document.createElement('img');
  img.src = svg;
  img.className = 'lb-test-img';
  doc.appendChild(img);
  await new Promise(r => setTimeout(r, 300));
  img.click();
  await new Promise(r => setTimeout(r, 800));
  const overlay = document.querySelector('.lb-overlay');
  return {
    ok: !!overlay,
    hasImg: !!document.querySelector('.lb-img'),
    count: document.querySelector('.lb-count')?.textContent ?? '',
    scale: document.querySelector('.lb-scale')?.textContent ?? '',
  };
})()`);
rec('F05 点击图片打开灯箱', lbTest.ok && lbTest.hasImg, JSON.stringify(lbTest));

const lbZoom = await evalJs(`(async () => {
  const before = document.querySelector('.lb-scale')?.textContent ?? '';
  window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));
  await new Promise(r => setTimeout(r, 400));
  const after = document.querySelector('.lb-scale')?.textContent ?? '';
  return { before, after, changed: before !== after };
})()`);
rec('F05 灯箱可缩放', lbZoom.changed, JSON.stringify(lbZoom));

const lbClose = await evalJs(`(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  document.querySelectorAll('.lb-test-img').forEach(n => n.remove());
  return { closed: !document.querySelector('.lb-overlay') };
})()`);
rec('F05 Esc 关闭灯箱', lbClose.closed, JSON.stringify(lbClose));

/* ============ 7. F32 拖放 ============ */
// 原生拖放事件由 Tauri 派发，这里验证事件通道已接上 + 提示层会显示
const dragTest = await evalJs(`(async () => {
  // 模拟 HTML5 dragenter（兜底提示层）
  const dt = new DataTransfer();
  dt.items.add(new File(['x'], 'test.md', { type: 'text/markdown' }));
  window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  const shown = !!document.querySelector('.drop-hint');
  window.dispatchEvent(new DragEvent('dragleave', { dataTransfer: dt, bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  const hidden = !document.querySelector('.drop-hint');
  return { shown, hidden };
})()`);
rec('F32 拖入文件显示提示层', dragTest.shown, JSON.stringify(dragTest));
rec('F32 拖出后提示层消失', dragTest.hidden, JSON.stringify(dragTest));

// 验证原生通道注册。
//
// 审计书 `md_reader_audit_and_fix_plan.md:51` 点名这里原来是
// `return { wired: true };` —— 一个永远为真的硬编码，等于没测。
//
// 为什么不能在这里造真的原生拖放：Tauri 的 `onDragDropEvent` 由原生窗口
// 派发，WebView 里的 JS 无法伪造（`DragEvent` 只能走 HTML5 兜底那条路，
// 拿不到真实路径）。所以这里改为验证**通道契约**这个可断言的部分：
//   1. `backend.onDragDrop` 存在且返回一个函数（可取消订阅）；
//   2. 取消订阅不会抛；
//   3. 真正「拖一个文件进来会打开它」的端到端路径由 Playwright 的
//      `09-dragdrop.spec.ts` 用 mock 的 `__emitDrag` 覆盖（那里能造事件）。
// 真机原生拖放本身列进 `docs/MANUAL_QA.md`。
const dragChannel = await evalJs(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  if (typeof backend.onDragDrop !== 'function') return { has: false };
  const off = backend.onDragDrop(() => {});
  const returnsFn = typeof off === 'function';
  let threw = false;
  try { off(); } catch { threw = true; }
  return { has: true, returnsFn, threw };
})()`);
rec('F32 原生拖放通道已注册', dragChannel?.has === true, JSON.stringify(dragChannel));
rec('F32 拖放订阅可取消（不抛）', dragChannel?.returnsFn === true && dragChannel?.threw === false, JSON.stringify(dragChannel));

/* ============ 8. 专注模式 ============ */
const zen = await evalJs(`(async () => {
  const before = document.querySelector('.shell')?.className ?? '';
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
  await new Promise(r => setTimeout(r, 700));
  const after = document.querySelector('.shell')?.className ?? '';
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
  await new Promise(r => setTimeout(r, 600));
  const back = document.querySelector('.shell')?.className ?? '';
  return { before, after, back, toggled: before !== after, restored: before === back };
})()`);
rec('N11 专注模式可切换（Ctrl+Shift+Z）', zen.toggled, JSON.stringify(zen));

/* ============ 9. 无 JS 异常 ============ */
const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('运行期无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 2)));

const failed = results.filter((r) => !r.ok);
console.log('\n===== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
ws.close();
if (failed.length) { failed.forEach((f) => console.log('  FAILED: ' + f.n + ' :: ' + f.d)); process.exit(1); }
process.exit(0);
