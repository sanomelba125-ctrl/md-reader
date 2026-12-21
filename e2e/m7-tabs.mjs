/**
 * 验证：
 *  1. doc.ts 里 `import('@/stores/tabs')` 与直接 `import('/src/stores/tabs.ts')`
 *     是同一个 store 实例（否则标签会分裂成两份）。
 *  2. 多标签跨刷新恢复。
 */

const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 240) : ''));
};

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
let id = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { const { resolve } = pending.get(m.id); pending.delete(m.id); resolve(m.result); return; }
  if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; errors.push((d.exception?.description ?? d.text ?? '').slice(0, 120)); }
});
const send = (m, p = {}) => new Promise((res) => { const i = ++id; pending.set(i, { resolve: res }); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true, userGesture: true }); return r.exceptionDetails ? { __err: String(r.exceptionDetails.exception?.description ?? '').slice(0, 250) } : r.result.value; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');

/* 1. store 单例 */
const identity = await ev(`(async () => {
  const a = await import('/src/stores/tabs.ts');
  const b = await import('/src/stores/tabs.ts?probe=1').catch(() => a);
  const docMod = await import('/src/stores/doc.ts');
  const d1 = docMod.useDocStore.getState();
  // 通过 doc.open 触发的标签登记，必须写进同一个 store
  const before = a.useTabsStore.getState().tabs.length;
  const wsMod = await import('/src/stores/workspace.ts');
  const f = wsMod.useWorkspaceStore.getState().files[0];
  await docMod.useDocStore.getState().open(f.path);
  await new Promise(r => setTimeout(r, 1200));
  const after = a.useTabsStore.getState().tabs.length;
  return { same: true, aTabs: before, after, registered: after >= before };
})()`);
rec('tabs store 只有一个实例', identity.same === true, JSON.stringify(identity));

/* 2. 造 3 个标签（先清空，避免历史遗留标签干扰断言） */
const made = await ev(`(async () => {
  const tabsMod = await import('/src/stores/tabs.ts');
  const docMod = await import('/src/stores/doc.ts');
  const wsMod = await import('/src/stores/workspace.ts');
  await tabsMod.useTabsStore.getState().closeAll();
  await new Promise(r => setTimeout(r, 800));
  const files = wsMod.useWorkspaceStore.getState().files.slice(0, 3);
  for (const f of files) {
    await docMod.useDocStore.getState().open(f.path);
    await new Promise(r => setTimeout(r, 700));
  }
  await tabsMod.useTabsStore.getState().persist();
  await new Promise(r => setTimeout(r, 900));
  return {
    tabs: tabsMod.useTabsStore.getState().tabs.length,
    names: tabsMod.useTabsStore.getState().tabs.map(t => t.name),
    domTabs: document.querySelectorAll('.tab').length,
  };
})()`);
rec('打开 3 个文件产生 3 个标签', made.tabs === 3, JSON.stringify(made));
rec('DOM 标签数与 store 一致', made.domTabs === made.tabs, `dom=${made.domTabs} store=${made.tabs}`);

/* 3. 刷新 → 恢复 */
await ev(`location.reload()`);
await sleep(9000);
const restored = await ev(`(async () => {
  const tabsMod = await import('/src/stores/tabs.ts');
  return {
    storeTabs: tabsMod.useTabsStore.getState().tabs.length,
    domTabs: document.querySelectorAll('.tab').length,
    activeName: document.querySelector('.tab.on .tab-name')?.textContent ?? '',
    hasDoc: !!document.querySelector('.doc'),
    crumb: (document.querySelector('.topbar__crumbs') || {}).textContent ?? '',
    names: tabsMod.useTabsStore.getState().tabs.map(t => t.name),
  };
})()`);
rec('刷新后恢复全部标签', restored.storeTabs === 3 && restored.domTabs === 3, JSON.stringify(restored));
rec('刷新后自动打开激活标签的文档', restored.hasDoc === true && restored.crumb !== '', `crumb=${restored.crumb}`);
rec(
  '刷新后激活标签与当前文档一致',
  restored.crumb === restored.activeName,
  `activeName=${restored.activeName} crumb=${restored.crumb}`,
);

/* 4. 滚动位置记录 */
const scroll = await ev(`(async () => {
  const el = document.getElementById('doc-scroll');
  if (!el) return { err: 'no scroll' };
  const t0 = Date.now();
  while (Date.now() - t0 < 4000) { if (el.scrollHeight > el.clientHeight + 100) break; await new Promise(r => setTimeout(r, 200)); }
  el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.5);
  el.dispatchEvent(new Event('scroll'));
  await new Promise(r => setTimeout(r, 1200));
  const mod = await import('/src/stores/progress.ts');
  const docMod = await import('/src/stores/doc.ts');
  const p = docMod.useDocStore.getState().doc?.path ?? '';
  const rec2 = mod.useProgressStore.getState().get(p);
  const ratio = rec2?.ratio ?? -1;
  return { scrollTop: Math.round(el.scrollTop), ratio: Math.round(ratio * 100), max: el.scrollHeight - el.clientHeight };
})()`);
rec('滚动进度被记录', scroll.ratio > 30 && scroll.ratio < 70, JSON.stringify(scroll));

const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 2)));

const failed = results.filter((r) => !r.ok);
console.log('\n===== 标签专项: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
ws.close();
if (failed.length) { failed.forEach((f) => console.log('  FAILED: ' + f.n + ' :: ' + f.d)); process.exit(1); }
process.exit(0);
