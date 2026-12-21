/**
 * N09 文件关联验收。
 *
 * 验证真实的 HKCU 注册表读写：注册 → 状态正确 → 撤销 → 干净还原。
 *
 * 安全：只操作 HKCU\Software\Classes\MDReader.md 与各扩展名的 OpenWithProgids，
 * 不动 .md 的默认值（除非显式测 setDefault，测完立刻还原）。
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

/** 直接读注册表（独立于被测代码，避免自我印证） */
function regQuery(keyPath, valueName = '') {
  try {
    const args = ['query', keyPath];
    if (valueName) args.push('/v', valueName);
    // reg.exe 输出是系统 ANSI 代码页（中文机器上是 GBK）。
    // 按 utf8 解码会把中文变「锟斤拷」，断言"菜单名是中文"就会假失败。
    const buf = execFileSync('reg', args, { encoding: 'buffer' });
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

  console.log('\n=== N09 文件关联验收 ===\n');

  // ---------- 0. 复位到「未注册」状态 ----------
  // 应用启动时会自动注册（N09 的默认行为），所以这里不能假设初始为空。
  // 先显式撤销，再验证"注册"这条路径本身。
  await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.fileAssocUnregister();
    return true;
  })()`);

  // ---------- 1. 初始状态查询 ----------
  const st0 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.fileAssocStatus();
  })()`);
  ok('接口返回 supported', st0?.supported === true, st0);
  ok('ProgID 正确', st0?.progId === 'MDReader.md', st0?.progId);
  ok('支持的扩展名有 4 个', (st0?.supportedExts ?? []).length === 4, st0?.supportedExts);
  ok('.md 初始不在「打开方式」里', st0?.extensions?.find((e) => e.ext === '.md')?.inOpenWith === false, st0?.extensions);

  // ---------- 2. 注册 ----------
  const st1 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.fileAssocRegister();
  })()`);
  ok('注册后 registered=true', st1?.registered === true, st1?.registered);
  ok(
    '注册后所有扩展名都在 OpenWithProgids',
    (st1?.extensions ?? []).every((e) => e.inOpenWith === true),
    st1?.extensions,
  );

  // ---------- 3. 用 reg.exe 独立验证注册表真的写了 ----------
  const progKey = regQuery('HKCU\\Software\\Classes\\MDReader.md');
  ok('注册表里出现 MDReader.md', progKey !== null && progKey.includes('MDReader.md'), progKey);

  const cmdKey = regQuery('HKCU\\Software\\Classes\\MDReader.md\\shell\\open\\command');
  ok('写了 open\\command', cmdKey !== null, cmdKey);
  ok('command 指向当前 exe', (cmdKey ?? '').toLowerCase().includes('md-reader.exe'), cmdKey);
  ok('command 带 %1 占位符', (cmdKey ?? '').includes('%1'), cmdKey);

  const iconKey = regQuery('HKCU\\Software\\Classes\\MDReader.md\\DefaultIcon');
  ok('写了 DefaultIcon', iconKey !== null, iconKey);

  const owp = regQuery('HKCU\\Software\\Classes\\.md\\OpenWithProgids');
  ok('.md 的 OpenWithProgids 里有 MDReader.md', (owp ?? '').includes('MDReader.md'), owp);

  // ---------- 4. 默认打开方式：设置与还原 ----------
  const st2 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.fileAssocSetDefault('.md');
  })()`);
  ok('.md 被设为默认', st2?.extensions?.find((e) => e.ext === '.md')?.isDefault === true, st2?.extensions);

  const defKey = regQuery('HKCU\\Software\\Classes\\.md');
  ok('注册表里 .md 默认值指向我们', (defKey ?? '').includes('MDReader.md'), defKey);

  // ---------- 5. 撤销 ----------
  const st3 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.fileAssocUnregister();
  })()`);
  ok('撤销后 registered=false', st3?.registered === false, st3?.registered);
  ok(
    '撤销后所有扩展名都不在 OpenWithProgids',
    (st3?.extensions ?? []).every((e) => e.inOpenWith === false),
    st3?.extensions,
  );

  const progGone = regQuery('HKCU\\Software\\Classes\\MDReader.md');
  ok('注册表里 MDReader.md 已删除', progGone === null, progGone);

  const owp2 = regQuery('HKCU\\Software\\Classes\\.md\\OpenWithProgids');
  ok('.md 的 OpenWithProgids 里不再有我们', !(owp2 ?? '').includes('MDReader.md'), owp2);

  const defGone = regQuery('HKCU\\Software\\Classes\\.md');
  ok('.md 默认值已还原（不再指向我们）', !(defGone ?? '').includes('MDReader.md'), defGone);

  // ---------- 6. 不支持的扩展名要拒绝 ----------
  const bad = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    try {
      await backend.fileAssocSetDefault('.txt');
      return { threw: false };
    } catch (e) {
      return { threw: true, err: String(e) };
    }
  })()`);
  ok('不支持的扩展名被拒绝', bad?.threw === true, bad);

  // ---------- 7. 可重复注册（幂等） ----------
  const st4 = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.fileAssocRegister();
    const again = await backend.fileAssocRegister();
    await backend.fileAssocUnregister();
    return again;
  })()`);
  ok('重复注册不报错', st4?.registered === true, st4);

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
