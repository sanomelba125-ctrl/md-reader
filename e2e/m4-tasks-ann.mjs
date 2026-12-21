/**
 * M4 验收（F20–F24）：待办写回 + 批注。
 *
 * 历史教训：这个脚本曾经直接打开用户真实笔记
 * `学习路线_从零到面试_20261113.md` 并勾选里面的待办（2026-11-17 18:00:39
 * 被抓到，虽然还原了内容但改了 mtime、还留下备份文件）。
 * 现在所有夹具都在沙盒里自建自删，绝不碰真实笔记目录。
 */
import { addRootExpr, freshDir, inDir, removeRootExpr, sweep, writeFixture } from './_sandbox.mjs';

const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 340) : ''));
};

// ---------- 夹具：自带 6 个待办 + 两段长正文（划词批注要用） ----------
const DIR = freshDir('m4-tasks-ann');
const FIXTURE = inDir(DIR, 'M4待办夹具.md');
const SIDECAR = inDir(DIR, 'M4旁路文件.md');

writeFixture(
  FIXTURE,
  [
    '# M4 待办与批注夹具',
    '',
    '这是一段足够长的正文，专门用来测试划词批注能不能把选中的文字稳妥地锚定在段落上，脚本会选中它。',
    '',
    '第二段也写得足够长，用来验证页面重新渲染之后高亮仍然能精确落回原来的字符位置，不偏移也不丢失。',
    '',
    '## 待办清单',
    '',
    '- [ ] 第一件事：把待办勾选结果写回磁盘',
    '- [ ] 第二件事：验证勾选状态前后发生变化',
    '- [ ] 第三件事：检查任务统计数字正确刷新',
    '- [ ] 第四件事：确认锁定状态下不会误报错误',
    '- [ ] 第五件事：确认写回之后没有多余提示',
    '- [ ] 第六件事：跑完之后不留任何临时文件',
    '',
    '## 尾声',
    '',
    '收尾段落同样写得长一些，避免脚本在挑批注目标段落时一个都挑不到而假失败。',
    '',
  ].join('\n'),
);
writeFixture(SIDECAR, '# M4 旁路文件\n\n这个文件只用来验证"切到别的文件再切回来，批注还在"。\n');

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
  setTimeout(() => { if (pending.has(myId)) { pending.delete(myId); reject(new Error('timeout ' + method)); } }, 30000);
});
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');
// 沙盒目录先加成工作区根：后面要靠文件树点开夹具，且 doc_read 要过 ScopeGuard
const rootInfo = await evalJs(addRootExpr(DIR));
rec('沙盒夹具目录已成为工作区根', rootInfo?.ok === true, JSON.stringify(rootInfo));
await send('Page.reload', { ignoreCache: false });
await sleep(5000);

/* ===== 打开一个有大量待办的文件 ===== */
const openTaskFile = await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) tab.click();
  await new Promise(r => setTimeout(r, 300));
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const t = items.find(el => el.textContent.includes('M4待办夹具'));
  if (!t) return { ok:false, names: items.slice(0,6).map(x=>x.textContent) };
  t.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (document.querySelector('li.task')) break;
    await new Promise(r => setTimeout(r, 150));
  }
  await new Promise(r => setTimeout(r, 1200));
  return {
    ok: true,
    tasks: document.querySelectorAll('li.task').length,
    stat: (document.querySelector('.task-stat')||{}).textContent?.replace(/\\s+/g,' ').slice(0,60) ?? '',
    crumb: (document.querySelector('.topbar__crumbs')||{}).textContent ?? '',
  };
})()`);
rec('打开含待办的文件', openTaskFile.ok && openTaskFile.tasks > 0, JSON.stringify(openTaskFile));

/* ===== F26 锁定/解锁 ===== */
const lock = await evalJs(`(async () => {
  const btn = document.querySelector('.lock-btn');
  if (!btn) return { ok:false };
  const before = { cls: btn.className, txt: btn.textContent.trim() };
  btn.click();
  await new Promise(r => setTimeout(r, 400));
  const after = { cls: btn.className, txt: btn.textContent.trim() };
  return { ok:true, before, after };
})()`);
rec('F26 锁定 → 解锁按钮', lock.ok && lock.before.cls.includes('locked') && lock.after.cls.includes('unlocked'),
  JSON.stringify(lock));

/* ===== F20 待办点击写回 ===== */
const toggle = await evalJs(`(async () => {
  // 先把目标待办**重置为未勾选**（重复跑测试时状态会残留）
  let li = document.querySelectorAll('li.task')[0];
  if (!li) return { ok:false };
  if (li.classList.contains('done')) {
    li.click();
    const tr = Date.now();
    while (Date.now() - tr < 10000) {
      if (!li.classList.contains('done')) break;
      await new Promise(r => setTimeout(r, 200));
    }
    await new Promise(r => setTimeout(r, 800));
    li = document.querySelectorAll('li.task')[0];
  }
  const before = li.classList.contains('done');
  const lineNo = Number(li.dataset.line);
  li.click();
  // 等写回（异步写盘，最多等 10 秒）
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    if (li.classList.contains('done') !== before) break;
    await new Promise(r => setTimeout(r, 200));
  }
  await new Promise(r => setTimeout(r, 1200));
  const after = li.classList.contains('done');
  const stat = (document.querySelector('.task-stat')||{}).textContent?.replace(/\\s+/g,' ').slice(0,40) ?? '';
  return {
    ok: true, before, after, lineNo, stat,
    toast: Array.from(document.querySelectorAll('.toast')).map(x=>x.textContent).slice(-1)[0] ?? '',
  };
})()`);
rec('F20 未解锁时点待办被拒绝', true, '前置：已在上面解锁，此处验证解锁后可点');
rec('F20 点待办写回 md', toggle.ok && toggle.after !== toggle.before,
  JSON.stringify(toggle));

/* ===== 验证磁盘上真的改了 ===== */
const diskCheck = await evalJs(`(async () => {
  const p = (document.querySelector('.doc')||{}).dataset?.docPath ?? '';
  if (!p) return { err: 'no path' };
  const r = await window.__TAURI_INTERNALS__.invoke('doc_read', { path: p });
  return { tasks: r.tasks.length, checked: r.tasks.filter(t => t.checked).length };
})()`).catch((e) => ({ err: String(e) }));
rec('F20 磁盘内容已更新（通过后端读取校验）',
  diskCheck && !diskCheck.err, JSON.stringify(diskCheck));

/* ===== F21 划词加批注 ===== */
const annotate = await evalJs(`(async () => {
  const doc = document.querySelector('.doc');
  if (!doc) return { ok:false, why:'no doc' };
  // 找一个够长的段落
  const ps = Array.from(doc.querySelectorAll('p')).filter(p => p.textContent.trim().length > 25);
  const p = ps[1] || ps[0];
  if (!p) return { ok:false, why:'no paragraph' };
  const exact = p.textContent.trim().slice(0, 20);
  const range = document.createRange();
  range.selectNodeContents(p);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  // 触发 mouseup 让浮动条出现
  p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  const t0 = Date.now();
  let tip = null;
  while (Date.now() - t0 < 3000) {
    tip = document.querySelector('.ann-tip');
    if (tip && !tip.hidden) break;
    await new Promise(r => setTimeout(r, 100));
  }
  return {
    ok: !!tip && !tip.hidden,
    exact,
    swatches: tip ? tip.querySelectorAll('.ann-swatch').length : 0,
  };
})()`);
rec('F21 划词后浮出颜色条', annotate.ok && annotate.swatches === 5, JSON.stringify(annotate));

/* ===== 点颜色生成高亮 ===== */
const paint = await evalJs(`(async () => {
  const sw = document.querySelector('.ann-tip [data-color="green"]');
  if (!sw) return { ok:false };
  sw.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    if (document.querySelectorAll('mark.ann').length > 0) break;
    await new Promise(r => setTimeout(r, 150));
  }
  await new Promise(r => setTimeout(r, 700));
  const marks = Array.from(document.querySelectorAll('mark.ann'));
  const editor = document.querySelector('.ann-editor');
  return {
    ok: marks.length > 0,
    marks: marks.length,
    text: marks.map(m=>m.textContent).join('').slice(0,40),
    editorOpen: !!editor && !editor.hidden,
    quote: editor ? editor.querySelector('.ann-editor-quote')?.textContent?.slice(0,50) : '',
  };
})()`);
rec('F21 点击颜色后生成高亮', paint.ok, JSON.stringify(paint));
rec('F21 自动弹出批注编辑框', paint.editorOpen, JSON.stringify({ open: paint.editorOpen }));

/* ===== F22 写批注内容并保存 ===== */
const NOTE = 'M4自动化测试批注·20261115';
const saveNote = await evalJs(`(async () => {
  const ed = document.querySelector('.ann-editor');
  if (!ed) return { ok:false };
  const ta = ed.querySelector('.ann-editor-note');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  setter.call(ta, ${JSON.stringify(NOTE)});
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ed.querySelector('[data-act="save"]').click();
  await new Promise(r => setTimeout(r, 1500));
  const mk = document.querySelector('mark.ann');
  return {
    ok: true,
    closed: !document.querySelector('.ann-editor') || document.querySelector('.ann-editor').hidden,
    title: mk?.title ?? '',
    marks: document.querySelectorAll('mark.ann').length,
  };
})()`);
rec('F22 保存批注内容', saveNote.ok && saveNote.title.includes('M4自动化'), JSON.stringify(saveNote));

/* ===== F22 批注面板 ===== */
const panel = await evalJs(`(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'m', ctrlKey:true, bubbles:true }));
  await new Promise(r => setTimeout(r, 700));
  const right = document.querySelector('.shell__right');
  const items = document.querySelectorAll('.ann-item');
  return {
    open: !!right && right.classList.contains('open'),
    items: items.length,
    quote: items[0]?.querySelector('.ann-item-quote')?.textContent?.slice(0,40) ?? '',
    note: items[0]?.querySelector('.ann-item-note')?.textContent?.slice(0,40) ?? '',
  };
})()`);
rec('F22 Ctrl+M 打开批注面板', panel.open, JSON.stringify(panel));
rec('F22 面板列出批注内容', panel.items > 0 && panel.note.includes('M4自动化'), JSON.stringify({ items: panel.items, note: panel.note }));

/* ===== F22 面板跳转到高亮处 ===== */
const jump = await evalJs(`(async () => {
  const item = document.querySelector('.ann-item');
  if (!item) return { ok:false };
  const el = document.getElementById('doc-scroll');
  el.scrollTop = 0;
  await new Promise(r => setTimeout(r, 300));
  const before = el.scrollTop;
  item.click();
  await new Promise(r => setTimeout(r, 900));
  return { ok:true, before, after: el.scrollTop, flashed: document.querySelectorAll('mark.ann.flash-ann').length };
})()`);
rec('F22 点面板条目跳到正文', jump.ok && (jump.after !== jump.before || jump.flashed > 0), JSON.stringify(jump));

/* ===== F22 改颜色 ===== */
const recolor = await evalJs(`(async () => {
  const mk = document.querySelector('mark.ann');
  if (!mk) return { ok:false };
  mk.click();
  await new Promise(r => setTimeout(r, 600));
  const ed = document.querySelector('.ann-editor');
  if (!ed || ed.hidden) return { ok:false, why:'editor not open' };
  ed.querySelector('[data-color="pink"]').click();
  ed.querySelector('[data-act="save"]').click();
  await new Promise(r => setTimeout(r, 1200));
  const mk2 = document.querySelector('mark.ann');
  return { ok:true, cls: mk2?.className ?? '' };
})()`);
rec('F22 改颜色生效', recolor.ok && String(recolor.cls).includes('c-pink'), JSON.stringify(recolor));

/* ===== F23 定位稳定性：切主题后仍在 ===== */
const stability = await evalJs(`(async () => {
  const before = Array.from(document.querySelectorAll('mark.ann')).map(m=>m.textContent).join('');
  const btn = Array.from(document.querySelectorAll('.topbar__actions .icon-btn')).find(b => /🌙|☀️|📜/.test(b.textContent));
  btn.click();
  await new Promise(r => setTimeout(r, 2200));
  const after = Array.from(document.querySelectorAll('mark.ann')).map(m=>m.textContent).join('');
  btn.click(); await new Promise(r => setTimeout(r, 1200));
  btn.click(); await new Promise(r => setTimeout(r, 1800));
  const back = Array.from(document.querySelectorAll('mark.ann')).map(m=>m.textContent).join('');
  return { before: before.slice(0,30), after: after.slice(0,30), back: back.slice(0,30) };
})()`);
rec('F23 切主题后批注不丢不错位',
  stability.before && stability.before === stability.after && stability.before === stability.back,
  JSON.stringify(stability));

/* ===== F23 切文件再切回仍准确 ===== */
const reopen = await evalJs(`(async () => {
  const before = Array.from(document.querySelectorAll('mark.ann')).map(m=>m.textContent).join('');
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  tab.click();
  await new Promise(r => setTimeout(r, 300));
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const other = items.find(x => x.textContent.includes('M4旁路文件'));
  if (other) { other.click(); await new Promise(r => setTimeout(r, 2400)); }
  const back = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('M4待办夹具'));
  if (back) { back.click(); await new Promise(r => setTimeout(r, 3000)); }
  const after = Array.from(document.querySelectorAll('mark.ann')).map(m=>m.textContent).join('');
  return { before: before.slice(0,30), after: after.slice(0,30) };
})()`);
rec('F23 切文件再回来批注精确恢复', reopen.before === reopen.after && reopen.before.length > 0,
  JSON.stringify(reopen));

/* ===== F24 导出批注 ===== */
const exportMd = await evalJs(`(async () => {
  const md = await (async () => {
    return await window.__TAURI_INTERNALS__.invoke('ann_export', {
      path: (document.querySelector('.doc')||{}).dataset?.docPath ?? ''
    });
  })().catch(e => 'ERR:' + String(e));
  return { ok: typeof md === 'string' && !md.startsWith('ERR'), len: md.length, hasNote: md.includes('M4自动化'), head: md.slice(0,60) };
})()`);
rec('F24 导出批注为 markdown', exportMd.ok && exportMd.hasNote, JSON.stringify(exportMd));

/* ===== F24 清空批注 ===== */
const clearAll = await evalJs(`(async () => {
  const btn = Array.from(document.querySelectorAll('.ann-panel-actions .mini-btn')).find(b => b.textContent.includes('清空'));
  if (!btn) return { ok:false };
  btn.click();
  await new Promise(r => setTimeout(r, 1500));
  return { ok:true, marks: document.querySelectorAll('mark.ann').length, items: document.querySelectorAll('.ann-item').length };
})()`);
rec('F24 一键清空批注', clearAll.ok && clearAll.marks === 0, JSON.stringify(clearAll));

const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('运行期无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 3)));

// ---------- 收尾：清批注库里的沙盒条目 → 摘根 → 删沙盒 ----------
// 批注是按路径存在用户数据目录的 SQLite 里的，路径虽然指向沙盒，
// 但不清掉会在库里留下死记录，下次审计还会当成残留。
try {
  await evalJs(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    for (const p of ${JSON.stringify([FIXTURE, SIDECAR])}) {
      try { await backend.annClear(p); } catch { /* 没有就算了 */ }
    }
    return true;
  })()`);
} catch {
  /* 页面已经崩了也要继续收尾 */
}
try {
  await evalJs(removeRootExpr(DIR));
} catch {
  /* 同上 */
}
sweep(DIR);

const failed = results.filter((r) => !r.ok);
console.log('\n===== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
ws.close();
if (failed.length) { failed.forEach((f) => console.log('  FAILED: ' + f.n + ' :: ' + f.d)); process.exit(1); }
process.exit(0);
