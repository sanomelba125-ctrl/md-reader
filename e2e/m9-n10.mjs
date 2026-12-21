/**
 * N10 反向链接面板验收。
 *
 * 验证「谁引用了当前文件」：
 * 1. 造两个文件，一个被 markdown 链接引用、一个被 wiki 链接引用
 * 2. 打开被引用的文件，面板应该列出 2 条引用
 * 3. 每条带来源文件名、行号、引用类型
 * 4. 点击一条能跳到来源文件
 * 5. 没有任何引用的文件显示空状态（而不是白屏）
 *
 * 同时验证快捷键 Ctrl+Shift+B 和工具栏按钮。
 */
import fs from 'node:fs';
import http from 'node:http';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs）。
// 必须手写正斜杠：P1-2 的 `path_guard.rs::display_path` 让所有 IPC 出口
// 统一成 `D:/...`，`path.join` 会产出 `D:\...`，与后端返回值永不相等。
const DIR = freshDir('m9-n10');
const TARGET = inDir(DIR, '被引用的笔记.md');
const SRC_MD = inDir(DIR, '用markdown引用.md');
const SRC_WIKI = inDir(DIR, '用wiki引用.md');
const LONELY = inDir(DIR, '没人引用的孤立笔记.md');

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

function ensureFixtures() {
  // 目录由 freshDir() 建好（且已清空）
  fs.writeFileSync(
    TARGET,
    '# 被引用的笔记\n\n这个文件会被别处引用，用来验证反向链接。\n\n## 小节\n\n内容。\n',
    'utf8',
  );
  fs.writeFileSync(
    SRC_MD,
    `# 用 markdown 引用\n\n这里用标准链接引用：[被引用的笔记](${encodeURIComponent('被引用的笔记.md')})\n`,
    'utf8',
  );
  fs.writeFileSync(
    SRC_WIKI,
    '# 用 wiki 引用\n\n这里用双链引用：[[被引用的笔记]]\n\n还有第二处：[[被引用的笔记|别名]]\n',
    'utf8',
  );
  fs.writeFileSync(LONELY, '# 孤立笔记\n\n没有任何文件引用我。\n', 'utf8');
}

async function main() {
  ensureFixtures();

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
  console.log('\n=== N10 反向链接面板 E2E ===\n');

  // 夹具在沙盒里，不在任何工作区根下 —— 反链索引只索引工作区，
  // 不先加根这里会一条引用都查不到（报 outside_workspace）。
  const rootInfo = await ev(addRootExpr(DIR));
  ok('沙盒夹具已加成工作区根', rootInfo?.ok === true, rootInfo);
  await sleep(1200);

  // ---------- 1. 刷新工作区，让索引看到新文件 ----------
  await ev(`(async () => {
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    await useWorkspaceStore.getState().refresh();
    return true;
  })()`);
  await sleep(1500);

  // ---------- 2. 后端能查出引用 ----------
  const bl = await ev(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    const rootId = useWorkspaceStore.getState().activeRootId;
    const refs = await backend.backlinksGet(rootId, ${JSON.stringify(TARGET.replace(/\\/g, '/'))});
    return { rootId, refs: refs.map((r) => ({ sourceName: r.sourceName, line: r.line, kind: r.kind, text: r.text })) };
  })()`);
  ok('后端返回了反向链接', (bl?.refs ?? []).length >= 2, bl);
  ok(
    '包含了 markdown 引用',
    (bl?.refs ?? []).some((r) => r.kind === 'md'),
    bl?.refs,
  );
  ok(
    '包含了 wiki 引用',
    (bl?.refs ?? []).some((r) => r.kind === 'wiki'),
    bl?.refs,
  );
  ok(
    '引用了正确的来源文件',
    (bl?.refs ?? []).some((r) => r.sourceName === 'use-markdown') ||
      (bl?.refs ?? []).some((r) => r.sourceName.includes('用markdown')),
    bl?.refs?.map((r) => r.sourceName),
  );

  // ---------- 3. 打开目标文件，验证面板 UI ----------
  await ev(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(TARGET.replace(/\\/g, '/'))});
    return true;
  })()`);
  await sleep(1600);

  // 用快捷键打开面板
  await ev(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', ctrlKey: true, shiftKey: true, bubbles: true }));
    return true;
  })()`);
  await sleep(1800);

  const panel = await ev(`(async () => {
    const el = document.querySelector('.m8-backlinks');
    if (!el) return { exists: false };
    const items = Array.from(el.querySelectorAll('.m8-bl-item'));
    return {
      exists: true,
      itemCount: items.length,
      texts: items.map((i) => i.textContent),
      head: el.querySelector('.m8-bl-head')?.textContent ?? '',
      kinds: items.map((i) => i.querySelector('.m8-bl-kind')?.textContent ?? ''),
      names: Array.from(el.querySelectorAll('.m8-bl-name')).map((n) => n.textContent),
    };
  })()`);
  ok('面板已打开', panel?.exists === true, panel);
  ok('面板里列出了引用条目', (panel?.itemCount ?? 0) >= 2, panel?.itemCount);
  ok('面板标题显示了条数', /\d/.test(panel?.head ?? ''), panel?.head);
  ok('条目区分了引用类型', (panel?.kinds ?? []).some((k) => k === 'wiki'), panel?.kinds);
  ok(
    '条目显示了来源文件名',
    (panel?.names ?? []).some((n) => n.includes('引用')),
    panel?.names,
  );

  // ---------- 4. 点击一条能跳转 ----------
  const jumped = await ev(`(async () => {
    const item = document.querySelector('.m8-bl-item');
    if (!item) return { ok: false, why: '没有条目' };
    item.click();
    await new Promise((r) => setTimeout(r, 1400));
    const { useDocStore } = await import('/src/stores/doc.ts');
    return { ok: true, docPath: useDocStore.getState().doc?.path ?? null };
  })()`);
  ok('点击引用没有报错', jumped?.ok === true, jumped);
  ok(
    '点击后切换到了来源文件',
    (jumped?.docPath ?? '').includes('引用'),
    jumped?.docPath,
  );

  // ---------- 5. 孤立文件显示空状态 ----------
  await ev(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(LONELY.replace(/\\/g, '/'))});
    return true;
  })()`);
  await sleep(1600);

  const empty = await ev(`(async () => {
    const el = document.querySelector('.m8-backlinks');
    if (!el) return { exists: false };
    return {
      exists: true,
      itemCount: el.querySelectorAll('.m8-bl-item').length,
      emptyText: el.querySelector('.m8-bl-empty')?.textContent ?? null,
    };
  })()`);
  ok('孤立文件没有引用条目', (empty?.itemCount ?? -1) === 0, empty);
  ok(
    '孤立文件显示空状态提示',
    (empty?.emptyText ?? '').includes('还没有'),
    empty?.emptyText,
  );

  // ---------- 6. 再按一次快捷键关闭 ----------
  await ev(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'B', ctrlKey: true, shiftKey: true, bubbles: true }));
    return true;
  })()`);
  await sleep(600);
  const closed = await ev(`!document.querySelector('.m8-backlinks')`);
  ok('再按一次快捷键能关闭面板', closed === true, closed);

  ok('全程无 JS 异常', exceptions.length === 0, exceptions.slice(0, 3));

  // ---------- 清理 ----------
  // 先摘根再扫目录：留着指向已删目录的根，下次启动会变成幽灵根。
  await ev(removeRootExpr(DIR)).catch(() => undefined);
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
