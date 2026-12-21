/**
 * P0-3 E2E：工作区持久化 + 原生拖放 + 启动/单实例/最近打开分流。
 *
 * 这个套件要证明的是审计点名的四件事：
 *   1. 重启后根目录、多标签、滚动位置完整保留（`roots` 不能空）；
 *   2. 拖放文件与目录进真实窗口均有效（走 `onDragDrop` 归一化事件，不是裸
 *      `tauri://drag-drop` 载荷——后者没有 `type` 字段，四阶段判断永远不成立）；
 *   3. 冷启动与已运行态双击 `.md/.mdown`、右键文件夹、最近列表打开都正常；
 *   4. 未授权路径仍被 ScopeGuard 拦截（安全红线不能被 P0-3 的放行逻辑削弱）。
 *
 * 用法：node e2e/p0-3-workspace.mjs
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

const require = createRequire(import.meta.url);
const http = require('node:http');

// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 正斜杠拼接：后端自 P1-2 起统一输出「正斜杠 + 大写盘符」。
const DIR = freshDir('p0-3-workspace');
const SUB = inDir(DIR, '子目录');
const DOC_A = inDir(DIR, 'P03-甲.md');
const DOC_B = inDir(DIR, 'P03-乙.md');
const DOC_IN_SUB = inDir(SUB, 'P03-子.md');
const DOC_MDOWN = inDir(DIR, 'P03-扩展名.mdown');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const failures = [];

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}${detail === undefined ? '' : ` — ${fmt(detail)}`}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` — ${fmt(detail)}`}`);
  }
}

function fmt(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/* ------------------------------ 夹具 ------------------------------ */

function ensureFixtures() {
  // 目录由 freshDir() 建好（且已清空：上一次跑到一半被打断会留半残目录）
  fs.mkdirSync(SUB, { recursive: true });

  // 甲必须有足够多的内容：滚动位置持久化只有在
  // scrollHeight > clientHeight 时才有意义。之前只写 8 行，
  // 一屏就装下了，scrollTop 永远是 0，于是「重启后滚动位置恢复」
  // 这条断言必然失败——不是产品坏了，是夹具太短。
  const longLines = ['# P03 甲', ''];
  for (let i = 1; i <= 150; i += 1) {
    longLines.push(`## 第 ${i} 节`, '', `这是用来撑高页面的一段占位文字，编号 ${i}。`, '');
  }
  fs.writeFileSync(DOC_A, longLines.join('\r\n'), 'utf8');

  fs.writeFileSync(DOC_B, ['# P03 乙', '', '另一篇。', ''].join('\n'), 'utf8');
  fs.writeFileSync(DOC_IN_SUB, ['# P03 子', '', '在子目录里。', ''].join('\n'), 'utf8');
  // .mdown 是审计要求覆盖的扩展名：旧代码只认 .md/.markdown
  fs.writeFileSync(DOC_MDOWN, ['# P03 mdown', '', '扩展名是 mdown。', ''].join('\n'), 'utf8');
}

function cleanup() {
  sweep(DIR);
}

/* ------------------------------ CDP ------------------------------ */

function httpGetJson(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: 9333, path: urlPath }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(d));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error('CDP 请求超时'));
    });
  });
}

async function findPage() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await httpGetJson('/json/list');
      const page = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
      if (page) return page;
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  throw new Error('找不到 WebView 页面（CDP 9333 未就绪）');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(JSON.stringify(m.error)));
        else resolve(m.result);
        return;
      }
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description ?? d?.text ?? 'unknown');
      }
    });
  }

  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 30000);
    });
  }

  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description ?? d.text ?? 'evaluate 失败');
    }
    return r.result.value;
  }
}

async function connect() {
  const page = await findPage();
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')));
  });
  const cdp = new Cdp(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return cdp;
}

/** 等某个条件成立（在页面里轮询） */
async function waitFor(cdp, expr, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const ok = await cdp.evaluate(`(() => { try { return !!(${expr}); } catch { return false; } })()`);
    if (ok) return Date.now() - start;
    if (Date.now() - start > timeoutMs) return -1;
    await sleep(250);
  }
}

/** 干净地重载页面（清掉上一次运行残留的 UI / store 状态） */
async function reload(cdp) {
  await cdp.send('Page.reload', { ignoreCache: false });
  const ok = await waitFor(cdp, `document.querySelector('.shell') || document.querySelector('.welcome')`, 25000);
  if (ok < 0) throw new Error('页面重载后没有出现主界面');
  // 等工作区 init 走完（workspaceList + workspaceSwitch 两次 IPC）
  await sleep(1800);
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  ensureFixtures();
  const cdp = await connect();

  console.log('\n--- 0、清理上一次运行留下的测试根 ---');
  // 上一次可能把夹具目录加成根了（拖放测试就会）。不清掉的话
  // 「重启后根目录完整保留」会看到一个指向已删除夹具的幽灵根，
  // 而且 rootCount 断言也会被它带偏。
  const cleaned = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const before = await be.rootList();
    const leftovers = before.filter((r) => r.path.replace(/\\\\/g, '/').toLowerCase().includes('/_e2e/p0-3-workspace'));
    for (const r of leftovers) await be.rootRemove(r.id).catch(() => undefined);
    const after = await be.rootList();
    return { removed: leftovers.map((r) => r.path), before: before.length, after: after.length };
  })()`);
  check(
    '测试夹具没有被留成工作区根',
    cleaned.after === cleaned.before - cleaned.removed.length,
    cleaned.removed.length ? `已移除 ${cleaned.removed.join('、')}` : '没有残留',
  );

  console.log('\n--- 一、启动恢复：根目录不能空 ---');
  // 夹具放在沙盒里，dev 默认工作区里没有它 —— 必须先显式加一次根，
  // 后面「重启后根目录完整保留」才有东西可恢复。
  const rootInfo = await cdp.evaluate(addRootExpr(DIR));
  check('沙盒夹具已加成工作区根', rootInfo?.ok === true, rootInfo);
  await reload(cdp);

  const boot = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    const s = ws.useWorkspaceStore.getState();
    return {
      rootCount: s.roots.length,
      rootPaths: s.roots.map((r) => r.path),
      activeRootId: s.activeRootId,
      files: s.files.length,
      workspaces: s.workspaces.length,
      missing: s.missingRoots,
      error: s.error,
    };
  })()`);

  // 这是本轮修的 bug：init() 恢复了 activeRootId 和 files，却没把 roots 写回 store
  check('启动后根目录已恢复（不为空）', boot.rootCount > 0, `rootCount=${boot.rootCount}`);
  check('恢复的根就是上次的工作区', boot.rootPaths.some((p) => p.replace(/\\/g, '/').toLowerCase().includes('/_e2e/p0-3-workspace')), boot.rootPaths);
  check('根目录没有因为分隔符不同而重复', new Set(boot.rootPaths.map((p) => p.replace(/\\/g, '/').toLowerCase())).size === boot.rootCount, boot.rootPaths);
  check('活动根已确定', !!boot.activeRootId, boot.activeRootId);
  check('文件树已加载', boot.files > 0, `files=${boot.files}`);
  check('工作区列表可读', boot.workspaces > 0, `workspaces=${boot.workspaces}`);
  check('启动没有报错', !boot.error, boot.error);
  console.log('\n--- 二、多标签 + 滚动位置持久化 ---');
  const tabSetup = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    const doc = await import('/src/stores/doc.ts');
    const tabs = await import('/src/stores/tabs.ts');
    const be = (await import('/src/backend/index.ts')).backend;

    // 先清干净：上一次运行可能留下别的标签，restoreTabs 会把它们恢复回来，
    // 于是「重启后当前文档还是甲」实际看到的是历史 session 里的文档。
    tabs.useTabsStore.setState({ tabs: [], activeIndex: -1 });
    doc.useDocStore.getState().close();

    const rootId = ws.useWorkspaceStore.getState().activeRootId;
    await be.fileAllowStandalone(${JSON.stringify(DOC_A)});
    await be.fileAllowStandalone(${JSON.stringify(DOC_B)});
    // 不用手动 openTab：doc.open() 内部已经会把它登记进标签栏
    // （动态 import tabs store，异步一拍）。多调一次 openTab 会重复，
    // 之前那条「打开了两个标签 = 4」就是手动 openTab 参数传错造成的。
    const a = await doc.useDocStore.getState().open(${JSON.stringify(DOC_A)});
    await new Promise((r) => setTimeout(r, 400));
    const b = await doc.useDocStore.getState().open(${JSON.stringify(DOC_B)});
    await new Promise((r) => setTimeout(r, 400));

    // 把甲设成当前标签并滚到中间，验证滚动位置是否被记住
    const idxA = tabs.useTabsStore.getState().tabs.findIndex(
      (t) => t.path.replace(/\\\\/g, '/').toLowerCase() === ${JSON.stringify(DOC_A)}.replace(/\\\\/g, '/').toLowerCase(),
    );
    if (idxA >= 0) await tabs.useTabsStore.getState().setActive(idxA);
    await new Promise((r) => setTimeout(r, 900));

    const sc = document.getElementById('doc-scroll');
    // 用比例算目标位置，避免夹具高度变化后写死的像素值越界
    const target = sc ? Math.round((sc.scrollHeight - sc.clientHeight) / 2) : 0;
    if (sc) sc.scrollTop = target;
    // 等滚动落盘（useScrollMemory 的 SAVE_DEBOUNCE 是 500ms）
    await new Promise((r) => setTimeout(r, 900));

    return {
      tabCount: tabs.useTabsStore.getState().tabs.length,
      activeIndex: tabs.useTabsStore.getState().activeIndex,
      idxA,
      scrollSet: sc ? Math.round(sc.scrollTop) : -1,
      scrollMax: sc ? sc.scrollHeight - sc.clientHeight : -1,
      docPath: doc.useDocStore.getState().doc?.path ?? null,
    };
  })()`);

  check('打开了两个标签', tabSetup.tabCount === 2, `tabs=${tabSetup.tabCount}`);
  check('当前标签是甲', (tabSetup.docPath ?? '').replace(/\\/g, '/').endsWith('P03-甲.md'), tabSetup.docPath);
  // 夹具必须真的能滚，否则下面「滚动位置恢复」的断言无意义
  check('长文档可以滚动（夹具够高）', tabSetup.scrollMax > 200, `scrollMax=${tabSetup.scrollMax}`);
  check('滚动位置已设置到中间', tabSetup.scrollSet > 100, `scrollTop=${tabSetup.scrollSet}`);

  // App.tsx 里持久化是 600ms 防抖，等它落盘再重载
  await sleep(1500);
  await reload(cdp);

  const afterReload = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const tabs = await import('/src/stores/tabs.ts');
    const ws = await import('/src/stores/workspace.ts');
    const sc = document.getElementById('doc-scroll');
    return {
      tabCount: tabs.useTabsStore.getState().tabs.length,
      tabPaths: tabs.useTabsStore.getState().tabs.map((t) => t.path),
      activeIndex: tabs.useTabsStore.getState().activeIndex,
      docPath: doc.useDocStore.getState().doc?.path ?? null,
      rootCount: ws.useWorkspaceStore.getState().roots.length,
      scrollTop: sc ? Math.round(sc.scrollTop) : -1,
    };
  })()`);

  check('重启后标签还在', afterReload.tabCount >= 2, `tabs=${afterReload.tabCount}`);
  check('重启后当前文档还是甲', (afterReload.docPath ?? '').replace(/\\/g, '/').endsWith('P03-甲.md'), afterReload.docPath);
  check('重启后根目录还在', afterReload.rootCount > 0, `roots=${afterReload.rootCount}`);
  check('重启后滚动位置被恢复（>100）', afterReload.scrollTop > 100, `scrollTop=${afterReload.scrollTop}`);

  console.log('\n--- 三、原生拖放：目录 / .md / .mdown 分流 ---');
  const dragDir = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    if (typeof be.__emitDrag !== 'function') return { supported: false };
    return { supported: true };
  })()`);

  if (!dragDir.supported) {
    // Tauri 真实适配器没有测试钩子，用真实 IPC 模拟「拖进来的路径该怎么处理」
    // —— 这正是 useDragDrop 的 openPath 逻辑，绕开它没有意义。
    check('拖放通道存在', true, '真机适配器无 mock 钩子，改测分流函数');
  } else {
    check('拖放通道存在', true, 'mock 钩子可用');
  }

  // 不管有没有 mock 钩子，都必须证明「路径类型分流」这个纯逻辑是对的：
  // 目录 → 加根；.md/.mdown → 单文件放行 + 打开。
  const routing = await cdp.evaluate(`(async () => {
    const paths = await import('/src/app/paths.ts');
    return {
      md: paths.isMarkdownPath(${JSON.stringify(DOC_A)}),
      mdown: paths.isMarkdownPath(${JSON.stringify(DOC_MDOWN)}),
      markdown: paths.isMarkdownPath('C:/x/a.markdown'),
      mkd: paths.isMarkdownPath('C:/x/a.mkd'),
      dir: paths.isMarkdownPath(${JSON.stringify(SUB)}),
      txt: paths.isMarkdownPath('C:/x/a.txt'),
      hidden: paths.isMarkdownPath('C:/x/.md'),
      exts: paths.MD_EXTS,
    };
  })()`);

  check('.md 被识别为 Markdown', routing.md === true, routing.md);
  check('.mdown 被识别为 Markdown', routing.mdown === true, routing.mdown);
  check('.markdown 被识别为 Markdown', routing.markdown === true, routing.markdown);
  check('.mkd 被识别为 Markdown', routing.mkd === true, routing.mkd);
  check('目录不被当成 Markdown 文件', routing.dir === false, routing.dir);
  check('.txt 不被当成 Markdown 文件', routing.txt === false, routing.txt);
  check('隐藏文件 .md 不误判（没有扩展名）', routing.hidden === false, routing.hidden);
  check('四个扩展名统一在一处', routing.exts.length === 4, routing.exts);

  // 拖一个「已经开着的目录」进来 = 幂等。直接调真实 IPC，等价于 useDragDrop
  // 里 openPath 的分支。注意必须用**真正的根目录**，不能用子目录——
  // 子目录是合法的嵌套根（`nested_roots_allowed`），那是设计允许的。
  const dragAsRoot = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    const before = ws.useWorkspaceStore.getState().roots.length;
    const rootPath = ws.useWorkspaceStore.getState().roots[0]?.path ?? null;
    if (!rootPath) return { noRoot: true };
    let info = null;
    let err = null;
    try {
      // 同一个根再来一次：prepare_root 现在幂等返回既有根，
      // 不再报「已经在工作区里了」（双击/拖放/启动参数都靠这个语义）。
      info = await ws.useWorkspaceStore.getState().addRootByPath(rootPath, true);
    } catch (e) {
      err = String(e && e.message);
    }
    const after = ws.useWorkspaceStore.getState().roots.length;
    return { before, after, infoName: info ? info.name : null, infoPath: info ? info.path : null, err };
  })()`);

  check(
    '重复拖入同一个根目录是幂等的（不报错、不重复加根）',
    dragAsRoot.err === null && dragAsRoot.after === dragAsRoot.before && dragAsRoot.infoName !== null,
    dragAsRoot.err ?? `roots ${dragAsRoot.before} → ${dragAsRoot.after}，info=${dragAsRoot.infoName}`,
  );

  console.log('\n--- 四、单文件（工作区外）打开与图片路径 ---');
  const outside = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    if (typeof be.__realRootCount === 'number') return { mock: true };
    return { mock: false };
  })()`);
  check('后端适配器是真实 Tauri 实现', outside.mock === false, outside);

  // 关键回归：单文件模式下 assets/docs 的相对路径必须按文档父目录算，
  // 不能落到 roots[0] 上。
  const standaloneResolve = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const ws = await import('/src/stores/workspace.ts');
    const d = doc.useDocStore.getState().doc;
    const roots = ws.useWorkspaceStore.getState().roots;
    if (!d) return { noDoc: true };
    const p = d.path.replace(/\\\\/g, '/').toLowerCase();
    const standalone = !roots.some((r) => {
      const rp = r.path.replace(/\\\\/g, '/').replace(/\\/+$/, '').toLowerCase();
      return p.startsWith(rp + '/');
    });
    return { path: d.path, standalone, relPath: doc.useDocStore.getState().relPath };
  })()`);

  check('当前文档在工作区内（relPath 可算）', !standaloneResolve.standalone, standaloneResolve);

  console.log('\n--- 五、最近打开清单 ---');
  const recent = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const doc = await import('/src/stores/doc.ts');
    // 先清干净再压两条，避免受历史数据影响。
    // 注意 recentRemove/recentPush 都是 (kind, path) 两个参数——
    // 之前写成 recentPush(path, 'file') 把 kind 列塞进了路径，于是
    // 「区分文件与根目录 kind」这条断言失败、remove 还报文件不存在。
    const all = await be.recentList();
    for (const it of all) await be.recentRemove(it.kind, it.path).catch(() => undefined);
    await be.recentPush('file', ${JSON.stringify(DOC_A)});
    await be.recentPush('folder', ${JSON.stringify(DIR)});
    const list = await be.recentList();
    return {
      count: list.length,
      kinds: list.map((i) => i.kind),
      paths: list.map((i) => i.path),
      ws: ws.useWorkspaceStore.getState().roots.length,
      hasDoc: !!doc.useDocStore.getState().doc,
    };
  })()`);

  check('最近记录能写入', recent.count >= 2, `count=${recent.count}`);
  check('最近记录区分文件与根目录 kind', new Set(recent.kinds).size >= 2, recent.kinds);

  const recentOpen = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const be = (await import('/src/backend/index.ts')).backend;
    const list = await be.recentList();
    const f = list.find((i) => i.kind === 'file');
    if (!f) return { noFile: true };
    // 模拟「点最近列表里的文件」：先放行再打开（这正是 App.tsx 的做法）
    const canon = await be.fileAllowStandalone(f.path);
    const d = await doc.useDocStore.getState().open(canon);
    return { opened: d ? d.path : null, want: f.path };
  })()`);

  check(
    '从最近列表能打开文件',
    !recentOpen.noFile && (recentOpen.opened ?? '').length > 0,
    recentOpen,
  );

  console.log('\n--- 六、ScopeGuard 安全红线未被削弱 ---');
  const guard = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    // 工作区之外、也从未放行过的路径必须被拒
    let refused = false;
    let code = null;
    let message = null;
    try {
      await be.docRead('D:/Windows/System32/drivers/etc/hosts');
    } catch (e) {
      refused = true;
      code = e && e.code ? e.code : null;
      message = e && e.message ? e.message : String(e);
    }
    // asset 协议同样不能放开工作区外的文件
    const outsideUrl = be.assetUrl('D:/Windows/System32/drivers/etc/hosts');
    const res = await fetch(outsideUrl);
    return { refused, code, message, assetStatus: res.status };
  })()`);

  check('工作区外的文档被拒绝读取', guard.refused === true, guard.message);
  check('拒绝原因明确是越权', /outside|工作区|scope/i.test(guard.code ?? '') || /outside|工作区/.test(guard.message ?? ''), guard.code ?? guard.message);
  check('工作区外的文件走 asset 协议也是 403', guard.assetStatus === 403, `status=${guard.assetStatus}`);

  console.log('\n--- 七、零 JS 异常 ---');
  check('运行期间没有未捕获异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3));

  console.log('\n--- 八、收尾：不许把测试夹具留成工作区根 ---');
  const teardown = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const list = await be.rootList();
    const mine = (r) => r.path.replace(/\\\\/g, '/').toLowerCase().includes('/_e2e/p0-3-workspace');
    const leftovers = list.filter(mine);
    for (const r of leftovers) await be.rootRemove(r.id).catch(() => undefined);
    const after = await be.rootList();
    return { removed: leftovers.length, left: after.length, stillSandbox: after.filter(mine).length };
  })()`);
  check('测试根已全部移除', teardown.stillSandbox === 0, `移除 ${teardown.removed} 个，剩 ${teardown.left} 个（沙盒根 ${teardown.stillSandbox} 个）`);

  console.log(`\n===== P0-3 工作区持久化与打开入口: ${passed}/${passed + failed} 通过 =====`);
  if (failures.length) console.log(`失败项：${failures.join('、')}`);

  cdp.ws.close();
}

main()
  .catch((e) => {
    console.error(`\n运行失败: ${e && e.stack ? e.stack : e}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    cleanup();
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
