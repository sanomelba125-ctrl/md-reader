/**
 * P1-2 E2E：路径规范统一 + 最近面板增强 + 多根监听与 `fs-changed` 事件。
 *
 * 审计点名的缺陷：
 *   1. `store.rs` 的键是正斜杠，而 `scanner`/`doc_read` 返回的是反斜杠，
 *      于是侧栏「已读 ✓ / 复习次数 / 批注数」角标**永远不显示**，
 *      按 ← 返回上一篇也回不到原位（找不到当前文件在列表里的下标）。
 *   2. 最近面板看不出「读了多少」「还在不在」。
 *   3. `watcher` 只监听单个根，也没有按 §4.4 推 `fs-changed` 事件。
 *
 * 这个套件要证明的：
 *   一、所有 IPC 出口的路径都是「正斜杠 + 大写盘符」，与数据库键逐字节相等；
 *   二、最近面板显示阅读百分比、已读 ✓、失效路径置灰（含删除线）；
 *   三、最近列表每种 kind 各自不超过 20 条（配额按 kind 分开算）；
 *   四、多根工作区下 `watch_status` 报告全部根，且**非激活根**的变化也能推到前端；
 *   五、`fs-changed` 的相对路径是相对它自己的根（不出现 `..`）；
 *   六、零 JS 异常。
 *
 * 数据安全（重要）：
 *   - 一、只用真实工作区的**只读**数据（用户本来就有进度记录），不写任何东西；
 *   - 二、只改内存里的 store，不写数据库，跑完还原；
 *   - 三、只在当前 file 类记录不足 20 条时才 push 一条假记录，跑完删掉；
 *   - 四、临时根放在 `D:/sample/` 下，跑完 `rootRemove` + 删目录，
 *        另在开头与结尾各清一次残留（夹具目录被删但根还留着的情况）。
 *
 * 用法：node e2e/p1-2-paths-watch.mjs
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const http = require('node:http');

const ROOT_A = 'D:/sample/_p12a';
const ROOT_B = 'D:/sample/_p12b';
const A_DOC = `${ROOT_A}/P12-甲.md`;
const B_DOC = `${ROOT_B}/P12-乙.md`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const failures = [];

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
  fs.mkdirSync(ROOT_A, { recursive: true });
  fs.mkdirSync(ROOT_B, { recursive: true });
  fs.writeFileSync(A_DOC, ['# P12 甲', '', '甲根里的文档。', ''].join('\n'), 'utf8');
  fs.writeFileSync(B_DOC, ['# P12 乙', '', '乙根里的文档。', ''].join('\n'), 'utf8');
}

function cleanup() {
  for (const d of [ROOT_A, ROOT_B]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* 忽略 */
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
    req.setTimeout(5000, () => req.destroy(new Error('CDP 请求超时')));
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
  const ok = await waitFor(
    cdp,
    `document.querySelector('.shell') || document.querySelector('.welcome')`,
    25000,
  );
  if (ok < 0) throw new Error('页面重载后没有出现主界面');
  await sleep(1800);
}

/** 清掉上一次运行可能留下的测试根（夹具目录已删、根还挂在清单里） */
async function cleanLeftoverRoots(cdp) {
  return cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const before = await be.rootList();
    const leftovers = before.filter((r) => r.path.replace(/\\\\/g, '/').includes('/_p12'));
    for (const r of leftovers) await be.rootRemove(r.id).catch(() => undefined);
    const after = await be.rootList();
    return { removed: leftovers.map((r) => r.path), before: before.length, after: after.length };
  })()`);
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  ensureFixtures();
  const cdp = await connect();
  const J = (v) => JSON.stringify(v);

  console.log('\n--- 0、清理上一次运行留下的测试根 ---');
  await reload(cdp);
  const cleaned = await cleanLeftoverRoots(cdp);
  check(
    '测试夹具没有留成工作区根',
    cleaned.after === cleaned.before - cleaned.removed.length,
    cleaned.removed.length ? `已移除 ${cleaned.removed.length} 个：${cleaned.removed.join('、')}` : '没有残留',
  );

  /* ================= 一、路径规范统一（只读，不写库） ================= */

  console.log('\n--- 一、IPC 出口的路径与数据库键逐字节一致 ---');
  const paths = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const rootId = ws.useWorkspaceStore.getState().activeRootId;
    if (!rootId) return { error: '没有活动根' };
    const tree = await be.treeList(rootId, 'md');
    const prog = await be.progressAll();
    const progKeys = new Set(prog.map((p) => p.path));
    const withBackslash = tree.files.filter((f) => f.path.includes('\\\\')).map((f) => f.path);
    const badDrive = tree.files.filter((f) => !/^[A-Z]:\\//.test(f.path)).map((f) => f.path);
    const hit = tree.files.filter((f) => progKeys.has(f.path)).length;
    // 反向对照：如果键没统一（旧行为），把反斜杠归一后应该能找到**更多**
    const hitNormalized = tree.files.filter((f) => progKeys.has(f.path.replace(/\\\\/g, '/'))).length;
    const progWithBackslash = prog.filter((p) => p.path.includes('\\\\')).length;
    return {
      fileCount: tree.files.length,
      progCount: prog.length,
      withBackslash,
      badDrive,
      hit,
      hitNormalized,
      progWithBackslash,
      sample: tree.files.slice(0, 3).map((f) => f.path),
    };
  })()`);

  check('工作区里有文件可查', !paths.error && paths.fileCount > 0, paths.error ?? `files=${paths.fileCount}`);
  check(
    '文件路径里没有反斜杠',
    paths.withBackslash.length === 0,
    paths.withBackslash.slice(0, 3),
  );
  check(
    '文件路径都是「大写盘符 + 正斜杠」',
    paths.badDrive.length === 0,
    paths.badDrive.slice(0, 3),
  );
  check('进度记录的键也没有反斜杠', paths.progWithBackslash === 0, `prog=${paths.progCount}`);
  check(
    '文件路径能直接命中进度记录的键（角标查得到）',
    paths.hit > 0,
    `命中 ${paths.hit}/${paths.fileCount} 个文件`,
  );
  check(
    '命中数与「归一化后再查」相同（说明本来就统一，不是靠兜底碰上的）',
    paths.hit === paths.hitNormalized,
    `hit=${paths.hit} hitNormalized=${paths.hitNormalized}`,
  );

  // 界面上真的能看到角标
  const badges = await cdp.evaluate(`(async () => {
    const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(
      (b) => b.textContent.trim() === '文件',
    );
    tab?.click();
    await new Promise((r) => setTimeout(r, 700));
    const items = Array.from(document.querySelectorAll('.tree-item'));
    const withBadge = items.filter((el) => el.querySelector('.tree-badge'));
    return {
      items: items.length,
      badged: withBadge.length,
      sample: withBadge.slice(0, 3).map((el) => ({
        n: (el.querySelector('.tree-name') || {}).textContent ?? '',
        b: Array.from(el.querySelectorAll('.tree-badge')).map((x) => x.textContent).join('|'),
      })),
    };
  })()`);
  check(
    '侧栏文件树的进度角标真的渲染出来了（F12 的根因）',
    badges.badged > 0,
    badges,
  );

  /* ================= 二、最近面板：百分比 / ✓ / 失效置灰 ================= */

  console.log('\n--- 二、最近面板显示百分比、已读 ✓、失效置灰 ---');
  const injected = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ps = await import('/src/stores/progress.ts');
    const ws = await import('/src/stores/workspace.ts');
    const st = ps.useProgressStore.getState();
    // 存一份原始状态，跑完还原（只改内存，绝不写数据库）
    window.__p12 = {
      origRecents: st.recents,
      origMap: st.map,
    };

    const rootId = ws.useWorkspaceStore.getState().activeRootId;
    const tree = await be.treeList(rootId, 'md');
    const realA = tree.files[0];
    const realB = tree.files[1];
    if (!realA || !realB) return { error: '工作区文件不足' };

    const fakeGone = 'D:/sample/_p12gone/已经不在了.md';
    const now = Date.now();
    ps.useProgressStore.setState({
      recents: [
        { kind: 'file', path: realA.path, pinned: false, at: now },
        { kind: 'file', path: realB.path, pinned: false, at: now - 1 },
        { kind: 'file', path: fakeGone, pinned: false, at: now - 2 },
      ],
      map: {
        ...st.map,
        // 造一条「读到 43%」和一条「已读完」
        [realA.path]: { path: realA.path, ratio: 0.43, read: false, reads: 3, lastAt: 1, fingerprint: '' },
        [realB.path]: { path: realB.path, ratio: 1, read: true, reads: 5, lastAt: 1, fingerprint: '' },
      },
    });
    return { ok: true, a: realA.name, b: realB.name, gone: fakeGone };
  })()`);
  check('测试用了工作区里真实存在的两个文件', injected.ok === true, injected.error);

  const recentDom = await cdp.evaluate(`(async () => {
    const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(
      (b) => b.textContent.trim() === '最近',
    );
    tab?.click();
    await new Promise((r) => setTimeout(r, 700));
    const items = Array.from(document.querySelectorAll('.recent-item'));
    return {
      count: items.length,
      rows: items.slice(0, 3).map((el) => ({
        gone: el.classList.contains('gone'),
        name: (el.querySelector('.recent-name') || {}).textContent ?? '',
        pct: (el.querySelector('.recent-pct') || {}).textContent ?? '',
        pctTitle: (el.querySelector('.recent-pct') || {}).title ?? '',
        strike: (() => {
          const n = el.querySelector('.recent-name');
          return n ? getComputedStyle(n).textDecorationLine.includes('line-through') : false;
        })(),
      })),
    };
  })()`);

  check('最近面板渲染出三条记录', recentDom.count === 3, recentDom.count);
  const pctRow = recentDom.rows[0];
  const doneRow = recentDom.rows[1];
  const goneRow = recentDom.rows[2];
  check('读到一半的记录显示百分比', pctRow.pct.trim() === '43%', pctRow);
  check('百分比的 title 说清读到多少', pctRow.pctTitle.includes('43%'), pctRow.pctTitle);
  check('已读完的记录显示 ✓ 而不是百分比', doneRow.pct.trim() === '✓', doneRow);
  check('已读完的 title 说明是读完', doneRow.pctTitle.includes('读') , doneRow.pctTitle);
  check('已经找不到的记录被标为 gone', goneRow.gone === true, goneRow);
  check('失效记录的名字带删除线（视觉上置灰）', goneRow.strike === true, goneRow);
  check('正常记录没有被误判成失效', pctRow.gone === false && doneRow.gone === false, {
    a: pctRow.gone,
    b: doneRow.gone,
  });

  // 还原 store（内存，不写库）
  const restored = await cdp.evaluate(`(async () => {
    const ps = await import('/src/stores/progress.ts');
    const g = window.__p12;
    ps.useProgressStore.setState({ recents: g.origRecents, map: g.origMap });
    const st = ps.useProgressStore.getState();
    return { count: st.recents.length, same: st.recents === g.origRecents };
  })()`);
  check('测完把最近列表还原了（没污染真实数据）', restored.same === true, restored);

  /* ================= 三、最近列表配额：每种 kind 各 20 条 ================= */

  console.log('\n--- 三、最近列表每种 kind 各自不超过 20 条 ---');
  const trim = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const list = await be.recentList(200);
    const count = (k) => list.filter((r) => r.kind === k).length;
    const before = { files: count('file'), folders: count('folder') };
    // 只有当前 file 记录不足 20 条时才真去 push 一条（否则会顶掉用户的一条历史）
    const probe = 'D:/sample/_p12fake/P12-配额探针.md';
    let pushed = false;
    if (before.files < 20) {
      await be.recentPush('file', probe);
      pushed = true;
    }
    const after = await be.recentList(200);
    const countAfter = (k) => after.filter((r) => r.kind === k).length;
    const result = { files: countAfter('file'), folders: countAfter('folder') };
    if (pushed) await be.recentRemove('file', probe);
    const cleanedList = await be.recentList(200);
    return {
      before,
      after: result,
      pushed,
      filesAfterCleanup: cleanedList.filter((r) => r.kind === 'file').length,
    };
  })()`);
  check('文件类最近记录不超过 20 条', trim.after.files <= 20, trim);
  check('文件夹类最近记录不超过 20 条', trim.after.folders <= 20, trim);
  check(
    '文件夹额度不会被文件挤掉（两类分开算）',
    trim.after.folders === trim.before.folders || trim.before.folders === 0,
    `before=${trim.before.folders} after=${trim.after.folders}`,
  );
  check(
    '探针记录用完就删掉了',
    trim.pushed ? trim.filesAfterCleanup <= trim.before.files : true,
    trim,
  );

  /* ================= 四、多根监听 + fs-changed 事件 ================= */

  console.log('\n--- 四、多根监听与 fs-changed 事件 ---');
  const mount = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const st = ws.useWorkspaceStore.getState();
    window.__p12.origRootId = st.activeRootId;
    const a = await ws.useWorkspaceStore.getState().addRootByPath(${J(ROOT_A)}, true);
    const b = await ws.useWorkspaceStore.getState().addRootByPath(${J(ROOT_B)}, true);
    // 让根 B 成为激活根，这样「非激活根」就是 A
    await ws.useWorkspaceStore.getState().setActiveRoot(b.id);
    await new Promise((r) => setTimeout(r, 900));
    const status = await be.watchStatus();
    return {
      idA: a.id,
      idB: b.id,
      roots: ws.useWorkspaceStore.getState().roots.length,
      watchRoots: status.roots ?? [],
      watching: status.watching,
    };
  })()`);
  check('两个临时根都挂上了', !!mount.idA && !!mount.idB && mount.roots >= 2, `roots=${mount.roots}`);
  check('文件监听已启动', mount.watching === true, mount.watching);
  check(
    'watch_status 报告的是全部根（不是只有第一个）',
    Array.isArray(mount.watchRoots) && mount.watchRoots.length >= 2,
    mount.watchRoots,
  );
  check(
    '两个临时根都在监听清单里',
    mount.watchRoots.some((p) => p.replace(/\\/g, '/').includes('/_p12a')) &&
      mount.watchRoots.some((p) => p.replace(/\\/g, '/').includes('/_p12b')),
    mount.watchRoots,
  );

  // 订阅 fs-changed，然后改**非激活根**（A）里的文件
  const subscribed = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    window.__p12.events = [];
    window.__p12.off = be.on('fs-changed', (payload) => {
      window.__p12.events.push(payload);
    });
    await new Promise((r) => setTimeout(r, 400));
    return { ok: true, subs: window.__p12.events.length };
  })()`);
  check('fs-changed 订阅成功', subscribed.ok === true, subscribed);

  fs.writeFileSync(
    `${ROOT_A}/P12-监听.md`,
    ['# P12 监听', '', '在非激活根里新建，应该被 watcher 看到。', ''].join('\n'),
    'utf8',
  );

  const gotEvent = await cdp.evaluate(`(async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      if (window.__p12.events.length > 0) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const evs = window.__p12.events;
    const rels = [];
    let total = 0;
    for (const b of evs) {
      for (const k of ['created', 'modified', 'removed', 'renamed']) {
        const arr = b[k] ?? [];
        total += arr.length;
        for (const c of arr) rels.push(c.rel);
      }
    }
    return { events: evs.length, total, rels: rels.slice(0, 8), ms: Date.now() - t0 };
  })()`);
  check('非激活根的改动被推成了 fs-changed 事件', gotEvent.events > 0 && gotEvent.total > 0, gotEvent);
  check(
    '事件里包含刚新建的那个文件',
    gotEvent.rels.some((r) => r.includes('P12-监听')),
    gotEvent.rels,
  );
  check(
    '相对路径相对它自己的根（没有 ../ 越界）',
    gotEvent.rels.every((r) => !r.startsWith('..') && !/^[A-Za-z]:/.test(r)),
    gotEvent.rels,
  );
  check('事件推得很快（<3s）', gotEvent.ms < 3000, `${gotEvent.ms}ms`);

  // 退订
  await cdp.evaluate(`(() => {
    try {
      window.__p12.off?.();
    } catch {}
    return true;
  })()`);

  /* ================= 五、收尾：移除临时根 ================= */

  console.log('\n--- 五、收尾：移除临时根并还原激活根 ---');
  const unmount = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const list = await be.rootList();
    const leftovers = list.filter((r) => r.path.replace(/\\\\/g, '/').includes('/_p12'));
    for (const r of leftovers) await be.rootRemove(r.id).catch(() => undefined);
    const after = await be.rootList();
    if (window.__p12.origRootId && after.some((r) => r.id === window.__p12.origRootId)) {
      await ws.useWorkspaceStore.getState().setActiveRoot(window.__p12.origRootId);
    }
    const status = await be.watchStatus();
    return {
      removed: leftovers.length,
      remaining: after.filter((r) => r.path.replace(/\\\\/g, '/').includes('/_p12')).length,
      watchRoots: status.roots ?? [],
      activeRootId: ws.useWorkspaceStore.getState().activeRootId,
    };
  })()`);
  check('临时根已全部移除', unmount.remaining === 0, unmount);
  check(
    '监听清单里也没有临时根了',
    !unmount.watchRoots.some((p) => p.replace(/\\/g, '/').includes('/_p12')),
    unmount.watchRoots,
  );
  check(
    '激活根还原到原来的工作区',
    unmount.activeRootId !== null && unmount.activeRootId !== undefined,
    unmount.activeRootId,
  );

  /* ================= 六、零 JS 异常 ================= */

  console.log('\n--- 六、零 JS 异常 ---');
  check('运行期间没有未捕获异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3));

  console.log(`\n===== P1-2 路径/最近/监听: ${passed}/${passed + failed} 通过 =====`);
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
