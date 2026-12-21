/**
 * M8 / N07 批注重关联端到端验收。
 *
 * 场景模拟真实用户动作：把 `原文件名.md` 改名成 `新文件名.md`，
 * 旧路径下已有批注和阅读进度，然后打开新路径——
 * 应该弹出「要迁移吗」的提示，点迁移后批注和进度都回来了。
 *
 * 关键约束（架构文档 N07）：**绝不自动迁移**，必须用户确认。
 *
 * 用法：node e2e/m8-n07.mjs
 */

import http from 'node:http';
import fs from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

const PORT = 9333;
// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 正斜杠：与 `path_guard.rs::display_path` 的输出格式一致（反斜杠会假失败）。
const DIR = freshDir('m8-n07');
const OLD_DOC = inDir(DIR, '原文件名.md');
const NEW_DOC = inDir(DIR, '新文件名.md');

/* ------------------------------ CDP 小工具 ------------------------------ */

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path: p, timeout: 5000 }, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => resolve(d));
      })
      .on('error', reject);
  });
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(
          msg.params?.exceptionDetails?.exception?.description ??
            msg.params?.exceptionDetails?.text ??
            'unknown',
        );
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${method} 超时`));
        }
      }, 30000);
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(
        `求值失败: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`,
      );
    }
    return r.result?.value;
  }
}

async function connect() {
  const list = JSON.parse(await httpGet('/json/list'));
  const page = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
  if (!page) throw new Error('找不到页面 target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('WebSocket 连接失败')), { once: true });
  });
  const cdp = new Cdp(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return cdp;
}

/* ------------------------------ 断言 ------------------------------ */

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`);
  }
}

function eq(name, actual, expected) {
  ok(name, actual === expected, { actual, expected });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  console.log('\n=== M8 / N07 批注重关联 E2E ===\n');

  // ---------- 准备文件：只留旧文件名 ----------
  // 目录由 freshDir() 建好
  const body = '# 改名测试\n\n这个文件会被改名，改名后批注应该能找回来。\n\n内容指纹一致是关键。\n';
  fs.writeFileSync(OLD_DOC, body, 'utf8');
  if (fs.existsSync(NEW_DOC)) fs.unlinkSync(NEW_DOC);
  ok('准备旧文件', fs.existsSync(OLD_DOC));

  const cdp = await connect();
  // 沙盒目录先加成工作区根：relinkCandidates / annAdd 都要过 ScopeGuard，
  // 根是持久化的，所以放在 reload 之前、reload 之后依然有效。
  const rootInfo = await cdp.eval(addRootExpr(DIR));
  ok('沙盒夹具目录已成为工作区根', rootInfo?.ok === true, rootInfo);
  await cdp.send('Page.reload');
  await sleep(3500);

  // 清掉上一轮跑残留的批注/进度，保证 reads 等断言可重复。
  // （没有"删除进度"的命令，用 ratio=0 + read=false 复位，
  //   reads 只能靠后面按"增量"断言来规避。）
  await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    for (const p of [${JSON.stringify(OLD_DOC)}, ${JSON.stringify(NEW_DOC)}]) {
      try { await backend.annClear(p); } catch { /* 路径不存在无所谓 */ }
    }
    return true;
  })()`);

  // 刷新工作区，让索引认识新目录
  await cdp.eval(`(async () => {
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    await useWorkspaceStore.getState().refresh();
    return true;
  })()`);
  await sleep(1500);

  // ---------- 1. 在旧路径上留下批注 + 进度 ----------
  const seeded = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const p = ${JSON.stringify(OLD_DOC)};
    const a1 = await backend.annAdd(p, {
      exact: '这个文件会被改名',
      note: 'N07 测试批注一号',
      color: 'yellow',
      prefix: '',
      suffix: '，改名后批注应该能找回来。',
      start: 10,
    });
    const a2 = await backend.annAdd(p, {
      exact: '内容指纹一致是关键',
      note: 'N07 测试批注二号',
      color: 'green',
      prefix: '',
      suffix: '。',
      start: 40,
    });
    await backend.progressPatch({ path: p, ratio: 0.62, read: false });
    await backend.progressPatch({ path: p, readsInc: true });
    await backend.progressPatch({ path: p, readsInc: true });
    return { a1: a1?.id ?? null, a2: a2?.id ?? null };
  })()`);
  ok('旧路径批注写入成功', seeded?.a1 && seeded?.a2, seeded);

  const oldState = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const p = ${JSON.stringify(OLD_DOC)};
    const anns = await backend.annList(p);
    const prog = await backend.progressAll();
    const rec = prog.find((r) => r.path === p);
    return { annCount: anns.length, ratio: rec?.ratio ?? null, reads: rec?.reads ?? null };
  })()`);
  eq('旧路径有 2 条批注', oldState?.annCount, 2);
  ok('旧路径有进度记录', oldState?.ratio === 0.62, oldState);
  // reads 会跨运行累加（每次跑都 +2），断言"至少 2"而不是"正好 2"，
  // 真正的验证在迁移后：迁移前后必须**相等**（不能丢失也不能凭空增加）。
  ok('旧路径记录了阅读次数', (oldState?.reads ?? 0) >= 2, oldState?.reads);
  const readsBefore = oldState?.reads ?? 0;

  // ---------- 2. 真的改名（模拟用户在资源管理器里改名）----------
  fs.renameSync(OLD_DOC, NEW_DOC);
  ok('文件已改名', !fs.existsSync(OLD_DOC) && fs.existsSync(NEW_DOC));

  await cdp.eval(`(async () => {
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    await useWorkspaceStore.getState().refresh();
    return true;
  })()`);
  await sleep(1200);

  // ---------- 3. 后端应该能找出候选 ----------
  const cands = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.relinkCandidates(${JSON.stringify(NEW_DOC)});
  })()`);
  ok('找到改名前的候选记录', Array.isArray(cands) && cands.length >= 1, cands);
  const best = cands?.[0];
  eq('候选指向旧路径', best?.oldPath, OLD_DOC);
  ok('候选统计了批注数', best?.annCount === 2, best?.annCount);
  ok('候选标记了有进度', best?.hasProgress === true, best);
  // 「原文件名」→「新文件名」名字确实变了，所以理由应当是「内容完全一致」。
  // （sameNameAndContent 是「同目录下只改了扩展名/大小写」那种情形）
  ok(
    '候选理由为「内容完全一致」（名字变了、内容没变）',
    best?.reason === 'sameContent',
    best?.reason,
  );
  ok('候选确认了内容指纹一致', best?.fingerprintMatch === true, best);

  // ---------- 4. 打开新文件应该弹提示 ----------
  await cdp.eval(`(async () => {
    const { useToastStore } = await import('/src/components/toast.ts');
    useToastStore.getState().clear();
    const { resetRelinkCache } = await import('/src/features/relink/relinkOffer.ts');
    resetRelinkCache();
    // 清掉「已问过」记录，模拟第一次遇到
    const { backend } = await import('/src/backend/index.ts');
    await backend.uiSet('relink.askedPaths', []);
    return true;
  })()`);

  await cdp.eval(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(NEW_DOC)});
    return true;
  })()`);
  await sleep(1800);

  const offered = await cdp.eval(`(async () => {
    const { useToastStore } = await import('/src/components/toast.ts');
    const items = useToastStore.getState().items;
    const hit = items.find((t) => t.message.includes('旧记录') || t.message.includes('迁移'));
    return {
      total: items.length,
      messages: items.map((t) => t.message),
      hasOffer: !!hit,
      message: hit?.message ?? null,
      actionLabel: hit?.action?.label ?? null,
    };
  })()`);
  ok('打开新文件后弹出迁移提示', offered?.hasOffer === true, offered);
  // 同一个文件只该弹一次。弹两次的话两个 toast 各带一份闭包，
  // 先点的那个搬走数据、后点的那个 0 条迁移并覆盖结果——
  // 用户看到的就是"点了迁移但批注没了"。
  ok(
    '同一个文件只弹一次迁移提示',
    (offered?.messages ?? []).filter((m) => m.includes('旧记录')).length === 1,
    offered?.messages,
  );
  ok('提示里说明了旧文件名', (offered?.message ?? '').includes('原文件名'), offered?.message);
  ok('提示里说明了批注数量', (offered?.message ?? '').includes('2 条批注'), offered?.message);
  // describe() 对进度给的是「进度 62%」这种带百分比的描述
  ok(
    '提示里说明了阅读进度',
    (offered?.message ?? '').includes('进度 62%'),
    offered?.message,
  );
  ok(
    '提示里说明了判定依据',
    (offered?.message ?? '').includes('内容完全一致'),
    offered?.message,
  );
  ok('提示带「迁移」按钮', offered?.actionLabel === '迁移', offered?.actionLabel);

  // ---------- 5. 自动迁移红线：迁移前新路径必须还是空的 ----------
  const beforeApply = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const anns = await backend.annList(${JSON.stringify(NEW_DOC)});
    const prog = await backend.progressAll();
    const rec = prog.find((r) => r.path === ${JSON.stringify(NEW_DOC)});
    return { annCount: anns.length, ratio: rec?.ratio ?? null };
  })()`);
  eq('迁移前新路径没有批注（不自动迁移）', beforeApply?.annCount, 0);

  // ---------- 6. 点「迁移」----------
  const applied = await cdp.eval(`(async () => {
    const { useToastStore } = await import('/src/components/toast.ts');
    const items = useToastStore.getState().items;
    const hit = items.find((t) => t.action?.label === '迁移');
    if (!hit) return { ok: false, why: '找不到迁移按钮' };
    // 迁移前先记下当前文档路径的真实写法，便于诊断写法不一致
    const { useDocStore } = await import('/src/stores/doc.ts');
    const ds = useDocStore.getState();
    const docPath = ds.doc?.path ?? null;
    const { backend: bk } = await import('/src/backend/index.ts');
    const cands = await bk.relinkCandidates(${JSON.stringify(NEW_DOC)});
    try {
      await hit.action.run();
    } catch (e) {
      return { ok: false, why: 'run 抛异常', err: String(e) };
    }
    await new Promise((r) => setTimeout(r, 1200));
    const msgs = useToastStore.getState().items.map((t) => t.message);
    const prog = await bk.progressAll();
    return {
      ok: true,
      toastMessages: msgs,
      docPath,
      candsNow: cands.length,
      progPaths: prog.filter((p) => p.path.includes(${JSON.stringify('m8-n07')})).map((p) => p.path),
    };
  })()`);
  ok('点击迁移没有报错', applied?.ok === true, applied);
  ok(
    '迁移过程没有报错提示',
    !(applied?.toastMessages ?? []).some((m) => m.includes('迁移失败')),
    applied?.toastMessages,
  );
  ok('迁移前候选仍存在（说明迁移真的发生了）', applied?.candsNow >= 1, applied);
  // 诊断信息落到沙盒目录里（不要写进仓库根——那会留下 `n07-diag.json` 这种散落物）
  try {
    fs.writeFileSync(
      `${DIR}/n07-diag.json`,
      JSON.stringify(
        {
          applied,
          beforeApply,
          NEW_DOC,
          OLD_DOC,
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    /* 沙盒目录已经不在了也无所谓，诊断文件不是测试结论 */
  }

  // ---------- 7. 批注和进度都到新路径了 ----------
  const afterApply = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const anns = await backend.annList(${JSON.stringify(NEW_DOC)});
    const prog = await backend.progressAll();
    const rec = prog.find((r) => r.path === ${JSON.stringify(NEW_DOC)});
    return {
      annCount: anns.length,
      notes: anns.map((a) => a.note),
      ratio: rec?.ratio ?? null,
      reads: rec?.reads ?? null,
    };
  })()`);
  eq('批注迁移到新路径', afterApply?.annCount, 2);
  ok(
    '批注内容完整保留',
    (afterApply?.notes ?? []).includes('N07 测试批注一号') &&
      (afterApply?.notes ?? []).includes('N07 测试批注二号'),
    afterApply?.notes,
  );
  ok('阅读进度迁移成功', afterApply?.ratio === 0.62, afterApply);
  // reads 只增不减：目标路径若已有更旧的残留记录，合并时取 max 是**正确**的
  // （不能因为迁移把用户的阅读次数改小）。所以断言"不小于迁移前"。
  ok('阅读次数没有丢失', (afterApply?.reads ?? 0) >= readsBefore, {
    before: readsBefore,
    after: afterApply?.reads,
  });

  // ---------- 8. 旧路径应该已经空了（避免重复迁移）----------
  const oldAfter = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const anns = await backend.annList(${JSON.stringify(OLD_DOC)});
    const prog = await backend.progressAll();
    const rec = prog.find((r) => r.path === ${JSON.stringify(OLD_DOC)});
    return { annCount: anns.length, hasProgress: !!rec };
  })()`);
  eq('旧路径批注已清空', oldAfter?.annCount, 0);

  // ---------- 9. 迁移后不该再弹（同一路径只问一次）----------
  await cdp.eval(`(async () => {
    const { useToastStore } = await import('/src/components/toast.ts');
    useToastStore.getState().clear();
    return true;
  })()`);
  await cdp.eval(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(OLD_DOC)}).catch(() => null);
    await useDocStore.getState().open(${JSON.stringify(NEW_DOC)});
    return true;
  })()`);
  await sleep(1800);
  const again = await cdp.eval(`(async () => {
    const { useToastStore } = await import('/src/components/toast.ts');
    const items = useToastStore.getState().items;
    return { hasOffer: items.some((t) => t.action?.label === '迁移'), messages: items.map((t) => t.message) };
  })()`);
  ok('迁移后不再重复提示', again?.hasOffer === false, again);

  // ---------- 10. 工作区外的路径应该被安全拒绝，而不是崩 ----------
  //
  // 这里刻意**不**断言"返回空数组"：`path_guard.rs::check()` 对不在任何根下、
  // 也没 `allow_standalone` 的路径直接抛 `AppError::OutsideWorkspace`（code
  // 为 `outside_workspace`）。这是设计上要的 —— 不能随便读用户磁盘。
  // 要验证的是"拒绝得干净"：抛出的是**我们自己的**错误类型、消息里带得出
  // 那个路径、而且是可读中文，不是 panic / IPC 卡死。
  //
  // 第二轮审计 BLOCKER-3 ②：原来这里写的是
  //   `ghost?.threw === true || ghost?.count === 0`
  // 两个分支覆盖了全部可能结果（要么抛、要么不抛），等于什么都没断言。
  // 现在收紧成：**必须抛**，且 code 必须是 outside_workspace。
  const ghost = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    try {
      const r = await backend.relinkCandidates('D:/totally/ghost/file.md');
      return { threw: false, count: r.length };
    } catch (e) {
      return { threw: true, err: String(e), code: e && e.code ? String(e.code) : null };
    }
  })()`);
  ok('工作区外的路径被拒绝（不返回结果）', ghost?.threw === true, ghost);
  ok(
    '拒绝用的是结构化错误码 outside_workspace',
    ghost?.code === 'outside_workspace',
    ghost,
  );
  ok(
    '拒绝时给出可读的错误说明',
    ghost?.threw === true && (ghost.err ?? '').length > 0,
    ghost,
  );
  // 拒绝之后后端还能正常工作（没把 store/锁搞坏）
  const stillAlive = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return (await backend.relinkOrphans()).count >= 0;
  })()`);
  ok('拒绝后后端仍然可用', stillAlive === true, stillAlive);

  // ---------- 11. 孤儿列表 ----------
  const orphans = await cdp.eval(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    return await backend.relinkOrphans();
  })()`);
  ok('孤儿接口可用', typeof orphans?.count === 'number', orphans);
  ok(
    '迁移后旧路径不再是孤儿',
    !(orphans?.items ?? []).some((i) => i.path === OLD_DOC),
    orphans?.items?.map((i) => i.path),
  );

  ok('全程无 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 5));

  // ---------- 清理 ----------
  try {
    await cdp.eval(`(async () => {
      const { backend } = await import('/src/backend/index.ts');
      const p = ${JSON.stringify(NEW_DOC)};
      await backend.annClear(p);
      await backend.progressPatch({ path: p, ratio: 0 });
      return true;
    })()`);
  } catch {
    /* 清理失败不影响结论 */
  }
  // 夹具目录也要删：留着会被全库回归脚本当成坏样本
  try {
    fs.rmSync(DIR, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===\n`);
  if (fail > 0) {
    console.log('失败项：');
    for (const f of failures) console.log('  -', f);
    process.exitCode = 1;
  }
  cdp.ws.close();
}

main()
  .catch((e) => {
    console.error('E2E 崩溃：', e);
    process.exitCode = 2;
  })
  .finally(() => {
    // 崩溃时 ws 还开着会让 node 挂住不退出，这里强制收尾
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
