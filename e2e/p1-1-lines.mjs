/**
 * P1-1 E2E：块级源码行号（架构 §4.3 硬性规则 3）+ 精确跳转 + 编辑器预览同步滚动。
 *
 * 审计点名的缺陷：`src/render/` 全文没有 `data-line-start` / `data-line-end`，
 * 于是搜索跳转退化成「按行数比例滚」，反链跳转把 1-based 行号当 DOM 块下标用，
 * 批注的 lineHint 是「数块级兄弟的文本行」这种假行号，编辑器与预览之间也没有
 * 任何同步能力。
 *
 * 这个套件要证明的：
 *   1. 每个块级元素都带真实源码行号（1 基，且 front-matter 偏移已补偿）；
 *   2. 搜索跳转落点由行号属性决定，不是比例；
 *   3. 反链面板显示的行号就是源码行号（不再重复 +1）；
 *   4. 批注锚点记的 lineHint 是真实源码行号；
 *   5. 编辑器 ↔ 预览双向同步滚动（且有防互驱锁）。
 *
 * 用法：node e2e/p1-1-lines.mjs
 */

import { createRequire } from 'node:module';
import fs from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

const require = createRequire(import.meta.url);
const http = require('node:http');

// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 正斜杠拼接：后端自 P1-2 起统一输出「正斜杠 + 大写盘符」。
const DIR = freshDir('p1-1-lines');
const MAIN = inDir(DIR, 'P11-主.md');
const PLAIN = inDir(DIR, 'P11-无前置.md');
const REF = inDir(DIR, 'P11-引用.md');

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

/**
 * 主文档的行号是断言的核心，所以正文按数组拼出来，
 * 再用 `lineOf()` 反查每个标记的真实源码行号——不写死数字，
 * 免得以后改夹具就一片红。
 */
function buildMain() {
  const lines = [
    '---',
    'title: P11 行号测试',
    'author: 测试',
    '---',
    '',
    '# P11 主文档',
    '',
    '第一段，这里有一个唯一词 ZZQ11FIRST。',
    '',
    '- [ ] 待办一 ZZQ11TASK',
    '- [x] 待办二',
    '',
    '## 表格',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 甲 | 乙 |',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
  ];
  // 40 节撑高度：同步滚动和滚动位置恢复都要有可滚动的内容
  for (let i = 1; i <= 40; i += 1) {
    lines.push(`## 第 ${i} 节`, '', `第 ${i} 节的正文，占位文字。`, '');
  }
  lines.push('## 尾部标记', '', '这里有一个唯一的尾部词 ZZQ11TAIL。', '');
  return { text: lines.join('\n'), lines };
}

const main = buildMain();
const MAIN_TEXT = main.text;
const MAIN_LINES = main.lines;

function lineOf(sub) {
  const i = MAIN_LINES.findIndex((l) => l.includes(sub));
  if (i < 0) throw new Error(`夹具里找不到 ${sub}`);
  return i + 1;
}

const LINE_H1 = lineOf('# P11 主文档');
const LINE_FIRST = lineOf('ZZQ11FIRST');
const LINE_TASK = lineOf('ZZQ11TASK');
const LINE_TABLE = lineOf('| 列A');
const LINE_FENCE = lineOf('const x = 1');
const LINE_TAIL = lineOf('ZZQ11TAIL');

/** 引用文档里 [[P11-主]] 所在行（1 基）——从数组算，别写死 */
function buildRefLines() {
  return ['---', 'title: 引用方', '---', '', '引用见 [[P11-主]]。', ''];
}
const REF_LINES = buildRefLines();
const LINE_REF = REF_LINES.findIndex((l) => l.includes('[[P11-主]]')) + 1;

function buildRef() {
  return REF_LINES.join('\n') + '\n';
}

function ensureFixtures() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(MAIN, MAIN_TEXT, 'utf8');
  // 没有 front-matter 的文档：首个标题必须是第 1 行，用来证明偏移补偿不是硬编码
  fs.writeFileSync(PLAIN, ['# 无前置标题', '', '正文 ZZQ11PLAIN。', ''].join('\n'), 'utf8');
  fs.writeFileSync(REF, buildRef(), 'utf8');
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

/* ------------------------------ 主流程 ------------------------------ */

async function main_() {
  ensureFixtures();
  const cdp = await connect();
  const J = (v) => JSON.stringify(v);

  console.log('\n--- 0、准备：放行夹具并打开主文档 ---');
  await reload(cdp);

  // 夹具搬到沙盒后不在任何工作区根下。后面有两处用
  // `searchQuery({ rootId: activeRootId, scope: 'workspace' })` 做全库搜索，
  // 靠 `fileAllowStandalone` 是搜不到的（那只放行单文件读，不进索引）。
  const rootInfo = await cdp.evaluate(addRootExpr(DIR));
  check('沙盒夹具已加成工作区根', rootInfo?.ok === true, rootInfo);

  const openMain = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const doc = await import('/src/stores/doc.ts');
    for (const p of [${J(MAIN)}, ${J(PLAIN)}, ${J(REF)}]) {
      await be.fileAllowStandalone(p).catch(() => undefined);
    }
    const d = await doc.useDocStore.getState().open(${J(MAIN)});
    await new Promise((r) => setTimeout(r, 900));
    return { path: d ? d.path : null, hasDoc: !!document.querySelector('.doc') };
  })()`);
  check('主文档已打开', !!openMain.path && openMain.hasDoc, openMain);

  console.log('\n--- 一、块级元素都带真实源码行号（1 基，已补偿 front-matter） ---');
  const spans = await cdp.evaluate(`(() => {
    const host = document.querySelector('.doc');
    if (!host) return { error: 'no-doc' };
    const pick = (sel) => {
      const el = host.querySelector(sel);
      if (!el) return null;
      return {
        start: el.dataset.lineStart ?? null,
        end: el.dataset.lineEnd ?? null,
        text: (el.textContent ?? '').trim().slice(0, 24),
      };
    };
    const all = Array.from(host.querySelectorAll('[data-line-start]'));
    // 找出所有没有 data-line-end 的（只带 start 视为不完整）
    const incomplete = all.filter((el) => el.dataset.lineEnd === undefined).length;
    // 找出 start > end 的（顺序写反）
    const inverted = all.filter((el) => Number(el.dataset.lineStart) > Number(el.dataset.lineEnd)).length;
    // 行号必须是正整数
    const bad = all.filter((el) => {
      const s = Number(el.dataset.lineStart);
      const e = Number(el.dataset.lineEnd);
      return !Number.isInteger(s) || !Number.isInteger(e) || s < 1 || e < 1;
    }).length;
    const h1 = Array.from(host.querySelectorAll('h1')).find((h) => (h.textContent ?? '').includes('P11 主文档'));
    const tasks = Array.from(host.querySelectorAll('li.task'));
    return {
      count: all.length,
      incomplete,
      inverted,
      bad,
      h1: h1 ? { start: h1.dataset.lineStart ?? null, end: h1.dataset.lineEnd ?? null } : null,
      p: pick('p'),
      table: pick('table'),
      codeblock: pick('.codeblock'),
      task0: tasks[0]
        ? {
            line0: tasks[0].dataset.line ?? null,
            start: tasks[0].dataset.lineStart ?? null,
            end: tasks[0].dataset.lineEnd ?? null,
          }
        : null,
    };
  })()`);

  check('正文块级行号属性已注入', spans.count > 10, `count=${spans.count}`);
  check('每个块都同时有 start 与 end', spans.incomplete === 0, `incomplete=${spans.incomplete}`);
  check('没有 start > end 的反向区间', spans.inverted === 0, `inverted=${spans.inverted}`);
  check('行号都是正整数', spans.bad === 0, `bad=${spans.bad}`);
  check(
    'h1 的行号等于 front-matter 之后的真实行',
    Number(spans.h1?.start) === LINE_H1,
    `got=${spans.h1?.start} want=${LINE_H1}`,
  );
  check(
    '表格块的行号指向源码里的表头行',
    Number(spans.table?.start) === LINE_TABLE,
    `got=${spans.table?.start} want=${LINE_TABLE}`,
  );
  check(
    '代码块外壳也带行号（pre 被换成 .codeblock 后没丢）',
    spans.codeblock !== null && Number(spans.codeblock.start) === LINE_FENCE - 1,
    `got=${spans.codeblock?.start} want=${LINE_FENCE - 1}（围栏行）`,
  );
  check(
    '待办同时保留 0 基 data-line 与 1 基 data-line-start',
    spans.task0 !== null &&
      Number(spans.task0.start) === LINE_TASK &&
      Number(spans.task0.line0) === LINE_TASK - 1,
    spans.task0,
  );

  console.log('\n--- 二、没有 front-matter 时行号从 1 开始（证明偏移是算出来的） ---');
  const plain = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    await doc.useDocStore.getState().open(${J(PLAIN)});
    await new Promise((r) => setTimeout(r, 900));
    const host = document.querySelector('.doc');
    const h1 = host ? host.querySelector('h1') : null;
    const p = host ? host.querySelector('p') : null;
    return {
      h1Start: h1 ? h1.dataset.lineStart ?? null : null,
      pStart: p ? p.dataset.lineStart ?? null : null,
    };
  })()`);
  check('无前置标题的行号是 1', Number(plain.h1Start) === 1, plain);
  check('无前置正文段的行号是 3', Number(plain.pStart) === 3, plain);

  console.log('\n--- 三、搜索跳转由行号属性决定（不是按行数比例滚） ---');
  const jump = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    await doc.useDocStore.getState().open(${J(MAIN)});
    await new Promise((r) => setTimeout(r, 900));
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const rootId = ws.useWorkspaceStore.getState().activeRootId;
    const r = await be.searchQuery({ rootId, q: 'ZZQ11TAIL', scope: 'workspace' });
    const hit = r.files[0] && r.files[0].hits[0] ? r.files[0].hits[0] : null;
    if (!hit) return { error: 'no-hit', total: r.total };
    // 直接调用真实的跳转处理：走 App 里那条 scrollToLine 路径
    const lineMod = await import('/src/render/lineIndex.ts');
    const host = document.querySelector('.doc');
    const sc = document.getElementById('doc-scroll');
    const ok = lineMod.scrollToLine(host, hit.line);
    await new Promise((r2) => setTimeout(r2, 500));
    // 目标行所属的块现在应该在视口的上半部分
    const blocks = Array.from(host.querySelectorAll('[data-line-start]'));
    const covering = blocks.filter((b) => {
      const s = Number(b.dataset.lineStart);
      const e = Number(b.dataset.lineEnd);
      return hit.line >= s && hit.line <= e;
    });
    // 取最深的那个（内层优先）
    const target = covering.length ? covering[covering.length - 1] : null;
    const rect = target ? target.getBoundingClientRect() : null;
    return {
      hitLine: hit.line,
      hitText: hit.text ? hit.text.slice(0, 30) : '',
      ok,
      scrollTop: sc ? Math.round(sc.scrollTop) : -1,
      atBottom: sc ? Math.round(sc.scrollTop) >= sc.scrollHeight - sc.clientHeight - 2 : false,
      coveringCount: covering.length,
      targetText: target ? (target.textContent ?? '').trim().slice(0, 24) : null,
      targetTop: rect ? Math.round(rect.top) : null,
      viewportH: sc ? sc.clientHeight : -1,
    };
  })()`);

  check('搜索命中带源码行号', !!jump.hitLine, jump);
  check(
    '命中的行号就是尾部标记的真实行',
    Number(jump.hitLine) === LINE_TAIL,
    `got=${jump.hitLine} want=${LINE_TAIL}`,
  );
  check('scrollToLine 返回成功', jump.ok === true, jump.ok);
  check('页面确实滚下去了', jump.scrollTop > 100, `scrollTop=${jump.scrollTop}`);
  check('目标块覆盖命中行', jump.coveringCount > 0, `covering=${jump.coveringCount}`);
  check(
    '目标块被滚到视口内（末尾块到不了顶部，允许贴底）',
    jump.targetTop !== null &&
      jump.targetTop >= -8 &&
      jump.targetTop < jump.viewportH &&
      // 目标块在文档最末尾时滚不动了，scrollTop 会顶到 max；
      // 这种情况下「块停在视口下半部分」才是正确表现。
      (jump.targetTop < jump.viewportH / 2 || jump.atBottom === true),
    `targetTop=${jump.targetTop} viewportH=${jump.viewportH} atBottom=${jump.atBottom}`,
  );
  check(
    '滚到的块就是含关键词那块',
    (jump.targetText ?? '').includes('ZZQ11TAIL'),
    jump.targetText,
  );

  console.log('\n--- 四、反链面板显示的行号就是源码行号（不再重复 +1） ---');
  const backlinks = await cdp.evaluate(`(async () => {
    const be = (await import('/src/backend/index.ts')).backend;
    const ws = await import('/src/stores/workspace.ts');
    const rootId = ws.useWorkspaceStore.getState().activeRootId;
    const list = await be.backlinksGet(rootId, ${J(MAIN)});
    return { count: list.length, items: list.map((r) => ({ line: r.line, src: r.sourceName, kind: r.kind })) };
  })()`);
  check('跨文件反链能找到引用方', backlinks.count > 0, backlinks);
  check(
    '后端返回的反链行号是引用行的真实源码行',
    backlinks.items.some((i) => Number(i.line) === LINE_REF),
    `got=${J(i2s(backlinks.items))} want=${LINE_REF}`,
  );

  // 面板 UI 上的 title 也要用同一个行号
  const panel = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    await doc.useDocStore.getState().open(${J(MAIN)});
    await new Promise((r) => setTimeout(r, 900));
    const btn = document.querySelector('button[aria-label="反向链接"]');
    if (!btn) return { error: 'no-btn' };
    btn.click();
    await new Promise((r) => setTimeout(r, 900));
    const items = Array.from(document.querySelectorAll('.m8-bl-item'));
    return {
      titles: items.map((el) => el.getAttribute('title')),
      count: document.querySelectorAll('.m8-bl-item').length,
    };
  })()`);
  check('反链面板渲染出条目', panel.count > 0, panel);
  check(
    '面板 title 里的行号没有 +1',
    (panel.titles ?? []).some((t) => t === `第 ${LINE_REF} 行`),
    `${J(panel.titles)} want 第 ${LINE_REF} 行`,
  );

  console.log('\n--- 五、批注锚点记的是真实源码行号 ---');
  const anchor = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    await doc.useDocStore.getState().open(${J(MAIN)});
    await new Promise((r) => setTimeout(r, 900));
    const host = document.querySelector('.doc');
    const blocks = Array.from(host.querySelectorAll('[data-line-start]'));
    const block = blocks.find((b) => (b.textContent ?? '').includes('ZZQ11FIRST'));
    if (!block) return { error: 'no-block' };
    const w = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let tn = null;
    while (w.nextNode()) {
      if ((w.currentNode.nodeValue ?? '').includes('ZZQ11FIRST')) { tn = w.currentNode; break; }
    }
    if (!tn) return { error: 'no-textnode' };
    const i = tn.nodeValue.indexOf('ZZQ11FIRST');
    const range = document.createRange();
    range.setStart(tn, i);
    range.setEnd(tn, i + 'ZZQ11FIRST'.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const mod = await import('/src/features/annotations/annotations.ts');
    const a = mod.selectionAnchor(host);
    sel.removeAllRanges();
    return a
      ? { exact: a.exact, lineHint: a.lineHint, blockStart: block.dataset.lineStart ?? null }
      : { error: 'no-anchor' };
  })()`);
  check('能取到选区锚点', !!anchor.exact, anchor);
  check('锚点记下的文字正确', anchor.exact === 'ZZQ11FIRST', anchor.exact);
  check(
    'lineHint 是真实源码行号（旧实现数的是「块级兄弟的文本行」）',
    Number(anchor.lineHint) === LINE_FIRST,
    `got=${anchor.lineHint} want=${LINE_FIRST}`,
  );
  check(
    'lineHint 与所在块的行号一致',
    Number(anchor.lineHint) === Number(anchor.blockStart),
    `lineHint=${anchor.lineHint} blockStart=${anchor.blockStart}`,
  );

  console.log('\n--- 六、编辑器 ↔ 预览双向同步滚动 ---');
  const sync = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    await doc.useDocStore.getState().open(${J(MAIN)});
    await new Promise((r) => setTimeout(r, 900));
    doc.useDocStore.getState().setUnlocked(true);
    doc.useDocStore.setState({ editMode: true });
    // 等 CodeMirror 动态 import 完成
    const t0 = Date.now();
    while (!document.querySelector('.cm-scroller') && Date.now() - t0 < 15000) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const cmScroll = document.querySelector('.cm-scroller');
    const pvScroll = document.querySelector('.edit-preview-scroll');
    if (!cmScroll || !pvScroll) return { error: 'no-scrollers', cm: !!cmScroll, pv: !!pvScroll };
    // 等预览渲染出带行号的块
    const t1 = Date.now();
    while (!pvScroll.querySelector('[data-line-start]') && Date.now() - t1 < 15000) {
      await new Promise((r) => setTimeout(r, 200));
    }
    const pvBlocks = pvScroll.querySelectorAll('[data-line-start]').length;

    // ① 编辑器滚 → 预览跟随
    const cmMax = cmScroll.scrollHeight - cmScroll.clientHeight;
    const targetTop = Math.round(cmMax * 0.6);
    cmScroll.scrollTop = targetTop;
    await new Promise((r) => setTimeout(r, 700));
    const afterEditor = {
      cmTop: Math.round(cmScroll.scrollTop),
      cmMax,
      pvTop: Math.round(pvScroll.scrollTop),
      pvMax: pvScroll.scrollHeight - pvScroll.clientHeight,
    };

    // ② 预览滚 → 编辑器跟随（先回顶，方向相反才好分辨）
    await new Promise((r) => setTimeout(r, 400));
    pvScroll.scrollTop = 0;
    await new Promise((r) => setTimeout(r, 800));
    const afterPreview = {
      pvTop: Math.round(pvScroll.scrollTop),
      cmTop: Math.round(cmScroll.scrollTop),
    };

    // ③ 防互驱：连续设置后两侧都不该无限抖动
    const before = { cm: Math.round(cmScroll.scrollTop), pv: Math.round(pvScroll.scrollTop) };
    await new Promise((r) => setTimeout(r, 600));
    const after = { cm: Math.round(cmScroll.scrollTop), pv: Math.round(pvScroll.scrollTop) };

    return { pvBlocks, afterEditor, afterPreview, before, after };
  })()`);

  check('预览里也注入了行号（不是只有阅读模式有）', (sync.pvBlocks ?? 0) > 10, `blocks=${sync.pvBlocks}`);
  check(
    '编辑器滚动后预览跟着滚',
    sync.afterEditor !== undefined && sync.afterEditor.pvTop > 100,
    sync.afterEditor,
  );
  check(
    '预览滚动后编辑器跟着回顶',
    // 预览回到顶部时，第一个带行号的块是第 6 行（前面 4 行 front-matter + 空行），
    // 编辑器滚到第 6 行会停在 100px 上下——这正是「跟着回顶」，
    // 不是要求严格为 0。
    sync.afterPreview !== undefined &&
      sync.afterPreview.cmTop < 300 &&
      sync.afterPreview.cmTop < (sync.afterEditor?.cmTop ?? 0) / 2,
    sync.afterPreview,
  );
  check(
    '两侧没有互相驱动抖动',
    sync.before !== undefined &&
      Math.abs(sync.after.cm - sync.before.cm) <= 2 &&
      Math.abs(sync.after.pv - sync.before.pv) <= 2,
    { before: sync.before, after: sync.after },
  );

  // 退出编辑模式，别把状态留给后面的步骤
  await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    doc.useDocStore.setState({ editMode: false });
    await new Promise((r) => setTimeout(r, 500));
  })()`);

  console.log('\n--- 七、滚动位置按行号恢复（不是按块序号） ---');
  const restore = await cdp.evaluate(`(async () => {
    const doc = await import('/src/stores/doc.ts');
    const sa = await import('/src/features/reader/scrollAnchor.ts');
    const li = await import('/src/render/lineIndex.ts');
    await doc.useDocStore.getState().open(${J(MAIN)});
    await new Promise((r) => setTimeout(r, 1200));
    const sc = document.getElementById('doc-scroll');
    if (!sc) return { error: 'no-scroller' };
    const max = sc.scrollHeight - sc.clientHeight;
    sc.scrollTop = Math.round(max * 0.5);
    await new Promise((r) => setTimeout(r, 400));
    const ratio = sa.readAnchorRatio(sc);
    const host2 = sc.querySelector('.doc');
    const anchor = host2 ? li.readLineAnchor(sc, host2) : null;
    const restored = sa.anchorRatioToScrollTop(sc, ratio);
    return {
      max,
      set: Math.round(sc.scrollTop),
      ratio: Math.round(ratio * 1000) / 1000,
      anchor,
      restored: Math.round(restored),
      hasLineIndex: !!(host2 && host2.querySelector('[data-line-start]')),
    };
  })()`);
  check('滚动比例能读出来', restore.ratio > 0.2 && restore.ratio < 0.8, restore.ratio);
  check(
    '比例反算回滚动位置不跑偏',
    Math.abs(restore.restored - restore.set) <= Math.max(80, restore.max * 0.05),
    `set=${restore.set} restored=${restore.restored} max=${restore.max}`,
  );

  console.log('\n--- 八、零 JS 异常 ---');
  check('运行期间没有未捕获异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3));

  console.log(`\n===== P1-1 块级行号与精确跳转: ${passed}/${passed + failed} 通过 =====`);
  if (failures.length) console.log(`失败项：${failures.join('、')}`);

  // 先摘根再删目录：留着指向已删目录的根，下次启动会变成 missingRoots 幽灵根
  await cdp.evaluate(removeRootExpr(DIR)).catch(() => undefined);
  cdp.ws.close();
}

function i2s(items) {
  return items.map((i) => `line ${i.line}`).join(', ');
}

main_()
  .catch((e) => {
    console.error(`\n运行失败: ${e && e.stack ? e.stack : e}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    cleanup();
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
