/**
 * M8 全量回归：把 4 个 N 功能 E2E 依次跑一遍，汇总结果。
 * 每个脚本自己负责启动/清理，这里只按顺序调用并统计退出码。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const SCRIPTS = [
  ['N08 迁移', 'e2e/m8-migrate.mjs'],
  ['N08 UI', 'e2e/m8-migrate-ui.mjs'],
  ['N04 扩展语法', 'e2e/m8-n04.mjs'],
  ['N07 重关联', 'e2e/m8-n07.mjs'],
  ['N09 文件关联', 'e2e/m8-n09.mjs'],
  ['N09 自动注册', 'e2e/m8-n09-auto.mjs'],
  ['N09 双击打开', 'e2e/m8-n09-open.mjs'],
];

function run(script) {
  return new Promise((resolve) => {
    const log = `reg-${script.replace(/[\\/]/g, '_')}.log`;
    const out = fs.createWriteStream(log);
    const p = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.pipe(out);
    p.stderr.pipe(out);
    p.on('close', (code) => {
      out.end();
      const text = fs.readFileSync(log, 'utf8');
      // 每个脚本末尾都有一行 `===== 名称: P/T 通过 =====` 或 `=== 结果：P 通过 / F 失败 ===`
      // 优先认带 `名称: P/T 通过` 的（m8-migrate / m8-migrate-ui 用这种），
      // 再退回 `结果：P 通过 / F 失败`（m8-n04 / m8-n07 用这种）。
      let pass = null;
      let fail = null;
      const named = [...text.matchAll(/=====\s*[^=\n]*?:\s*(\d+)\s*\/\s*(\d+)\s*通过\s*=====/g)].pop();
      if (named) {
        pass = Number(named[1]);
        fail = Number(named[2]) - Number(named[1]);
      } else {
        const res = [...text.matchAll(/结果[：:]\s*(\d+)\s*通过\s*\/\s*(\d+)\s*失败/g)].pop();
        if (res) {
          pass = Number(res[1]);
          fail = Number(res[2]);
        }
      }
      resolve({ code, log, pass, fail });
    });
  });
}

const results = [];
for (const [name, script] of SCRIPTS) {
  process.stdout.write(`\n>>> ${name} (${script})\n`);
  const r = await run(script);
  results.push({ name, ...r });
  console.log(
    `    exit=${r.code} 通过=${r.pass ?? '?'} 失败=${r.fail ?? '?'}  (${r.log})`,
  );
}

console.log('\n================ M8 回归汇总 ================');
let bad = 0;
for (const r of results) {
  const ok = r.code === 0 && (r.fail === 0 || r.fail === null);
  if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(14)} 通过=${r.pass ?? '?'} 失败=${r.fail ?? '?'}`);
}
console.log(`\n合计：${results.length - bad} 个套件通过 / ${bad} 个失败`);
process.exit(bad > 0 ? 1 : 0);
