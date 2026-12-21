import { expect, test } from '@playwright/test';

import {
  collectErrors,
  expectNoErrors,
  openFileFromTree,
  openWorkspace,
  seedMockFile,
  waitReady,
} from './helpers';

/**
 * 性能基准（审计书 P1-8 ④）。
 *
 * 审计原文要求四项可复现基准：
 *
 * | 指标 | 预算 | 在哪测 | 为什么在那测 |
 * |---|---|---|---|
 * | 5000 文件搜索 | < 200ms | `src-tauri/tests/perf.rs` | 那是 Rust `SearchIndex::query` 的耗时，只有进程内能干净地量 |
 * | 1 万文件扫描 | < 2s | `src-tauri/tests/perf.rs` | 同上，`scanner::scan_root` |
 * | release 冷启动 | < 1s | `scripts/bench-runtime.ps1` | 量的是进程从 `CreateProcess` 到窗口出现，浏览器里看不到 |
 * | 空闲内存 | < 150MB | `scripts/bench-runtime.ps1` | 要算 md-reader.exe + 全部 WebView2 子进程的工作集 |
 *
 * 那两项进程级指标为什么不在这个文件里：Playwright 只拿得到页面内部的
 * Performance API，`performance.timeOrigin` 已经是导航开始，**永远量不到
 * 「双击图标到窗口出现」那段**；内存也只有 `performance.memory`（V8 堆），
 * 完全看不到 WebView2 的渲染进程。
 *
 * 本文件承担的是**只有浏览器能量、而且用户真的会碰到的两类**：
 *
 * 1. 超长文档（> 300KB）打开时的首屏延迟 —— 这是 P1-8 分块渲染的验收口径；
 * 2. 超长文档里的 Ctrl+F 查找延迟 —— 查找条要现场建全文索引。
 * 3. 按需加载的运行时证据（`P1-8 ②`）—— 光看构建产物只能证明 chunk 被拆开了，
 *    证明不了首屏没拉；`performance.getEntriesByType('resource')` 才是真凭据。
 *
 * 这几项都跑在 `perf` project（`workers: 1`），因为造 400KB 夹具再渲染会
 * 抢 CPU，与别的用例并行会让数字失真。
 *
 * ## 一条硬约束：这个套件跑在**构建产物**上
 *
 * `webServer` 是 `vite build && vite preview`，页面里**不存在** `/src/...`
 * 这些模块路径。所以不能像 E2E 脚本那样 `await import('/src/stores/doc.ts')`
 * 去直接调 store —— 会得到 `Failed to fetch dynamically imported module`。
 * 一切交互都必须走真实 UI（点文件树），测量靠页面内自装的观察器。
 */

const BIG_TOPICS = 780;

/**
 * 造一篇 ~400KB 的 markdown，结构刻意做得杂：
 * 每节一个 h2、一段正文、一个 4 项列表、一个代码块、一个表格、两个待办。
 *
 * 这样渲染器要跑遍所有增强器（标题锚点、表格包壳、待办替换、Shiki 高亮），
 * 量的不是「纯段落有多快」，而是真实长文的完整链路。
 */
function buildBigDoc(): string {
  const parts: string[] = ['# 超长文档基准\n'];
  for (let i = 1; i <= BIG_TOPICS; i++) {
    parts.push(
      `## 第 ${i} 节\n\n` +
        `这一节用来把文档撑长，正文里带上足够的汉字让 UTF-8 字节数上来。` +
        `第 ${i} 节的标记是 mark${i}。\n\n` +
        `- 要点甲 ${i}\n- 要点乙 ${i}\n- 要点丙 ${i}\n- 要点丁 ${i}\n\n` +
        '```ts\n' +
        `export function section${i}(x: number): number {\n  return x * ${i};\n}\n` +
        '```\n\n' +
        '| 列一 | 列二 | 列三 |\n| --- | --- | --- |\n' +
        `| a${i} | b${i} | c${i} |\n\n` +
        `- [ ] 待办甲 ${i}\n- [x] 待办乙 ${i}\n\n`,
    );
  }
  return parts.join('');
}

/**
 * 在页面内装一个首屏观察器。
 *
 * 观察 `document.body` 的子树变化，第一次看到 `.doc` 里有元素时记下
 * `performance.now()` 与该刻的节点数；基准时间 `t0` 也在这次调用里取，
 * 紧接着的 `openFileFromTree()` 点下去就是计时起点。
 *
 * 为什么不用 `openFileFromTree` 返回后再读时间：那段要经过两次 CDP 往返
 * （几十毫秒量级），会把「首屏到底多快」淹没在测量误差里。
 */
async function armFirstPaintProbe(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __PERF__: { t0: number; first: number; firstNodes: number };
    };
    w.__PERF__ = { t0: performance.now(), first: 0, firstNodes: 0 };
    const obs = new MutationObserver(() => {
      if (w.__PERF__.first > 0) return;
      const host = document.querySelector('.doc');
      if (!host) return;
      const n = host.querySelectorAll('*').length;
      if (n === 0) return;
      w.__PERF__.first = performance.now();
      w.__PERF__.firstNodes = n;
    });
    obs.observe(document.body, { childList: true, subtree: true });
  });
}

/** 读首屏观察器的结果 */
async function readFirstPaint(
  page: import('@playwright/test').Page,
): Promise<{ firstPaint: number; firstNodes: number }> {
  return page.evaluate(() => {
    const w = window as unknown as { __PERF__: { t0: number; first: number; firstNodes: number } };
    return {
      firstPaint: w.__PERF__.first > 0 ? w.__PERF__.first - w.__PERF__.t0 : -1,
      firstNodes: w.__PERF__.firstNodes,
    };
  });
}

/**
 * 读出本页**已经发生**的资源请求 URL 列表。
 *
 * 这是 `P1-8 ②`「运行时确认按需加载生效」唯一的证据来源：
 * 构建期的 chunk 体积只能证明「拆开了」，证明不了「没被首屏拉下来」。
 * 而 `performance.getEntriesByType('resource')` 是浏览器自己记的，
 * 不是我们埋点埋出来的。
 *
 * 必须在 `vite preview` 产物上跑（`perf` project 正是这么配的）：
 * dev server 每个模块单独一个请求，chunk 名与线上不一致；
 * 而且 dev 下 `vendor-katex` 这个名字根本不存在。
 */
async function resourceUrls(page: import('@playwright/test').Page): Promise<string[]> {
  return page.evaluate(() =>
    performance.getEntriesByType('resource').map((e) => (e as PerformanceResourceTiming).name),
  );
}

/** 等 `.doc` 的 scrollHeight 连续几拍不变（= 分块全部插完） */
async function waitChunksDone(page: import('@playwright/test').Page): Promise<number> {
  return page.evaluate(async () => {
    const t0 = performance.now();
    const scroller = document.querySelector('#doc-scroll') as HTMLElement | null;
    let last = -1;
    let stable = 0;
    const deadline = performance.now() + 40_000;
    while (performance.now() < deadline) {
      const h = scroller?.scrollHeight ?? 0;
      stable = h > 0 && h === last ? stable + 1 : 0;
      last = h;
      if (stable >= 4) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    return performance.now() - t0;
  });
}

test.describe('07 性能基准', () => {
  test('超长文档（>300KB）首屏在预算内出现，并且走了分块渲染', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    const content = buildBigDoc();
    const bytes = new TextEncoder().encode(content).length;
    // 夹具必须真的超过阈值，否则这条用例会静默测成「普通文档」
    expect(bytes).toBeGreaterThan(300 * 1024);

    await seedMockFile(page, 'huge.md', content);
    await expect(page.locator('.tree-item')).toHaveCount(4);

    await armFirstPaintProbe(page);
    // 走真实入口：点文件树
    await page
      .locator('.tree-item')
      .filter({ has: page.locator('.tree-name', { hasText: /^huge$/ }) })
      .first()
      .click();
    await expect(page.locator('.doc h2').first()).toBeVisible();
    const { firstPaint, firstNodes } = await readFirstPaint(page);
    const settleMs = await waitChunksDone(page);

    const finalNodes = await page.locator('.doc').evaluate((el) => el.querySelectorAll('*').length);

    // 首屏预算：分块之前这里要 450ms+（400KB 一次性 innerHTML + 布局），
    // 分块之后实测 ~240ms。留到 1500ms 是给慢机器的余量，
    // 真退回一次性插入时这条会立刻超（那是它的价值所在）。
    expect(firstPaint, `首屏 ${firstPaint.toFixed(0)}ms 超预算`).toBeGreaterThan(0);
    expect(firstPaint, `首屏 ${firstPaint.toFixed(0)}ms 超预算`).toBeLessThan(1500);
    // 分块生效的判据：首屏只插了一小部分，最终节点数是一个数量级以上
    expect(
      finalNodes,
      `首屏 ${firstNodes} 节点 / 最终 ${finalNodes} 节点，看不出分块`,
    ).toBeGreaterThan(firstNodes * 10);
    // 补齐确实还要一段时间（否则说明根本没分块，一次就插完了）
    expect(settleMs).toBeGreaterThan(0);

    // 内容完整性：节标题、代码块、表格、待办都得在
    const doc = page.locator('.doc');
    await expect(doc.locator('h2')).toHaveCount(BIG_TOPICS);
    await expect(doc.locator('.codeblock')).toHaveCount(BIG_TOPICS);
    await expect(doc.locator('table')).toHaveCount(BIG_TOPICS);
    await expect(doc.locator('li.task')).toHaveCount(BIG_TOPICS * 2);

    expectNoErrors(errors);
  });

  test('超长文档里的 Ctrl+F 查找在预算内返回结果', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await seedMockFile(page, 'huge.md', buildBigDoc());
    await expect(page.locator('.tree-item')).toHaveCount(4);

    await page
      .locator('.tree-item')
      .filter({ has: page.locator('.tree-name', { hasText: /^huge$/ }) })
      .first()
      .click();
    await expect(page.locator('.doc h2')).toHaveCount(BIG_TOPICS);

    // 走真实入口：Ctrl+F 开查找条，输入查询词
    await page.keyboard.press('Control+f');
    const bar = page.locator('.find-bar');
    await expect(bar).toBeVisible();

    const ms = await page.evaluate(async () => {
      const input = document.querySelector('.find-bar__input') as HTMLInputElement;
      const t0 = performance.now();
      // 用原生 setter + input 事件，React 才认
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'mark777');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // 等状态栏出现计数
      const deadline = performance.now() + 15_000;
      while (performance.now() < deadline) {
        const status = document.querySelector('.find-bar__status');
        if (status && /\d+\s*\/\s*\d+/.test(status.textContent ?? '')) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      return performance.now() - t0;
    });

    // 查找要现场扫全篇 8000+ 文本节点；实测 ~120ms。预算留到 2000ms。
    expect(ms, `查找耗时 ${ms.toFixed(0)}ms 超预算`).toBeLessThan(2000);
    await expect(page.locator('.find-bar__status')).toHaveText('1 / 1');

    expectNoErrors(errors);
  });
});

/**
 * P1-8 ②：按需加载的**运行时**证据。
 *
 * 为什么这三条必须存在：构建产物里 `vendor-katex-*.js` 确实是一个独立 chunk，
 * 但那只能证明「拆开了」，证明不了「首屏没拉」。真实用户抱怨的是首屏多请求了
 * 288KB —— 那件事只有浏览器自己的资源计时能证明。
 *
 * 判据用的是 `performance.getEntriesByType('resource')`，不是我们埋的点：
 * 它记录的是**已经发生**的请求，谁都没法让它说谎。
 *
 * 三条隔离在各自的 test 里：Playwright 每条 test 一个新 page，
 * `resourceEntries` 从零开始，不需要自己清理。
 */
test.describe('07 按需加载（P1-8 ②）', () => {
  /** 只放纯文本与待办的文档：不该触发 katex / shiki / mermaid 任何一项 */
  test('没有公式也没有代码围栏的文档，不会请求 katex / shiki / mermaid', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // README.md 是 mock 种子里的纯文本文档（只有标题、正文、待办）
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toBeVisible();
    // 给异步增强器一点时间，免得「还没来得及请求」被当成「不会请求」
    await page.waitForTimeout(600);

    const urls = await resourceUrls(page);
    const katex = urls.filter((u) => /katex/i.test(u));
    const shiki = urls.filter((u) => /shiki/i.test(u));
    const mermaid = urls.filter((u) => /mermaid/i.test(u));

    expect(katex, `纯文本文档不该拉 katex，实际拉了：\n${katex.join('\n')}`).toEqual([]);
    expect(shiki, `纯文本文档不该拉 shiki，实际拉了：\n${shiki.join('\n')}`).toEqual([]);
    expect(mermaid, `纯文本文档不该拉 mermaid，实际拉了：\n${mermaid.join('\n')}`).toEqual([]);

    expectNoErrors(errors);
  });

  test('打开含公式的文档才会请求 katex', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 打开之前：一条 katex 请求都不该有
    const before = await resourceUrls(page);
    expect(before.filter((u) => /katex/i.test(u))).toEqual([]);

    const md = ['# 公式\n', '\n', '行内 $E=mc^2$ 一个。\n', '\n', '$$\n', '\\int_0^1 x\\,dx\n', '$$\n'].join(
      '',
    );
    await seedMockFile(page, 'math.md', md);
    await expect(page.locator('.tree-item')).toHaveCount(4);
    await openFileFromTree(page, 'math');

    // 等到公式真的渲染出来 —— 那才是 katex 代码跑过的证明
    await expect(page.locator('.doc .katex').first()).toBeVisible();
    const urls = await resourceUrls(page);
    const katex = urls.filter((u) => /katex/i.test(u));
    expect(katex.length, `打开公式文档后应该请求 katex，实际：\n${urls.join('\n')}`).toBeGreaterThan(0);

    // 顺带确认公式本身没渲染成错误态
    await expect(page.locator('.doc .math-loading')).toHaveCount(0);
    await expect(page.locator('.doc .math-error')).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('只出现 java 代码围栏时，只请求 java 语言包（不拉 cpp/csharp）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    const before = await resourceUrls(page);
    expect(before.filter((u) => /shiki/i.test(u))).toEqual([]);

    await seedMockFile(page, 'code.md', '# 代码\n\n```java\npublic class A {}\n```\n');
    await expect(page.locator('.tree-item')).toHaveCount(4);
    await openFileFromTree(page, 'code');

    // 等到高亮真的落地。
    // 判据是 `.codeblock pre[style]` 而不是 `code[style]`：`code.ts` 把 Shiki
    // 的配色搬到我们自己的 `<pre>` 上（`preNew.setAttribute('style', style)`），
    // 为的是不改变 DOM 形状（见 `code.ts` 里 MINOR-2 那段注释）。
    await expect(page.locator('.doc .codeblock pre[style]').first()).toBeVisible();
    const urls = await resourceUrls(page);
    const java = urls.filter((u) => /shiki-java/i.test(u));
    const cpp = urls.filter((u) => /shiki-(cpp|csharp)/i.test(u));

    expect(java.length, `应该请求 shiki-java，实际资源：\n${urls.join('\n')}`).toBeGreaterThan(0);
    expect(cpp, `只贴了 java 却拉了别的语言包：\n${cpp.join('\n')}`).toEqual([]);

    expectNoErrors(errors);
  });
});
