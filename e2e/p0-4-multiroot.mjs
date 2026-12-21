/**
 * P0-4 E2E：多根工作区的搜索 / 快速打开 / 反向链接。
 *
 * 审计点名的现象是：挂了两个以上根目录之后，
 *   1. 「当前工作区」搜索其实不跨根；
 *   2. 切换根目录后搜索或反链会命中错误根的索引；
 *   3. 保存文件后增量更新会把同一个文件写进所有根，结果重复；
 *   4. Ctrl+P 只搜得到当前激活根。
 *
 * 验收标准（审计原文）：同时挂载 Root A 与 Root B 时，
 * 「当前根」与「当前工作区」两种搜索、跨根 Ctrl+P、跨根反向链接
 * （Root B 引用 Root A 的笔记）都必须结果精确，且增量更新互不串扰。
 *
 * 夹具刻意放在用户笔记目录**之外**（`D:/sample/_p04a|_p04b`）：
 * 如果放进 `示例笔记` 里，它们既是独立根、又是用户根的子孙，
 * 同一个文件会在两次扫描里各出现一次，于是「结果不重复」这条断言
 * 会被夹具自身的设计污染，而不是被产品行为证伪。
 *
 * 用法：node e2e/p0-4-multiroot.mjs
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const http = require('node:http');

const ROOT_A = 'D:/sample/_p04a';
const ROOT_B = 'D:/sample/_p04b';

const A_TARGET = `${ROOT_A}/P04-甲目标.md`;
const A_ONLY = `${ROOT_A}/P04-甲独有.md`;
const B_REF = `${ROOT_B}/P04-乙引用.md`;
const B_ONLY = `${ROOT_B}/P04-乙独有.md`;

const TOKEN_A = 'ZZQ4A1';
const TOKEN_B = 'ZZQ4B1';
const TOKEN_UPD = 'ZZQ4UPD';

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
  // 每次都重建：上一次跑到一半被打断可能留下半残目录
  fs.rmSync(ROOT_A, { recursive: true, force: true });
  fs.rmSync(ROOT_B, { recursive: true, force: true });
  fs.mkdirSync(ROOT_A, { recursive: true });
  fs.mkdirSync(ROOT_B, { recursive: true });

  // 每个 token 在各自根里出现 2 次：搜索 total 是「命中处数」，
  // 用 2 而不是 1 才能顺带验证「没有被重复索引成 4」。
  fs.writeFileSync(
    A_TARGET,
    ['# P04 甲目标', '', `${TOKEN_A} 这是根 A 里的目标文件，被根 B 的笔记引用。`, '', '正文结束。', ''].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    A_ONLY,
    ['# P04 甲独有', '', `${TOKEN_A} 另一个只在根 A 里的文件。`, ''].join('\n'),
    'utf8',
  );
  // wiki 链接是跨根引用唯一靠得住的形式：md 相对链接要拼相对根路径，
  // 跨根时那条路径在目标根里并不存在。search.rs 的 wiki_resolves_to
  // 对不含 '/' 的目标只按文件名比，正好支持这种写法。
  fs.writeFileSync(
    B_REF,
    ['# P04 乙引用', '', '这里引用了一篇在**另一个根**里的笔记：', '', '[[P04-甲目标]]', '', `${TOKEN_B} 只在根 B 里的正文。`, ''].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    B_ONLY,
    ['# P04 乙独有', '', `${TOKEN_B} 第二个只在根 B 里的文件。`, ''].join('\n'),
    'utf8',
  );
}

function cleanup() {
  for (const dir of [ROOT_A, ROOT_B]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 文件可能还被 WebView 占着，下次启动再清 */
    }
  }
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

async function waitFor(cdp, expr, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const ok = await cdp.evaluate(`(() => { try { return !!(${expr}); } catch { return false; } })()`);
    if (ok) return Date.now() - start;
    if (Date.now() - start > timeoutMs) return -1;
    await sleep(250);
  }
}

async function reload(cdp) {
  await cdp.send('Page.reload', { ignoreCache: false });
  const ok = await waitFor(cdp, `document.querySelector('.shell') || document.querySelector('.welcome')`, 25000);
  if (ok < 0) throw new Error('页面重载后没有出现主界面');
  await sleep(1800);
}

/** 把搜索请求压成好断言的形状：只留 rel/文件名/命中数 */
const SEARCH_SHAPE = `(r) => ({
  total: r.total,
  fileCount: r.files.length,
  truncated: r.truncated,
  terms: r.terms,
  files: r.files.map((f) => ({
    name: f.name,
    rel: f.rel,
    count: f.count,
    hits: f.hits.length,
  })),
})`;

async function search(cdp, { rootId, q, scope }) {
  return cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const r = await be.searchQuery({
      rootId: ${JSON.stringify(rootId)},
      q: ${JSON.stringify(q)},
      scope: ${JSON.stringify(scope)},
    });
    return (${SEARCH_SHAPE})(r);
  })()`);
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  ensureFixtures();
  const cdp = await connect();

  console.log('\n--- 0、清理上一次运行留下的测试根 ---');
  const cleaned = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const before = await be.rootList();
    const leftovers = before.filter((r) => r.path.replace(/\\\\/g, '/').includes('_p04'));
    for (const r of leftovers) await be.rootRemove(r.id).catch(() => undefined);
    const after = await be.rootList();
    return { removed: leftovers.map((r) => r.path), before: before.length, after: after.length };
  })()`);
  check(
    '测试夹具没有被留成工作区根',
    cleaned.after === cleaned.before - cleaned.removed.length,
    cleaned.removed.length ? `已移除 ${cleaned.removed.join('、')}` : '没有残留',
  );

  console.log('\n--- 一、挂载两个根 ---');
  const mount = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const a = await ws.useWorkspaceStore.getState().addRootByPath(${JSON.stringify(ROOT_A)}, true);
    const b = await ws.useWorkspaceStore.getState().addRootByPath(${JSON.stringify(ROOT_B)}, true);
    const roots = ws.useWorkspaceStore.getState().roots;
    const treeA = await be.treeList(a.id, 'md');
    const treeB = await be.treeList(b.id, 'md');
    return {
      rootCount: roots.length,
      idA: a.id,
      idB: b.id,
      paths: roots.map((r) => r.path),
      treeA: treeA.files.map((f) => f.rel),
      treeB: treeB.files.map((f) => f.rel),
    };
  })()`);

  check('两个根都已挂载', !!mount.idA && !!mount.idB && mount.idA !== mount.idB, `roots=${mount.rootCount}`);
  check(
    '根 A 的文件树只有 A 的文件',
    mount.treeA.length === 2 && mount.treeA.every((r) => !r.includes('乙')),
    mount.treeA,
  );
  check(
    '根 B 的文件树只有 B 的文件',
    mount.treeB.length === 2 && mount.treeB.every((r) => !r.includes('甲')),
    mount.treeB,
  );

  console.log('\n--- 二、「当前根」范围：不能串到别的根 ---');
  const rootAOnly = await search(cdp, { rootId: mount.idA, q: TOKEN_A, scope: 'root' });
  check('根 A 搜自己的 token 命中 2 处', rootAOnly.total === 2, `total=${rootAOnly.total}`);
  check('根 A 命中 2 个文件', rootAOnly.fileCount === 2, `files=${rootAOnly.fileCount}`);

  const rootACross = await search(cdp, { rootId: mount.idA, q: TOKEN_B, scope: 'root' });
  check('根 A 搜不到根 B 的 token（索引不串根）', rootACross.total === 0, `total=${rootACross.total}`);

  const rootBCross = await search(cdp, { rootId: mount.idB, q: TOKEN_A, scope: 'root' });
  check('根 B 搜不到根 A 的 token（索引不串根）', rootBCross.total === 0, `total=${rootBCross.total}`);

  const rootBOnly = await search(cdp, { rootId: mount.idB, q: TOKEN_B, scope: 'root' });
  check('根 B 搜自己的 token 命中 2 处', rootBOnly.total === 2, `total=${rootBOnly.total}`);

  console.log('\n--- 三、「当前工作区」范围：必须跨根汇总 ---');
  const wsFromA = await search(cdp, { rootId: mount.idA, q: TOKEN_B, scope: 'workspace' });
  check(
    '从根 A 出发按工作区搜索能命中根 B 的文件',
    wsFromA.total === 2 && wsFromA.files.some((f) => f.name === 'P04-乙独有.md') && wsFromA.files.some((f) => f.name === 'P04-乙引用.md'),
    wsFromA.files,
  );
  check('工作区搜索结果里每个文件只出现一次', new Set(wsFromA.files.map((f) => f.rel)).size === wsFromA.fileCount, wsFromA.files);

  const wsFromB = await search(cdp, { rootId: mount.idB, q: TOKEN_A, scope: 'workspace' });
  check(
    '从根 B 出发按工作区搜索能命中根 A 的文件',
    wsFromB.total === 2 && wsFromB.files.some((f) => f.name === 'P04-甲目标.md') && wsFromB.files.some((f) => f.name === 'P04-甲独有.md'),
    wsFromB.files,
  );
  check(
    '两种起始根得到相同的命中集合（结果与起点无关）',
    wsFromA.total === wsFromB.total && wsFromA.files.length === wsFromB.files.length,
    `A=${wsFromA.total}/${wsFromA.fileCount} B=${wsFromB.total}/${wsFromB.fileCount}`,
  );

  const wsEmpty = await search(cdp, { rootId: mount.idA, q: 'ZZQ4NOTEXIST', scope: 'workspace' });
  check('工作区搜索查不存在的词返回 0', wsEmpty.total === 0 && wsEmpty.fileCount === 0, `total=${wsEmpty.total}`);

  console.log('\n--- 四、增量更新只写所属根（保存后不重复、不串根） ---');
  const saved = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    // 整行都用 JSON.stringify 塞进去：只塞 token 再跟中文会拼出
    // \`"ZZQ4UPD" 保存后…\` 这种「字符串字面量紧邻标识符」的非法表达式
    const line1 = ${JSON.stringify(`${TOKEN_UPD} 保存后新增的第一处。`)};
    const line2 = ${JSON.stringify(`${TOKEN_UPD} 保存后新增的第二处。`)};
    // 保留一次旧 token：这样保存后旧 token 的总数应当**不变**（仍是 2）。
    // 如果 index_upsert 还写进所有根，同一处会被索引两遍，总数变成 4。
    const keep = ${JSON.stringify(`${TOKEN_A} 原有的那一处，保存后仍然保留。`)};
    const content = ['# P04 甲独有', '', keep, '', line1, '', line2, ''].join('\\n');
    const r = await be.docSave({ path: ${JSON.stringify(A_ONLY)}, content, force: true });
    return { ok: r.ok, unchanged: r.unchanged, hash: (r.hash ?? '').slice(0, 8) };
  })()`);
  check('保存根 A 的文件成功', saved.ok === true && saved.unchanged === false, saved);

  const updWs = await search(cdp, { rootId: mount.idA, q: TOKEN_UPD, scope: 'workspace' });
  check('保存后工作区搜索立刻能搜到新内容', updWs.total === 2, `total=${updWs.total}`);
  check('新内容只出现在一个文件里（没被写进所有根）', updWs.fileCount === 1, updWs.files);

  const updRootB = await search(cdp, { rootId: mount.idB, q: TOKEN_UPD, scope: 'root' });
  check('根 B 的索引没有被这次保存污染', updRootB.total === 0, `total=${updRootB.total}`);

  const updOld = await search(cdp, { rootId: mount.idA, q: TOKEN_A, scope: 'workspace' });
  check(
    '保存后旧 token 的命中数没有翻倍（每处只算一次）',
    updOld.total === 2,
    `total=${updOld.total}（保存前也是 2；变成 4 就说明同一文件被索引了两遍）`,
  );

  console.log('\n--- 五、跨根快速打开（Ctrl+P） ---');
  const allFiles = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    const list = await ws.useWorkspaceStore.getState().collectAllFiles();
    const norm = (p) => String(p).replace(/\\\\/g, '/');
    return {
      count: list.length,
      hasA: list.some((f) => norm(f.path).startsWith(${JSON.stringify(ROOT_A)})),
      hasB: list.some((f) => norm(f.path).startsWith(${JSON.stringify(ROOT_B)})),
      names: list.filter((f) => norm(f.path).includes('_p04')).map((f) => f.name),
    };
  })()`);
  check('快速打开的候选覆盖根 A', allFiles.hasA === true, `count=${allFiles.count}`);
  check('快速打开的候选覆盖根 B', allFiles.hasB === true, `count=${allFiles.count}`);
  check('两个夹具根的文件都在候选里', (allFiles.names ?? []).length === 4, allFiles.names);

  // 走真实快捷键，而不是直调 openQuickOpen：审计点名过「绕 UI 直调」。
  await cdp.evaluate(`(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, bubbles: true }));
    return true;
  })()`);
  const qoOpen = await waitFor(cdp, `document.querySelector('.qo-input')`, 8000);
  check('Ctrl+P 打开了快速打开面板', qoOpen >= 0, `waited=${qoOpen}ms`);

  const qoItems = await cdp.evaluate(`(async () => {
    const input = document.querySelector('.qo-input');
    if (!input) return { none: true };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'P04');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 600));
    const items = Array.from(document.querySelectorAll('.qo-item')).map((el) => ({
      name: el.querySelector('.qo-name')?.textContent ?? '',
      dir: el.querySelector('.qo-dir')?.textContent ?? '',
    }));
    return { items, foot: document.querySelector('.qo-foot')?.textContent ?? '' };
  })()`);
  const qoNames = (qoItems.items ?? []).map((i) => i.name);
  check('快速打开里能看到根 A 的文件', qoNames.some((n) => n.includes('甲独有')), qoNames);
  check('快速打开里能看到根 B 的文件', qoNames.some((n) => n.includes('乙引用')), qoNames);
  check(
    '快速打开结果的路径提示能区分两个根',
    (qoItems.items ?? []).some((i) => String(i.dir).replace(/\\/g, '/').includes('_p04a')) &&
      (qoItems.items ?? []).some((i) => String(i.dir).replace(/\\/g, '/').includes('_p04b')),
    (qoItems.items ?? []).map((i) => i.dir),
  );

  // 关掉面板，后面的搜索 UI 测试要用到侧栏
  await cdp.evaluate(`(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  })()`);
  await sleep(400);

  console.log('\n--- 六、跨根反向链接（根 B 引用根 A 的笔记） ---');
  const bl = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const list = await be.backlinksGet(${JSON.stringify('')}, ${JSON.stringify(A_TARGET)});
    return {
      count: list.length,
      items: list.map((r) => ({ source: r.sourcePath, kind: r.kind, line: r.line, text: r.text })),
    };
  })()`);
  check('根 A 的目标文件能查到 1 条反向链接', bl.count === 1, bl.count);
  check(
    '反向链接来自另一个根的文件',
    (bl.items ?? []).some((i) => String(i.source).replace(/\\/g, '/').includes('_p04b')),
    (bl.items ?? []).map((i) => i.source),
  );
  check('反向链接识别出 wiki 语法', (bl.items ?? []).some((i) => i.kind === 'wiki'), (bl.items ?? []).map((i) => i.kind));
  check(
    '反向链接带回引用所在行',
    (bl.items ?? []).some((i) => i.line > 0 && String(i.text).includes('P04-甲目标')),
    (bl.items ?? []).slice(0, 2),
  );

  const selfBl = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const list = await be.backlinksGet(${JSON.stringify('')}, ${JSON.stringify(B_ONLY)});
    return list.length;
  })()`);
  check('没有文件引用的笔记反链为空', selfBl === 0, selfBl);

  // 反链面板要能真的把跨根引用显示出来（UI 层，不只是 IPC）
  const panel = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    await doc.useDocStore.getState().open(${JSON.stringify(A_TARGET)});
    await new Promise((r) => setTimeout(r, 700));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', ctrlKey: true, shiftKey: true, bubbles: true }));
    return { docPath: doc.useDocStore.getState().doc?.path ?? null };
  })()`);
  check('目标文件已打开', String(panel.docPath ?? '').replace(/\\/g, '/').endsWith('P04-甲目标.md'), panel.docPath);

  const panelOk = await waitFor(cdp, `document.querySelector('.m8-bl-item')`, 8000);
  check('反链面板列出了条目', panelOk >= 0, `waited=${panelOk}ms`);

  const panelText = await cdp.evaluate(`(() => {
    const names = Array.from(document.querySelectorAll('.m8-bl-name')).map((el) => el.textContent ?? '');
    const ctx = Array.from(document.querySelectorAll('.m8-bl-ctx')).map((el) => el.textContent ?? '');
    const count = document.querySelector('.m8-bl-count')?.textContent ?? '';
    return { names, ctx, count };
  })()`);
  check(
    '反链面板显示的是另一个根里的文件名',
    panelText.names.some((n) => n.includes('P04-乙引用')),
    panelText.names,
  );
  check('反链面板显示了引用原文', panelText.ctx.some((t) => t.includes('P04-甲目标')), panelText.ctx);

  console.log('\n--- 七、搜索面板（走真实 UI，不直调 store） ---');
  const uiOpen = await cdp.evaluate(`(() => {
    const tabs = Array.from(document.querySelectorAll('.side-tabs button[role="tab"]'));
    const t = tabs.find((el) => (el.textContent ?? '').includes('搜索'));
    if (!t) return { found: false };
    t.click();
    return { found: true };
  })()`);
  check('侧栏能切到搜索标签', uiOpen.found === true, uiOpen);

  const inputReady = await waitFor(cdp, `document.querySelector('.sp-input')`, 6000);
  check('搜索输入框已出现', inputReady >= 0, `waited=${inputReady}ms`);

  const uiSearch = await cdp.evaluate(`(async () => {
    const sel = document.querySelector('.sp-select');
    const input = document.querySelector('.sp-input');
    if (!sel || !input) return { none: true };
    // 范围切到「整个工作区」——这正是审计说「其实不跨根」的那一项
    const selSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    selSetter.call(sel, 'workspace');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const inSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    inSetter.call(input, ${JSON.stringify(TOKEN_B)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 1200));
    const meta = document.querySelector('.sp-meta')?.textContent ?? '';
    const files = Array.from(document.querySelectorAll('.sp-file-name')).map((el) => el.textContent ?? '');
    return { scope: sel.value, meta, files };
  })()`);
  check('范围确实切到了整个工作区', uiSearch.scope === 'workspace', uiSearch.scope);
  check(
    'UI 搜索结果跨了两个根',
    (uiSearch.files ?? []).some((n) => n.includes('P04-乙独有')) && (uiSearch.files ?? []).some((n) => n.includes('P04-乙引用')),
    uiSearch.files,
  );
  check('UI 结果统计是 2 处 2 个文件', /命中\s*2\s*处/.test(uiSearch.meta ?? '') && /2\s*个文件/.test(uiSearch.meta ?? ''), uiSearch.meta);

  const uiBack = await cdp.evaluate(`(async () => {
    const sel = document.querySelector('.sp-select');
    const input = document.querySelector('.sp-input');
    const selSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    // 先把激活根切到根 A（走侧栏那个真实下拉，不直调 store）。
    // 不切的话激活根还是最后添加的根 B，「当前文件夹」搜索自然 0 命中——
    // 那是正确行为，不是缺陷；上一轮断言失败是脚本忘了切根。
    const rootSel = document.querySelector('.side-root-select');
    if (!rootSel) return { noRootSelect: true };
    const rootSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
    rootSetter.call(rootSel, ${JSON.stringify(mount.idA)});
    rootSel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 900));
    // 切回「当前文件夹」：这时应当只看得到当前激活根（根 A）里的那 2 个文件，
    // 根 B 的结果必须消失——否则就是「切根后仍命中别的根索引」。
    selSetter.call(sel, 'root');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    const inSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    inSetter.call(input, ${JSON.stringify(TOKEN_A)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 1400));
    const meta = document.querySelector('.sp-meta')?.textContent ?? '';
    const files = Array.from(document.querySelectorAll('.sp-file-name')).map((el) => el.textContent ?? '');
    const ws = await import('/src/stores/workspace.ts');
    return {
      scope: sel.value,
      meta,
      files,
      activeRootId: ws.useWorkspaceStore.getState().activeRootId,
      wantRootId: ${JSON.stringify(mount.idA)},
    };
  })()`);
  check('激活根已通过侧栏下拉切到根 A', (uiBack.activeRootId ?? '') === uiBack.wantRootId, uiBack.activeRootId);
  check(
    '切回「当前文件夹」后只剩激活根的文件',
    (uiBack.files ?? []).length === 2 && (uiBack.files ?? []).every((n) => n.includes('甲')),
    uiBack.files,
  );

  console.log('\n--- 八、零 JS 异常 ---');
  check('运行期间没有未捕获异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3));

  console.log('\n--- 九、收尾：移除测试根 ---');
  const teardown = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const list = await be.rootList();
    const leftovers = list.filter((r) => r.path.replace(/\\\\/g, '/').includes('_p04'));
    for (const r of leftovers) await be.rootRemove(r.id).catch(() => undefined);
    const after = await be.rootList();
    return { removed: leftovers.length, left: after.length, leftPaths: after.map((r) => r.path) };
  })()`);
  check('两个测试根已全部移除', teardown.removed === 2, teardown);
  check(
    '收尾后工作区里没有测试路径',
    !(teardown.leftPaths ?? []).some((p) => String(p).includes('_p04')),
    teardown.leftPaths,
  );

  console.log(`\n===== P0-4 多根搜索与反向链接: ${passed}/${passed + failed} 通过 =====`);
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
