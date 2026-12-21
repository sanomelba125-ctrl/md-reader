/**
 * N09 自动注册验证。
 *
 * 验证「首次启动自动注册文件关联」：
 * 1. 清掉 autoDone 标记 + 清空注册表，模拟新用户
 * 2. 重载页面（触发启动钩子）
 * 3. 注册表里应该出现 MDReader.md
 * 4. 但 .md 的默认打开方式不能被抢走
 * 5. 再重载一次，不应重复写入（幂等）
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function regExists(key) {
  try {
    execFileSync('reg', ['query', key], { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}

function regDefaultOfMd() {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Classes\\.md', '/ve'], {
      encoding: 'utf8',
    });
    return out;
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
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id).resolve(m.result);
      pending.delete(m.id);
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
      }, 60000);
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
  console.log('\n=== N09 首次启动自动注册 ===\n');

  // ---------- 1. 复位：撤掉关联 + 清标记 ----------
  await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.fileAssocUnregister();
    await backend.uiSet('fileassoc.autoDone', false);
    await backend.uiSet('fileassoc.userDisabled', false);
    return true;
  })()`);
  await sleep(500);
  ok('复位后注册表为空', !regExists('HKCU\\Software\\Classes\\MDReader.md'));

  // ---------- 2. 重载页面，触发启动钩子 ----------
  await send('Page.reload');
  await sleep(6000);

  const afterBoot = regExists('HKCU\\Software\\Classes\\MDReader.md');
  ok('重载后自动注册了', afterBoot);

  const st = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.fileAssocStatus();
  })()`);
  ok('状态显示 registered', st?.registered === true, st?.registered);
  ok('autoDone 标记已写', (await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return !!await backend.uiGet('fileassoc.autoDone');
  })()`)) === true);

  // ---------- 3. 绝不能抢默认 ----------
  const mdDef = regDefaultOfMd();
  ok(
    '.md 的默认打开方式没被抢走',
    !(mdDef ?? '').includes('MDReader.md'),
    mdDef?.trim(),
  );

  // ---------- 4. 幂等：再重载一次不会出问题 ----------
  await send('Page.reload');
  await sleep(5000);
  ok('二次启动后仍然注册着', regExists('HKCU\\Software\\Classes\\MDReader.md'));
  ok('二次启动仍未抢默认', !(regDefaultOfMd() ?? '').includes('MDReader.md'));

  // ---------- 5. 用户关掉后不再自动注册 ----------
  await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const m = await import('/src/features/files/assoc.ts');
    await m.disableFileAssoc();
    return true;
  })()`);
  await sleep(500);
  ok('关闭后注册表已清空', !regExists('HKCU\\Software\\Classes\\MDReader.md'));

  await send('Page.reload');
  await sleep(5000);
  ok(
    '用户关掉后，重启不会偷偷注册回来',
    !regExists('HKCU\\Software\\Classes\\MDReader.md'),
  );

  // ---------- 收尾：清理成干净状态 ----------
  await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.fileAssocUnregister();
    await backend.uiSet('fileassoc.autoDone', false);
    await backend.uiSet('fileassoc.userDisabled', false);
    return true;
  })()`);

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
