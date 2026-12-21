/**
 * P1-4 验收：批注加载的统一生命周期、孤立批注提示条、迁移提示的锁释放、设置页孤儿清理。
 *
 * 审计点名的缺陷：
 *   1. 只有 `App.tsx::handleOpenFile` 一处调用 `loadAnns`/`loadAnnCounts`。
 *      切标签、重启恢复会话、打开单个文件、最近记录、搜索跳转、第二实例、
 *      反链、深链接都绕过它 —— 这些入口下批注面板永远是空的，
 *      而正文高亮还在（Reader 直接读 useAnnStore.list），表现为「时有时无」。
 *   2. 阅读区顶部没有「孤立批注」提示条：用户改了原文后 mark 画不出来，
 *      批注其实还在库里，但界面上完全看不出来丢了什么。
 *   3. `relinkOffer.ts` 的 `inFlight` 锁只在用户点「迁移」时释放；
 *      20 秒超时或被 clear 掉时永久残留 —— 之后同一个文件再打开
 *      永远等不到第二次询问（`if (inFlight.has(path)) return` 直接短路）。
 *   4. 设置页没有孤儿记录的清理入口。
 *
 * 这个套件要证明的：
 *   一、直接调 `useDocStore.open()`（不经过 handleOpenFile）也会加载批注与角标计数；
 *   二、`tabs.setActive()` 切标签会换成另一个文档的批注，切回来也正确；
 *   三、`useDocStore.close()` 会把批注列表与孤儿集合清空；
 *   四、正文里找不到的批注会撑起 `.ann-bar`，「查看」能打开右侧批注面板，
 *       「清理」走二次确认、删完提示、提示条自己消失；
 *   五、toast 的 `onExpire` 在超时、手动 remove、clear 三条路径上都只触发一次；
 *       `maybeOfferRelink` 的锁在 toast 被清掉后确实释放（能第二次询问）；
 *   六、设置页「失效记录」区块真的列出孤儿，走确认后能把它们清掉；
 *   七、全程零 JS 异常。
 *
 * 数据安全：
 *   一、临时工作区放 `D:/sample/_p14`，跑完 rootRemove + 删目录；
 *   二、只往临时目录里的两个夹具文件写批注，跑完 annClear；
 *   三、设置页「清理孤儿批注」是全清语义 —— 如果用户库里本来就有真孤儿，
 *      本套件只验证到「弹出确认框」为止并点「取消」，再用显式路径清掉自己造的那条，
 *      绝不误删用户的历史记录；
 *   四、迁移提示只替换 `backend.relinkCandidates` 的返回值（不落盘、不选「迁移」），
 *      跑完还原；`markAsked` 只在用户点迁移时才写库，本套件不会碰到。
 *
 * 用法：node e2e/p1-4-anns.mjs（需要 dev 已启动且 CDP 9333 可连）
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const http = require('node:http');

// P1-2 起所有 IPC 出口都是「正斜杠 + 大写盘符」（src-tauri/src/path_guard.rs::display_path），
// 所以这里的常量一律手写正斜杠，不用 path.join（它会给出反斜杠，导致键对不上而假失败）。
const ROOT = 'D:/sample/_p14';
const DOC_A = `${ROOT}/P14-甲.md`;
const DOC_B = `${ROOT}/P14-乙.md`;
const GHOST = `${ROOT}/已经不存在的笔记.md`;

const TXT_A = '甲文档的正文第一段';
const TXT_B = '乙文档的正文第一段';
const ORPHAN_TXT = '这段话在原文件里已经不存在了';
const GHOST_TXT = '幽灵笔记里的一句话';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const failures = [];

function fmt(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}${detail === undefined ? '' : `  — ${fmt(detail)}`}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : `  — ${fmt(detail)}`}`);
  }
}

function ensureFixtures() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(
    DOC_A,
    ['# P14 甲', '', `${TXT_A}，用来挂批注。`, '', '第二段也在，随便写点什么。', ''].join('\n'),
    'utf8',
  );
  fs.writeFileSync(DOC_B, ['# P14 乙', '', `${TXT_B}，用来挂批注。`, ''].join('\n'), 'utf8');
}

function cleanupFixtures() {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* 目录被 WebView 短暂占用时忽略：下次开跑会先清一遍 */
  }
}

function httpGetJson(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: 9333, path: urlPath }, (res) => {
      let d = '';
      res.on('data', (c) => {
        d += c;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(d));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('CDP 请求超时')));
  });
}

async function findPage() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await httpGetJson('/json/list');
      const hit = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
      if (hit) return hit;
    } catch {
      /* CDP 还没起来，继续等 */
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
  const ok = await waitFor(
    cdp,
    `document.querySelector('.shell') || document.querySelector('.welcome')`,
    25000,
  );
  if (ok < 0) throw new Error('页面重载后没有出现主界面');
  await sleep(1800);
}

/** 清掉以前跑崩留下的临时根，返回 {removed, before, after}。 */
async function cleanLeftoverRoots(cdp) {
  return cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const before = await be.rootList();
    const stale = before.filter((r) => r.path.replace(/\\\\/g, '/').includes('/_p14'));
    for (const r of stale) await be.rootRemove(r.id);
    const after = await be.rootList();
    return { removed: stale.map((r) => r.path), before: before.length, after: after.length };
  })()`);
}

async function main() {
  ensureFixtures();
  const cdp = await connect();
  const J = (v) => JSON.stringify(v);

  console.log('\n--- 0、就绪与清场 ---');
  await reload(cdp);
  const cleaned = await cleanLeftoverRoots(cdp);
  check('清掉上次残留的临时根', cleaned.after === cleaned.before - cleaned.removed.length, cleaned);
  const ready = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    return {
      shell: !!document.querySelector('.shell'),
      roots: ws.useWorkspaceStore.getState().roots.length,
    };
  })()`);
  check('主界面已就绪', ready.shell === true, ready);
  check('工作区有根目录', ready.roots > 0, ready.roots);

  // 装夹具根 + 种子批注
  const seeded = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const root = await ws.useWorkspaceStore.getState().addRootByPath(${J(ROOT)}, true);
    if (!root) return { error: '加根失败' };
    // 等树加载出来
    for (let i = 0; i < 40 && ws.useWorkspaceStore.getState().files.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await be.annAdd(${J(DOC_A)}, { exact: ${J(TXT_A)}, note: '甲批注', color: 'yellow' });
    await be.annAdd(${J(DOC_B)}, { exact: ${J(TXT_B)}, note: '乙批注', color: 'green' });
    const files = ws.useWorkspaceStore.getState().files.map((f) => f.rel);
    return { rootId: root.id, files };
  })()`);
  check('夹具根加成功且树里有 2 个文件', seeded.rootId && seeded.files?.length === 2, seeded);

  console.log('\n--- 一、统一生命周期：直接 open() 也会加载批注 ---');
  const openedA = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const ann = await import('/src/stores/annotations.ts');
    // 先把批注 store 清空，证明后面看到的东西只可能来自 open() 的加载
    ann.useAnnStore.setState({ list: [], orphanIds: new Set(), editingId: null });
    const d = await doc.useDocStore.getState().open(${J(DOC_A)});
    for (let i = 0; i < 60 && ann.useAnnStore.getState().list.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const st = ann.useAnnStore.getState();
    return {
      opened: d ? d.path : null,
      list: st.list.map((a) => a.exact),
      countA: st.counts[${J(DOC_A)}] ?? 0,
    };
  })()`);
  check('open() 打开夹具文档', openedA.opened === DOC_A, openedA.opened);
  check('open() 顺带加载了批注（没有走 handleOpenFile）', openedA.list.length === 1, openedA.list);
  check('加载的是本文档那条批注', openedA.list[0] === TXT_A, openedA.list[0]);
  check('关联角标计数也加载了', openedA.countA >= 1, openedA.countA);

  console.log('\n--- 二、切标签换批注 ---');
  const switched = await cdp.evaluate(`(async () => {
    const tabs = await import('/src/stores/tabs.ts');
    const ann = await import('/src/stores/annotations.ts');
    const t = tabs.useTabsStore.getState();
    t.openTab(${J(DOC_B)}, 'P14-乙.md', 'P14-乙');
    const ib = tabs.useTabsStore.getState().tabs.findIndex((x) => x.path === ${J(DOC_B)});
    await tabs.useTabsStore.getState().setActive(ib);
    for (let i = 0; i < 60; i += 1) {
      const l = ann.useAnnStore.getState().list;
      if (l.length === 1 && l[0].exact === ${J(TXT_B)}) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const afterB = ann.useAnnStore.getState().list.map((a) => a.exact);
    const ia = tabs.useTabsStore.getState().tabs.findIndex((x) => x.path === ${J(DOC_A)});
    await tabs.useTabsStore.getState().setActive(ia);
    for (let i = 0; i < 60; i += 1) {
      const l = ann.useAnnStore.getState().list;
      if (l.length === 1 && l[0].exact === ${J(TXT_A)}) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return { afterB, backA: ann.useAnnStore.getState().list.map((a) => a.exact) };
  })()`);
  check('切到乙标签后换成乙的批注', switched.afterB.length === 1 && switched.afterB[0] === TXT_B, switched.afterB);
  check('切回甲标签后换回甲的批注', switched.backA.length === 1 && switched.backA[0] === TXT_A, switched.backA);

  console.log('\n--- 三、孤立批注提示条 ---');
  const orphanReady = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const bind = await import('/src/features/annotations/bind.ts');
    const ann = await import('/src/stores/annotations.ts');
    // 造一条正文里根本不存在的批注：locator 的四条策略全部失败 → 真正的孤立批注
    await be.annAdd(${J(DOC_A)}, { exact: ${J(ORPHAN_TXT)}, note: '孤儿批注', color: 'pink' });
    await bind.bindDocAnnotations(${J(DOC_A)});
    for (let i = 0; i < 60 && !document.querySelector('.ann-bar'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const bar = document.querySelector('.ann-bar');
    const dim = document.querySelector('.ann-bar__dim');
    return {
      bar: !!bar,
      role: bar ? bar.getAttribute('role') : null,
      text: bar ? bar.textContent : null,
      dim: dim ? dim.textContent : null,
      listLen: ann.useAnnStore.getState().list.length,
      orphans: Array.from(ann.useAnnStore.getState().orphanIds).length,
      buttons: bar ? Array.from(bar.querySelectorAll('button')).map((b) => b.textContent.trim()) : [],
    };
  })()`);
  check('正文里找不到的批注被判定为孤立', orphanReady.orphans === 1, {
    orphans: orphanReady.orphans,
    listLen: orphanReady.listLen,
  });
  check('阅读区顶部出现了 .ann-bar', orphanReady.bar === true, orphanReady.bar);
  check('提示条是 role=status（读屏能感知）', orphanReady.role === 'status', orphanReady.role);
  check(
    '提示条说清了有几条找不到位置',
    typeof orphanReady.text === 'string' &&
      orphanReady.text.includes('1') &&
      orphanReady.text.includes('找不到原文位置'),
    orphanReady.text,
  );
  check('提示条还给了总条数做参照', typeof orphanReady.dim === 'string' && orphanReady.dim.includes('2'), orphanReady.dim);
  check('提示条有「查看」和「清理」两个动作', orphanReady.buttons.join('/') === '查看/清理', orphanReady.buttons);

  const viewClicked = await cdp.evaluate(`(async () => {
    const bar = document.querySelector('.ann-bar');
    const btn = Array.from(bar.querySelectorAll('button')).find((b) => b.textContent.trim() === '查看');
    btn.click();
    for (let i = 0; i < 40 && !document.querySelector('.ann-panel-inner'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      panel: !!document.querySelector('.ann-panel-inner'),
      orphanRows: document.querySelectorAll('.ann-item-orphan').length,
      orphanLabel: document.querySelector('.ann-item-orphan')
        ? document.querySelector('.ann-item-orphan').textContent.trim()
        : null,
    };
  })()`);
  check('点「查看」打开了右侧批注面板', viewClicked.panel === true, viewClicked.panel);
  check('面板里那条批注标着定位失败', viewClicked.orphanRows === 1, viewClicked);

  const cleanClicked = await cdp.evaluate(`(async () => {
    const bar = document.querySelector('.ann-bar');
    const btn = Array.from(bar.querySelectorAll('button')).find((b) => b.textContent.trim() === '清理');
    btn.click();
    for (let i = 0; i < 40 && !document.querySelector('.confirm-modal'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const modal = document.querySelector('.confirm-modal');
    return {
      modal: !!modal,
      title: modal ? modal.querySelector('h3').textContent.trim() : null,
      danger: modal ? modal.classList.contains('danger') : false,
      choices: modal ? Array.from(modal.querySelectorAll('.m-foot button')).map((b) => b.textContent.trim()) : [],
    };
  })()`);
  check('点「清理」先弹二次确认', cleanClicked.modal === true, cleanClicked.modal);
  check('确认框标题写清了要清几条', typeof cleanClicked.title === 'string' && cleanClicked.title.includes('1'), cleanClicked.title);
  check('危险动作标了 danger 样式', cleanClicked.danger === true, cleanClicked.danger);
  check('确认框有「取消」和「清理」', cleanClicked.choices.join('/') === '取消/清理', cleanClicked.choices);

  const cleanedOne = await cdp.evaluate(`(async () => {
    const modal = document.querySelector('.confirm-modal');
    const btn = Array.from(modal.querySelectorAll('.m-foot button')).find((b) => b.textContent.trim() === '清理');
    btn.click();
    for (let i = 0; i < 80 && document.querySelector('.ann-bar'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const ann = await import('/src/stores/annotations.ts');
    const be = (await import('/src/backend/index.ts')).backend;
    const left = await be.annList(${J(DOC_A)});
    return {
      bar: !!document.querySelector('.ann-bar'),
      storeLen: ann.useAnnStore.getState().list.length,
      orphans: Array.from(ann.useAnnStore.getState().orphanIds).length,
      dbLen: left.length,
      dbExacts: left.map((a) => a.exact),
    };
  })()`);
  check('确认后提示条自己消失', cleanedOne.bar === false, cleanedOne.bar);
  check('孤立批注真的从库里删掉了', cleanedOne.dbLen === 1 && cleanedOne.dbExacts[0] === TXT_A, cleanedOne.dbExacts);
  check('store 里也只剩正常那条', cleanedOne.storeLen === 1, cleanedOne.storeLen);
  check('孤儿集合被重算为空', cleanedOne.orphans === 0, cleanedOne.orphans);

  console.log('\n--- 四、close() 清空批注 ---');
  const closed = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const ann = await import('/src/stores/annotations.ts');
    doc.useDocStore.getState().close();
    await new Promise((r) => setTimeout(r, 300));
    const st = ann.useAnnStore.getState();
    return { list: st.list.length, orphans: Array.from(st.orphanIds).length, doc: doc.useDocStore.getState().doc };
  })()`);
  check('close() 之后文档为空', closed.doc === null, closed.doc);
  check('close() 之后批注列表清空', closed.list === 0, closed.list);
  check('close() 之后孤儿集合清空', closed.orphans === 0, closed.orphans);

  console.log('\n--- 五、toast 的 onExpire 与迁移提示的锁释放 ---');
  const expire = await cdp.evaluate(`(async () => {
    const t = await import('/src/components/toast.ts');
    const st = () => t.useToastStore.getState();
    let hit = 0;
    const id1 = st().push('超时测试', 'info', undefined, 120, () => { hit += 1; });
    await new Promise((r) => setTimeout(r, 600));
    const afterTimeout = hit;

    let hit2 = 0;
    const id2 = st().push('手动关测试', 'info', undefined, 5000, () => { hit2 += 1; });
    await new Promise((r) => setTimeout(r, 50));
    st().remove(id2);
    const afterRemove = hit2;
    await new Promise((r) => setTimeout(r, 300));
    const afterRemoveLater = hit2;

    let hit3 = 0;
    st().push('批量清测试', 'info', undefined, 5000, () => { hit3 += 1; });
    st().clear();
    const afterClear = hit3;
    await new Promise((r) => setTimeout(r, 300));
    return { afterTimeout, afterRemove, afterRemoveLater, afterClear, afterClearLater: hit3, id1 };
  })()`);
  check('超时后 onExpire 触发一次', expire.afterTimeout === 1, expire.afterTimeout);
  check('手动 remove 也会触发 onExpire', expire.afterRemove === 1, expire.afterRemove);
  check('手动 remove 之后不会重复触发', expire.afterRemoveLater === 1, expire.afterRemoveLater);
  check('clear() 会为每条 toast 触发 onExpire', expire.afterClear === 1, expire.afterClear);
  check('clear() 之后不会重复触发', expire.afterClearLater === 1, expire.afterClearLater);

  const lock = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const relink = await import('/src/features/relink/relinkOffer.ts');
    const t = await import('/src/components/toast.ts');
    const orig = be.relinkCandidates.bind(be);
    const target = 'D:/sample/_p14/P14-甲.md';
    let calls = 0;
    be.relinkCandidates = async () => {
      calls += 1;
      return [{
        oldPath: 'D:/sample/_p14/P14-旧名字.md',
        oldName: 'P14-旧名字.md',
        annCount: 2,
        hasProgress: true,
        ratio: 0.5,
        fingerprintMatch: true,
        reason: 'sameNameAndContent',
      }];
    };
    try {
      relink.resetRelinkCache();
      t.useToastStore.getState().clear();
      await relink.maybeOfferRelink(target);
      const first = t.useToastStore.getState().items.length;
      await relink.maybeOfferRelink(target);
      const stillOne = t.useToastStore.getState().items.length;
      // 用户没点迁移、toast 被清掉 —— 旧实现就是在这里把锁永久漏掉的
      t.useToastStore.getState().clear();
      await new Promise((r) => setTimeout(r, 80));
      await relink.maybeOfferRelink(target);
      const afterClear = t.useToastStore.getState().items.length;
      const msg = t.useToastStore.getState().items[0]?.message ?? null;
      t.useToastStore.getState().clear();
      return { first, stillOne, afterClear, msg, calls };
    } finally {
      be.relinkCandidates = orig;
    }
  })()`);
  check('有候选时给出一次迁移提示', lock.first === 1, lock.first);
  check('提示还挂着时不会重复提示', lock.stillOne === 1, lock.stillOne);
  check('提示被清掉后锁已释放，可以再次询问', lock.afterClear === 1, {
    afterClear: lock.afterClear,
    calls: lock.calls,
  });
  check(
    '提示文案说清了旧文件名和迁移量',
    typeof lock.msg === 'string' && lock.msg.includes('P14-旧名字.md') && lock.msg.includes('2 条批注'),
    lock.msg,
  );

  console.log('\n--- 六、设置页的孤儿记录清理入口 ---');
  // 先看用户库里本来有没有真孤儿 —— 有的话我们绝不能点「清理」（那是全清语义）
  const pre = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const r = await be.relinkOrphans();
    return { count: r.count, items: r.items.map((i) => i.path) };
  })()`);
  check('读到库里现有孤儿数量', typeof pre.count === 'number', pre.count);
  const preCount = pre.count;

  const madeOrphan = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    await be.annAdd(${J(GHOST)}, { exact: ${J(GHOST_TXT)}, note: '幽灵笔记的批注', color: 'blue' });
    await be.progressPatch({ path: ${J(GHOST)}, ratio: 0.42 });
    const r = await be.relinkOrphans();
    const hit = r.items.find((i) => i.path.replace(/\\\\/g, '/') === ${J(GHOST)});
    return { count: r.count, hit: hit ?? null };
  })()`);
  check('造出来的孤儿被后端识别', madeOrphan.hit !== null, madeOrphan.hit);
  check('孤儿计数 +1', madeOrphan.count === preCount + 1, { before: preCount, after: madeOrphan.count });
  check('孤儿带上了批注数和进度标记', madeOrphan.hit?.annCount === 1 && madeOrphan.hit?.hasProgress === true, madeOrphan.hit);

  const settingsOpen = await cdp.evaluate(`(async () => {
    document.querySelector('[aria-label="设置"]').click();
    for (let i = 0; i < 40 && !document.querySelector('.settings-modal'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const seps = Array.from(document.querySelectorAll('.settings-modal .set-sep')).map((e) => e.textContent.trim());
    const row = Array.from(document.querySelectorAll('.settings-modal .set-row')).find((r) =>
      r.textContent.includes('清理孤儿批注'),
    );
    const btn = row ? row.querySelector('button') : null;
    return {
      modal: !!document.querySelector('.settings-modal'),
      seps,
      row: row ? row.textContent.replace(/\\s+/g, ' ').trim() : null,
      btn: btn ? { text: btn.textContent.trim(), cls: btn.className } : null,
    };
  })()`);
  check('设置页打开', settingsOpen.modal === true, settingsOpen.modal);
  check('设置页有「失效记录」分区', settingsOpen.seps.includes('失效记录') === true, settingsOpen.seps);
  check(
    '孤儿清理由一行说明 + 一个按钮组成',
    typeof settingsOpen.row === 'string' && settingsOpen.row.includes('清理孤儿批注') && settingsOpen.row.includes('找不到'),
    settingsOpen.row,
  );
  check('按钮是危险样式', settingsOpen.btn?.cls?.includes('danger') === true, settingsOpen.btn);

  const confirmShown = await cdp.evaluate(`(async () => {
    const row = Array.from(document.querySelectorAll('.settings-modal .set-row')).find((r) =>
      r.textContent.includes('清理孤儿批注'),
    );
    row.querySelector('button').click();
    for (let i = 0; i < 40 && !document.querySelector('.confirm-modal'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const modal = document.querySelector('.confirm-modal');
    return {
      modal: !!modal,
      title: modal ? modal.querySelector('h3').textContent.trim() : null,
      body: modal ? modal.querySelector('.m-body').textContent.replace(/\\s+/g, ' ').trim() : null,
      choices: modal ? Array.from(modal.querySelectorAll('.m-foot button')).map((b) => b.textContent.trim()) : [],
    };
  })()`);
  check('点清理先弹二次确认', confirmShown.modal === true, confirmShown.modal);
  check('确认框标题带条数', typeof confirmShown.title === 'string' && confirmShown.title.includes('条失效记录'), confirmShown.title);
  check(
    '确认框解释了「不可恢复」和「挪回来还能救」',
    typeof confirmShown.body === 'string' &&
      confirmShown.body.includes('无法恢复') &&
      confirmShown.body.includes('放回工作区'),
    confirmShown.body,
  );

  if (preCount === 0) {
    // 用户库里本来没有孤儿 → 可以放心走完整个清理流程
    const cleanedAll = await cdp.evaluate(`(async () => {
      const modal = document.querySelector('.confirm-modal');
      Array.from(modal.querySelectorAll('.m-foot button')).find((b) => b.textContent.trim() === '清理').click();
      for (let i = 0; i < 80; i += 1) {
        const r = await (await import('/src/backend/index.ts')).backend.relinkOrphans();
        if (r.count === 0) break;
        await new Promise((r2) => setTimeout(r2, 100));
      }
      const be = (await import('/src/backend/index.ts')).backend;
      const r = await be.relinkOrphans();
      const toasts = Array.from(document.querySelectorAll('.toast')).map((t) => t.textContent.trim());
      return { count: r.count, toasts };
    })()`);
    check('清理后库里没有孤儿了', cleanedAll.count === 0, cleanedAll.count);
    check(
      '清理后有成功提示',
      cleanedAll.toasts.some((t) => t.includes('已清理')),
      cleanedAll.toasts,
    );
    const gone = await cdp.evaluate(`(async () => {
      await new Promise((r) => setTimeout(r, 400));
      const seps = Array.from(document.querySelectorAll('.settings-modal .set-sep')).map((e) => e.textContent.trim());
      return { seps, hasRow: !!Array.from(document.querySelectorAll('.settings-modal .set-row')).find((r) => r.textContent.includes('清理孤儿批注')) };
    })()`);
    check('清空后整块不显示了', gone.seps.includes('失效记录') === false && gone.hasRow === false, gone);
  } else {
    // 用户库里有真孤儿 → 只验证确认框，点取消，再用显式路径清掉自己造的那条
    const cancelled = await cdp.evaluate(`(async () => {
      const modal = document.querySelector('.confirm-modal');
      Array.from(modal.querySelectorAll('.m-foot button')).find((b) => b.textContent.trim() === '取消').click();
      await new Promise((r) => setTimeout(r, 300));
      const be = (await import('/src/backend/index.ts')).backend;
      const r = await be.relinkOrphans();
      const mine = r.items.find((i) => i.path.replace(/\\\\/g, '/') === ${J(GHOST)});
      const res = await be.relinkOrphanClean([${J(GHOST)}]);
      const r2 = await be.relinkOrphans();
      return { afterCancel: r.count, mineStill: !!mine, res, afterExplicit: r2.count };
    })()`);
    check('点取消不会删任何东西', cancelled.afterCancel === preCount + 1 && cancelled.mineStill === true, cancelled);
    check(
      '按显式路径清理只删自己那条',
      cancelled.res.annotations === 1 && cancelled.res.progress === 1 && cancelled.res.paths === 1,
      cancelled.res,
    );
    check('用户原有的孤儿一条没少', cancelled.afterExplicit === preCount, {
      expect: preCount,
      got: cancelled.afterExplicit,
    });
  }

  const settingsClosed = await cdp.evaluate(`(async () => {
    const btn = document.querySelector('.settings-modal .mini-btn.primary');
    if (btn) btn.click();
    for (let i = 0; i < 40 && document.querySelector('.settings-modal'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return { closed: !document.querySelector('.settings-modal') };
  })()`);
  check('设置页能关掉', settingsClosed.closed === true, settingsClosed.closed);

  console.log('\n--- 七、收尾与零异常 ---');
  const tidy = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const ann = await import('/src/stores/annotations.ts');
    const doc = await import('/src/stores/doc.ts');
    const t = await import('/src/components/toast.ts');
    doc.useDocStore.getState().close();
    for (const p of [${J(DOC_A)}, ${J(DOC_B)}, ${J(GHOST)}]) {
      try { await be.annClear(p); } catch (e) { /* 幽灵路径可能已被清掉 */ }
    }
    const roots = await be.rootList();
    for (const r of roots.filter((x) => x.path.replace(/\\\\/g, '/').includes('/_p14'))) {
      await be.rootRemove(r.id);
    }
    ann.useAnnStore.setState({ list: [], orphanIds: new Set() });
    t.useToastStore.getState().clear();
    const left = await be.rootList();
    return { roots: left.length, leftovers: left.filter((x) => x.path.includes('_p14')).length };
  })()`);
  check('临时根已移除', tidy.leftovers === 0, tidy);
  check('收尾后仍有用户自己的工作区根', tidy.roots > 0, tidy.roots);

  // 清场后再看一眼：我们造的批注不能留成新的孤儿
  const noResidue = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const r = await be.relinkOrphans();
    return { count: r.count, mine: r.items.filter((i) => i.path.includes('_p14')).map((i) => i.path) };
  })()`);
  check('没有留下任何 _p14 的孤儿记录', noResidue.mine.length === 0, noResidue.mine);

  check('全程零 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 5));

  cleanupFixtures();

  console.log(`\n===== P1-4：${passed}/${passed + failed} 通过 =====`);
  if (failures.length > 0) {
    console.log('失败项：');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error('\n运行出错：', e);
    process.exitCode = 1;
  })
  .finally(async () => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
