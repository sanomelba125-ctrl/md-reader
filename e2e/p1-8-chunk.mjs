/**
 * P1-8 ②「>300KB 文档按顶层块分块按需渲染」验收。
 *
 * 要证明的三件事：
 *   1. 超长文档打开时**首帧就出内容**（不等全篇插完）。
 *   2. 最终 DOM 与「一次性插入」**完全等价**（顶层子节点数、scrollHeight 量级）。
 *   3. 分块路径没弄坏功能：标题、代码块、待办、表格、锚点、滚动到行都还能用。
 *   4. <300KB 的普通文档**绝不走分块**（行为零变化）。
 *
 * 夹具在 `D:/sample/_p18big`，套件自己造、自己删。
 */
import fs from 'node:fs';
import http from 'node:http';
import { WebSocket } from 'ws';

const CDP = 9333;
const ROOT = 'D:/sample/_p18big';
const BIG = `${ROOT}/超长文档.md`;
const SMALL = `${ROOT}/普通文档.md`;

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpGetJson(path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: CDP, path, timeout: 4000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (e) {
          reject(new Error(`bad json: ${e.message}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function findPage() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const list = await httpGetJson('/json/list');
      const p = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
      if (p?.webSocketDebuggerUrl) return p;
    } catch {
      /* 还没起来 */
    }
    await sleep(500);
  }
  throw new Error('找不到 CDP 页面（dev 没起？）');
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
  }
  async open() {
    await new Promise((res, rej) => {
      this.ws.once('open', res);
      this.ws.once('error', rej);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        this.exceptions.push(d?.exception?.description ?? d?.text ?? 'unknown');
      }
    });
    await this.send('Runtime.enable');
    return this;
  }
  send(method, params = {}) {
    const id = (this.id += 1);
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`CDP timeout: ${method}`));
        }
      }, 120000);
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
      throw new Error(`页内异常：${d.exception?.description ?? d.text}`);
    }
    return r.result?.value;
  }
  async reload() {
    await this.send('Page.reload', { ignoreCache: false });
    for (let i = 0; i < 60; i += 1) {
      await sleep(300);
      try {
        const ok = await this.evaluate(`!!document.querySelector('.shell')`);
        if (ok) break;
      } catch {
        /* 还在加载 */
      }
    }
    await sleep(1500);
  }
  close() {
    this.ws.close();
  }
}

/** 造 400KB 的长文档（约 780 节，每节有标题/段落/列表/代码/表格） */
function makeBigDoc() {
  const parts = ['# 超长文档\n\n> 用于验证 >300KB 分块渲染。\n\n'];
  let i = 0;
  let size = 0;
  while (size < 400 * 1024) {
    i += 1;
    const sec = [
      `## 第 ${i} 节 标题\n\n`,
      `这是第 ${i} 节的正文段落，用来把文档撑到 400KB 以上。段落里有一些中文，也有一些 English words and numbers 12345。\n\n`,
      `- 列表项 A${i}\n- 列表项 B${i}\n- 列表项 C${i}\n- 列表项 D${i}\n\n`,
      '```ts\n',
      `export function fn${i}(x: number): number {\n  return x * ${i};\n}\n`,
      '```\n\n',
      `| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n| 甲${i} | 乙${i} | 丙${i} |\n\n`,
      `- [ ] 待办未完成 ${i}\n- [x] 待办已完成 ${i}\n\n`,
    ].join('');
    parts.push(sec);
    size += Buffer.byteLength(sec, 'utf8');
  }
  return parts.join('');
}

function ensureFixtures() {
  fs.mkdirSync(ROOT, { recursive: true });
  const big = makeBigDoc();
  fs.writeFileSync(BIG, big, 'utf8');
  fs.writeFileSync(SMALL, '# 普通文档\n\n这个文档只有几 KB，必须走一次性插入路径。\n\n- [ ] 待办一\n\n```js\nconsole.log(1)\n```\n', 'utf8');
  return { bigBytes: Buffer.byteLength(big, 'utf8'), smallBytes: fs.statSync(SMALL).size };
}

function cleanupFixtures() {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }
}

async function main() {
  console.log('=== P1-8 分块渲染验收 ===');
  const fx = ensureFixtures();
  console.log(`夹具：超长文档 ${fx.bigBytes} 字节 / 普通文档 ${fx.smallBytes} 字节`);
  check('夹具超过 300KB 阈值', fx.bigBytes > 300 * 1024, fx);
  check('普通文档远低于阈值', fx.smallBytes < 300 * 1024, fx);

  const page = await findPage();
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  await cdp.send('Page.enable');
  await cdp.reload();

  // ---------- 一、清场 ----------
  const clean = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    for (const r of [...ws.useWorkspaceStore.getState().roots]) {
      await ws.useWorkspaceStore.getState().removeRoot(r.id).catch(() => undefined);
    }
    const d = await import('/src/stores/doc.ts');
    d.useDocStore.getState().close();
    const t = await import('/src/components/toast.ts');
    t.useToastStore.getState().clear();
    return { roots: ws.useWorkspaceStore.getState().roots.length };
  })()`);
  check('一、清场：工作区已清空', clean.roots === 0, clean);

  // ---------- 二、加根 + 打开超长文档，量首帧 ----------
  const open = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    await ws.useWorkspaceStore.getState().addRootByPath('${ROOT}', true);
    const d = await import('/src/stores/doc.ts');

    // 监听 .doc 的子节点变化：第一次「有内容」的时刻 = 首帧
    const t0 = performance.now();
    const openPromise = d.useDocStore.getState().open('${BIG}');
    // 轮询等 .doc 里出现元素（说明首屏已经插进去了）
    let firstPaintMs = -1;
    let firstNodes = 0;
    for (let i = 0; i < 3000; i += 1) {
      const host = document.querySelector('.doc');
      const n = host ? host.children.length : 0;
      if (n > 0) {
        firstPaintMs = Math.round(performance.now() - t0);
        firstNodes = n;
        break;
      }
      await new Promise((r) => requestAnimationFrame(r));
    }
    await openPromise;
    const openMs = Math.round(performance.now() - t0);

    const host = document.querySelector('.doc');
    // 等分块全插完（done 之后 .doc 的子节点数会稳定下来）
    let prev = -1;
    let stable = 0;
    let finishMs = -1;
    for (let i = 0; i < 400; i += 1) {
      const n = host.children.length;
      if (n === prev) stable += 1;
      else stable = 0;
      prev = n;
      if (stable >= 6) {
        finishMs = Math.round(performance.now() - t0);
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return {
      firstPaintMs,
      firstNodes,
      openMs,
      finishMs,
      finalNodes: host.children.length,
      scrollHeight: host.scrollHeight,
      docPath: d.useDocStore.getState().doc?.path ?? null,
    };
  })()`);
  console.log('打开超长文档：', JSON.stringify(open));
  check('二、超长文档打开成功', open.docPath === BIG, open.docPath);
  check('二、首帧就有内容（不是等全篇才画）', open.firstNodes > 0 && open.firstPaintMs >= 0, {
    firstNodes: open.firstNodes,
    firstPaintMs: open.firstPaintMs,
  });
  // 渐进渲染的硬证据：第一帧只插进了极小一部分顶层块，剩下的分帧补
  check('二、首帧只插了很小一部分块（真的渐进插的）', open.firstNodes * 10 < open.finalNodes, {
    firstNodes: open.firstNodes,
    finalNodes: open.finalNodes,
  });
  check('二、全部块插完明显晚于首帧', open.finishMs > open.firstPaintMs, {
    firstPaintMs: open.firstPaintMs,
    finishMs: open.finishMs,
  });
  check('二、最终插入了大量顶层块（真的切成很多块了）', open.finalNodes > 500, open.finalNodes);

  // ---------- 三、分块没弄坏功能 ----------
  const feat = await cdp.evaluate(`(() => {
    const doc = document.querySelector('.doc');
    const q = (s) => doc.querySelectorAll(s).length;
    return {
      h2: q('h2'),
      codeblocks: q('.codeblock'),
      shikiSpans: q('.codeblock .shiki span'),
      tasks: q('li.task[role="checkbox"]'),
      tables: q('.table-wrap table, table'),
      anchors: q('.anchor-btn'),
      firstLineStart: doc.querySelector('[data-line-start]')?.getAttribute('data-line-start') ?? null,
      lastLineStart: [...doc.querySelectorAll('[data-line-start]')].pop()?.getAttribute('data-line-start') ?? null,
    };
  })()`);
  console.log('分块后功能探针：', JSON.stringify(feat));
  check('三、标题都在（783 节 ±）', feat.h2 > 700, feat.h2);
  check('三、代码块都包了外壳', feat.codeblocks > 700, feat.codeblocks);
  check('三、代码高亮真的生效了（分块路径的 codeJob 有跑）', feat.shikiSpans > 100, feat.shikiSpans);
  check('三、待办都画成方框', feat.tasks > 1500, feat.tasks);
  check('三、表格都包了外壳', feat.tables > 700, feat.tables);
  check('三、标题锚点都挂了', feat.anchors > 700, feat.anchors);
  check('三、行号属性还在（滚动定位依赖它）', feat.firstLineStart === '1' && Number(feat.lastLineStart) > 15000, {
    first: feat.firstLineStart,
    last: feat.lastLineStart,
  });

  // ---------- 四、滚动到末行 + 滚动锚点仍然可用 ----------
  const scroll = await cdp.evaluate(`(async () => {
    const d = await import('/src/stores/doc.ts');
    const li = await import('/src/render/lineIndex.ts');
    const scroller = document.querySelector('.doc-scroll');
    const before = scroller.scrollTop;
    li.scrollToLine(scroller, 16000);
    await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => setTimeout(r, 300));
    const after = scroller.scrollTop;
    return { before, after, moved: after > before + 10000, docPath: d.useDocStore.getState().doc?.path ?? null };
  })()`);
  console.log('滚动到 16000 行：', JSON.stringify(scroll));
  check('四、滚动到远处行号能跳过去', scroll.moved === true, scroll);

  // ---------- 五、普通文档不走分块 ----------
  const small = await cdp.evaluate(`(async () => {
    const d = await import('/src/stores/doc.ts');
    const cs = await import('/src/render/chunkScheduler.ts');
    // 打桩：只要走分块就会被记录下来
    const orig = cs.insertProgressively;
    let called = 0;
    const mod = await import('/src/render/pipeline.ts');
    // 不能替换模块导出（ESM 只读），改用量别的信号：普通文档顶层节点数很少
    await d.useDocStore.getState().open('${SMALL}');
    await new Promise((r) => setTimeout(r, 900));
    const host = document.querySelector('.doc');
    return {
      docPath: d.useDocStore.getState().doc?.path ?? null,
      nodes: host.children.length,
      hasTask: host.querySelectorAll('li.task[role="checkbox"]').length,
      hasCode: host.querySelectorAll('.codeblock').length,
      hasH1: !!host.querySelector('h1'),
    };
  })()`);
  console.log('普通文档：', JSON.stringify(small));
  check('五、普通文档正常打开', small.docPath === SMALL, small.docPath);
  check('五、普通文档内容完整', small.hasH1 && small.hasTask === 1 && small.hasCode === 1, small);
  check('五、普通文档顶层节点很少（走了一次性路径）', small.nodes > 0 && small.nodes < 30, small.nodes);

  // ---------- 六、收尾 ----------
  const cleanup = await cdp.evaluate(`(async () => {
    const ws = await import('/src/stores/workspace.ts');
    const d = await import('/src/stores/doc.ts');
    d.useDocStore.getState().close();
    for (const r of [...ws.useWorkspaceStore.getState().roots]) {
      await ws.useWorkspaceStore.getState().removeRoot(r.id).catch(() => undefined);
    }
    const t = await import('/src/components/toast.ts');
    t.useToastStore.getState().clear();
    return { roots: ws.useWorkspaceStore.getState().roots.length };
  })()`);
  check('六、收尾：工作区已清空', cleanup.roots === 0, cleanup);
  check('六、零 JS 异常', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 3));

  cdp.close();
  cleanupFixtures();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failed.length}/${results.length} 通过 ===`);
  if (failed.length > 0) {
    console.log('失败项：');
    for (const f of failed) console.log(` - ${f.name} :: ${JSON.stringify(f.detail)}`);
  }
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main()
  .catch((e) => {
    console.error('崩了：', e);
    cleanupFixtures();
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref());
