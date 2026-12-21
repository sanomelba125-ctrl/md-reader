import { beforeEach, describe, expect, it, vi } from 'vitest';

import { enhanceCodeBlocks } from './code';

/**
 * v3.2 P2-2：代码块底色的归属。
 *
 * Shiki 的 `codeToHtml` 返回的是**完整**的 `<pre class="shiki" style="…">`，
 * 它的内联 `style` 里带着主题自带的 `background-color`（`github-light` 与
 * `vitesse-light` 都是纯白 `#ffffff`）。旧实现把整条 `style` 原样贴到我们
 * 自己的 `<pre>` 上，于是：
 *
 *  - 护眼（sepia）主题用的是 `vitesse-light` → 深色 `--code-bg` 的代码块
 *    里嵌着一个纯白内框，行号栏与代码区还会被切成两种底色；
 *  - 换主题时（`setHighlightTheme` 重跑高亮）底色跟着 Shiki 主题变，
 *    而 `.codeblock` 的 `var(--code-bg)` 被内联样式压掉，整块割裂。
 *
 * 正确做法是**只搬前景色**，背景统一交给 `.codeblock` 的 CSS 变量。
 * 下面这条用假的 Shiki 输出来锁死这个约定：只要有人把整条 `style` 贴回去，
 * 断言立刻红（`background-color` 会变成 `#ffffff`）。
 *
 * 为什么用 `vi.mock` 而不是真跑 Shiki：jsdom 里没有 WebGL/完整 WASM 环境，
 * 真跑会走 `catch {}` 分支（高亮失败保留纯文本），根本到不了这段赋值 ——
 * 那样即使回归了也是绿的（假绿比没测更糟）。
 */
vi.mock('./shiki-lite', () => ({
  highlightCode: vi.fn(
    async () =>
      // 与 `github-light` / `vitesse-light` 的真实形态一致：两者都带白色底
      '<pre class="shiki vitesse-light" style="background-color:#ffffff;color:#393a34" tabindex="0">' +
      '<code><span style="color:#393A34">const x: number = 1;</span></code></pre>',
  ),
}));

function mount(markup: string): HTMLElement {
  document.body.innerHTML = markup;
  return document.body;
}

async function runAll(root: ParentNode): Promise<void> {
  const jobs = enhanceCodeBlocks(root);
  for (const job of jobs) await job();
}

describe('v3.2 P2-2 · 代码块增强必须只搬前景色', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('高亮完成后 <pre> 上不得出现内联背景色', async () => {
    const root = mount('<pre><code class="language-ts">const x: number = 1;</code></pre>');
    await runAll(root);

    const pre = root.querySelector('.codeblock pre');
    expect(pre, '应当包出一个 .codeblock').not.toBeNull();
    const el = pre as HTMLElement;

    // 内联背景色一个都不许有 —— 白色会盖掉 --code-bg，其它颜色同理
    expect(el.style.backgroundColor, '内联 backgroundColor 必须为空').toBe('');
    expect(el.getAttribute('style') ?? '', '整条 style 不许含 background').not.toMatch(
      /background/i,
    );
    // 兜底：万一有人改用 CSSOM 的 `background` 简写，这里也能抓到
    expect(getComputedStyle(el).backgroundColor).not.toBe('rgb(255, 255, 255)');
  });

  it('前景色与高亮标记要照常搬过来（别把功能一起删了）', async () => {
    const root = mount('<pre><code class="language-ts">const x: number = 1;</code></pre>');
    await runAll(root);

    const pre = root.querySelector('.codeblock pre') as HTMLElement;
    const code = root.querySelector('.codeblock pre code') as HTMLElement;

    expect(pre.style.color, '前景色来自 Shiki 主题，要保留').toBe('rgb(57, 58, 52)');
    // 高亮后的 `<span style="color:…">` 必须还在，否则等于没高亮
    expect(code.querySelectorAll('span[style]').length, '应当有高亮 span').toBeGreaterThan(0);
  });

  it('Shiki 没给出前景色时要把内联样式清干净', async () => {
    document.body.innerHTML = '<pre><code class="language-text">plain</code></pre>';
    const root = document.body;
    await runAll(root);

    const pre = root.querySelector('.codeblock pre') as HTMLElement;
    // `language-text` 走的是「不请求高亮」的分支，压根不该有内联 style
    expect(pre.getAttribute('style') ?? '').toBe('');
  });
});

describe('v3.2 P2-2 · Rust 语言必须能高亮', () => {
  it('LANG_LOADERS 里有 rust，别名表里有 rs', async () => {
    const bundle = await import('./shiki-bundle');
    expect(Object.keys(bundle.LANG_LOADERS), 'Rust 加载器必须登记').toContain('rust');
    expect(bundle.LANG_ALIAS['rs'], 'rs 必须映射到 rust').toBe('rust');
    // 字面量动态 import 必须真的能解析（打包器静态可分析 → 独立 chunk）
    const mod = await bundle.LANG_LOADERS['rust']!();
    expect(mod, 'shiki/langs/rust.mjs 必须能被解析').toBeTruthy();
  });
});
