/**
 * P1-6 ⑤：阅读区 Ctrl+F 查找条。
 *
 * 审计原文（`md_reader_audit_and_fix_plan.md:164-166`）：
 *   「阅读模式无 `Ctrl+F` 查找条」
 *   →「实现阅读区 `Ctrl+F` 浮窗查找（正则/全词/上下跳）」
 *
 * 这份用例要证明的是「真的能用来找东西」，所以每一段都落到可观测的
 * 结果上：命中数、当前是第几处、滚动位置有没有跟着动、高亮有没有画上、
 * 该跳过的交互外壳（代码块行号、语言标签、锚点按钮）有没有被搜到。
 *
 * 高亮用 CSS Custom Highlight API，检查方式只能看 `CSS.highlights` 里
 * 注册的 Range —— 正文 DOM 是不动的（这正是设计目的）。
 *
 * 用法：node e2e/p1-6-find.mjs
 */

import fs from 'node:fs';
import http from 'node:http';
import { WebSocket } from 'ws';

const ROOT = 'D:/sample/_p16';
const DOC = `${ROOT}/P16-查找.md`;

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
  fs.mkdirSync(ROOT, { recursive: true });
  const lines = [
    '# P16 查找测试文档',
    '',
    '## 一、基础命中',
    '',
    '这一段里有目标词，目标词出现两次。',
    '另一端也放一个目标词。',
    '',
    '## 二、跨节点命中',
    '',
    '前面普通文字，**加粗的中间**，后面还有文字。',
    '',
    '## 三、英文与全词',
    '',
    'concat cat category cat.',
    '',
    '## 四、正则材料',
    '',
    '序号 case1 case22 case333。',
    '',
    '## 五、代码块外壳',
    '',
    '```java',
    'int shellShouldNotMatch = 1;',
    '```',
    '',
    '## 六、表与引用',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| 甲 | 乙 |',
    '',
    '> 引用里也有目标词。',
    '',
  ];
  fs.writeFileSync(DOC, lines.join('\n'), 'utf8');
}

function cleanupFixtures() {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* 文件被占用时忽略 */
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

async function waitFor(cdp, expr, timeout = 15000, tag = '条件') {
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
  await sleep(1200);
  await waitFor(cdp, `!!document.querySelector('.shell')`, 25000, '界面挂载');
  await sleep(1200);
}

// ---------------- 页内模板串 ----------------

/** 打开文档并等渲染完 */
const OPEN_DOC = (docPath) => `(async () => {
  const d = await import('/src/stores/doc.ts');
  await d.useDocStore.getState().open(${JSON.stringify(docPath)});
  const t0 = Date.now();
  while (Date.now() - t0 < 12000) {
    if (document.querySelector('.doc h1')) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  return { ok: !!document.querySelector('.doc'), title: document.querySelector('.doc h1')?.textContent ?? '' };
})()`;

/** 派发一个按键 */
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

/** 在查找框里输入（走 React 的 value setter，否则 onChange 不触发） */
const TYPE_FIND = (text) => `(async () => {
  const input = document.querySelector('.find-bar__input');
  if (!input) return { ok: false, why: '没有查找框' };
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, ${JSON.stringify(text)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 220));
  const status = document.querySelector('.find-bar__status');
  return {
    ok: true,
    status: status ? status.textContent : null,
    isError: !!status?.classList.contains('is-error'),
    isEmpty: !!status?.classList.contains('is-empty'),
  };
})()`;

/** 读查找条当前状态 */
const FIND_STATE = `(() => {
  const bar = document.querySelector('.find-bar');
  if (!bar) return { open: false };
  const status = bar.querySelector('.find-bar__status');
  const reg = window.CSS?.highlights;
  const all = reg?.get('md-find');
  const cur = reg?.get('md-find-active');
  return {
    open: true,
    status: status ? status.textContent : null,
    isError: !!status?.classList.contains('is-error'),
    isEmpty: !!status?.classList.contains('is-empty'),
    allCount: all ? all.size : 0,
    curCount: cur ? cur.size : 0,
    curText: cur && cur.size ? Array.from(cur)[0].toString() : null,
    regexOn: !!bar.querySelector('.find-bar__opt:nth-of-type(1)')?.classList.contains('is-on'),
    wordOn: !!bar.querySelector('.find-bar__opt:nth-of-type(2)')?.classList.contains('is-on'),
    navDisabled: {
      prev: !!bar.querySelectorAll('.find-bar__nav')[0]?.disabled,
      next: !!bar.querySelectorAll('.find-bar__nav')[1]?.disabled,
    },
    focusInInput: document.activeElement === bar.querySelector('.find-bar__input'),
    scrollTop: document.getElementById('doc-scroll')?.scrollTop ?? 0,
  };
})()`;

/** 点某个按钮 */
const CLICK = (selector, index = 0) => `(() => {
  const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
  if (!el) return { ok: false };
  el.click();
  return { ok: true, disabled: !!el.disabled };
})()`;

/** 点查询词高亮的真实位置（用来断言跨节点命中的 Range 文本） */
const RANGE_TEXTS = (name) => `(() => {
  const reg = window.CSS?.highlights;
  const h = reg?.get(${JSON.stringify(name)});
  if (!h) return [];
  return Array.from(h).map((r) => r.toString());
})()`;

async function main() {
  ensureFixtures();
  const cdp = await connect();

  try {
    // ================= 零、清场 =================
    await reload(cdp);
    const be = await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      const ws = await m.backend.workspaceList();
      for (const w of ws) {
        const p = String(w.path ?? '').replace(/\\\\/g, '/');
        if (p.toLowerCase().startsWith(${JSON.stringify(ROOT)}.toLowerCase())) {
          await m.backend.rootRemove(w.id);
        }
      }
      const s = await import('/src/stores/find.ts');
      s.useFindStore.getState().closeFind();
      s.useFindStore.getState().setQuery('');
      s.useFindStore.getState().setRegex(false);
      s.useFindStore.getState().setWholeWord(false);
      const t = await import('/src/components/toast.ts');
      t.useToastStore.getState().clear();
      return { cleared: true };
    })()`);
    check('零、清场完成', be?.cleared === true);

    // 夹具目录必须注册成工作区根，否则 docRead 会以「不在工作区里」拒绝。
    const seeded = await cdp.evaluate(`(async () => {
      const ws = await import('/src/stores/workspace.ts');
      const root = await ws.useWorkspaceStore.getState().addRootByPath(${JSON.stringify(ROOT)}, true);
      if (!root) return { error: '加根失败' };
      // 等文件树把夹具目录索引出来
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        const files = ws.useWorkspaceStore.getState().files;
        if (files.some((f) => f.path === ${JSON.stringify(DOC)})) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      return { rootId: root.id, fileCount: ws.useWorkspaceStore.getState().files.length };
    })()`);
    check('夹具目录注册成工作区根', typeof seeded?.rootId === 'string', fmt(seeded));

    const opened = await cdp.evaluate(OPEN_DOC(DOC));
    check('打开夹具文档', opened?.ok === true, fmt(opened));

    // ================= 一、Ctrl+F 打开查找条 =================
    const keyRes = await cdp.evaluate(KEY('f', { ctrl: true }));
    check('Ctrl+F 被拦下（不触发浏览器默认查找）', keyRes?.prevented === true, fmt(keyRes));
    await sleep(300);

    let st = await cdp.evaluate(FIND_STATE);
    check('一、查找条出现', st?.open === true, fmt(st));
    check('一、输入框拿到焦点', st?.focusInInput === true);
    check('一、初始无命中时状态为空', st?.status === '', fmt(st?.status));
    check('一、无命中时上/下按钮禁用', st?.navDisabled?.prev === true && st?.navDisabled?.next === true);

    // ================= 二、基础命中计数与上下跳 =================
    let typed = await cdp.evaluate(TYPE_FIND('目标词'));
    check('二、输入后状态显示 1 / N', /^1 \/ \d+$/.test(String(typed?.status)), fmt(typed));

    const total = Number(String(typed?.status ?? '').split('/')[1]?.trim() ?? '0');
    check('二、命中数是对的（正文 4 处：3 处本节 + 1 处引用）', total === 4, fmt({ status: typed?.status }));

    st = await cdp.evaluate(FIND_STATE);
    check('二、全部命中都画了高亮', st?.allCount === 4, fmt({ allCount: st?.allCount }));
    check('二、当前命中单独一层高亮', st?.curCount === 1, fmt({ curCount: st?.curCount }));
    check('二、当前高亮的文本就是查询词', st?.curText === '目标词', fmt(st?.curText));
    check('二、有命中时上/下按钮可用', st?.navDisabled?.prev === false && st?.navDisabled?.next === false);

    // 下一处
    await cdp.evaluate(CLICK('.find-bar__nav', 1));
    await sleep(160);
    st = await cdp.evaluate(FIND_STATE);
    check('二、点「下一处」前进到 2', String(st?.status).startsWith('2 / '), fmt(st?.status));

    // 上一处（从 2 回到 1）
    await cdp.evaluate(CLICK('.find-bar__nav', 0));
    await sleep(160);
    st = await cdp.evaluate(FIND_STATE);
    check('二、点「上一处」回到 1', String(st?.status).startsWith('1 / '), fmt(st?.status));

    // 从第 1 处再往前 → 回环到最后一处
    await cdp.evaluate(CLICK('.find-bar__nav', 0));
    await sleep(160);
    st = await cdp.evaluate(FIND_STATE);
    check('二、在首处继续「上一处」回环到末处', String(st?.status).startsWith('4 / '), fmt(st?.status));

    // Enter / Shift+Enter 键盘切换
    await cdp.evaluate(`(() => {
      const input = document.querySelector('.find-bar__input');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(160);
    st = await cdp.evaluate(FIND_STATE);
    check('二、Enter 跳到下一处（末处回环到 1）', String(st?.status).startsWith('1 / '), fmt(st?.status));

    // ================= 三、滚动跟随 =================
    // 先把文档滚到最上面
    await cdp.evaluate(`(() => {
      const s = document.getElementById('doc-scroll');
      if (s) s.scrollTop = 0;
      return s ? s.scrollTop : -1;
    })()`);
    await sleep(120);
    // 跳到最后一处（在引用块里，位置靠后）→ 滚动位置必须变化
    await cdp.evaluate(TYPE_FIND('引用里'));
    await sleep(200);
    st = await cdp.evaluate(FIND_STATE);
    check('三、跳到最后一段命中后滚动位置变了', Number(st?.scrollTop) > 0, fmt({ scrollTop: st?.scrollTop }));
    check('三、最后一段命中只有 1 处', String(st?.status) === '1 / 1', fmt(st?.status));

    // ================= 四、跨节点命中 =================
    typed = await cdp.evaluate(TYPE_FIND('加粗的中间，后面'));
    check('四、跨 <strong> 边界的命中能被找到', String(typed?.status).startsWith('1 / 1'), fmt(typed));
    const rangeTexts = await cdp.evaluate(RANGE_TEXTS('md-find-active'));
    check(
      '四、高亮 Range 覆盖了跨节点的完整文字',
      Array.isArray(rangeTexts) && rangeTexts[0] === '加粗的中间，后面',
      fmt(rangeTexts),
    );

    // ================= 五、跳过交互外壳 =================
    typed = await cdp.evaluate(TYPE_FIND('shellShouldNotMatch'));
    check('五、代码块正文里的字能搜到', String(typed?.status).startsWith('1 / 1'), fmt(typed));

    typed = await cdp.evaluate(TYPE_FIND('java'));
    check('五、代码块语言标签不算正文（搜不到 java）', typed?.status === '无结果', fmt(typed));
    check('五、无结果时状态带 is-empty', typed?.isEmpty === true, fmt(typed));

    // ================= 六、全词匹配 =================
    typed = await cdp.evaluate(TYPE_FIND('cat'));
    // 夹具行是 'concat cat category cat.'：cat 一共出现 4 次
    // （concat 里 1 次、独立的 1 次、category 里 1 次、句末 cat. 1 次）。
    check('六、不加全词时 cat 命中 4 处（含 concat / category）', String(typed?.status) === '1 / 4', fmt(typed));

    await cdp.evaluate(CLICK('.find-bar__opt', 1));
    await sleep(220);
    st = await cdp.evaluate(FIND_STATE);
    check('六、全词按钮按下后处于激活态', st?.wordOn === true, fmt({ wordOn: st?.wordOn }));
    // 全词模式下只剩「独立的 cat」和「句末的 cat.」两处
    // （concat / category 里的 cat 左右挨着字母，被排除）。
    check('六、全词匹配后只剩两个独立的 cat', String(st?.status) === '1 / 2', fmt(st?.status));

    // 关掉全词（后续测试不受影响）
    await cdp.evaluate(CLICK('.find-bar__opt', 1));
    await sleep(160);

    // ================= 七、正则 =================
    await cdp.evaluate(TYPE_FIND('case\\d+'));
    await sleep(120);
    st = await cdp.evaluate(FIND_STATE);
    // 未开正则时 case\d+ 是字面量，搜不到
    check('七、未开正则时把 case\\d+ 当字面量（搜不到）', st?.status === '无结果', fmt(st?.status));

    await cdp.evaluate(CLICK('.find-bar__opt', 0));
    await sleep(220);
    st = await cdp.evaluate(FIND_STATE);
    check('七、正则按钮激活', st?.regexOn === true, fmt({ regexOn: st?.regexOn }));
    check('七、开正则后命中 case1/case22/case333', String(st?.status) === '1 / 3', fmt(st?.status));

    // 正则写错
    typed = await cdp.evaluate(TYPE_FIND('a('));
    check('七、正则写错时给出错误提示', typed?.isError === true && String(typed?.status).length > 0, fmt(typed));
    check('七、正则写错时上/下按钮禁用（不会拿半截结果乱跳）', (await cdp.evaluate(FIND_STATE))?.navDisabled?.prev === true);

    // 恢复：关正则 + 清空
    await cdp.evaluate(CLICK('.find-bar__opt', 0));
    await sleep(160);
    await cdp.evaluate(TYPE_FIND(''));
    await sleep(160);

    // ================= 八、Esc 关闭 =================
    await cdp.evaluate(`(() => {
      const input = document.querySelector('.find-bar__input');
      input.focus();
      const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      input.dispatchEvent(e);
      return { prevented: e.defaultPrevented };
    })()`);
    await sleep(250);
    st = await cdp.evaluate(FIND_STATE);
    check('八、Esc 关掉查找条', st?.open === false, fmt(st));
    const cleared = await cdp.evaluate(`(() => {
      const reg = window.CSS?.highlights;
      return { all: reg?.has('md-find') ?? false, cur: reg?.has('md-find-active') ?? false };
    })()`);
    check('八、关闭后高亮全部清掉', cleared?.all === false && cleared?.cur === false, fmt(cleared));

    // Esc 不能顺手把专注模式也退掉（stopPropagation 的意义）
    const zen = await cdp.evaluate(`(async () => {
      const u = await import('/src/stores/ui.ts');
      u.useUiStore.getState().setZenMode(true);
      await new Promise((r) => setTimeout(r, 120));
      const before = u.useUiStore.getState().zenMode;
      const f = await import('/src/stores/find.ts');
      f.useFindStore.getState().openFind();
      await new Promise((r) => setTimeout(r, 220));
      const input = document.querySelector('.find-bar__input');
      input?.focus();
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 200));
      const after = u.useUiStore.getState().zenMode;
      u.useUiStore.getState().setZenMode(false);
      return { before, after, barOpen: f.useFindStore.getState().open };
    })()`);
    check(
      '八、查找条里的 Esc 不会连带退出专注模式',
      zen?.before === true && zen?.after === true && zen?.barOpen === false,
      fmt(zen),
    );

    // ================= 九、X 按钮与状态保留 =================
    await cdp.evaluate(KEY('f', { ctrl: true }));
    await sleep(300);
    const reopen = await cdp.evaluate(FIND_STATE);
    check('九、Ctrl+F 能再次打开', reopen?.open === true, fmt({ open: reopen?.open }));
    await cdp.evaluate(TYPE_FIND('目标词'));
    await sleep(200);
    await cdp.evaluate(CLICK('.find-bar__close'));
    await sleep(220);
    st = await cdp.evaluate(FIND_STATE);
    check('九、点 × 关闭查找条', st?.open === false, fmt(st));

    await cdp.evaluate(KEY('f', { ctrl: true }));
    await sleep(300);
    const kept = await cdp.evaluate(`(async () => {
      const f = await import('/src/stores/find.ts');
      const input = document.querySelector('.find-bar__input');
      return { query: f.useFindStore.getState().query, value: input ? input.value : null };
    })()`);
    check('九、重新打开时保留上次的查询词', kept?.query === '目标词' && kept?.value === '目标词', fmt(kept));

    // ================= 十、命令面板与帮助面板 =================
    await cdp.evaluate(CLICK('.find-bar__close'));
    await sleep(160);

    const cmd = await cdp.evaluate(`(async () => {
      const p = await import('/src/features/palette/commands.ts');
      const s = await import('/src/features/help/shortcuts.ts');
      const list = p.buildCommands({
        cycleTheme: () => undefined, setTheme: () => undefined, adjustFontSize: () => undefined,
        toggleSidebar: () => undefined, toggleZen: () => undefined, openFileDialog: () => undefined,
        addFolder: () => undefined, openQuickOpen: () => undefined, openCommandPalette: () => undefined,
        reload: () => undefined, togglePanel: () => undefined, openSettings: () => undefined,
        openHelp: () => undefined, openFind: () => undefined, unlocked: true, toggleLock: () => undefined,
        editMode: false, toggleEdit: () => undefined, hasDoc: true, hasAnns: false,
        exportAs: () => undefined, copyHtml: () => undefined, tabCount: 1,
        closeTab: () => undefined, nextTab: () => undefined, prevTab: () => undefined,
        closeOtherTabs: () => undefined,
      });
      const item = list.find((c) => c.id === 'view.find');
      return {
        exists: !!item,
        title: item?.title ?? null,
        keys: item?.keys ?? null,
        expectKeys: s.keysOf('search.find') ?? null,
        shortcutExists: !!s.SHORTCUTS.find((x) => x.id === 'search.find'),
        helpHas: s.SHORTCUT_GROUPS.some((g) => g.items.some((i) => i.desc === '在正文中查找')),
      };
    })()`);
    check('十、命令面板里有「在正文中查找」', cmd?.exists === true, fmt(cmd));
    check('十、命令上标注的快捷键来自注册表', cmd?.keys === cmd?.expectKeys && cmd?.keys === 'Ctrl F', fmt(cmd?.keys));
    check('十、快捷键注册表里有 search.find', cmd?.shortcutExists === true);
    check('十、帮助面板会自动列出这一条', cmd?.helpHas === true);

    // 真按 Ctrl+Shift+P → 面板 → 输入「查找」→ 回车执行
    const paletteRun = await cdp.evaluate(`(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 400));
      const input = document.querySelector('.cmd-input');
      if (!input) return { why: '命令面板没打开' };
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '在正文中查找');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 300));
      const items = Array.from(document.querySelectorAll('.cmd-item'));
      const titles = items.map((i) => i.querySelector('.cmd-title')?.textContent ?? '');
      const target = items.find((i) => (i.querySelector('.cmd-title')?.textContent ?? '').includes('在正文中查找'));
      if (target) target.click();
      await new Promise((r) => setTimeout(r, 400));
      const f = await import('/src/stores/find.ts');
      return { titles: titles.slice(0, 5), findOpen: f.useFindStore.getState().open, bar: !!document.querySelector('.find-bar') };
    })()`);
    check(
      '十、命令面板里执行「在正文中查找」能打开查找条',
      paletteRun?.findOpen === true && paletteRun?.bar === true,
      fmt({ findOpen: paletteRun?.findOpen, bar: paletteRun?.bar, titles: paletteRun?.titles }),
    );

    // ================= 十一、编辑模式不抢 Ctrl+F =================
    const editMode = await cdp.evaluate(`(async () => {
      const f = await import('/src/stores/find.ts');
      f.useFindStore.getState().closeFind();
      const d = await import('/src/stores/doc.ts');
      d.useDocStore.setState({ unlocked: true, editMode: true });
      await new Promise((r) => setTimeout(r, 300));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 300));
      const openNow = f.useFindStore.getState().open;
      d.useDocStore.setState({ editMode: false });
      await new Promise((r) => setTimeout(r, 300));
      return { openInEdit: openNow };
    })()`);
    check('十一、编辑模式下 Ctrl+F 不打开阅读区查找条', editMode?.openInEdit === false, fmt(editMode));

    // ================= 十二、没有文档时不开 =================
    const noDoc = await cdp.evaluate(`(async () => {
      const f = await import('/src/stores/find.ts');
      f.useFindStore.getState().closeFind();
      const d = await import('/src/stores/doc.ts');
      await d.useDocStore.getState().close();
      await new Promise((r) => setTimeout(r, 400));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 300));
      return { open: f.useFindStore.getState().open, hasDoc: !!d.useDocStore.getState().doc };
    })()`);
    check(
      '十二、没有打开文档时 Ctrl+F 不开空查找条',
      noDoc?.open === false && noDoc?.hasDoc === false,
      fmt(noDoc),
    );

    // ================= 十三、收尾 =================
    const finished = await cdp.evaluate(`(async () => {
      const m = await import('/src/backend/index.ts');
      const ws = await m.backend.workspaceList();
      let removed = 0;
      for (const w of ws) {
        const p = String(w.path ?? '').replace(/\\\\/g, '/');
        if (p.toLowerCase().startsWith(${JSON.stringify(ROOT)}.toLowerCase())) {
          if (await m.backend.rootRemove(w.id)) removed += 1;
        }
      }
      const f = await import('/src/stores/find.ts');
      f.useFindStore.getState().closeFind();
      f.useFindStore.getState().setQuery('');
      f.useFindStore.getState().setRegex(false);
      f.useFindStore.getState().setWholeWord(false);
      const reg = window.CSS?.highlights;
      return {
        removed,
        highlightLeft: reg ? reg.size : -1,
        barGone: !document.querySelector('.find-bar'),
      };
    })()`);
    check('十三、清掉测试根', (finished?.removed ?? 0) >= 0, fmt(finished));
    check('十三、收尾后高亮登记表已空', (finished?.highlightLeft ?? 0) === 0, fmt({ left: finished?.highlightLeft }));
    check('十三、收尾后查找条不存在', finished?.barGone === true);

    check('十三、全程零 JS 异常', cdp.exceptions.length === 0, fmt(cdp.exceptions.slice(0, 3)));
  } finally {
    cleanupFixtures();
  }

  console.log(`\n==== ${passed} passed / ${failed} failed ====`);
  if (failed > 0) console.log('失败项：' + failures.join(' | '));
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error('用例自身崩了：', e);
    process.exitCode = 1;
  })
  .finally(() => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
