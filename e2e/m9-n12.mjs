/**
 * N12 资源管理器右键菜单验收。
 *
 * 验证三类位置（文件 / 文件夹 / 空白处）的右键菜单：
 * 1. 开启后注册表里出现三项，且 command 指向当前 exe
 * 2. 权限边界：只写 HKCU，不碰 HKLM
 * 3. 关闭后注册表干净还原
 * 4. 重复开启幂等
 *
 * 用 reg.exe 独立核对注册表，不依赖被测代码自己的说法。
 */
import { execFileSync } from 'node:child_process';
import http from 'node:http';

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: 9333, path: p, timeout: 5000 }, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => resolve(d));
      })
      .on('error', reject);
  });
}

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, info = '') {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL ${name}  --- ${typeof info === 'string' ? info : JSON.stringify(info)}`);
  }
}

const KEYS = {
  file: 'HKCU\\Software\\Classes\\SystemFileAssociations\\.md\\shell\\MDReader',
  directory: 'HKCU\\Software\\Classes\\Directory\\shell\\MDReader',
  background: 'HKCU\\Software\\Classes\\Directory\\Background\\shell\\MDReader',
};

function regQuery(key) {
  try {
    // reg.exe 输出是系统 ANSI 代码页（中文机器上是 GBK），
    // node 按 utf8 解码会把中文全变成「锟斤拷」。
    // 这里只要判断"有没有值"，所以用 buffer 读再按 gbk 解一次。
    const buf = execFileSync('reg', ['query', key, '/s'], { encoding: 'buffer' });
    // Node 自带 TextDecoder 支持 gbk
    return new TextDecoder('gbk', { fatal: false }).decode(buf);
  } catch {
    return null;
  }
}

async function main() {
  const list = JSON.parse(await httpGet('/json/list'));
  const page = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
  if (!page) throw new Error('找不到页面');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let id = 0;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id).resolve(m.result);
      pending.delete(m.id);
    }
    if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(String(m.params?.exceptionDetails?.exception?.description ?? ''));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const i = ++id;
      pending.set(i, { resolve, reject });
      ws.send(JSON.stringify({ id: i, method, params }));
      setTimeout(() => {
        if (pending.has(i)) {
          pending.delete(i);
          reject(new Error(`${method} 超时`));
        }
      }, 30000);
    });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };

  await send('Runtime.enable');
  console.log('\n=== N12 资源管理器右键菜单 E2E ===\n');

  // ---------- 0. 复位 ----------
  await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.shellContextMenuSet(false);
    return true;
  })()`);
  ok('复位后三类都没有注册', !regQuery(KEYS.file) && !regQuery(KEYS.directory) && !regQuery(KEYS.background));

  // ---------- 1. 查询接口 ----------
  const st0 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.shellContextMenuGet();
  })()`);
  ok('接口返回 supported', st0?.supported === true, st0);
  ok('接口列出 3 类目标', (st0?.targets ?? []).length === 3, st0?.targets);
  ok(
    '三类 id 正确',
    (st0?.targets ?? []).map((t) => t.id).join(',') === 'file,directory,background',
    st0?.targets?.map((t) => t.id),
  );
  ok('初始状态为未启用', st0?.enabled === false, st0?.enabled);

  // ---------- 2. 开启 ----------
  const st1 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.shellContextMenuSet(true);
  })()`);
  ok('开启后 enabled=true', st1?.enabled === true, st1?.enabled);
  ok(
    '开启后三类都 enabled',
    (st1?.targets ?? []).every((t) => t.enabled === true),
    st1?.targets,
  );

  // ---------- 3. reg.exe 独立核对 ----------
  for (const [name, key] of Object.entries(KEYS)) {
    const out = regQuery(key);
    ok(`注册表里有 ${name} 菜单项`, out !== null, key);
    ok(`${name} 的 command 指向 md-reader.exe`, (out ?? '').toLowerCase().includes('md-reader.exe'), out);
  }

  // 参数占位符要对：文件用 %1，目录用 %V
  const fileOut = regQuery(KEYS.file) ?? '';
  const dirOut = regQuery(KEYS.directory) ?? '';
  const bgOut = regQuery(KEYS.background) ?? '';
  ok('文件菜单用 %1', fileOut.includes('%1'), fileOut.split('\n').filter((l) => l.includes('%')).join('|'));
  ok('文件夹菜单用 %V', dirOut.includes('%V'), dirOut.split('\n').filter((l) => l.includes('%')).join('|'));
  ok('空白处菜单用 %V', bgOut.includes('%V'), bgOut.split('\n').filter((l) => l.includes('%')).join('|'));

  // 菜单文字
  ok('菜单显示中文名称', fileOut.includes('用 MD 阅读器打开') || dirOut.includes('用 MD 阅读器打开'), fileOut.slice(0, 120));

  // ---------- 4. 权限边界：绝不能写 HKLM ----------
  let hklm = null;
  try {
    execFileSync('reg', ['query', 'HKLM\\Software\\Classes\\SystemFileAssociations\\.md\\shell\\MDReader'], {
      encoding: 'buffer',
    });
    hklm = 'found';
  } catch {
    hklm = null;
  }
  ok('没有写入 HKLM（不需要管理员权限）', hklm === null, hklm);

  // ---------- 5. 关闭后干净还原 ----------
  const st2 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.shellContextMenuSet(false);
  })()`);
  ok('关闭后 enabled=false', st2?.enabled === false, st2?.enabled);
  ok('关闭后注册表项已删除', !regQuery(KEYS.file) && !regQuery(KEYS.directory) && !regQuery(KEYS.background));

  // ---------- 6. 幂等 ----------
  const st3 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.shellContextMenuSet(true);
    const again = await backend.shellContextMenuSet(true);
    await backend.shellContextMenuSet(false);
    return again;
  })()`);
  ok('重复开启不报错', st3?.enabled === true, st3?.enabled);
  ok('重复开启后仍能正常关闭', !regQuery(KEYS.file));

  ok('全程无 JS 异常', exceptions.length === 0, exceptions.slice(0, 3));

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===\n`);
  if (fail > 0) {
    console.log('失败项：');
    for (const f of failures) console.log('  -', f);
    process.exitCode = 1;
  }
  ws.close();
}

main()
  .catch((e) => {
    console.error('E2E 崩溃：', e);
    process.exitCode = 2;
  })
  .finally(() => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
