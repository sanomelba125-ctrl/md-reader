/**
 * N05 搜索增强验收：作用域 / 正则 / 全词。
 *
 * 造一个有区分度的夹具，验证三种能力真的按预期筛选：
 * 1. 作用域：root / workspace / file 三种范围结果数不同
 * 2. 正则：`W\d+` 能命中，关掉就按字面量搜
 * 3. 全词：搜 `Java` 在开启全词后不会命中 `JavaScript`
 */
import fs from 'node:fs';
import http from 'node:http';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 必须手写正斜杠：`path_guard.rs::display_path` 让所有 IPC 出口
// 统一成 `D:/...`，`path.join` 会产出 `D:\...`，与后端返回值永不相等。
const DIR = freshDir('m3-n05');
const A = inDir(DIR, '搜索甲.md');
const B = inDir(DIR, '搜索乙.md');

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

async function main() {
  // 目录由 freshDir() 建好
  // 甲：有 Java 和 JavaScript，有两个 W\d 形式的编号
  fs.writeFileSync(
    A,
    '# 搜索甲\n\nJava 是一门语言。\nJavaScript 是另一门语言。\nWeek1 和 Week2 都在这里。\n',
    'utf8',
  );
  // 乙：只有 Java
  fs.writeFileSync(B, '# 搜索乙\n\n这里只提到 Java 一次。\n', 'utf8');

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
      }, 40000);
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
  console.log('\n=== N05 搜索增强 E2E ===\n');

  // searchQuery 要 activeRootId，索引也按根扫：沙盒目录必须先成为工作区根
  const rootInfo = await ev(addRootExpr(DIR));
  ok('沙盒夹具目录已成为工作区根', rootInfo?.ok === true, rootInfo);
  await sleep(2500);

  // 索引是懒建的：先搜一次触发构建，确认夹具真的进去了再往下断言。
  // 不这样做的话，第一次搜索可能扫不到新建的文件，
  // 后面所有"命中甲/乙"的断言都会假失败。
  for (let i = 0; i < 6; i++) {
    const probe = await ev(`(async () => {
      const { backend } = await import('/src/backend/index.ts');
      const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
      const rootId = useWorkspaceStore.getState().activeRootId;
      const r = await backend.searchQuery({ rootId, q: '搜索甲', scope: 'workspace', opts: {} });
      return r.files.length;
    })()`);
    if (probe > 0) break;
    await sleep(1200);
  }

  // 打开甲，让 file 作用域有目标
  await ev(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(A)});
    return true;
  })()`);
  await sleep(1500);

  /** 跑一次搜索，只关心夹具文件的命中情况 */
  const search = (q, scope, opts) =>
    ev(`(async () => {
      const { backend } = await import('/src/backend/index.ts');
      const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
      const { useDocStore } = await import('/src/stores/doc.ts');
      const rootId = useWorkspaceStore.getState().activeRootId;
      const cur = useDocStore.getState().doc?.path ?? null;
      // searchQuery 收单个对象参数，不是位置参数
      const r = await backend.searchQuery({
        rootId,
        q: ${JSON.stringify(q)},
        scope: ${JSON.stringify(scope)},
        opts: ${JSON.stringify(opts)},
        current: cur,
      });
      // 真实笔记很多，结果会被 limit 截断；只看夹具自己的条目
      const fx = r.files.filter((f) => f.name.includes('搜索甲') || f.name.includes('搜索乙'));
      return {
        total: r.total,
        files: r.files.length,
        allNames: r.files.map((f) => f.name),
        fxNames: fx.map((f) => f.name),
        fxHits: fx.reduce((n, f) => n + f.count, 0),
        jiaCount: r.files.find((f) => f.name.includes('搜索甲'))?.count ?? 0,
        yiCount: r.files.find((f) => f.name.includes('搜索乙'))?.count ?? 0,
      };
    })()`);

  // ---------- 1. 基础搜索 ----------
  // 夹具只有甲乙两个文件，这里断言"夹具甲被命中"即可；
  // 乙单独用精确查询验证（不同关键词，互不干扰）。
  const base = await search('搜索甲', 'workspace', {});
  ok('基础搜索能命中夹具甲', (base?.fxNames ?? []).some((n) => n.includes('搜索甲')), base?.fxNames);

  const baseB = await search('这里只提到', 'workspace', {});
  ok('基础搜索能命中夹具乙', (baseB?.fxNames ?? []).some((n) => n.includes('搜索乙')), baseB?.fxNames);

  // ---------- 2. 作用域 ----------
  // file 作用域只搜当前打开的文件。用夹具甲里独有的句子。
  const scopeFile = await search('另一门语言', 'file', {});
  ok('file 作用域只搜当前文件（1 个文件）', (scopeFile?.files ?? 0) === 1, scopeFile);
  ok(
    'file 作用域命中的是当前打开的甲',
    (scopeFile?.fxNames ?? [])[0]?.includes('搜索甲') === true,
    scopeFile?.fxNames,
  );

  const scopeWorkspace = await search('另一门语言', 'workspace', {});
  ok('workspace 作用域也能命中', (scopeWorkspace?.files ?? 0) >= 1, scopeWorkspace);
  ok(
    'file 作用域结果不多于 workspace',
    (scopeFile?.files ?? 0) <= (scopeWorkspace?.files ?? 0),
    { file: scopeFile?.files, workspace: scopeWorkspace?.files },
  );

  const scopeRoot = await search('搜索甲', 'root', {});
  ok(
    'root 作用域也包含夹具甲',
    (scopeRoot?.fxNames ?? []).some((n) => n.includes('搜索甲')),
    scopeRoot?.fxNames,
  );

  // ---------- 3. 正则 ----------
  // 断言只看**夹具文件**的命中情况，不要期望全局数字
  // （搜索范围是整个工作区，可能还有其他根的文件命中同一模式）。
  const asLiteral = await search('Week\\d+', 'workspace', { regex: false });
  ok(
    '关掉正则时按字面量搜（夹具一个都不命中）',
    (asLiteral?.fxNames ?? []).length === 0,
    asLiteral?.fxNames,
  );

  const asRegex = await search('Week\\d+', 'workspace', { regex: true });
  ok(
    '开启正则后命中夹具甲',
    (asRegex?.fxNames ?? []).some((n) => n.includes('搜索甲')),
    asRegex?.fxNames,
  );
  // 注意：count 是**命中行数**，不是命中次数。甲里 Week1/Week2 在同一行，
  // 所以 count=1 是对的；要验证"两处"得看 ranges 的个数。
  const regexRanges = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    const rootId = useWorkspaceStore.getState().activeRootId;
    const r = await backend.searchQuery({ rootId, q: 'Week\\\\d+', scope: 'workspace', opts: { regex: true }, current: null });
    const f = r.files.find((x) => x.name.includes('搜索甲'));
    if (!f) return null;
    return f.hits.reduce((n, h) => n + h.ranges.length, 0);
  })()`);
  ok('正则在夹具甲里匹配到 2 处（Week1 / Week2）', regexRanges === 2, regexRanges);

  // ---------- 4. 全词 ----------
  // 只看夹具甲：它同时含 Java 和 JavaScript，
  // 开全词后 JavaScript 应该被排除，命中数从 2 降到 1。
  const jiaLoose = await search('Java', 'workspace', { wholeWord: false });
  const jiaStrict = await search('Java', 'workspace', { wholeWord: true });
  ok('夹具甲里 Java 出现 2 次（含 JavaScript）', jiaLoose?.jiaCount === 2, jiaLoose?.jiaCount);
  ok(
    '开启全词后 JavaScript 被排除（2 → 1）',
    jiaStrict?.jiaCount === 1,
    { loose: jiaLoose?.jiaCount, strict: jiaStrict?.jiaCount },
  );

  // ---------- 5. 正则 + 全词组合 ----------
  const combo = await search('Java', 'workspace', { regex: false, wholeWord: true });
  ok('组合选项不报错', typeof combo?.files === 'number', combo);

  // ---------- 6. 非法正则要优雅处理 ----------
  const bad = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    const rootId = useWorkspaceStore.getState().activeRootId;
    try {
      const r = await backend.searchQuery({ rootId, q: '([unclosed', scope: 'workspace', opts: { regex: true }, current: null });
      return { threw: false, total: r.total };
    } catch (e) {
      return { threw: true, err: String(e) };
    }
  })()`);
  ok(
    '非法正则不崩溃（报错或返回空）',
    bad?.threw === true || bad?.total === 0,
    bad,
  );

  ok('全程无 JS 异常', exceptions.length === 0, exceptions.slice(0, 3));

  // 收尾：先摘根再删目录，否则下次启动会把它记成 missingRoot
  try {
    await ev(removeRootExpr(DIR));
  } catch {
    /* 页面已经崩了也不能留下沙盒残留 */
  }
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
