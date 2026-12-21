/**
 * M8 / N04 扩展语法端到端验收。
 *
 * 不信任单测：单测只跑 markdown-it + DOMPurify，跑不到「KaTeX 真的渲染出公式」、
 * 「wiki 链接真的能点开」、「front-matter 卡片真的显示」这些用户能看见的事。
 *
 * 用法：node e2e/m8-n04.mjs
 * 前提：dev 应用已启动且 CDP 在 9333 上（见 scripts 里的启动方式）。
 */

import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

const PORT = 9333;
// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 正斜杠：与 `path_guard.rs::display_path` 的输出格式一致（反斜杠会假失败）。
const DOC_DIR = freshDir('m8-n04');
const DOC = inDir(DOC_DIR, 'N04验证.md');
const TARGET_DOC = inDir(DOC_DIR, 'N04目标文件.md');

/**
 * 自建夹具。
 *
 * 早先这两份文件是手工放在那的，脚本一跑就过；一旦目录被清掉，
 * 测试就全线飘红（而且看起来像产品回归）。测试必须自包含。
 */
const FIXTURE_MAIN = `---
title: N04 扩展语法验证
author: 验收脚本
tags: [测试, 渲染]
priority: 高
---

# N04 扩展语法验证

这是一段带 ==高亮重点== 的正文，还有 ==第二处高亮== 要标。

链接：[[N04目标文件]] 和 [[根本不存在的文件]]。

行内公式 $E = mc^2$ ，还有 $a^2 + b^2 = c^2$ 。

块级公式：

$$
\\int_0^1 x^2 \\, dx = \\frac{1}{3}
$$

钱不是公式：买这本书要 $5，那本要 $10。

| 列 A | 列 B |
| --- | --- |
| 1 | 2 |

\`\`\`js
const x = 1;
\`\`\`

- [ ] 待办一
- [ ] 待办二
- [x] 已完成

> [!NOTE]
> 这是 GitHub Alert。

## 二级标题
`;

const FIXTURE_TARGET = `# 目标文件

这个文件用来验证 wiki 链接能不能跳过来。
`;

function ensureFixtures() {
  // 目录由 freshDir() 建好
  // 每次重写，保证内容与断言一致（避免外面改过导致假失败）
  fs.writeFileSync(DOC, FIXTURE_MAIN, 'utf8');
  fs.writeFileSync(TARGET_DOC, FIXTURE_TARGET, 'utf8');
}

/* ------------------------------ CDP 小工具 ------------------------------ */

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path: p, timeout: 5000 }, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => resolve(d));
      })
      .on('error', reject)
      .on('timeout', function () {
        this.destroy(new Error('timeout'));
      });
  });
}

async function pageTarget() {
  const list = JSON.parse(await httpGet('/json/list'));
  const page = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
  if (!page) throw new Error('找不到页面 target');
  return page;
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

  /** 求值，返回 JS 值（异常会抛） */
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
  const page = await pageTarget();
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

/* ------------------------------ 主流程 ------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打开指定文件并等渲染完成 */
async function openDoc(cdp, absPath) {
  await cdp.eval(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(absPath)});
    return true;
  })()`);
  // 等 mermaid / katex 这类异步渲染落地
  await sleep(1600);
}

async function main() {
  ensureFixtures();
  const cdp = await connect();
  console.log('\n=== M8 / N04 扩展语法 E2E ===\n');

  // ---------- 0. 页面就绪 ----------
  await cdp.send('Page.reload');
  await sleep(3500);
  const ready = await cdp.eval(`!!document.querySelector('.doc') || !!document.body`);
  ok('页面加载完成', ready === true);

  // 沙盒目录先加成工作区根，否则 doc_read / wiki 跳转会被 ScopeGuard 拒
  const rootInfo = await cdp.eval(addRootExpr(DOC_DIR));
  ok('沙盒夹具目录已成为工作区根', rootInfo?.ok === true, rootInfo);

  // ---------- 1. 打开测试文档 ----------
  await openDoc(cdp, DOC);
  const loaded = await cdp.eval(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const d = useDocStore.getState().doc;
    return d ? { path: d.path, len: d.content.length } : null;
  })()`);
  ok('文档已打开', loaded && loaded.len > 300, loaded);

  // ---------- 2. front-matter 卡片 ----------
  const fm = await cdp.eval(`(() => {
    const card = document.querySelector('.fm-card');
    if (!card) return null;
    return {
      exists: true,
      tag: card.tagName,
      open: card.hasAttribute('open'),
      text: card.textContent.replace(/\\s+/g, ' ').trim().slice(0, 200),
      rows: card.querySelectorAll('.fm-row').length,
      hasTitle: card.textContent.includes('N04 扩展语法验证'),
      hasAuthor: card.textContent.includes('验收脚本'),
    };
  })()`);
  ok('front-matter 卡片存在', fm && fm.exists, fm);
  eq('用 details 元素实现（可折叠）', fm?.tag, 'DETAILS');
  ok('默认展开', fm?.open === true, fm);
  ok('显示 title 值', fm?.hasTitle === true, fm);
  ok('显示 author 值', fm?.hasAuthor === true, fm);
  ok('有多个字段行', (fm?.rows ?? 0) >= 3, fm?.rows);
  ok('正文里没有残留 --- 开头的元信息', !fm?.text?.includes('---'), fm?.text);

  // ---------- 3. 高亮 ----------
  const marks = await cdp.eval(`(() => {
    const ms = Array.from(document.querySelectorAll('.doc mark.hl'));
    return {
      count: ms.length,
      texts: ms.map((m) => m.textContent),
      style: ms[0] ? getComputedStyle(ms[0]).backgroundColor : null,
    };
  })()`);
  eq('两处 ==高亮== 都渲染', marks?.count, 2);
  ok('高亮内容正确', marks?.texts?.includes('高亮重点') && marks?.texts?.includes('第二处高亮'), marks?.texts);
  ok('高亮有背景色', marks?.style && marks.style !== 'rgba(0, 0, 0, 0)', marks?.style);

  // ---------- 4. wiki 链接 ----------
  const wiki = await cdp.eval(`(() => {
    const as = Array.from(document.querySelectorAll('.doc a.wikilink'));
    return as.map((a) => ({
      text: a.textContent,
      href: a.getAttribute('href'),
      missing: a.classList.contains('missing'),
      title: a.getAttribute('title'),
      hasBrackets: a.textContent.includes('['),
    }));
  })()`);
  ok('两个 wiki 链接都渲染', wiki?.length === 2, wiki);
  const resolved = (wiki ?? []).find((w) => !w.missing);
  const missing = (wiki ?? []).find((w) => w.missing);
  ok('存在的目标解析成功', !!resolved, wiki);
  ok('解析后 href 指向真实文件', resolved?.href?.includes('N04目标文件.md'), resolved?.href);
  ok('缺失的链接标记 missing', !!missing, wiki);
  ok('缺失链接给出提示', !!missing?.title, missing?.title);
  ok('界面上不显示 [[ ]] 方括号', (wiki ?? []).every((w) => !w.hasBrackets), wiki);

  // ---------- 5. KaTeX 公式 ----------
  const math = await cdp.eval(`(() => {
    const inl = Array.from(document.querySelectorAll('.doc .math-inline'));
    const blk = Array.from(document.querySelectorAll('.doc .math-block'));
    const katexEls = document.querySelectorAll('.doc .katex');
    const first = inl[0];
    return {
      inlineCount: inl.length,
      blockCount: blk.length,
      katexCount: katexEls.length,
      hasLoadingLeft: document.querySelectorAll('.doc .math-loading').length,
      errors: document.querySelectorAll('.doc .math-error').length,
      firstHtml: first ? first.innerHTML.slice(0, 120) : '',
      firstHasKatex: first ? !!first.querySelector('.katex') : false,
      blockHasKatex: blk[0] ? !!blk[0].querySelector('.katex') : false,
      // 渲染成功的标志是「有 .katex 且容器内文本被 KaTeX 重建」。
      // 注意不能断言正文里搜不到 "E=mc"：KaTeX 会把 ^2 渲染成上标，
      // 可见文本正是 "E=mc2"——那说明渲染成功了，不是漏出原文。
      //
      // 这里刻意不用正则：这整段会被塞进模板字符串，
      // 反斜杠转义极易出错（曾经把 \\$\\$ 变成 $$，而正则里的 $$ 是空匹配，
      // 于是永远误报"有泄漏"）。用 includes + String.fromCharCode(92) 最稳。
      leakedTex: (() => {
        const t = document.querySelector('.doc')?.textContent ?? '';
        const bs = String.fromCharCode(92);
        if (t.includes('$$')) return 'dollar-dollar';
        if (t.includes(bs + 'int')) return 'backslash-int';
        if (t.includes(bs + 'frac')) return 'backslash-frac';
        return null;
      })(),
    };
  })()`);
  ok('行内公式容器存在', (math?.inlineCount ?? 0) >= 2, math);
  ok('块级公式容器存在', (math?.blockCount ?? 0) >= 1, math);
  ok('KaTeX 真的渲染了（有 .katex 元素）', (math?.katexCount ?? 0) > 0, math);
  ok('行内公式渲染成 KaTeX', math?.firstHasKatex === true, math?.firstHtml);
  ok('块级公式渲染成 KaTeX', math?.blockHasKatex === true, math);
  ok('没有残留「公式加载中」', math?.hasLoadingLeft === 0, math?.hasLoadingLeft);
  eq('没有渲染错误', math?.errors, 0);
  ok('原始 TeX 记号没漏到正文', math?.leakedTex === null, math?.leakedTex);

  // ---------- 6. 金额不被误判 ----------
  const money = await cdp.eval(`(() => {
    const body = document.querySelector('.doc');
    const t = body ? body.textContent : '';
    return { hasMoney: t.includes('$5') && t.includes('$10') };
  })()`);
  ok('金额 $5 / $10 保持原样', money?.hasMoney === true, money);

  // ---------- 7. 原有功能回归 ----------
  const legacy = await cdp.eval(`(() => {
    const body = document.querySelector('.doc');
    return {
      hasTable: !!body?.querySelector('table'),
      hasCode: !!body?.querySelector('pre code'),
      // 待办是自绘的 li.task[role=checkbox]，原生 input 已被替换掉
      taskItems: body?.querySelectorAll('li.task[role="checkbox"]').length ?? 0,
      taskDone: body?.querySelectorAll('li.task.done').length ?? 0,
      hasAlert: (body?.textContent ?? '').includes('GitHub Alert'),
      headings: body?.querySelectorAll('h1,h2,h3').length ?? 0,
      h1Count: body?.querySelectorAll('h1').length ?? 0,
    };
  })()`);
  ok('表格仍在', legacy?.hasTable === true, legacy);
  ok('代码块仍在', legacy?.hasCode === true, legacy);
  // 夹具里有 3 个待办项（2 个未完成 + 1 个已完成）
  ok('待办仍在（3 个）', legacy?.taskItems === 3, legacy);
  ok('已完成待办被标记 done', legacy?.taskDone === 1, legacy);
  ok('GitHub Alerts 仍在', legacy?.hasAlert === true, legacy);
  ok('标题渲染正常', (legacy?.headings ?? 0) >= 2, legacy);

  // ---------- 8. wiki 链接真的能点开 ----------
  const navigated = await cdp.eval(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const before = useDocStore.getState().doc?.path;
    const a = Array.from(document.querySelectorAll('.doc a.wikilink')).find(
      (x) => !x.classList.contains('missing'),
    );
    if (!a) return { ok: false, why: '找不到可点击的链接' };
    a.click();
    await new Promise((r) => setTimeout(r, 1200));
    const after = useDocStore.getState().doc?.path;
    return { ok: !!after && after !== before, before, after };
  })()`);
  ok('点击 wiki 链接打开了目标文件', navigated?.ok === true, navigated);
  ok('打开的是预期文件', navigated?.after?.includes('N04目标文件.md'), navigated?.after);

  // ---------- 9. 回到验证文档，检查无异常 ----------
  await openDoc(cdp, DOC);
  const stillFm = await cdp.eval(`!!document.querySelector('.fm-card')`);
  ok('切回后 front-matter 卡片还在', stillFm === true);

  await sleep(400);
  ok('全程无 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 5));

  // ---------- 收尾 ----------
  // 先摘根再删沙盒目录：留下指向已删目录的根，下次启动会记成 missingRoot。
  // 整个沙盒目录一起删，用户真实笔记目录全程只读。
  try {
    await cdp.eval(removeRootExpr(DOC_DIR));
  } catch {
    /* 页面已经崩了也要继续收尾 */
  }
  sweep(DOC_DIR);

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===\n`);
  if (fail > 0) {
    console.log('失败项：');
    for (const f of failures) console.log('  -', f);
    process.exitCode = 1;
  }
  cdp.ws.close();
}

main().catch((e) => {
  console.error('E2E 崩溃：', e);
  process.exitCode = 2;
});
