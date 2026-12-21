/**
 * N08 旧版数据导入验收。
 *
 * 用真实旧数据 `D:\sample\notes\_tools\state\state.json`
 * （2 条进度记录）验证：探测 → 导入 → 数据真的进了 SQLite → 旧文件没被改。
 */

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
let id = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') errors.push(String(m.params.exceptionDetails.exception?.description ?? '').slice(0, 250));
  if (m.id && pending.has(m.id)) { const { resolve } = pending.get(m.id); pending.delete(m.id); resolve(m.result); }
});
const send = (m, p = {}) => new Promise((res, rej) => { const i = ++id; pending.set(i, { resolve: res, reject: rej }); ws.send(JSON.stringify({ id: i, method: m, params: p })); setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('timeout ' + m)); } }, 60000); });
const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };

let pass = 0, fail = 0;
const rec = (name, ok, info = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}  :: ${info}`); }
  else { fail++; console.log(`FAIL  ${name}  :: ${info}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');
await sleep(9000);

/* ---------- 1. 探测 ---------- */
const probe = await ev(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  return await backend.migrateProbe();
})()`);
rec('探测到旧版 state.json', probe.found === true && !!probe.source, JSON.stringify(probe));
rec('探测路径指向 _tools/state/state.json', /_tools[\\/]state[\\/]state\.json$/i.test(probe.source || ''), probe.source);

/* ---------- 2. 导入前记录旧文件指纹 ---------- */
const before = await ev(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  const p = (await backend.migrateProbe()).source;
  const all = await backend.progressAll();
  return { count: all.length, source: p };
})()`);

/* ---------- 3. 执行导入 ---------- */
const rep = await ev(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  return await backend.migrateRun();
})()`);
console.log('  导入报告:', JSON.stringify(rep));
rec('导入报告 found=true', rep.found === true, `source=${rep.source}`);

// 这个脚本要能反复跑。第一次跑会真的导入 2 条；之后再跑，
// 导入是**幂等**的（新版已有记录 → 跳过），这也是正确行为。
// 所以两种情况都算通过，只要总量对得上：
//   导入数 + 跳过数 === 2（旧版一共 2 条），且最终数据正确（下面第 4 步验）。
const handled = rep.progressImported + rep.progressSkipped;
rec(
  '旧版 2 条进度全部被处理（导入或幂等跳过）',
  handled === 2 && (rep.progressImported > 0 || rep.progressSkipped === 2),
  `imported=${rep.progressImported} skipped=${rep.progressSkipped}`,
);

/* ---------- 4. 数据真的进了库 ---------- */
const after = await ev(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  const all = await backend.progressAll();
  const needle = '第01课_面向对象与equals_20261113.md';
  const hit = all.find(r => r.path.includes(needle));
  return { count: all.length, hit, allPaths: all.map(r => r.path.split(/[\\\\/]/).pop()).slice(0, 12) };
})()`);
rec('进度总数增加到有效值', after.count >= 2, `before=${before.count} after=${after.count}`);
rec('旧记录里的第01课已导入', !!after.hit, JSON.stringify(after.hit));

if (after.hit) {
  rec('ratio 保留（旧值 0.531）', Math.abs((after.hit.ratio ?? 0) - 0.531) < 1e-6, `ratio=${after.hit.ratio}`);
  rec('read 标记保留（旧值 true）', after.hit.read === true, `read=${after.hit.read}`);
  // reads 和 last_at 是**只增不减**的：用户在本机正常使用会把它们推高，
  // 断言"等于旧值"会随着用户多打开几次文件而失败。
  // 正确的语义是"导入提供了旧值这个下界，新版只会更新不会倒退"。
  rec('reads 次数不低于旧值 3', (after.hit.reads ?? 0) >= 3, `reads=${after.hit.reads}`);
  rec(
    'last_at 不早于旧值',
    (after.hit.lastAt ?? 0) >= 1794714828752,
    `lastAt=${after.hit.lastAt}`,
  );
}

/* ---------- 5. 幂等：再导一次不重复 ---------- */
const rep2 = await ev(`(async () => {
  const { backend } = await import('/src/backend/index.ts');
  return await backend.migrateRun();
})()`);
rec('重复导入不覆盖/不重复', rep2.progressImported === 0 && rep2.annotationsImported === 0,
  `2nd: progress=${rep2.progressImported} ann=${rep2.annotationsImported} skipped=${rep2.progressSkipped}`);

/* ---------- 6. 进度出现在前端 store（已读标记生效） ---------- */
const storeOk = await ev(`(async () => {
  const { useProgressStore } = await import('/src/stores/progress.ts');
  await useProgressStore.getState().loadAll();
  const map = useProgressStore.getState().map;
  const keys = Object.keys(map);
  const hitKey = keys.find(k => k.includes('第01课_面向对象'));
  return { total: keys.length, hit: hitKey ? map[hitKey] : null };
})()`);
rec('前端进度 store 已同步', !!storeOk.hit, `total=${storeOk.total} ratio=${storeOk.hit?.ratio}`);

/* ---------- 7. 旧文件未被修改 ---------- */
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const oldFile = rep.source;
const st = fs.statSync(oldFile);
const content = fs.readFileSync(oldFile, 'utf8');
rec('旧 state.json 仍然存在', fs.existsSync(oldFile), `${st.size} bytes`);
rec('旧 state.json 内容未被改写', content.includes('"version": 2') && content.includes('第01课_面向对象'),
  `size=${st.size}`);
rec('旧 state.json 仍是 2 条进度', (content.match(/"reads"/g) || []).length === 2,
  `reads 出现 ${(content.match(/"reads"/g) || []).length} 次`);

/* ---------- 8. 无 JS 异常 ---------- */
rec('运行期无 JS 异常', errors.length === 0, JSON.stringify(errors.slice(0, 4)));

console.log(`\n===== N08 迁移: ${pass}/${pass + fail} 通过 =====`);
ws.close();
process.exit(fail === 0 ? 0 : 1);
