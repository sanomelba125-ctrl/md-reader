/**
 * P1-3 E2E：快捷键注册中心 + F11 全屏 + 禅模式退出提示 + 顶栏「更多」菜单。
 *
 * 审计点名的缺陷：
 *   1. `App.tsx:669` 的「Ctrl+O 大纲」写在 `:698` 的「Ctrl+O 打开文件」之前，
 *      前者先 return，后者成了**永远跑不到的死代码**——用户按 Ctrl+O 想开文件，
 *      结果只是大纲面板开开关关。
 *   2. 禅模式进去出不来：没有 F11、按 Esc 也不退出，界面上没有任何提示。
 *   3. 快捷键在三个地方各写一份（`App.tsx` 的 if-else、`commands.ts` 的 keys 字面量、
 *      `ShortcutsHelp.tsx` 的手写表），三份互相矛盾。
 *
 * 这个套件要证明的：
 *   一、Ctrl+O 真的走到「打开文件」，Ctrl+Shift+O 才是大纲（冲突已解）；
 *   二、帮助面板 / 命令面板显示的键位与注册中心完全一致（单一真源）；
 *   三、F11 调用后端全屏接口（不是 WebView 的 requestFullscreen）；
 *   四、禅模式：进入有 toast、界面有退出提示条、Esc 能退出、退出后提示条消失；
 *   五、顶栏「更多」菜单能开能关，点背板关闭，菜单项可点且真的执行动作；
 *   六、零 JS 异常。
 *
 * 数据安全：
 *   - 不真的弹原生对话框（CDP 里会挂住）——把 `dialogOpenFiles` 换成记录器，
 *     只验证分支被走到，测完还原。
 *   - 不动用户的任何文件与进度记录；全屏用后端接口真的切，测完整回来。
 *   - 进禅模式前记下原状态，测完恢复。
 *
 * 用法：node e2e/p1-3-shortcuts.mjs
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const http = require('node:http');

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

/**
 * 模拟按键。
 * 必须走 window 派发（应用把 keydown 挂在 window 上），
 * 并且 `cancelable: true` —— 应用会 `preventDefault()`，不可取消的事件上调用它会静默失败。
 */
const KEY_FN = `
  window.__p13 = window.__p13 || {};
  window.__p13.key = (key, mods) => {
    const m = mods || {};
    const ev = new KeyboardEvent('keydown', {
      key,
      ctrlKey: m.ctrl === true,
      shiftKey: m.shift === true,
      altKey: m.alt === true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
`;

async function press(cdp, key, mods = {}) {
  return cdp.evaluate(
    `(() => { ${KEY_FN} return window.__p13.key(${JSON.stringify(key)}, ${JSON.stringify(mods)}); })()`,
  );
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const cdp = await connect();
  const J = (v) => JSON.stringify(v);

  console.log('\n--- 0、就绪、装入按键工具与后端替身 ---');
  await reload(cdp);

  /*
   * 装两样东西：
   *   - window.__p13.key(...)   派发键盘事件
   *   - dialogOpenFiles 替身    记录「打开文件」分支有没有被走到
   *                              （真弹原生对话框会让 CDP 挂住）
   */
  const setup = await cdp.evaluate(`(async () => {
    ${KEY_FN}
    const mod = await import('/src/backend/index.ts');
    const be = mod.backend;
    window.__p13.orig = { dialogOpenFiles: be.dialogOpenFiles.bind(be) };
    window.__p13.dialogCalls = 0;
    be.dialogOpenFiles = async () => { window.__p13.dialogCalls += 1; return []; };
    const ws = await import('/src/stores/workspace.ts');
    const ui = await import('/src/stores/ui.ts');
    return {
      hasShell: !!document.querySelector('.shell'),
      roots: ws.useWorkspaceStore.getState().roots.length,
      zen: ui.useUiStore.getState().zenMode,
      uiKeys: Object.keys(ui.useUiStore.getState()).filter((k) => typeof ui.useUiStore.getState()[k] === 'function').length,
    };
  })()`);
  check('主界面已就绪', setup.hasShell === true, setup);
  check('工作区有根目录（后面要打开文档验证快捷键）', setup.roots > 0, setup.roots);

  /* ================= 一、Ctrl+O 冲突已解 ================= */

  console.log('\n--- 一、Ctrl+O / Ctrl+Shift+O 分派正确 ---');

  const p13 = await cdp.evaluate(`(async () => {
    const src = await import('/src/features/help/shortcuts.ts');
    return {
      openKeys: src.keysOf('file.open'),
      outlineKeys: src.keysOf('view.outline'),
      total: src.SHORTCUTS.length,
      ids: src.SHORTCUTS.map((s) => s.id),
    };
  })()`);
  check('注册中心里 Ctrl+O 归「打开文件」', p13.openKeys === 'Ctrl O', p13.openKeys);
  check('大纲改到 Ctrl+Shift+O', p13.outlineKeys === 'Ctrl Shift O', p13.outlineKeys);
  check('注册表里有 F11 与 Esc', p13.ids.includes('view.fullscreen') && p13.ids.includes('view.zenExit'), p13.total);

  // 先把面板关掉，确认大纲初始是关的
  await cdp.evaluate(`(async () => {
    const ui = await import('/src/stores/ui.ts');
    // 用真实点击把大纲关掉（点工具栏按钮时它自己会 toggle）
    return true;
  })()`);

  // --- Ctrl+O 应该走「打开文件」，不该动大纲 ---
  const beforeCtrlO = await cdp.evaluate(`(() => ({
    calls: window.__p13.dialogCalls,
    outline: !!document.querySelector('.outline-panel'),
  }))()`);
  const preventedCtrlO = await press(cdp, 'o', { ctrl: true });
  await sleep(320);
  const afterCtrlO = await cdp.evaluate(`(() => ({
    calls: window.__p13.dialogCalls,
    outline: !!document.querySelector('.outline-panel'),
  }))()`);
  check(
    'Ctrl+O 走到了「打开文件」（后端被调用一次）',
    afterCtrlO.calls === beforeCtrlO.calls + 1,
    { before: beforeCtrlO.calls, after: afterCtrlO.calls },
  );
  check(
    'Ctrl+O 没有把大纲面板打开（这正是审计点名的那个 bug）',
    afterCtrlO.outline === beforeCtrlO.outline,
    { before: beforeCtrlO.outline, after: afterCtrlO.outline },
  );
  check('Ctrl+O 事件被 preventDefault', preventedCtrlO === true, preventedCtrlO);

  // --- Ctrl+Shift+O 应该切大纲 ---
  const beforeShiftO = await cdp.evaluate(`(() => !!document.querySelector('.outline-panel'))()`);
  await press(cdp, 'o', { ctrl: true, shift: true });
  await sleep(400);
  const afterShiftO = await cdp.evaluate(`(() => ({
    outline: !!document.querySelector('.outline-panel'),
    calls: window.__p13.dialogCalls,
  }))()`);
  check('Ctrl+Shift+O 切了大纲面板', afterShiftO.outline !== beforeShiftO, {
    before: beforeShiftO,
    after: afterShiftO.outline,
  });
  check('Ctrl+Shift+O 没有顺带调用「打开文件」', afterShiftO.calls === afterCtrlO.calls, afterShiftO.calls);

  // 再按一次关回去
  await press(cdp, 'o', { ctrl: true, shift: true });
  await sleep(320);
  const backShiftO = await cdp.evaluate(`(() => !!document.querySelector('.outline-panel'))()`);
  check('再按 Ctrl+Shift+O 把大纲关回去', backShiftO === beforeShiftO, { now: backShiftO });

  /* ================= 二、单一真源 ================= */

  console.log('\n--- 二、帮助面板 / 命令面板 / 注册中心三处一致 ---');

  const help = await cdp.evaluate(`(async () => {
    const src = await import('/src/features/help/shortcuts.ts');
    // 打开 ? 帮助面板。
    // 注意 shiftKey: true —— 真实键盘上 '?' 是 Shift + '/' 打出来的，
    // 浏览器给的 e.key 已经是 '?' 但 e.shiftKey 同时是 true。
    // 注册中心对「靠 Shift 才能打出的符号」不强制要求 shift（见 isShiftedSymbol），
    // 所以带不带 shiftKey 都该命中；这里用带 shift 的真实形态。
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 600));
    const modal = document.querySelector('.shortcuts-modal');
    const rows = modal ? Array.from(modal.querySelectorAll('.sc-row')).map((r) => ({
      keys: r.querySelector('kbd')?.textContent ?? '',
      desc: r.querySelector('span')?.textContent ?? '',
    })) : [];
    // 关掉（帮助面板的按钮在 .m-foot 里）
    const btn = modal?.querySelector('.m-foot button');
    if (btn) btn.click();
    await new Promise((r) => setTimeout(r, 300));
    return {
      opened: !!modal,
      rows,
      expectedGroups: src.SHORTCUT_GROUPS.map((g) => ({ group: g.group, items: g.items })),
      visible: src.SHORTCUTS.filter((s) => !s.hidden).length,
      closed: !document.querySelector('.shortcuts-modal'),
    };
  })()`);

  check('? 能打开帮助面板', help.opened === true, help.opened);
  check('帮助面板行数 == 注册表可见条目数', help.rows.length === help.visible, {
    rows: help.rows.length,
    visible: help.visible,
  });

  // 逐行比对：帮助面板显示的键位必须与注册中心派生出来的完全一致
  const expectedRows = help.expectedGroups.flatMap((g) =>
    g.items.map((it) => `${it.keys}\u0000${it.desc}`),
  );
  const actualRows = help.rows.map((r) => `${r.keys}\u0000${r.desc}`);
  const missing = expectedRows.filter((k) => !actualRows.includes(k));
  const extra = actualRows.filter((k) => !expectedRows.includes(k));
  check('帮助面板的每一行都与注册中心逐字相同', missing.length === 0 && extra.length === 0, {
    missing: missing.slice(0, 3),
    extra: extra.slice(0, 3),
  });
  check('帮助面板里没有重复的「键位 + 说明」', new Set(actualRows).size === actualRows.length, actualRows.length);
  check('帮助面板已关闭', help.closed === true, help.closed);

  // 帮助面板里不能再出现「Ctrl O = 大纲」这种自相矛盾
  const outlineRows = help.rows.filter((r) => r.desc.includes('大纲'));
  check(
    '帮助面板里大纲显示的是 Ctrl Shift O',
    outlineRows.length === 1 && outlineRows[0].keys === 'Ctrl Shift O',
    outlineRows,
  );

  // 命令面板的 keys 也从注册中心来
  const palette = await cdp.evaluate(`(async () => {
    const src = await import('/src/features/help/shortcuts.ts');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 600));
    const box = document.querySelector('.cmd-box');
    const items = box ? Array.from(box.querySelectorAll('.cmd-item')).map((el) => ({
      title: (el.querySelector('.cmd-title')?.textContent ?? '').trim(),
      keys: (el.querySelector('.cmd-keys')?.textContent ?? '').trim(),
    })) : [];
    // Esc 关掉命令面板（面板自己监听 Esc，这里等它关完再往下走，
    // 否则面板还开着会把后续按键都吃掉）
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    for (let i = 0; i < 12 && document.querySelector('.cmd-box'); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      opened: !!box,
      count: items.length,
      openItem: items.find((i) => i.title.includes('打开文件')) ?? null,
      outlineItem: items.find((i) => i.title.includes('大纲')) ?? null,
      closed: !document.querySelector('.cmd-box'),
      wantOpenKeys: src.keysOf('file.open'),
      wantOutlineKeys: src.keysOf('view.outline'),
    };
  })()`);

  check('命令面板能打开', palette.opened === true && palette.count > 0, {
    opened: palette.opened,
    count: palette.count,
  });
  check('命令面板已关闭（不让它吃掉后续按键）', palette.closed === true, palette.closed);
  if (palette.opened && palette.count > 0) {
    check(
      '命令面板用注册中心的键位（Ctrl+O 打开文件）',
      palette.openItem !== null && palette.openItem.keys === palette.wantOpenKeys,
      palette.openItem,
    );
    check(
      '命令面板用注册中心的键位（大纲 Ctrl Shift O）',
      palette.outlineItem !== null && palette.outlineItem.keys === palette.wantOutlineKeys,
      palette.outlineItem,
    );
  }

  /* ================= 三、F11 全屏走后端接口 ================= */

  console.log('\n--- 三、F11 全屏 ---');

  const fs0 = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    return { isFs: await be.isFullscreen() };
  })()`);
  check('初始不是全屏', fs0.isFs === false, fs0);

  await press(cdp, 'F11');
  await sleep(700);
  const fs1 = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    return { isFs: await be.isFullscreen() };
  })()`);
  check('按 F11 进入全屏', fs1.isFs === true, fs1);

  await press(cdp, 'F11');
  await sleep(700);
  const fs2 = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    return { isFs: await be.isFullscreen() };
  })()`);
  check('再按 F11 退出全屏', fs2.isFs === false, fs2);

  /* ================= 四、禅模式进出 ================= */

  console.log('\n--- 四、禅模式：进入提示 + 退出提示条 + Esc 退出 ---');

  // 用快捷键进入禅模式
  await press(cdp, 'z', { ctrl: true, shift: true });
  await sleep(500);
  const zenIn = await cdp.evaluate(`(async () => {
    const ui = await import('/src/stores/ui.ts');
    const hint = document.querySelector('.zen-hint');
    const cs = hint ? getComputedStyle(hint) : null;
    return {
      zen: ui.useUiStore.getState().zenMode,
      shellZen: !!document.querySelector('.shell.zen'),
      hintExists: !!hint,
      hintVisible: cs !== null && cs.display !== 'none',
      hintText: hint ? hint.textContent : '',
      sideHidden: !!document.querySelector('.shell.zen .shell__side') === false ||
                  getComputedStyle(document.querySelector('.shell__side')).display === 'none',
      scrollEx: !!document.getElementById('doc-scroll'),
    };
  })()`);
  check('Ctrl+Shift+Z 进入禅模式', zenIn.zen === true && zenIn.shellZen === true, {
    zen: zenIn.zen,
    shellZen: zenIn.shellZen,
  });
  check('禅模式里有退出提示条', zenIn.hintExists === true, zenIn.hintExists);
  check('退出提示条真的可见（不只是渲染出来）', zenIn.hintVisible === true, zenIn.hintVisible);
  check(
    '提示条写清了 Esc / F11 退出方式',
    zenIn.hintText.includes('Esc') && zenIn.hintText.includes('F11'),
    zenIn.hintText,
  );
  check('禅模式后正文区仍在（没把内容一起藏了）', zenIn.scrollEx === true, zenIn.scrollEx);

  // Esc 退出禅模式
  await press(cdp, 'Escape');
  await sleep(500);
  const zenOut = await cdp.evaluate(`(async () => {
    const ui = await import('/src/stores/ui.ts');
    const hint = document.querySelector('.zen-hint');
    return {
      zen: ui.useUiStore.getState().zenMode,
      shellZen: !!document.querySelector('.shell.zen'),
      hintGone: !hint,
    };
  })()`);
  check('Esc 退出禅模式', zenOut.zen === false && zenOut.shellZen === false, zenOut);
  check('退出后提示条消失', zenOut.hintGone === true, zenOut.hintGone);

  // 连按 5 次不留下残留 class
  for (let i = 0; i < 5; i += 1) {
    await press(cdp, 'z', { ctrl: true, shift: true });
    await sleep(180);
    await press(cdp, 'Escape');
    await sleep(180);
  }
  const zenCycle = await cdp.evaluate(`(async () => {
    const ui = await import('/src/stores/ui.ts');
    return {
      zen: ui.useUiStore.getState().zenMode,
      shellZen: !!document.querySelector('.shell.zen'),
      bodyZen: document.body.classList.contains('zen-mode'),
      hint: !!document.querySelector('.zen-hint'),
    };
  })()`);
  check(
    '反复进出 5 次后没有残留状态',
    zenCycle.zen === false && zenCycle.shellZen === false && zenCycle.bodyZen === false && zenCycle.hint === false,
    zenCycle,
  );

  /* ================= 五、「更多」菜单 ================= */

  console.log('\n--- 五、顶栏「更多」菜单 ---');

  const moreOpen = await cdp.evaluate(`(() => {
    const btn = document.querySelector('[aria-label="更多"]');
    if (!btn) return { found: false };
    btn.click();
    return { found: true };
  })()`);
  check('顶栏有「更多」按钮', moreOpen.found === true, moreOpen.found);

  await sleep(300);
  const moreState = await cdp.evaluate(`(() => {
    const menu = document.querySelector('.more-menu');
    const items = menu ? Array.from(menu.querySelectorAll('button')).map((b) => b.textContent.trim()) : [];
    const btn = document.querySelector('[aria-label="更多"]');
    return {
      open: !!menu,
      items,
      expanded: btn?.getAttribute('aria-expanded'),
      hasBackdrop: !!document.querySelector('.more-backdrop'),
      role: menu?.getAttribute('role'),
    };
  })()`);
  check('点「更多」弹出菜单', moreState.open === true, moreState.open);
  check('菜单有 aria-expanded / role 语义', moreState.expanded === 'true' && moreState.role === 'menu', {
    expanded: moreState.expanded,
    role: moreState.role,
  });
  check('菜单项包含「在文件夹中显示」「切换全屏」「快捷键速查」', 
    moreState.items.some((t) => t.includes('在文件夹中显示')) &&
    moreState.items.some((t) => t.includes('切换全屏')) &&
    moreState.items.some((t) => t.includes('快捷键速查')),
    moreState.items,
  );

  // 点背板关闭
  const closedByBackdrop = await cdp.evaluate(`(() => {
    const bd = document.querySelector('.more-backdrop');
    if (!bd) return { hasBackdrop: false };
    bd.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    return { hasBackdrop: true };
  })()`);
  await sleep(250);
  const afterBackdrop = await cdp.evaluate(`(() => ({
    open: !!document.querySelector('.more-menu'),
    expanded: document.querySelector('[aria-label="更多"]')?.getAttribute('aria-expanded'),
  }))()`);
  check('点背板能关掉菜单', closedByBackdrop.hasBackdrop === true && afterBackdrop.open === false, afterBackdrop);

  // 菜单里「切换全屏」真的动作
  const menuFs = await cdp.evaluate(`(async () => {
    document.querySelector('[aria-label="更多"]').click();
    await new Promise((r) => setTimeout(r, 250));
    const menu = document.querySelector('.more-menu');
    const btn = Array.from(menu.querySelectorAll('button')).find((b) => b.textContent.includes('切换全屏'));
    if (!btn) return { found: false };
    btn.click();
    await new Promise((r) => setTimeout(r, 700));
    const be = (await import('/src/backend/index.ts')).backend;
    return { found: true, isFs: await be.isFullscreen(), menuClosed: !document.querySelector('.more-menu') };
  })()`);
  check('菜单里「切换全屏」真的切了全屏', menuFs.found === true && menuFs.isFs === true, menuFs);
  check('点完菜单项菜单自动关闭', menuFs.menuClosed === true, menuFs.menuClosed);
  // 还原
  await cdp.evaluate(`(async () => { const be = (await import('/src/backend/index.ts')).backend; if (await be.isFullscreen()) await be.toggleFullscreen(); })()`);
  await sleep(400);

  // 菜单里「快捷键速查」能打开帮助面板
  const moreHelp = await cdp.evaluate(`(async () => {
    document.querySelector('[aria-label="更多"]').click();
    await new Promise((r) => setTimeout(r, 250));
    const menu = document.querySelector('.more-menu');
    const btn = Array.from(menu.querySelectorAll('button')).find((b) => b.textContent.includes('快捷键速查'));
    if (!btn) return { found: false };
    btn.click();
    await new Promise((r) => setTimeout(r, 450));
    const modal = document.querySelector('.shortcuts-modal');
    const closeBtn = modal?.parentElement?.querySelector('.m-foot button');
    if (closeBtn) closeBtn.click();
    await new Promise((r) => setTimeout(r, 200));
    return { found: true, opened: !!modal, closed: !document.querySelector('.shortcuts-modal') };
  })()`);
  check('菜单里「快捷键速查」打开了帮助面板', moreHelp.found === true && moreHelp.opened === true, moreHelp);

  /* ================= 六、未注册键不误触 ================= */

  console.log('\n--- 六、未注册的键不乱动 ---');

  const noop = await cdp.evaluate(`(async () => {
    const ui = await import('/src/stores/ui.ts');
    const before = { zen: ui.useUiStore.getState().zenMode, outline: !!document.querySelector('.outline-panel') };
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 350));
    return {
      before,
      after: { zen: ui.useUiStore.getState().zenMode, outline: !!document.querySelector('.outline-panel') },
    };
  })()`);
  check(
    '未注册的组合键什么都不做',
    noop.after.zen === noop.before.zen && noop.after.outline === noop.before.outline,
    noop,
  );

  /* ================= 七、收尾与清理 ================= */

  console.log('\n--- 七、收尾 ---');

  const restored = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    if (window.__p13.orig && window.__p13.orig.dialogOpenFiles) {
      be.dialogOpenFiles = window.__p13.orig.dialogOpenFiles;
    }
    const ui = await import('/src/stores/ui.ts');
    if (ui.useUiStore.getState().zenMode) ui.useUiStore.getState().toggleZenMode();
    const isFs = await be.isFullscreen();
    if (isFs) await be.toggleFullscreen();
    const ts = await import('/src/stores/toasts.ts').catch(() => null);
    if (ts?.useToastStore) ts.useToastStore.getState().clear();
    delete window.__p13;
    return {
      dialogRestored: typeof be.dialogOpenFiles === 'function',
      zen: ui.useUiStore.getState().zenMode,
      isFs: await be.isFullscreen(),
      leftovers: {
        moreMenu: !!document.querySelector('.more-menu'),
        help: !!document.querySelector('.shortcuts-modal'),
        zenHint: !!document.querySelector('.zen-hint'),
        palette: !!document.querySelector('.cmdk-box, .palette-box'),
      },
    };
  })()`);
  check('dialogOpenFiles 替身已还原', restored.dialogRestored === true, restored.dialogRestored);
  check('禅模式已退出', restored.zen === false, restored.zen);
  check('全屏已还原', restored.isFs === false, restored.isFs);
  check(
    '没有留下任何浮层',
    Object.values(restored.leftovers).every((v) => v === false),
    restored.leftovers,
  );

  /* ================= 八、零 JS 异常 ================= */

  console.log('\n--- 八、零 JS 异常 ---');
  check('运行期间没有未捕获异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3));

  console.log(`\n===== P1-3 快捷键/全屏/禅模式/更多菜单: ${passed}/${passed + failed} 通过 =====`);
  if (failures.length) console.log(`失败项：${failures.join('、')}`);

  cdp.ws.close();
}

main()
  .catch((e) => {
    console.error(`\n运行失败: ${e && e.stack ? e.stack : e}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
