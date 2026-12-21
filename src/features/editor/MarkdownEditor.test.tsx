/**
 * P2-3（审计）：换文档必须换掉 CodeMirror 的 `EditorState`，撤销栈一并隔离。
 *
 * 原来的实现换文档只是 `dispatch({ changes })` 把新内容替换进去 —— 撤销栈
 * 还是同一个。用户在 A 文档里编辑过、切到 B、按 Ctrl+Z，A 的旧内容就被
 * 撤进了 B；再按 Ctrl+S 就把 A 的内容写进了 B 文件（数据损坏级）。
 *
 * 这里真跑 CodeMirror（jsdom 下 CM6 能建起来），断言的是**行为**：
 *   - `setValue` 之后 Ctrl+Z 能撤销（证明测试里的撤销通路是通的）；
 *   - `resetDoc` 之后 Ctrl+Z **不能**把上一篇的内容撤进来。
 *
 * 如果哪天有人把 `resetDoc` 改回 `dispatch`，第二个断言立刻变红。
 */

import { createElement } from 'react';
import { render, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { MarkdownEditor, type EditorHandle } from '@/features/editor/MarkdownEditor';

/**
 * jsdom 没实现 `Range.getClientRects`。
 *
 * CodeMirror 的 `measureTextSize` 在没有可测量的行时会造一个哑元素，用
 * `textRange(...).getClientRects()` 估字符宽度（`@codemirror/view` 的
 * `clientRectsFor`）。jsdom 下这里抛 `TypeError: ... is not a function`，
 * 而且是在 rAF 回调里抛的 —— vitest 会记成「未捕获异常」，整轮跑红，
 * 即使所有断言都过了。
 *
 * 排版测量在 jsdom 里本来就没有意义（所有 rect 都是 0），补一个空实现即可。
 */
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = function getClientRects(): DOMRectList {
    return Object.assign([], { item: () => null }) as unknown as DOMRectList;
  };
}

/**
 * 等编辑器就绪（CodeMirror 是动态 import 的）。
 *
 * 用 `waitFor` 而不是固定 sleep：CI 上 import 的耗时不可控。
 * 超时给到 10s —— 第一个用例要下载/解析整包 @codemirror（实测 ~1.9s），
 * `waitFor` 默认的 1s 在冷启动时会假失败。
 */
const READY_TIMEOUT = 10_000;

async function mountEditor(initial: string): Promise<{
  handle: EditorHandle;
  content: HTMLElement;
  unmount: () => void;
}> {
  let handle: EditorHandle | null = null;
  const view = render(
    createElement(MarkdownEditor, {
      value: initial,
      onChange: () => undefined,
      theme: 'light',
      onReady: (h: EditorHandle | null) => {
        handle = h;
      },
    }),
  );
  await waitFor(() => expect(handle).not.toBeNull(), { timeout: READY_TIMEOUT });
  const content = view.container.querySelector<HTMLElement>('.cm-content');
  expect(content).not.toBeNull();
  if (!handle || !content) throw new Error('编辑器没就绪');
  return { handle, content, unmount: view.unmount };
}

/** 在编辑器内容区上按一次 Ctrl+Z（走 CodeMirror 自己的 keymap） */
function pressUndo(el: HTMLElement): void {
  el.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'z',
      code: 'KeyZ',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

describe('MarkdownEditor 的撤销栈隔离（P2-3）', () => {
  it('setValue 保留历史：Ctrl+Z 能撤回上一次替换', async () => {
    const { handle, content, unmount } = await mountEditor('原始内容');
    handle.setValue('被替换的内容');
    await waitFor(() => expect(handle.getValue()).toBe('被替换的内容'));

    pressUndo(content);
    await waitFor(() => expect(handle.getValue()).toBe('原始内容'));
    unmount();
  });

  it('resetDoc 换掉 state：Ctrl+Z 退不回切换前的内容', async () => {
    const { handle, content, unmount } = await mountEditor('A 文档的正文');
    // 先制造一段历史（模拟用户在 A 里编辑过）
    handle.setValue('A 文档被改过的正文');
    await waitFor(() => expect(handle.getValue()).toBe('A 文档被改过的正文'));

    // 换文档
    handle.resetDoc('B 文档的正文');
    await waitFor(() => expect(handle.getValue()).toBe('B 文档的正文'));

    pressUndo(content);
    // 给撤销留一帧；重点是"没有退回 A 的内容"
    await new Promise((r) => setTimeout(r, 30));
    expect(handle.getValue()).toBe('B 文档的正文');
    unmount();
  });

  it('resetDoc 之后编辑器仍然可用：新输入能进 doc，改回内容不丢', async () => {
    const { handle, unmount } = await mountEditor('第一版');
    handle.resetDoc('第二版');
    await waitFor(() => expect(handle.getValue()).toBe('第二版'));

    // 撤销栈已空，但编辑能力必须还在
    handle.setValue('第二版加上一行');
    await waitFor(() => expect(handle.getValue()).toBe('第二版加上一行'));
    unmount();
  });
});

/**
 * R16-3：格式条的四个行内按钮（加粗 / 斜体 / 行内代码 / 删除线）与两个行首
 * 按钮（引用 / 待办）。
 *
 * 这些方法必须**幂等**：连点两次回到原样。如果谁把它们改成「无脑包一层」
 * 或者「无脑加前缀」，下面两条立刻变红。
 */
/** 在编辑器内容区上按一次 Ctrl+A 全选（走 CodeMirror 自己的 keymap） */
function pressSelectAll(el: HTMLElement): void {
  el.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }),
  );
}

describe('MarkdownEditor 的格式操作（R16-3）', () => {
  it('wrapInline 幂等：连点两次加粗等于没点', async () => {
    const { handle, unmount } = await mountEditor('要被加粗的字');

    // 空光标在文首：第一下插入 `****`，第二下拆掉
    const first = handle.wrapInline('**');
    expect(first).toBe(true);
    await waitFor(() => expect(handle.getValue()).toBe('****要被加粗的字'));

    const second = handle.wrapInline('**');
    expect(second).toBe(true);
    await waitFor(() => expect(handle.getValue()).toBe('要被加粗的字'));

    unmount();
  });

  it('toggleLinePrefix 幂等：全选后连点两次「待办」回到原样', async () => {
    const { handle, content, unmount } = await mountEditor('第一行待办\n第二行待办');
    // 空光标只覆盖一行，要验「整个选区」必须先把选区铺开
    pressSelectAll(content);

    expect(handle.toggleLinePrefix('- [ ] ')).toBe(true);
    await waitFor(() => expect(handle.getValue()).toBe('- [ ] 第一行待办\n- [ ] 第二行待办'));

    pressSelectAll(content);
    expect(handle.toggleLinePrefix('- [ ] ')).toBe(true);
    await waitFor(() => expect(handle.getValue()).toBe('第一行待办\n第二行待办'));

    unmount();
  });

  it('toggleLinePrefix 只补没有前缀的行：混排时不会把已有引用取消掉', async () => {
    const { handle, content, unmount } = await mountEditor('> 已经有的行\n还没有的行');
    pressSelectAll(content);

    expect(handle.toggleLinePrefix('> ')).toBe(true);
    await waitFor(() => expect(handle.getValue()).toBe('> 已经有的行\n> 还没有的行'));

    unmount();
  });

  it('toggleLinePrefix 跳过空行：不会凭空多出一条空引用', async () => {
    const { handle, content, unmount } = await mountEditor('有字的一行\n\n最后一行');
    pressSelectAll(content);

    expect(handle.toggleLinePrefix('> ')).toBe(true);
    // 中间那个空行必须原样保留（既不变 `> `，也不吃掉换行）
    await waitFor(() => expect(handle.getValue()).toBe('> 有字的一行\n\n> 最后一行'));

    unmount();
  });
});
