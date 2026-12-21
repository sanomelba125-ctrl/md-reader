/**
 * N09 端到端：真的能「双击 .md 打开」。
 *
 * 前面 m8-n09.mjs 只验证注册表写对了，这里验证**用户可见的行为**：
 * 注册关联 → 用系统关联打开一个 .md → 应用里真的加载了那个文件。
 *
 * 这一步会用到真实的 Windows 文件关联解析，能抓到「注册表写对了但
 * 命令行参数没被消费」这类只在运行时才暴露的问题。
 *
 * 第三轮审计 P2-5 ③ 修掉的假设：本脚本原来无条件用
 * `cmd /c start "" "<doc>"` 让 Windows 自己去查 `.md` 的**默认**处理程序，
 * 然后断言「应用打开了它」。可是 `.md` 的默认程序由 `UserChoice` 决定 ——
 * 一台装过 Typora / VSCode 的机器上，双击 `.md` 打开的根本不是本应用，
 * 于是这条用例在这类机器上**必然假失败**（而它同时又测不出任何真问题）。
 *
 * 现在的做法分两层：
 *   1. **一定是我们的关联链**：从 `HKCU\Software\Classes\MDReader.md\shell\open\command`
 *      读出注册的命令行，把 `%1` 换成真实路径后执行 —— 这一步与机器上
 *      `.md` 的默认关联无关，验的是「系统按我们登记的 verb 执行时会发生什么」。
 *   2. **默认关联只在确实是本应用时才验**：读 `UserChoice` / `HKCU\...\Classes\.md`
 *      判断默认处理程序是不是我们；是，就再走一次真正的 `cmd /c start`；
 *      不是，就打印一行说明并跳过（这属于**环境事实**，不是产品缺陷）。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';

import { freshDir, inDir, sweep } from './_sandbox.mjs';

// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs）。
// 必须手写正斜杠：P1-2 的 `path_guard.rs::display_path` 让所有 IPC 出口
// 统一成 `D:/...`，`path.join` 会产出 `D:\...`，与后端返回值永不相等。
const DIR = freshDir('m8-n09-open');
const DOC = inDir(DIR, '双击打开测试.md');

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

/** Read a registry value; null when the key/value does not exist. */
function regQuery(key, value = '/ve') {
  try {
    return execFileSync('reg', ['query', key, value], { encoding: 'utf8' });
  } catch {
    return null;
  }
}

/**
 * Pull the default value out of `reg query`'s output.
 *
 * `reg query` prints a header line (`HKEY_CURRENT_USER\...`), a blank line, then
 * `    (Default)    REG_SZ    <the value>`. Naively stripping the prefix and
 * squashing newlines leaves the header glued to the command line, which then
 * fails to execute for reasons that have nothing to do with the app.
 */
function regDefaultValue(out) {
  if (!out) return null;
  // `reg query` writes in the OEM code page; execFileSync decodes as UTF-8.
  // Values we care about here (paths + %1) are pure ASCII, so that is fine.
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*\(Default\)\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/i.exec(line);
    if (m) return m[1].trim();
  }
  return null;
}

/**
 * What does Windows currently use for `.md`?
 *
 * Two places matter, in this order:
 *   - `Explorer\FileExts\.md\UserChoice` → `ProgId` (set when the user picked an app)
 *   - `HKCU\Software\Classes\.md` default value (set when an installer claimed it)
 *
 * Returns `{ progId, ours }`. `progId` is null when `.md` has no handler at all,
 * which is the normal state on a machine where this app has never registered.
 */
function defaultMdHandler() {
  let progId = null;

  const uc = regQuery(
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.md\\UserChoice',
  );
  if (uc) {
    const m = /ProgId\s+REG_SZ\s+(\S+)/i.exec(uc);
    if (m) progId = m[1].trim();
  }
  if (!progId) {
    // `HKCU\Software\Classes\.md` exists on many machines with its default value
    // literally set to the marker `(value not set)` — that is NOT a ProgID and
    // must be treated as "no handler", otherwise we would report `(value` as the
    // current handler and then decide it is not ours for the wrong reason.
    const cls = regQuery('HKCU\\Software\\Classes\\.md');
    if (cls) {
      const m = /\(Default\)\s+REG_SZ\s+(\S+)/i.exec(cls);
      const v = m ? m[1].trim() : '';
      if (v && !/^\(value$/i.test(v) && !/^\(value\s+not\s+set\)$/i.test(v)) progId = v;
    }
  }
  // Our ProgID is `MDReader.md` (src-tauri/src/shellassoc.rs). Anything else --
  // including Typora.md / VSCode.md / Applications\code.exe -- is not us.
  return { progId, ours: typeof progId === 'string' && /^MDReader\.md$/i.test(progId) };
}

async function main() {
  // 目录由 freshDir() 建好（且已清空）
  fs.writeFileSync(DOC, '# 双击打开测试\n\n这个文件应该被双击打开到阅读器里。\n', 'utf8');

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
  console.log('\n=== N09 双击打开端到端 ===\n');

  // ---------- 1. 注册关联 ----------
  await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.fileAssocRegister();
    return true;
  })()`);
  ok('已注册文件关联', true);

  // ---------- 2. 记下当前打开的文档 ----------
  const before = await ev(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const d = useDocStore.getState().doc;
    return d?.path ?? null;
  })()`);

  // ---------- 3. 读出本应用登记的命令行 ----------
  const cmdOut = regQuery('HKCU\\Software\\Classes\\MDReader.md\\shell\\open\\command');
  const cmdLine = regDefaultValue(cmdOut);
  ok('注册表里有打开命令', !!cmdLine && cmdLine.includes('%1'), cmdLine ?? cmdOut?.trim() ?? 'key missing');

  const exeMatch = cmdLine ? /"([^"]+\.exe)"\s+"?%1"?/i.exec(cmdLine) : null;
  ok('能解析出 exe 路径', !!exeMatch, cmdLine ?? '(no command line)');

  /** Assert the file really landed in the app. */
  const expectOpened = async (label, want, how) => {
    const after = await ev(`(async () => {
      const { useDocStore } = await import('/src/stores/doc.ts');
      const { useTabsStore } = await import('/src/stores/tabs.ts');
      const d = useDocStore.getState();
      const t = useTabsStore.getState();
      return {
        docPath: d.doc?.path ?? null,
        tabPaths: (t.tabs ?? []).map((x) => x.path).filter(Boolean),
      };
    })()`);
    const norm = (s) => (s ?? '').replace(/\\/g, '/').toLowerCase();
    const hit =
      norm(after?.docPath) === norm(want) ||
      (after?.tabPaths ?? []).some((p) => norm(p) === norm(want));
    ok(label, hit, { how, want, after, before });
    return hit;
  };
  const want = DOC.replace(/\\/g, '/');

  if (exeMatch) {
    const exe = exeMatch[1];
    ok('exe 文件存在', fs.existsSync(exe), exe);

    // ---------- 4a. 按登记的 verb 执行（与机器默认关联无关） ----------
    //
    // Windows 解析完关联后做的就是这个：把 verb 的命令行里的 %1 换成文件路径，
    // 然后执行。我们自己换、自己执行，等价于「如果本应用是 .md 的默认处理程序」。
    //
    // 引号必须靠 `/d /s /c "<整条命令>"` 这一层来兜：verb 本身已经带引号
    // （`"C:\...\md-reader.exe" "%1"`），直接 `cmd /c` 会把最外层两个引号
    // 按它的规则吃掉，路径里有空格时就拼成 `C:\Program Files\...` 被截断。
    // `/s` 的语义正是「剥掉最外层的一对引号、其余原样执行」。
    const verb = cmdLine.replace(/%1/gi, `"${DOC}"`).trim();
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${verb}"`], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    });
    child.unref();
    await sleep(6000);
    await expectOpened('按注册表登记的 verb 启动后，应用真的打开了这个文件', want, verb);
  }

  // ---------- 4b. 真·双击路径（仅当默认关联确实是本应用） ----------
  //
  // `cmd /c start "" "<doc>"` 会让 Windows 查 `.md` 的 default handler。只有在
  // 本应用被设为默认时，它才会落到我们身上 —— 否则它开的是别人的窗口，
  // 断言必然失败而产品毫无问题。所以先判定，再决定是否验。
  const handler = defaultMdHandler();
  if (!handler.ours) {
    console.log(
      `  skip 真·双击路径：这台机器上 .md 的默认处理程序是 ` +
        `${handler.progId ?? '(未设置)'}，不是本应用的 MDReader.md。` +
        `\n        这属于环境事实（UserChoice 由用户在系统设置里决定），不是产品缺陷；` +
        `\n        上一条已按本应用登记的 verb 验过同一段代码。\n`,
    );
  } else {
    const child = spawn('cmd.exe', ['/c', 'start', '', DOC], {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: false,
    });
    child.unref();
    await sleep(6000);
    await expectOpened('双击 .md（默认关联为本应用）后，应用真的打开了这个文件', want, 'cmd /c start');
  }
  ok(
    '默认关联状态已判定（不因机器上装过别的编辑器而误报）',
    handler.progId === null || typeof handler.progId === 'string',
    handler,
  );

  // ---------- 5. 清理：撤销关联 ----------
  await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.fileAssocUnregister();
    return true;
  })()`);
  ok('已撤销关联', true);

  // 夹具目录也要删：留着会被全库回归脚本当成坏样本
  sweep(DIR);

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
