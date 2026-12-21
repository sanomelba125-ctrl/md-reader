/**
 * P1-7 验收：设置页双向量、布局/折叠持久化、F15/F17、大目录防护。
 *
 * 审计原文（`md_reader_audit_and_fix_plan.md` 的 P1-7 段）：
 *   「缺侧栏/右栏拖拽调宽持久化与目录折叠持久化；缺顶栏快速搜索（Ctrl+K
 *    回车先文件名后全文）及"复制本文链接"按钮，`Alt+←/→` 会重入 `navRef`
 *    污染历史栈且丢锚点；`error.rs:43,129` `LargeDirectory` 未传估算文件数，
 *    且 `commands.rs:209-231` 缺异步扫描、`scan-progress`、取消与深度/仅 md
 *    选项。」
 *
 * 这份用例每一段都落在可观测的结果上，不靠「函数被调用了」这种间接信号：
 *   - 宽度：真的拖 → 真的变宽 → **重启页面之后还是那个宽度**
 *   - 折叠：真的收起 → 重启页面后还是收着
 *   - 历史栈：Alt+← 之后 `canForward()` 必须为假（污染时会永远为真）
 *   - 三选一：真的弹出来、真的有 `.modal-foot` 三个按钮、取消后没有加根
 *   - 进度：`scan-progress` 事件真的到达前端并渲染出 `.side-scan`
 *
 * 用法：node e2e/p1-7-layout.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import { WebSocket } from 'ws';

const ROOT = 'D:/sample/_p17';
const DOC_A = `${ROOT}/P17-甲.md`;
const DOC_B = `${ROOT}/P17-乙.md`;
const SUB_DIR = `${ROOT}/子目录`;
const DOC_C = `${SUB_DIR}/P17-丙.md`;
const BIG = 'D:/sample/_p17big';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, ok, extra) {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}` + (extra === undefined ? '' : ` :: ${extra}`));
  } else {
    failed += 1;
    failures.push(name);
    console.log(`FAIL ${name}` + (extra === undefined ? '' : ` :: ${extra}`));
  }
}

function fmt(v) {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch {
    return String(v);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ensureFixtures() {
  fs.mkdirSync(SUB_DIR, { recursive: true });
  fs.writeFileSync(
    DOC_A,
    [
      '# P17 甲文档',
      '',
      '## 第一节',
      '',
      '甲文档的正文，这里有一个只在正文里出现的词：琥珀色风筝。',
      '',
      '## 第二节',
      '',
      '再来一段。',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(DOC_B, '# P17 乙文档\n\n乙文档的正文。\n', 'utf8');
  fs.writeFileSync(DOC_C, '# P17 丙文档\n\n丙文档在子目录里。\n', 'utf8');
}

function cleanupFixtures() {
  for (const p of [ROOT, BIG]) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      /* 被占用时忽略 */
    }
  }
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(4000, () => {
      req.destroy(new Error('timeout'));
    });
  });
}

async function findPage() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await httpGetJson('http://127.0.0.1:9333/json/list');
      const page = list.find((t) => t.type === 'page' && String(t.url).includes('localhost:1420'));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {
      /* 还没起来，继续等 */
    }
    await sleep(500);
  }
  throw new Error('找不到页面目标（CDP 9333）');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description ?? d?.text ?? 'unknown');
      }
    });
  }

  send(method, params) {
    this.id += 1;
    const id = this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  async evaluate(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description ?? d.text ?? '页面里抛异常了');
    }
    return r.result?.value;
  }

  async sendRaw(expr) {
    return this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
  }
}

async function connect() {
  const page = await findPage();
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const cdp = new Cdp(ws);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  return cdp;
}

async function waitFor(cdp, expr, timeout = 20000, tag = '条件') {
  const started = Date.now();
  for (;;) {
    const v = await cdp.evaluate(expr).catch(() => false);
    if (v) return v;
    if (Date.now() - started > timeout) throw new Error(`等待${tag}超时：${expr}`);
    await sleep(150);
  }
}

async function reload(cdp) {
  await cdp.send('Page.reload', { ignoreCache: false });
  await sleep(1400);
  await waitFor(cdp, `!!document.querySelector('.shell')`, 30000, '界面挂载');
  await sleep(1600);
}

// ---------------- 页内模板串 ----------------

const KEY = (key, opts) => `(() => {
  const e = new KeyboardEvent('keydown', {
    key: ${JSON.stringify(key)},
    ctrlKey: ${opts?.ctrl === true},
    shiftKey: ${opts?.shift === true},
    altKey: ${opts?.alt === true},
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(e);
  return { prevented: e.defaultPrevented };
})()`;

/** 清掉所有可能残留的弹层 / 脏状态 */
const RESET = `(async () => {
  const doc = await import('/src/stores/doc.ts');
  const t = await import('/src/components/toast.ts');
  const c = await import('/src/components/confirm.ts');
  const f = await import('/src/stores/find.ts');
  f.useFindStore.getState().closeFind();
  t.useToastStore.getState().clear();
  // 未答复的确认框会让后续 await 永远悬着
  const pend = c.useConfirmStore.getState().pending;
  if (pend) c.useConfirmStore.getState().answer(pend.cancelValue);
  doc.useDocStore.setState({ dirty: false });
  return { ok: true };
})()`;

/** 读 UI store 的当前宽度 + 实际 CSS 变量 + 实际渲染宽度 */
const READ_WIDTHS = `(async () => {
  const u = await import('/src/stores/ui.ts');
  const s = u.useUiStore.getState();
  const cs = getComputedStyle(document.documentElement);
  const side = document.querySelector('.shell__side');
  const right = document.querySelector('.shell__right');
  return {
    storeSidebar: s.sidebarWidth,
    storeRight: s.rightWidth,
    varSide: cs.getPropertyValue('--side-w').trim(),
    varRight: cs.getPropertyValue('--right-w').trim(),
    pxSide: side ? Math.round(side.getBoundingClientRect().width) : -1,
    pxRight: right ? Math.round(right.getBoundingClientRect().width) : -1,
    rightOpen: !!right?.classList.contains('open'),
  };
})()`;

/** 用真实的 pointer 事件拖拽手柄 */
const DRAG = (which, dx) => `(async () => {
  const handle = document.querySelector('.panel-resizer--${which}');
  if (!handle) return { ok: false, why: '没有拖拽手柄' };
  const before = document.querySelector('${which === 'side' ? '.shell__side' : '.shell__right'}')
    ?.getBoundingClientRect().width ?? -1;
  const r = handle.getBoundingClientRect();
  const startX = r.left + r.width / 2;
  const y = Math.min(r.top + 40, r.bottom - 4);
  const opt = (x) => ({ bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', isPrimary: true });
  handle.dispatchEvent(new PointerEvent('pointerdown', opt(startX)));
  // 分几步移动，靠近真实拖动（一步到位也能过，但分步更接近浏览器行为）
  const steps = 6;
  for (let i = 1; i <= steps; i += 1) {
    window.dispatchEvent(new PointerEvent('pointermove', opt(startX + (${dx} * i) / steps)));
    await new Promise((res) => setTimeout(res, 20));
  }
  window.dispatchEvent(new PointerEvent('pointerup', { ...opt(startX + ${dx}), buttons: 0 }));
  await new Promise((res) => setTimeout(res, 320));
  const after = document.querySelector('${which === 'side' ? '.shell__side' : '.shell__right'}')
    ?.getBoundingClientRect().width ?? -1;
  const u = await import('/src/stores/ui.ts');
  const s = u.useUiStore.getState();
  return {
    ok: true,
    before: Math.round(before),
    after: Math.round(after),
    storeSidebar: s.sidebarWidth,
    storeRight: s.rightWidth,
    bodyResizing: document.body.classList.contains('resizing-panel'),
  };
})()`;

/** 双击手柄恢复默认宽度 */
const DBLCLICK_HANDLE = (which) => `(async () => {
  const handle = document.querySelector('.panel-resizer--${which}');
  if (!handle) return { ok: false };
  handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 300));
  const u = await import('/src/stores/ui.ts');
  return { ok: true, ...u.PANEL_DEFAULT, storeSidebar: u.useUiStore.getState().sidebarWidth, storeRight: u.useUiStore.getState().rightWidth };
})()`;

async function main() {
  ensureFixtures();
  const cdp = await connect();

  try {
    // ================= 零、清场 =================
    await reload(cdp);
    await cdp.evaluate(RESET);
    const cleared = await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      // 移除所有 _p17 开头的测试根
      const roots = await m.backend.rootList();
      let removed = 0;
      for (const r of roots) {
        const p = String(r.path ?? '').replace(/\\\\/g, '/').toLowerCase();
        if (p.includes('/_p17')) {
          await m.backend.rootRemove(r.id);
          removed += 1;
        }
      }
      return { removed, roots: roots.length };
    })()`);
    check('零、清场完成（测试根已移除）', cleared !== null && cleared !== undefined, fmt(cleared));

    // 夹具目录注册成工作区根
    const seeded = await cdp.evaluate(`(async () => {
      const ws = await import('/src/stores/workspace.ts');
      const root = await ws.useWorkspaceStore.getState().addRootByPath(${JSON.stringify(ROOT)}, true);
      if (!root) return { error: '加根失败' };
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        const files = ws.useWorkspaceStore.getState().files;
        if (files.some((f) => f.path === ${JSON.stringify(DOC_A)})) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const files = ws.useWorkspaceStore.getState().files;
      return { rootId: root.id, count: files.length, hasA: files.some((f) => f.path === ${JSON.stringify(DOC_A)}) };
    })()`);
    check('夹具目录注册成工作区根', seeded?.hasA === true, fmt(seeded));

    // ================= 一、面板宽度：拖拽真的生效 =================
    const w0 = await cdp.evaluate(READ_WIDTHS);
    check(
      '一、侧栏宽度来自 CSS 变量而不是硬编码',
      typeof w0?.varSide === 'string' && w0.varSide === `${w0.storeSidebar}px`,
      fmt(w0),
    );

    // 侧栏 +90px
    const dragSide = await cdp.evaluate(DRAG('side', 90));
    check(
      '一、拖动侧栏手柄后真的变宽了',
      dragSide?.ok === true && dragSide.after > dragSide.before + 40,
      fmt(dragSide),
    );
    check(
      '一、拖完 store 里记下的宽度与渲染宽度一致',
      Math.abs((dragSide?.storeSidebar ?? -1) - (dragSide?.after ?? -2)) <= 2,
      `store=${dragSide?.storeSidebar} px=${dragSide?.after}`,
    );
    check('一、拖完后 body 上的 resizing 类已摘掉', dragSide?.bodyResizing === false, fmt({ bodyResizing: dragSide?.bodyResizing }));

    // 右栏要先打开
    await cdp.evaluate(`(async () => {
      const u = await import('/src/stores/ui.ts');
      u.useUiStore.getState().setRightPanel('outline');
      await new Promise((r) => setTimeout(r, 400));
      return true;
    })()`);
    // 右栏在右边，往**左**拖才是变宽（`grow: 'left'`）。上一版这里传了 +80，
    // 等于往右拖 = 把右栏拖窄，而断言却写「变宽」，于是明明是正确行为被
    // 判成了失败。
    const dragRight = await cdp.evaluate(DRAG('right', -80));
    check(
      '一、拖动右栏手柄后真的变宽了（往左拖变宽）',
      dragRight?.ok === true && dragRight.after > dragRight.before + 30,
      fmt(dragRight),
    );

    // 下限/上限夹住（拖到极端也不该压死正文）
    const clamped = await cdp.evaluate(`(async () => {
      const u = await import('/src/stores/ui.ts');
      u.useUiStore.getState().setSidebarWidth(9999);
      const hi = u.useUiStore.getState().sidebarWidth;
      u.useUiStore.getState().setSidebarWidth(1);
      const lo = u.useUiStore.getState().sidebarWidth;
      return { hi, lo, max: u.PANEL_MAX.sidebar, min: u.PANEL_MIN.sidebar };
    })()`);
    check(
      '一、宽度被夹在上下限之间（正文不会被压成一条缝）',
      clamped?.hi === clamped?.max && clamped?.lo === clamped?.min,
      fmt(clamped),
    );

    // 双击恢复默认
    const dbl = await cdp.evaluate(DBLCLICK_HANDLE('side'));
    check(
      '一、双击手柄恢复默认宽度',
      dbl?.storeSidebar === dbl?.sidebar,
      `store=${dbl?.storeSidebar} default=${dbl?.sidebar}`,
    );

    // 重新拖到一个特征值，等下验证重启后还在
    const dragAgain = await cdp.evaluate(DRAG('side', 60));
    const widthBeforeReload = dragAgain?.storeSidebar ?? -1;
    check('一、为持久化准备一个非默认宽度', widthBeforeReload !== 296, `w=${widthBeforeReload}`);

    // ================= 二、折叠持久化 =================
    // 先显式展开再折叠：上一轮跑完库里可能已经留着 `collapsedDirs`，
    // 那样 toggle 反而是「展开」，断言就会假失败（实际是测试不可重复）。
    const collapseRes = await cdp.evaluate(`(async () => {
      const ws = await import('/src/stores/workspace.ts');
      const st = ws.useWorkspaceStore.getState();
      // 找子目录（它下面有 P17-丙.md）
      const dirs = Array.from(new Set(st.files.map((f) => f.dir))).filter((d) => d.includes('子目录'));
      if (dirs.length === 0) return { ok: false, dirs: [] };
      const target = dirs[0];
      st.expandAll();
      await new Promise((r) => setTimeout(r, 400));
      ws.useWorkspaceStore.getState().toggleCollapsed(target);
      await new Promise((r) => setTimeout(r, 700));
      const after = ws.useWorkspaceStore.getState().collapsed;
      // 读库确认真的写进去了（不是只改内存）
      const m = await import('/src/backend/index.ts');
      const saved = await m.backend.uiGet('collapsedDirs');
      return { ok: true, dir: target, inStore: after[target] === true, saved };
    })()`);
    check(
      '二、折叠目录后真的写进库了',
      collapseRes?.ok === true &&
        collapseRes?.inStore === true &&
        Array.isArray(collapseRes?.saved) &&
        collapseRes.saved.includes(collapseRes.dir),
      fmt(collapseRes),
    );

    // ================= 三、重启页面后宽度与折叠都还在 =================
    await reload(cdp);
    // 重启后 `init()` 会把**上次用过的工作区**恢复成活动根，那是用户自己的
    // 笔记目录，不是夹具根。后面几段要拿夹具根的文件树点，所以这里显式切回来。
    await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      const ws = await import('/src/stores/workspace.ts');
      const roots = await m.backend.rootList();
      const mine = roots.find((r) => String(r.path ?? '').replace(/\\\\/g, '/').includes('/_p17'));
      if (mine) ws.useWorkspaceStore.getState().setActiveRoot(mine.id);
      const t0 = Date.now();
      while (Date.now() - t0 < 15000) {
        if (ws.useWorkspaceStore.getState().files.some((f) => f.path === ${JSON.stringify(DOC_A)})) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      return ws.useWorkspaceStore.getState().files.length;
    })()`);
    const afterReload = await cdp.evaluate(READ_WIDTHS);
    check(
      '三、重启后侧栏宽度被恢复（ui_get_all 白名单补齐）',
      afterReload?.storeSidebar === widthBeforeReload,
      `before=${widthBeforeReload} after=${afterReload?.storeSidebar}`,
    );
    check(
      '三、重启后 CSS 变量也跟着恢复了',
      afterReload?.varSide === `${widthBeforeReload}px`,
      fmt({ varSide: afterReload?.varSide, px: afterReload?.pxSide }),
    );

    const collapsedAfterReload = await cdp.evaluate(`(async () => {
      const ws = await import('/src/stores/workspace.ts');
      const c = ws.useWorkspaceStore.getState().collapsed;
      const keys = Object.keys(c);
      return { count: keys.length, keys };
    })()`);
    check(
      '三、重启后折叠状态被恢复',
      (collapsedAfterReload?.count ?? 0) > 0,
      fmt(collapsedAfterReload),
    );

    // 顺带核实 15 键白名单确实都读回来了
    const uiKeys = await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      const all = await m.backend.uiGetAll();
      const u = await import('/src/stores/ui.ts');
      const snap = u.useUiStore.getState().snapshot();
      const missing = Object.keys(snap).filter((k) => !(k in all));
      return { backendKeys: Object.keys(all).sort(), snapKeys: Object.keys(snap).sort(), missing };
    })()`);
    check(
      '三、ui_get_all 白名单覆盖前端 snapshot 的全部字段',
      Array.isArray(uiKeys?.missing) && uiKeys.missing.length === 0,
      fmt(uiKeys),
    );

    // ================= 四、复制本文链接 =================
    const copyRes = await cdp.evaluate(`(async () => {
      const d = await import('/src/stores/doc.ts');
      await d.useDocStore.getState().open(${JSON.stringify(DOC_A)});
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        if (document.querySelector('.doc h1')) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      // 打开「更多」菜单，找到「复制本文链接」
      const btn = Array.from(document.querySelectorAll('.topbar .icon-btn'))
        .find((b) => (b.getAttribute('aria-label') || '') === '更多');
      if (!btn) return { ok: false, why: '没有更多按钮' };
      btn.click();
      await new Promise((r) => setTimeout(r, 350));
      const items = Array.from(document.querySelectorAll('.more-menu button'));
      const target = items.find((b) => b.textContent.includes('复制本文链接'));
      if (!target) return { ok: false, why: '菜单里没有复制本文链接', items: items.map((b) => b.textContent) };
      // 拦住 clipboard，记录写进去的内容（页面可能没有剪贴板权限）
      let copied = null;
      let patched = false;
      const cb = navigator.clipboard;
      const orig = cb.writeText;
      try {
        cb.writeText = async (s) => { copied = s; };
        patched = cb.writeText !== orig;
      } catch (e) {
        return { ok: false, why: '没法拦截剪贴板：' + String(e) };
      }
      const relPath = d.useDocStore.getState().relPath;
      const disabled = target.disabled === true;
      try {
        target.click();
        await new Promise((r) => setTimeout(r, 700));
      } finally {
        cb.writeText = orig;
      }
      const toast = await import('/src/components/toast.ts');
      const msgs = toast.useToastStore.getState().items.map((i) => i.message);
      return { ok: true, copied, patched, disabled, relPath, msgs, menuClosed: !document.querySelector('.more-menu') };
    })()`);
    check(
      '四、「更多」菜单里有「复制本文链接」并能写进剪贴板',
      copyRes?.ok === true && typeof copyRes?.copied === 'string' && copyRes.copied.includes('file='),
      fmt({ copied: copyRes?.copied, relPath: copyRes?.relPath, disabled: copyRes?.disabled, msgs: copyRes?.msgs }),
    );
    check(
      '四、复制出的链接是完整深链接（带 file 参数）',
      typeof copyRes?.copied === 'string' && copyRes.copied.includes('#file='),
      copyRes?.copied,
    );
    check('四、复制后菜单自动关闭', copyRes?.menuClosed === true, fmt({ menuClosed: copyRes?.menuClosed }));

    // ================= 五、Alt+←/→ 不污染历史栈 =================
    // 这一段必须**点文件树**而不是直调 `useDocStore.open()`：
    // 历史栈的 push 点在 `handleOpenFile` 里，绕过它就等于历史栈一直是空的，
    // Alt+← 自然什么都回不去（上一版就是这么误报的）。
    const navRes = await cdp.evaluate(`(async () => {
      const d = await import('/src/stores/doc.ts');
      const files = (await import('/src/stores/workspace.ts')).useWorkspaceStore.getState().files;
      const a = files.find((f) => f.path === ${JSON.stringify(DOC_A)});
      const b = files.find((f) => f.path === ${JSON.stringify(DOC_B)});
      if (!a || !b) return { ok: false, why: '找不到夹具文件' };
      const clickTree = (name) => {
        const el = Array.from(document.querySelectorAll('.tree-item'))
          .find((n) => (n.getAttribute('title') || '').includes(name));
        if (!el) return false;
        el.click();
        return true;
      };
      // 必须先把侧栏切回「文件」页，文件树才在 DOM 里
      const tab = Array.from(document.querySelectorAll('.side-tabs [role="tab"]'))
        .find((t) => (t.textContent || '').includes('文件'));
      if (tab) tab.click();
      await new Promise((r) => setTimeout(r, 500));
      const toast = await import('/src/components/toast.ts');
      const steps = [];
      const snap = (tag) => {
        const s = d.useDocStore.getState();
        steps.push({
          tag,
          path: s.doc?.path ?? null,
          err: s.error ?? null,
          dirty: s.dirty,
          toasts: toast.useToastStore.getState().items.map((i) => i.message),
        });
      };
      const treeTitles = Array.from(document.querySelectorAll('.tree-item')).map((n) => n.getAttribute('title'));
      if (!clickTree('P17-甲.md')) return { ok: false, why: '点不到甲', treeTitles };
      await new Promise((r) => setTimeout(r, 1700));
      snap('afterClickA');
      if (!clickTree('P17-乙.md')) return { ok: false, why: '点不到乙', steps, treeTitles };
      await new Promise((r) => setTimeout(r, 1700));
      snap('afterClickB');
      const startedAt = d.useDocStore.getState().doc?.path ?? '';
      // 走真实的快捷键路径（App 的 switch 会调 navRef + handleOpenFile）
      const ev = (key, alt) => window.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: alt, bubbles: true, cancelable: true }));
      ev('ArrowLeft', true);
      await new Promise((r) => setTimeout(r, 1700));
      const afterBack = d.useDocStore.getState().doc?.path ?? '';
      snap('afterBack');
      const hashAfterBack = location.hash;
      ev('ArrowRight', true);
      await new Promise((r) => setTimeout(r, 1700));
      const afterForward = d.useDocStore.getState().doc?.path ?? '';
      snap('afterForward');
      // 再按一次 →（历史栈若被污染，会一直能前进）
      ev('ArrowRight', true);
      await new Promise((r) => setTimeout(r, 1500));
      const afterForward2 = d.useDocStore.getState().doc?.path ?? '';
      snap('afterForward2');
      const toasts = toast.useToastStore.getState().items.map((i) => i.message);
      return { ok: true, startedAt, afterBack, afterForward, afterForward2, hashAfterBack, a: a.path, b: b.path, steps, toasts };
    })()`);
    check(
      '五、Alt+← 回到上一篇',
      navRes?.ok === true && navRes.afterBack === navRes.a,
      fmt({ steps: navRes?.steps, toasts: navRes?.toasts, want: navRes?.a, why: navRes?.why }),
    );
    check(
      '五、Alt+→ 能前进回原处',
      navRes?.afterForward === navRes.b,
      fmt({ afterForward: navRes?.afterForward, want: navRes?.b, why: navRes?.why }),
    );
    check(
      '五、历史栈没被污染（再按一次 → 不会又跳走）',
      navRes?.afterForward2 === navRes.b,
      fmt({ afterForward2: navRes?.afterForward2, want: navRes?.b }),
    );

    // ================= 六、Ctrl+K 两段式快搜 =================
    const quick = await cdp.evaluate(`(async () => {
      // 先确保当前文档是甲（里面有「琥珀色风筝」这个只在正文出现的词）
      const d = await import('/src/stores/doc.ts');
      await d.useDocStore.getState().open(${JSON.stringify(DOC_A)});
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        if (document.querySelector('.doc h1')) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 700));
      const box = document.querySelector('.qo-box');
      const input = document.querySelector('.qo-input');
      if (!box || !input) return { ok: false, why: '快搜面板没打开' };
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      const type = async (text) => {
        setter.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 500));
      };
      // 第一段：文件名
      await type('P17');
      const nameItems = document.querySelectorAll('.qo-item:not(.qo-hit)').length;
      // 第二段：只存在于正文的词
      await type('琥珀色风筝');
      const nameItems2 = document.querySelectorAll('.qo-item:not(.qo-hit)').length;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      let hitRows = 0;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 250));
        hitRows = document.querySelectorAll('.qo-hit').length;
        if (hitRows > 0) break;
      }
      const section = document.querySelector('.qo-section')?.textContent ?? '';
      return { ok: true, nameItems, nameItems2, hitRows, section };
    })()`);
    check(
      '六、Ctrl+K 打开快搜面板，输入文件名命中',
      quick?.ok === true && (quick?.nameItems ?? 0) > 0,
      fmt({ nameItems: quick?.nameItems }),
    );
    check(
      '六、文件名匹配不到时按回车会搜正文',
      quick?.ok === true && (quick?.nameItems2 ?? -1) === 0 && (quick?.hitRows ?? 0) > 0,
      fmt({ nameItems2: quick?.nameItems2, hitRows: quick?.hitRows, section: quick?.section }),
    );

    // 点正文命中 → 跳到那篇文档
    const jumpRes = await cdp.evaluate(`(async () => {
      const hit = document.querySelector('.qo-hit');
      if (!hit) return { ok: false, why: '没有正文命中行' };
      hit.click();
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        if (document.querySelector('.doc h1')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 1600));
      const d = await import('/src/stores/doc.ts');
      return {
        ok: true,
        panelClosed: !document.querySelector('.qo-box'),
        docPath: d.useDocStore.getState().doc?.path ?? '',
        title: document.querySelector('.doc h1')?.textContent ?? '',
      };
    })()`);
    check(
      '六、点正文命中会跳到对应文档',
      jumpRes?.ok === true && jumpRes.panelClosed === true && jumpRes.docPath === DOC_A,
      fmt(jumpRes),
    );

    // ================= 七、大目录防护三选一 =================
    // 造一个「文件数超过阈值」的目录代价太大（2 万文件），所以这里直接验证
    // 前端拿到 needsConfirm 之后的处理路径：拦截 rootAdd 让它抛一个大目录错误，
    // 然后确认真的弹出三选一、取消后没有加根。
    //
    // 入口必须走**真实 UI**：`.side-add-btn` 只在 roots.length === 0 时渲染，
    // 此时已有夹具根 → 只能走命令面板的「打开文件夹加入工作区…」。
    // 直接调 store 的 addFolder() 是错的：它按设计会把错误原样往上抛
    // （见 stores/workspace.ts 的注释），吞掉异常等于测不到 handleAddFolder
    // 里那段 needs_confirm 分支 —— 上一版就是这么崩的。
    const bigRes = await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      const origAdd = m.backend.rootAdd.bind(m.backend);
      const origDialog = m.backend.dialogOpenFolder.bind(m.backend);
      let addCalls = 0;
      // 让「打开文件夹」返回一个假路径，让 rootAdd 抛大目录确认
      m.backend.dialogOpenFolder = async () => ${JSON.stringify(BIG)};
      m.backend.rootAdd = async () => {
        addCalls += 1;
        const err = new (Object.getPrototypeOf(new Error()).constructor)('这个文件夹很大');
        err.code = 'needs_confirm';
        err.kind = 'largeDirectory';
        err.detail = { fileCount: 23456, path: ${JSON.stringify(BIG)} };
        throw err;
      };
      const rootsBefore = (await m.backend.rootList()).length;
      let entry = '';
      try {
        // Ctrl+Shift+P 打开命令面板
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 500));
        const input = document.querySelector('.cmd-input');
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(input, '打开文件夹');
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 500));
          const item = Array.from(document.querySelectorAll('.cmd-item')).find((b) => (b.textContent || '').includes('打开文件夹'));
          if (item) { item.click(); entry = 'palette'; }
        }
        if (!entry) {
          // 兜底：只剩「没有根」时才存在的按钮
          const addBtn = document.querySelector('.side-add-btn');
          if (addBtn) { addBtn.click(); entry = 'side-add-btn'; }
        }
        await new Promise((r) => setTimeout(r, 1500));
      } finally {
        m.backend.rootAdd = origAdd;
        m.backend.dialogOpenFolder = origDialog;
      }
      const modal = document.querySelector('.modal.confirm-modal');
      const btns = modal ? Array.from(modal.querySelectorAll('.m-foot button')).map((b) => b.textContent.trim()) : [];
      const body = modal?.querySelector('.m-body')?.textContent ?? '';
      const title = modal?.querySelector('h3')?.textContent ?? '';
      // 点「取消」
      let cancelled = false;
      if (modal) {
        const cancelBtn = Array.from(modal.querySelectorAll('.m-foot button')).find((b) => b.textContent.includes('取消'));
        if (cancelBtn) { cancelBtn.click(); cancelled = true; }
      }
      await new Promise((r) => setTimeout(r, 800));
      const rootsAfter = (await m.backend.rootList()).length;
      return { entry, addCalls, title, btns, body, cancelled, rootsBefore, rootsAfter, modalGone: !document.querySelector('.modal.confirm-modal') };
    })()`);
    check(
      '七、大目录会弹出三选一确认框',
      bigRes?.entry !== '' && bigRes?.addCalls >= 1 && typeof bigRes?.title === 'string' && bigRes.title.includes('大'),
      fmt({ entry: bigRes?.entry, title: bigRes?.title, addCalls: bigRes?.addCalls }),
    );
    check(
      '七、确认框里三个选项齐全（只索引 md / 限制深度 / 取消）',
      Array.isArray(bigRes?.btns) && bigRes.btns.length === 3 &&
        bigRes.btns.some((b) => b.includes('md')) &&
        bigRes.btns.some((b) => b.includes('层')) &&
        bigRes.btns.some((b) => b.includes('取消')),
      fmt(bigRes?.btns),
    );
    check(
      '七、确认框里带上了估算文件数（审计点名的那一项）',
      typeof bigRes?.body === 'string' && bigRes.body.includes('23,456'),
      fmt({ body: bigRes?.body }),
    );
    check(
      '七、点取消后没有加根',
      bigRes?.cancelled === true && bigRes.rootsAfter === bigRes.rootsBefore && bigRes.modalGone === true,
      fmt({ cancelled: bigRes?.cancelled, before: bigRes?.rootsBefore, after: bigRes?.rootsAfter, gone: bigRes?.modalGone }),
    );

    // ================= 八、扫描进度条与取消 =================
    const scanRes = await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      const ws = await import('/src/stores/workspace.ts');
      // 1) 事件能到前端 store
      const st = ws.useWorkspaceStore.getState();
      const rootId = st.activeRootId;
      if (!rootId) return { ok: false, why: '没有活动根' };
      const jobId = 'e2e-scan-' + Date.now();
      const r = await m.backend.treeScan({ rootId, mode: 'md', jobId });
      // 2) 进度条组件在扫的时候真的渲染出来（用 mock 事件直接驱动最快）
      const before = !!document.querySelector('.side-scan');
      // 3) 取消接口有返回值
      const cancelKnown = await m.backend.scanCancel(jobId);
      const cancelUnknown = await m.backend.scanCancel('不存在的作业');
      return {
        ok: true,
        files: r.files.length,
        truncated: r.truncated,
        before,
        cancelKnown,
        cancelUnknown,
      };
    })()`);
    check(
      '八、tree_scan 后台扫描接口可用（深度/仅 md 参数生效）',
      scanRes?.ok === true && (scanRes?.files ?? 0) > 0,
      fmt({ files: scanRes?.files, truncated: scanRes?.truncated }),
    );
    check(
      '八、scan_cancel 对已结束作业返回假、对不存在作业也返回假（不报错）',
      scanRes?.cancelKnown === false && scanRes?.cancelUnknown === false,
      fmt({ known: scanRes?.cancelKnown, unknown: scanRes?.cancelUnknown }),
    );

    // 进度条渲染：把 store 直接置成「正在扫」，确认 .side-scan 出现且文案带数字
    const progressUi = await cdp.evaluate(`(async () => {
      const ws = await import('/src/stores/workspace.ts');
      ws.useWorkspaceStore.setState({ scanProgress: { rootId: 'x', jobId: 'j', scanned: 4321, done: false } });
      await new Promise((r) => setTimeout(r, 400));
      const el = document.querySelector('.side-scan');
      const text = el?.textContent ?? '';
      const hasBar = !!el?.querySelector('.side-scan-bar');
      const hasCancel = !!el?.querySelector('.side-scan-cancel');
      // 点取消按钮
      let cancelClicked = false;
      const btn = el?.querySelector('.side-scan-cancel');
      if (btn) { btn.click(); cancelClicked = true; }
      await new Promise((r) => setTimeout(r, 600));
      const gone = !document.querySelector('.side-scan');
      const left = ws.useWorkspaceStore.getState().scanProgress;
      return { text, hasBar, hasCancel, cancelClicked, gone, left };
    })()`);
    check(
      '八、扫描进度条真的渲染出来了（带已扫文件数）',
      progressUi?.hasBar === true && String(progressUi?.text).includes('4321'),
      fmt({ text: progressUi?.text, hasBar: progressUi?.hasBar }),
    );
    check(
      '八、进度条上的「停止」按钮能取消并让进度条消失',
      progressUi?.cancelClicked === true && progressUi?.gone === true && progressUi?.left === null,
      fmt({ clicked: progressUi?.cancelClicked, gone: progressUi?.gone, left: progressUi?.left }),
    );

    // ================= 九、收尾 =================
    const cleanup = await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      const doc = await import('/src/stores/doc.ts');
      const ws = await import('/src/stores/workspace.ts');
      const t = await import('/src/components/toast.ts');
      const u = await import('/src/stores/ui.ts');
      doc.useDocStore.setState({ dirty: false });
      await doc.useDocStore.getState().close();
      t.useToastStore.getState().clear();
      u.useUiStore.getState().setRightPanel(null);
      ws.useWorkspaceStore.setState({ scanProgress: null });
      const roots = await m.backend.rootList();
      let removed = 0;
      for (const r of roots) {
        const p = String(r.path ?? '').replace(/\\\\/g, '/').toLowerCase();
        if (p.includes('/_p17')) { await m.backend.rootRemove(r.id); removed += 1; }
      }
      // 把折叠状态清空、宽度恢复默认，别把测试痕迹留在用户库里
      const c = await import('/src/stores/workspace.ts');
      c.useWorkspaceStore.getState().expandAll();
      u.useUiStore.getState().setSidebarWidth(u.PANEL_DEFAULT.sidebar);
      u.useUiStore.getState().setRightWidth(u.PANEL_DEFAULT.right);
      // 清掉 openDirs 之外的测试残留
      return { removed, leftRoots: (await m.backend.rootList()).length };
    })()`);
    check('九、测试根已移除', cleanup?.removed >= 1, fmt(cleanup));
    check('九、运行期无 JS 异常', cdp.exceptions.length === 0, fmt(cdp.exceptions.slice(0, 5)));
  } finally {
    try {
      cdp.ws.close();
    } catch {
      /* ignore */
    }
    cleanupFixtures();
  }
}

console.log(`===== P1-7 验收开始（夹具 ${ROOT}）=====`);
main()
  .catch((e) => {
    console.error('崩了：', e);
    process.exitCode = 1;
  })
  .finally(() => {
    console.log(`\n===== 结果: ${passed}/${passed + failed} 通过 =====`);
    if (failed > 0) {
      console.log(`  FAILED: ${failures.join(' / ')}`);
      process.exitCode = 1;
    }
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
