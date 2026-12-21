/**
 * N08 UI 验收：首次启动时用户真的能看到「导入」提示并点得到。
 *
 * 这是 N08 的「用户视角」验证——光有后端命令不够，
 * 用户得知道旧数据可以导入，而且点了真的生效。
 *
 * ── 2026-11 整改（审计 P2-2）后的写法 ──
 * 旧版这个脚本是直接 `import('/src/features/migrate/migrateOffer.ts')`
 * 然后手调 `maybeOfferMigration()` / `runMigration()`，
 * 再自己往 toast store 里 push 一条假提示来断言「按钮可点」。
 * 审计书 `md_reader_audit_and_fix_plan.md:51` 把这类写法归为
 * 「绕过 UI 的假 E2E」——它证明不了启动钩子接上了，也证明不了
 * 用户点得到那个按钮。
 *
 * 现在改成：
 *   1. 清掉「已问过」标记 → **reload 页面** → 让 App 的启动 effect
 *      自己调 `maybeOfferMigration()`（这才是不变量）；
 *   2. 从**真实 DOM** 里找 `.toasts .toast` 与它的按钮；
 *   3. **点真实按钮**，等真实的结果 toast 出现；
 *   4. 再 reload 一次，确认不再骚扰。
 *
 * 全程只用 DOM + `backend.uiGet`（读），不再手调迁移函数、不再伪造 toast。
 */

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
if (!page) { console.log('NO_PAGE'); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
let id = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params.exceptionDetails.exception?.description ?? '').slice(0, 200));
  if (m.id && pending.has(m.id)) { const { resolve } = pending.get(m.id); pending.delete(m.id); resolve(m.result); }
});
const send = (m, p = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method: m, params: p })); setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('timeout ' + m)); } }, 60000); });
const ev = async (x) => {
  const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等某个选择器出现/消失，最多 timeout ms */
async function waitFor(expr, timeout = 12000, step = 250) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await ev(`(() => { try { return !!(${expr}); } catch { return false; } })()`);
    if (v) return true;
    await sleep(step);
  }
  return false;
}

let pass = 0, fail = 0;
const rec = (n, ok, info = '') => { if (ok) { pass++; console.log(`PASS  ${n}  :: ${info}`); } else { fail++; console.log(`FAIL  ${n}  :: ${info}`); } };

await send('Runtime.enable');
await send('Page.enable');
await sleep(1200);

/* ---------- 0. 前置：回到「首次启动」状态，然后 reload ----------
 *
 * 这个脚本要能反复跑。上次跑完会留下 `migrate.oldStateAsked = true`，
 * 再跑时启动钩子会直接 return —— 那是对的用户行为（问过就别再骚扰），
 * 但会让「首次启动弹提示」的断言失败。所以先清标记。
 *
 * 清完必须 reload：只有重新走一遍 App 的启动 effect，
 * 「首启探测」这条链路才真的被覆盖到。
 */
await ev(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  await backend.uiSet('migrate.oldStateAsked', false);
  return true;
})()`);
await send('Page.reload');
await waitFor(`document.querySelector('.shell')`, 20000);
await sleep(1200);

/* ---------- 1. 启动后真实 DOM 里出现了导入提示 ---------- */
const shown = await waitFor(`document.querySelector('.toasts .toast')`, 15000);
rec('启动后自动弹出提示（未手调任何函数）', shown, `shown=${shown}`);

const toastInfo = await ev(`(() => {
  const list = Array.from(document.querySelectorAll('.toasts .toast'));
  const hit = list.find((n) => /旧版阅读记录|旧版/.test(n.textContent ?? ''));
  if (!hit) return { found: false, all: list.map((n) => (n.textContent ?? '').slice(0, 80)) };
  const btn = hit.querySelector('button');
  return {
    found: true,
    text: (hit.textContent ?? '').slice(0, 160),
    kind: hit.className,
    btnLabel: btn ? (btn.textContent ?? '').trim() : null,
    btnCount: hit.querySelectorAll('button').length,
  };
})()`);
console.log('  toast:', JSON.stringify(toastInfo));
rec('提示文案提到「旧版阅读记录」', /旧版阅读记录/.test(toastInfo.text ?? ''), toastInfo.text);
rec('提示说明了不改旧文件', /不改动旧文件|不会改动/.test(toastInfo.text ?? ''), toastInfo.text);
rec('提示带可点的「导入」按钮', toastInfo.btnLabel === '导入', `btn=${toastInfo.btnLabel}`);

/* ---------- 2. 点真实按钮，真的执行导入 ---------- */
const clicked = await ev(`(() => {
  const list = Array.from(document.querySelectorAll('.toasts .toast'));
  const hit = list.find((n) => /旧版阅读记录/.test(n.textContent ?? ''));
  const btn = hit ? hit.querySelector('button') : null;
  if (!btn) return { ok: false };
  btn.click();
  return { ok: true };
})()`);
rec('能点中提示上的导入按钮', clicked.ok === true, JSON.stringify(clicked));

// 等结果 toast（成功 / 已导入过 / 没找到 —— 三种都是真实结果，都要能被用户看到）
const resultShown = await waitFor(
  `Array.from(document.querySelectorAll('.toasts .toast')).some((n) => /已导入|已经全部导入过|没有找到旧版记录|导入失败/.test(n.textContent ?? ''))`,
  20000,
);
rec('点击后给出了导入结果提示', resultShown, `resultShown=${resultShown}`);

const resultText = await ev(`(() => {
  const list = Array.from(document.querySelectorAll('.toasts .toast'));
  const hit = list.find((n) => /已导入|已经全部导入过|没有找到旧版记录|导入失败/.test(n.textContent ?? ''));
  return hit ? { text: (hit.textContent ?? '').slice(0, 200), kind: hit.className } : null;
})()`);
console.log('  result:', JSON.stringify(resultText));
rec('结果提示不是错误态', !/toast err/.test(resultText?.kind ?? ''), resultText?.kind);

/* ---------- 3. 导入后写下了「问过了」标记，再启动不再骚扰 ---------- */
const asked = await ev(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  return await backend.uiGet('migrate.oldStateAsked');
})()`);
rec('记录已询问标记，下次不再弹', asked === true, `asked=${asked}`);

await send('Page.reload');
await waitFor(`document.querySelector('.shell')`, 20000);
await sleep(3500); // 比启动钩子慢一拍，确保它确实跑过了
const again = await ev(`(() => {
  const list = Array.from(document.querySelectorAll('.toasts .toast'));
  return list.filter((n) => /旧版阅读记录/.test(n.textContent ?? '')).length;
})()`);
rec('第二次启动不再弹导入提示', again === 0, `matched=${again}`);

/* ---------- 4. 设置页还有手动入口（P2-1 补的），不依赖启动探测 ---------- */
const manual = await ev(`(async () => {
  const btn = document.querySelector('.icon-btn[aria-label="设置"]');
  if (!btn) return { opened: false };
  btn.click();
  await new Promise((r) => setTimeout(r, 400));
  const modal = document.querySelector('.modal.settings-modal');
  if (!modal) return { opened: false };
  const text = modal.textContent ?? '';
  const seg = Array.from(modal.querySelectorAll('.set-sep')).map((n) => (n.textContent ?? '').trim());
  return { opened: true, hasOldSep: seg.includes('旧版数据'), hasImportBtn: /选择文件夹导入/.test(text) };
})()`);
rec('设置页有「旧版数据」分区', manual.opened === true && manual.hasOldSep === true, JSON.stringify(manual));
rec('设置页有手动导入按钮', manual.opened === true && manual.hasImportBtn === true, JSON.stringify(manual));
await ev(`(() => {
  const modal = document.querySelector('.modal.settings-modal');
  const done = modal ? Array.from(modal.querySelectorAll('.m-foot button')).find((b) => /完成/.test(b.textContent ?? '')) : null;
  if (done) done.click();
  return true;
})()`);
await sleep(300);

/* ---------- 5. 无异常 ---------- */
rec('运行期无 JS 异常', errors.length === 0, JSON.stringify(errors.slice(0, 3)));

console.log(`\n===== N08 UI: ${pass}/${pass + fail} 通过 =====`);
ws.close();
process.exit(fail === 0 ? 0 : 1);
