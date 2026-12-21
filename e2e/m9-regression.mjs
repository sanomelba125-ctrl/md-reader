/**
 * M9 全量回归：N10 反向链接 / N11 禅模式 / N12 右键菜单。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const SCRIPTS = [
  ['N10 反向链接', 'e2e/m9-n10.mjs'],
  ['N11 禅模式', 'e2e/m9-n11.mjs'],
  ['N12 右键菜单', 'e2e/m9-n12.mjs'],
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
      let pass = null;
      let fail = null;
      const res = [...text.matchAll(/结果[：:]\s*(\d+)\s*通过\s*\/\s*(\d+)\s*失败/g)].pop();
      if (res) {
        pass = Number(res[1]);
        fail = Number(res[2]);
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
  console.log(`    exit=${r.code} 通过=${r.pass ?? '?'} 失败=${r.fail ?? '?'}`);
}

console.log('\n================ M9 回归汇总 ================');
let bad = 0;
for (const r of results) {
  const good = r.code === 0 && (r.fail === 0 || r.fail === null);
  if (!good) bad++;
  console.log(`${good ? 'PASS' : 'FAIL'}  ${r.name.padEnd(14)} 通过=${r.pass ?? '?'} 失败=${r.fail ?? '?'}`);
}
console.log(`\n合计：${results.length - bad} 个套件通过 / ${bad} 个失败`);
process.exit(bad > 0 ? 1 : 0);
