/**
 * N11 专注/禅模式验收。
 *
 * 要求（架构文档 §9 M9）：禅模式进入/退出无残留。
 *
 * 验证点：
 * 1. 进入后侧栏/顶栏/状态栏/标签栏都不可见
 * 2. 正文仍然可读（不是把内容也藏了）
 * 3. 退出后所有元素**完全恢复**（无残留 = 关键）
 * 4. 快捷键可切换
 * 5. 重复切换不出错
 */
import fs from 'node:fs';
import http from 'node:http';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs）。
// 必须手写正斜杠：P1-2 的 `path_guard.rs::display_path` 让所有 IPC 出口
// 统一成 `D:/...`，`path.join` 会产出 `D:\...`，与后端返回值永不相等。
const DIR = freshDir('m9-n11');
const DOC = inDir(DIR, '禅模式测试.md');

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
  // 目录由 freshDir() 建好（且已清空）
  fs.writeFileSync(
    DOC,
    '# 禅模式测试\n\n这段正文在禅模式下必须仍然看得见。\n\n## 第二节\n\n更多内容。\n',
    'utf8',
  );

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
  console.log('\n=== N11 禅模式 E2E ===\n');

  // 夹具在沙盒里，不在任何工作区根下 —— 不加根 docRead 会被 ScopeGuard 拒绝。
  const rootInfo = await ev(addRootExpr(DIR));
  ok('沙盒夹具已加成工作区根', rootInfo?.ok === true, rootInfo);
  await sleep(1200);

  // ---------- 1. 打开文档，确保先退出禅模式 ----------
  await ev(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(DOC.replace(/\\/g, '/'))});
    const { useUiStore } = await import('/src/stores/ui.ts');
    useUiStore.getState().setZenMode(false);
    return true;
  })()`);
  await sleep(1500);

  /** 采集当前 UI 可见性快照 */
  const snap = () =>
    ev(`(async () => {
      const pick = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { found: false, visible: false };
        const cs = getComputedStyle(el);
        return {
          found: true,
          visible: cs.display !== 'none' && cs.visibility !== 'hidden' && cs.width !== '0px',
        };
      };
      const { useUiStore } = await import('/src/stores/ui.ts');
      return {
        zenMode: useUiStore.getState().zenMode,
        side: pick('.shell__side'),
        right: pick('.shell__right'),
        topbar: pick('.topbar'),
        statusbar: pick('.statusbar'),
        tabbar: pick('.tabbar'),
        docText: (document.querySelector('.doc')?.textContent ?? '').slice(0, 60),
        docVisible: (() => {
          const el = document.querySelector('.doc');
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 100 && r.height > 50;
        })(),
        shellZen: document.querySelector('.shell')?.classList.contains('zen') ?? false,
        bodyZen: document.body.classList.contains('zen-mode'),
        htmlZen: document.documentElement.classList.contains('zen-mode'),
      };
    })()`);

  const before = await snap();
  ok('初始不在禅模式', before?.zenMode === false, before?.zenMode);
  ok('初始侧栏可见', before?.side?.visible === true, before?.side);
  ok('初始顶栏可见', before?.topbar?.visible === true, before?.topbar);

  // ---------- 2. 进入禅模式（走真实键盘） ----------
  //
  // 审计书 `md_reader_audit_and_fix_plan.md:44` 批评「直接用 JS 调用
  // `setZenMode` 而非模拟键盘触发」。这里改成派发真实 keydown，
  // 让「快捷键 → App 的 switch → store → CSS class」整条链路都被覆盖。
  await ev(`(async () => {
    const { useUiStore } = await import('/src/stores/ui.ts');
    useUiStore.getState().setZenMode(false);   // 只做前置归零
    await new Promise((r) => setTimeout(r, 200));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(800);

  const inZen = await snap();
  ok('状态已切换到禅模式', inZen?.zenMode === true, inZen?.zenMode);
  ok('.shell 有 zen class', inZen?.shellZen === true, inZen?.shellZen);
  ok('body 有 zen-mode class（N04 细节样式需要）', inZen?.bodyZen === true, inZen?.bodyZen);
  ok('html 有 zen-mode class', inZen?.htmlZen === true, inZen?.htmlZen);
  ok('侧栏已隐藏', inZen?.side?.visible === false, inZen?.side);
  ok('顶栏已隐藏', inZen?.topbar?.visible === false, inZen?.topbar);
  ok('状态栏已隐藏', inZen?.statusbar?.visible === false, inZen?.statusbar);
  // 正文必须还在——禅模式不是"把一切都藏了"
  ok('正文仍然可见（关键：不能把内容也藏了）', inZen?.docVisible === true, inZen?.docVisible);
  ok('正文内容还在', (inZen?.docText ?? '').includes('禅模式测试'), inZen?.docText);

  // ---------- 3. 退出禅模式（走 Esc，也是真实键盘） ----------
  await ev(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(800);

  const after = await snap();
  ok('状态已退回', after?.zenMode === false, after?.zenMode);
  ok('shell 的 zen class 已移除（无残留）', after?.shellZen === false, after?.shellZen);
  ok('body 的 zen-mode 已移除（无残留）', after?.bodyZen === false, after?.bodyZen);
  ok('html 的 zen-mode 已移除（无残留）', after?.htmlZen === false, after?.htmlZen);
  ok('侧栏恢复可见', after?.side?.visible === true, after?.side);
  ok('顶栏恢复可见', after?.topbar?.visible === true, after?.topbar);
  ok('状态栏恢复可见', after?.statusbar?.visible === true, after?.statusbar);

  // 和进入前逐项对比，确保完全一致
  ok(
    '退出后与进入前完全一致（逐项对比）',
    JSON.stringify({ s: after?.side, t: after?.topbar, b: after?.statusbar }) ===
      JSON.stringify({ s: before?.side, t: before?.topbar, b: before?.statusbar }),
    { before: { s: before?.side, t: before?.topbar, b: before?.statusbar }, after: { s: after?.side, t: after?.topbar, b: after?.statusbar } },
  );

  // ---------- 4. 快捷键切换 ----------
  //
  // 审计书 `md_reader_audit_and_fix_plan.md:44` 点名这里原来按 F11 断言，
  // 拿不到就 `console.log('(跳过 F11 快捷键断言：该键未绑定禅模式)')` ——
  // 一条永远「成功」的跳过。实际上 F11 从 P1-3 起**绑定的是「切换全屏」**
  // （`src/features/help/shortcuts.ts:80` 的 `view.fullscreen`），
  // 禅模式是 Ctrl+Shift+Z（`:79` 的 `view.zen`）。
  //
  // 现在两个键位都真断言，不再有条件跳过：按错键就该 FAIL。
  const viaKey = await ev(`(async () => {
    const { useUiStore } = await import('/src/stores/ui.ts');
    useUiStore.getState().setZenMode(false);
    await new Promise((r) => setTimeout(r, 200));
    const fire = (init) => window.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
    );
    // Ctrl+Shift+Z 进禅模式
    fire({ key: 'z', ctrlKey: true, shiftKey: true });
    await new Promise((r) => setTimeout(r, 400));
    const onByKey = useUiStore.getState().zenMode;
    // Esc 退出（view.zenExit）
    fire({ key: 'Escape' });
    await new Promise((r) => setTimeout(r, 400));
    const offByEsc = useUiStore.getState().zenMode === false;
    // Ctrl+Shift+Z 再来一次，确认可重复
    fire({ key: 'z', ctrlKey: true, shiftKey: true });
    await new Promise((r) => setTimeout(r, 400));
    const again = useUiStore.getState().zenMode;
    fire({ key: 'Escape' });
    await new Promise((r) => setTimeout(r, 300));
    return { onByKey, offByEsc, again, final: useUiStore.getState().zenMode };
  })()`);
  ok('Ctrl+Shift+Z 能进入禅模式', viaKey?.onByKey === true, viaKey);
  ok('Esc 能退出禅模式', viaKey?.offByEsc === true, viaKey);
  ok('Ctrl+Shift+Z 可重复进入', viaKey?.again === true, viaKey);
  ok('退出后状态归零', viaKey?.final === false, viaKey);

  // F11 是「切换全屏」而不是禅模式，这里断言它**不会**误改禅模式状态
  // （真实全屏需要 `getCurrentWindow().setFullscreen()`，headless 下不可断言视觉，
  // 但「按 F11 不该把禅模式带开」是能确定的产品语义）。
  const f11 = await ev(`(async () => {
    const { useUiStore } = await import('/src/stores/ui.ts');
    useUiStore.getState().setZenMode(false);
    await new Promise((r) => setTimeout(r, 200));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F11', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 300));
    return { zenMode: useUiStore.getState().zenMode };
  })()`);
  ok('F11 不会误开禅模式（它绑的是全屏）', f11?.zenMode === false, f11);

  // ---------- 5. 重复切换不出错 ----------
  const repeat = await ev(`(async () => {
    const { useUiStore } = await import('/src/stores/ui.ts');
    for (let i = 0; i < 5; i++) {
      useUiStore.getState().toggleZenMode();
      await new Promise((r) => setTimeout(r, 60));
    }
    useUiStore.getState().setZenMode(false);
    await new Promise((r) => setTimeout(r, 300));
    return {
      final: useUiStore.getState().zenMode,
      bodyZen: document.body.classList.contains('zen-mode'),
    };
  })()`);
  ok('连续切换 5 次后状态一致', repeat?.final === false, repeat);
  ok('连续切换后无 class 残留', repeat?.bodyZen === false, repeat);

  ok('全程无 JS 异常', exceptions.length === 0, exceptions.slice(0, 3));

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
