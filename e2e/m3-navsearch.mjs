/**
 * M3 验收（F11–F19 + N02），通过 WebView2 CDP 操作真实界面。
 */

const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 340) : ''));
};

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
if (!page) { console.log('NO_PAGE'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res);
  ws.addEventListener('error', rej);
});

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

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const myId = ++id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params }));
    setTimeout(() => {
      if (pending.has(myId)) { pending.delete(myId); reject(new Error('timeout ' + method)); }
    }, 30000);
  });

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');

// 重置：刷新页面 + 切到文件标签 + 全部展开
// （上一轮测试可能把分组全折叠了，而折叠状态是持久化的）
await send('Page.reload', { ignoreCache: false });
await sleep(4500);
await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) { tab.click(); await new Promise(r => setTimeout(r, 300)); }
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn && document.querySelectorAll('.tree-group.closed').length > 0) {
    btn.click();
    await new Promise(r => setTimeout(r, 400));
  }
  return true;
})()`);
await sleep(1500);

/* ===== F11 侧栏三标签 ===== */
const f11 = await evalJs(`(() => {
  const tabs = Array.from(document.querySelectorAll('.side-tabs button'));
  return {
    tabs: tabs.map(t => t.textContent.trim()),
    active: tabs.find(t => t.classList.contains('on'))?.textContent.trim() ?? '',
    treeItems: document.querySelectorAll('.tree-item').length,
    treeGroups: document.querySelectorAll('.tree-group').length,
    filterInput: !!document.querySelector('.tree-filter'),
    firstTreeName: (document.querySelector('.tree-item .tree-name') || {}).textContent || '',
  };
})()`);
rec('F11 三个标签页（文件/搜索/最近）',
  f11.tabs.length === 3 && f11.tabs.includes('文件') && f11.tabs.includes('搜索') && f11.tabs.includes('最近'),
  JSON.stringify(f11));
// 不能断言 `=== 42`：这个数字取决于用户笔记目录里当时有多少文件，
// 别人（或清理过夹具之后）跑就会红 —— 这正是审计说的「硬编码假断言」。
// 真正要验的是「文件树渲染出了条目、有分组、有过滤框」。
rec('F11 文件树 + 过滤框',
  f11.treeItems > 0 && f11.treeGroups > 0 && f11.filterInput === true && f11.firstTreeName !== '',
  `items=${f11.treeItems} groups=${f11.treeGroups} first=${f11.firstTreeName}`);

/* F11 过滤框真的能过滤（不是只画了个空 input） */
const f11f = await evalJs(`(async () => {
  const input = document.querySelector('.tree-filter');
  if (!input) return { ok:false };
  const before = document.querySelectorAll('.tree-item').length;
  const firstName = (document.querySelector('.tree-item .tree-name') || {}).textContent?.trim() || '';
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, firstName.slice(0, 4));
  input.dispatchEvent(new Event('input', { bubbles:true }));
  await new Promise(r => setTimeout(r, 350));
  const narrowed = document.querySelectorAll('.tree-item').length;
  setter.call(input, '');
  input.dispatchEvent(new Event('input', { bubbles:true }));
  await new Promise(r => setTimeout(r, 350));
  const restored = document.querySelectorAll('.tree-item').length;
  return { ok:true, before, narrowed, restored, kw: firstName.slice(0, 4) };
})()`);
rec('F11 过滤框真的会过滤',
  f11f.ok === true && f11f.narrowed > 0 && f11f.narrowed <= f11f.before && f11f.restored === f11f.before,
  JSON.stringify(f11f));

/* ===== F11 折叠状态持久化 ===== */
const f11b = await evalJs(`(async () => {
  const groups = Array.from(document.querySelectorAll('.tree-group'));
  const g = groups.find(x => x.textContent.includes('_补强')) || groups[1];
  if (!g) return { ok:false };
  const before = document.querySelectorAll('.tree-item').length;
  g.click();
  await new Promise(r => setTimeout(r, 300));
  const after = document.querySelectorAll('.tree-item').length;
  const closed = g.classList.contains('closed');
  // 收起再展开
  g.click();
  await new Promise(r => setTimeout(r, 300));
  const restored = document.querySelectorAll('.tree-item').length;
  // 全部折叠
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn) { btn.click(); await new Promise(r => setTimeout(r, 300)); }
  const allClosed = document.querySelectorAll('.tree-item').length;
  if (btn) { btn.click(); await new Promise(r => setTimeout(r, 300)); }
  const allOpen = document.querySelectorAll('.tree-item').length;
  return { ok:true, before, after, closed, restored, allClosed, allOpen };
})()`);
rec('F11 单组折叠/展开', f11b.ok && f11b.after < f11b.before && f11b.restored === f11b.before,
  JSON.stringify(f11b));
rec('F11 全部折叠/展开按钮', f11b.allClosed < f11b.before && f11b.allOpen === f11b.before,
  `collapsed=${f11b.allClosed} expanded=${f11b.allOpen}`);

/* ===== 打开一个文件，验证进度与角标 ===== */
const opened = await evalJs(`(async () => {
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const t = items.find(el => el.textContent.includes('Week1_Java'));
  if (!t) return { ok:false };
  t.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (document.querySelector('.doc h1')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  await new Promise(r => setTimeout(r, 1500));
  return {
    ok: true,
    crumb: (document.querySelector('.topbar__crumbs')||{}).textContent || '',
    status: (document.querySelector('.statusbar__left')||{}).textContent || '',
    hash: location.hash,
  };
})()`);
rec('打开文件正常', opened.ok && String(opened.crumb).includes('Week1'), JSON.stringify(opened));

/* ===== F15 深链接（URL 带 file 参数）===== */
rec('F15 URL 记录当前文件（深链接）', String(opened.hash).includes('file='), opened.hash);

/* ===== F18 滚动位置保存 + 恢复 ===== */
const f18 = await evalJs(`(async () => {
  const el = document.getElementById('doc-scroll');
  if (!el) return { ok:false };
  el.scrollTop = el.scrollHeight * 0.45;
  el.dispatchEvent(new Event('scroll'));
  await new Promise(r => setTimeout(r, 1400));
  const saved = el.scrollTop;
  // 切到别的文件再切回来
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const other = items.find(x => x.textContent.includes('Week2_MySQL'));
  if (other) { other.click(); await new Promise(r => setTimeout(r, 2200)); }
  const back = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('Week1_Java'));
  if (back) { back.click(); await new Promise(r => setTimeout(r, 2500)); }
  const el2 = document.getElementById('doc-scroll');
  const restored = el2 ? el2.scrollTop : -1;
  const max = el2 ? Math.max(1, el2.scrollHeight - el2.clientHeight) : 1;
  const oneScreen = el2 ? el2.clientHeight : 0;
  return { ok:true, saved, restored, max, oneScreen, diff: Math.abs(restored - saved) };
})()`);
rec('F18 滚动位置被记住并恢复（误差 < 1 屏）',
  f18.ok && f18.diff <= f18.oneScreen,
  JSON.stringify({ saved: Math.round(f18.saved), restored: Math.round(f18.restored), diff: Math.round(f18.diff), screen: Math.round(f18.oneScreen) }));

/* ===== F12 角标 ===== */
const f12 = await evalJs(`(() => {
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const withBadge = items.filter(i => i.querySelector('.tree-badge'));
  return {
    total: items.length,
    badged: withBadge.length,
    sample: withBadge.slice(0,3).map(i => ({ n: i.querySelector('.tree-name')?.textContent, b: i.querySelector('.tree-badge')?.textContent })),
  };
})()`);
rec('F12 文件树角标（已读/复习次数）', f12.badged > 0, JSON.stringify(f12));

/* ===== F19 最近列表 ===== */
const f19 = await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('最近'));
  if (!tab) return { ok:false };
  tab.click();
  await new Promise(r => setTimeout(r, 700));
  const items = document.querySelectorAll('.recent-item');
  return { ok:true, count: items.length, first: items[0]?.textContent?.slice(0,50) ?? '' };
})()`);
rec('F19 最近列表有记录', f19.ok && f19.count > 0, JSON.stringify(f19));

/* ===== F16 全库搜索 ===== */
const f16 = await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('搜索'));
  if (!tab) return { ok:false };
  tab.click();
  await new Promise(r => setTimeout(r, 500));
  const input = document.querySelector('.sp-input');
  if (!input) return { ok:false, why:'no input' };
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, 'ThreadLocal');
  input.dispatchEvent(new Event('input', { bubbles:true }));
  // 等结果
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (document.querySelectorAll('.sp-file').length > 0) break;
    await new Promise(r => setTimeout(r, 150));
  }
  return {
    ok: true,
    files: document.querySelectorAll('.sp-file').length,
    hits: document.querySelectorAll('.sp-hit').length,
    marks: document.querySelectorAll('.sp-hit mark.hit').length,
    meta: (document.querySelector('.sp-meta')||{}).textContent?.replace(/\\s+/g,' ').slice(0,80) ?? '',
  };
})()`);
rec('F16 搜索出结果 + 命中高亮',
  f16.ok && f16.files > 0 && f16.marks > 0, JSON.stringify(f16));

/* ===== F16 点击结果跳转到命中行 ===== */
const f16b = await evalJs(`(async () => {
  const hit = document.querySelector('.sp-hit');
  if (!hit) return { ok:false };
  const lineText = hit.querySelector('.sp-hit-line')?.textContent ?? '';
  hit.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (document.querySelector('.doc h1')) break;
    await new Promise(r => setTimeout(r, 150));
  }
  await new Promise(r => setTimeout(r, 1500));
  const el = document.getElementById('doc-scroll');
  const doc = document.querySelector('.doc');
  // P1-1 之后的验收标准（架构文档第 340 行）：
  // 「结果携带行号 → 打开文件 → 找到 data-line-start ≤ 行号 ≤ data-line-end 的块
  //   → 滚动到该块」。所以在视口内的应该是「覆盖命中行的那个块」，
  // 而不是「scrollTop 必须大于某个数」——命中在文档前几行时 scrollTop 本来就是 0。
  const want = Number(String(lineText).replace(/\\D/g, '')) || 0;
  let inView = false;
  let covering = null;
  let minStart = Infinity;
  if (doc && el) {
    const box = el.getBoundingClientRect();
    for (const b of doc.querySelectorAll('[data-line-start]')) {
      const s = Number(b.dataset.lineStart);
      const e = Number(b.dataset.lineEnd);
      if (s > 0) minStart = Math.min(minStart, s);
      if (!(s <= want && want <= e)) continue;
      covering = { s, e, tag: b.tagName };
      const r = b.getBoundingClientRect();
      // 块顶落在滚动容器可视区内就算跳到了（允许 1px 亚像素误差）
      inView = r.top < box.bottom && r.bottom > box.top;
      break;
    }
  }
  return {
    ok: true,
    line: lineText,
    want,
    scrolled: el ? el.scrollTop : 0,
    inView,
    covering,
    minStart: Number.isFinite(minStart) ? minStart : 0,
    docMarks: document.querySelectorAll('.doc mark.hit').length,
    crumb: (document.querySelector('.topbar__crumbs')||{}).textContent ?? '',
  };
})()`);
rec('F16 点结果跳到命中位置（命中行的块进入视口）',
  f16b.ok && f16b.docMarks > 0 && f16b.covering !== null && f16b.inView === true,
  JSON.stringify(f16b));

/* ===== F17 Ctrl+K 快速搜索（文件名 → 正文两段式） =====
 *
 * 架构文档第 144 行原文：「F17 顶栏快速搜索（Ctrl+K）：回车时先匹配文件名，
 * 没有匹配再做全文搜索」。P1-7 之前 Ctrl+K 只是把侧栏切到搜索面板
 * （`.sp-input`），所以旧断言查的是 `.sp-input` 在不在 —— 那条断言本身就是
 * 宽松的（`focused || exists`），也没验到「回车搜正文」这个语义。
 *
 * 现在 Ctrl+K 打开的是快搜面板（`.qo-box`，带 searchFullText），断言的
 * 是完整两段行为：
 *   1. 输入文件名片段 → 出 `.qo-item`（第一段命中）
 *   2. 输入一段**只存在于正文**的文字 + 回车 → 出 `.qo-hit`（第二段命中）
 *
 * 第二步的关键词在页面里现算：从当前正文里截一段，确认它不出现在任何
 * 文件名里 —— 否则「出结果」可能只是文件名匹配，证明不了走过全文搜索。
 */
const f17 = await evalJs(`(async () => {
  // 先清干净：可能还残留着命令行/搜索态的旧弹层
  document.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }));
  await new Promise(r => setTimeout(r, 250));

  window.dispatchEvent(new KeyboardEvent('keydown', { key:'k', ctrlKey:true, bubbles:true }));
  await new Promise(r => setTimeout(r, 600));
  const box = document.querySelector('.qo-box');
  const input = document.querySelector('.qo-input');
  if (!box || !input) return { ok:false, hasBox:!!box, hasInput:!!input };

  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  const type = async (text) => {
    setter.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles:true }));
    await new Promise(r => setTimeout(r, 450));
  };

  // 第一段：文件名片段
  const ws = await import('/src/stores/workspace.ts');
  const names = ws.useWorkspaceStore.getState().files.map(f => f.name);
  const frag = (names[0] || 'md').replace(/\\.[a-z]+$/i, '').slice(0, 4);
  await type(frag);
  const nameItems = document.querySelectorAll('.qo-item').length;

  // 第二段：正文独有的一段字
  const body = (document.querySelector('.doc')?.innerText || '').replace(/\\s+/g, ' ');
  const lowerNames = names.map(n => n.toLowerCase()).join('\\n');
  let probe = '';
  for (let i = 0; i + 8 <= body.length; i += 3) {
    const cand = body.slice(i, i + 8);
    if (!/[\\s]/.test(cand) && !lowerNames.includes(cand.toLowerCase())) { probe = cand; break; }
  }
  if (!probe) return { ok:true, hasBox:true, hasInput:true, nameItems, probe:'', hitRows:0 };

  await type(probe);
  // 名字匹配不到时按回车触发全文搜索
  input.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', bubbles:true, cancelable:true }));
  // 后端 FTS 可能慢一点，轮询到出结果
  let hitRows = 0;
  for (let i = 0; i < 40; i += 1) {
    await new Promise(r => setTimeout(r, 250));
    hitRows = document.querySelectorAll('.qo-hit').length;
    if (hitRows > 0) break;
  }
  const section = document.querySelector('.qo-section')?.textContent ?? '';
  return { ok:true, hasBox:true, hasInput:true, nameItems, probe, hitRows, section };
})()`);
rec('F17 Ctrl+K 打开快搜面板', f17.ok === true && f17.hasBox === true && f17.hasInput === true,
  JSON.stringify(f17));
rec('F17 第一段：文件名片段能命中', (f17.nameItems ?? 0) > 0, `nameItems=${f17.nameItems}`);
rec('F17 第二段：回车搜到只有正文里有的词', (f17.hitRows ?? 0) > 0,
  `probe=${f17.probe} hitRows=${f17.hitRows} section=${f17.section ?? ''}`);

// 关掉快搜面板，别影响后面的 N02（它也按 Ctrl+P 开同一个面板）
await evalJs(`(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }));
  await new Promise(r => setTimeout(r, 300));
  return { stillOpen: !!document.querySelector('.qo-box') };
})()`);

/* ===== N02 Ctrl+P 快速打开 ===== */
const n02 = await evalJs(`(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'p', ctrlKey:true, bubbles:true }));
  await new Promise(r => setTimeout(r, 500));
  const box = document.querySelector('.qo-box');
  if (!box) return { ok:false };
  const input = document.querySelector('.qo-input');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, 'jvm');
  input.dispatchEvent(new Event('input', { bubbles:true }));
  await new Promise(r => setTimeout(r, 400));
  const items = Array.from(document.querySelectorAll('.qo-item'));
  return {
    ok: true,
    items: items.length,
    first: items[0]?.textContent?.slice(0,40) ?? '',
    hasInput: !!input,
  };
})()`);
rec('N02 Ctrl+P 快速打开面板', n02.ok && n02.hasInput, JSON.stringify(n02));
rec('N02 模糊匹配有结果', n02.ok && n02.items > 0, `items=${n02.items} first=${n02.first}`);

/* ===== N02 拼音首字母 ===== */
const n02b = await evalJs(`(async () => {
  const input = document.querySelector('.qo-input');
  if (!input) return { ok:false };
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, 'xxlx');
  input.dispatchEvent(new Event('input', { bubbles:true }));
  await new Promise(r => setTimeout(r, 400));
  const items = Array.from(document.querySelectorAll('.qo-item'));
  const r = { ok:true, count: items.length, names: items.slice(0,3).map(i => i.querySelector('.qo-name')?.textContent) };
  // 关闭
  input.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', bubbles:true }));
  await new Promise(r => setTimeout(r, 300));
  r.closed = !document.querySelector('.qo-box');
  return r;
})()`);
rec('N02 拼音首字母能命中（xxlx → 学习路线）', n02b.ok && n02b.count > 0, JSON.stringify(n02b));
rec('N02 Esc 关闭面板', n02b.closed === true, `closed=${n02b.closed}`);

/* ===== F14 上一篇/下一篇 ===== */
const f14 = await evalJs(`(async () => {
  const before = (document.querySelector('.topbar__crumbs')||{}).textContent ?? '';
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowRight', bubbles:true }));
  await new Promise(r => setTimeout(r, 2200));
  const after = (document.querySelector('.topbar__crumbs')||{}).textContent ?? '';
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowLeft', bubbles:true }));
  await new Promise(r => setTimeout(r, 2200));
  const back = (document.querySelector('.topbar__crumbs')||{}).textContent ?? '';
  return { before: before.slice(0,40), after: after.slice(0,40), back: back.slice(0,40) };
})()`);
rec('F14 → 下一篇 / ← 上一篇',
  f14.after !== f14.before && f14.back === f14.before, JSON.stringify(f14));

/* ===== F10 状态栏完整 ===== */
const f10 = await evalJs(`(() => {
  const s = (document.querySelector('.statusbar__left')||{}).textContent || '';
  return { text: s, ok: /\\d+ 行/.test(s) && /字/.test(s) && /UTF-8|GB/i.test(s) };
})()`);
rec('F10 状态栏行数/字数/编码', f10.ok, f10.text);

/* ===== 最终错误检查 ===== */
const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('运行期无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 3)));

const failed = results.filter((r) => !r.ok);
console.log('\n===== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
ws.close();
if (failed.length) { failed.forEach((f) => console.log('  FAILED: ' + f.n + ' :: ' + f.d)); process.exit(1); }
process.exit(0);
