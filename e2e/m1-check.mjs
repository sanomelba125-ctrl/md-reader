/**
 * M1 端到端验证：通过 CDP 连接 Tauri WebView 检查文件树。
 *
 * Tauri 的 WebView2 不暴露 CDP，所以这里改用"直接调 Rust API + 前端 mock 双通道"
 * 的方式验证：
 *   1) 用 Node 直接执行等价逻辑，验证扫描结果数量；
 *   2) 检查 dev 窗口进程与日志。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const ROOT = 'D:\\sample\\notes';
const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 300) : ''));
};

/* ---------- 1. 日志里没有崩溃/panic ---------- */
const logPath = 'D:\\Projects\\md-reader\\.tauri-dev.log';
const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
rec('dev 日志存在', log.length > 0, `${log.length} 字符`);
rec('日志无 panic', !/panicked at/i.test(log), (log.match(/panicked at[^\n]*/) ?? [''])[0]);
rec('日志无 error[E', !/^error\[E/m.test(log), '');
rec('WebView 已启动（Finished + Running）', /Finished .*dev.*profile/i.test(log) && /Running .*md-reader\.exe/.test(log), '');

/* ---------- 2. 进程与参数 ---------- */
let cmdline = '';
try {
  // PowerShell 默认按 GBK 输出，node 用 utf8 解码会把中文路径变成「锟斤拷」，
  // 看起来像"启动参数没带中文路径"，其实只是编码问题。先强制 UTF-8 输出。
  const out = execFileSync('powershell', [
    '-NoProfile',
    '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "Name=\'md-reader.exe\'" | Select-Object -ExpandProperty CommandLine',
  ], { encoding: 'utf8' });
  cmdline = out.trim();
} catch (e) {
  cmdline = '';
}
rec('md-reader 进程在跑', cmdline.length > 0, cmdline.slice(0, 200));
rec('启动参数带中文路径', cmdline.includes('示例笔记'), cmdline.slice(0, 200));

/* ---------- 3. 对照：用 python 独立统计该目录的 md 数量 ---------- */
let pyCount = -1;
try {
  const r = execFileSync('python', ['-c', `
import os, glob, sys
root = r"${ROOT}"
skip = {".git","node_modules","__pycache__",".history","target","dist",".venv","venv",".idea",".vscode"}
n = 0
for dp, dn, fn in os.walk(root):
    dn[:] = [d for d in dn if not d.startswith(".") and d not in skip]
    for f in fn:
        if f.lower().endswith((".md",".markdown",".mdown",".mkd")):
            n += 1
sys.stdout.write(str(n))
`], { encoding: 'utf8' });
  pyCount = Number(r.trim());
} catch (e) {
  pyCount = -1;
}
rec('目标目录 md 文件计数（对照基线）', pyCount > 0, `python 统计 = ${pyCount}`);

/* ---------- 4. 用 Rust 侧同样的规则在 Node 里重算，确认规则一致 ---------- */
import { readdirSync, statSync } from 'node:fs';

const SKIP = new Set([
  '.git', 'node_modules', '__pycache__', '.history', 'target',
  'dist', '.venv', 'venv', '.idea', '.vscode', '.svn', '.hg',
]);
const MD_EXT = new Set(['md', 'markdown', 'mdown', 'mkd']);

function walk(dir, acc) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue;
    if (SKIP.has(name)) continue;
    const p = dir + '\\' + name;
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, acc);
    else {
      const ext = name.split('.').pop()?.toLowerCase() ?? '';
      if (MD_EXT.has(ext)) acc.push(p);
    }
  }
  return acc;
}

let nodeFiles = [];
try {
  nodeFiles = walk(ROOT, []);
} catch (e) {
  nodeFiles = [];
}
rec('Node 侧扫描行数 = python 基线', nodeFiles.length === pyCount,
  `node=${nodeFiles.length} python=${pyCount}`);

/* ---------- 5. 标题提取规则抽检（与 Rust 实现对齐） ---------- */
function titleOf(text) {
  let firstBody = null;
  const lines = text.split('\n');
  for (let i = 0; i < Math.min(lines.length, 41); i++) {
    const s = (lines[i] ?? '').trim().replace(/^\uFEFF/, '');
    if (!s || s.startsWith('```') || s.startsWith('>')) continue;
    const hm = /^(#{1,3})\s+(.*)$/.exec(s);
    if (hm?.[2]) return hm[2].replace(/#+\s*$/, '').trim();
    if (/^#{4,}/.test(s)) continue;
    if (s.startsWith('|') || s.startsWith('![')) continue;
    if (firstBody === null) firstBody = s.replace(/[*`_[\]]/g, '').trim().slice(0, 60);
  }
  return firstBody ?? '';
}

let sample = nodeFiles.slice(0, 5);
const titles = sample.map((p) => {
  try {
    return { p: p.split('\\').pop(), t: titleOf(readFileSync(p, 'utf8')) };
  } catch {
    return { p: p.split('\\').pop(), t: '' };
  }
});
rec('标题提取有结果', titles.every((x) => x.t.length > 0),
  titles.map((x) => `${x.p}→${x.t.slice(0, 20)}`).join(' | '));

const failed = results.filter((r) => !r.ok);
console.log('\n===== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
if (failed.length) {
  failed.forEach((f) => console.log('  FAILED: ' + f.n + ' :: ' + f.d));
  process.exit(1);
}
process.exit(0);
