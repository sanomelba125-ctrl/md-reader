/**
 * R11-A8：只读态单手纯键盘翻读。
 *
 * 目标场景是「左手端杯子、右手只想按空格」的阅读姿势，以及躺床上把键盘
 * 放腿上时只能摸到空格与 j/k。这些键平时都归浏览器/系统，抢过来必须足够
 * 克制 —— 误触的代价是用户在输入框里打字时正文突然滚动，或者待办项
 * 勾不上，这类 bug 会被记很久。
 *
 * 所以有 **5 道硬闸门，缺一不可**（顺序即从便宜到贵，早退）：
 *
 * 1. `e.isComposing` —— 中文输入法组字期间按空格是「上屏」，抢走等于让人
 *    打不出字。`keyCode === 229` 是旧 WebView 的等价信号。
 * 2. 带修饰键 `Ctrl/Alt/Meta` 一律放行 —— 那是别的功能的快捷键。
 * 3. 焦点在可编辑/可交互元素上放行：输入框、文本域、下拉、contenteditable、
 *    待办项（`Space` 要勾选！）、按钮与链接（`Space` 会触发点击）。
 * 4. 编辑模式或任何浮层打开时放行（`overlayDepth() > 0`：弹窗、菜单、灯箱、
 *    批注浮条都算）。
 * 5. 没有文档（欢迎页）时无事可做。
 *
 * 键位（与规格书 §5.4 一致）：
 * - `Space` / `Shift+Space`：翻一屏（`clientHeight * 0.85`）。乘 0.85 而不
 *   乘 1，是为了留两行重叠，读者不会在翻页后丢掉上下文。
 * - `j` / `k`：120px 平滑滚动，小步微调。
 * - `G`（Shift+g）：直接到文末。
 * - `g g`：连按两次 `g`（间隔 ≤ 450ms）回到顶部。单按 `g` 什么也不做，
 *   所以不会跟任何「按 g 触发」的功能撞车。
 * - `[` / `]`（R15-U4）：**安全切上/下一篇**。裸 `←`/`→` 也能切，但太容易
 *   误触（拖选区、滚长代码行都会被当成切篇），这两个键含义唯一、不可能
 *   撞车。切篇动作由调用方通过 `onFlip` 提供 —— 本 hook 只管键位与闸门。
 */

import { useEffect, useRef } from 'react';

import { overlayDepth } from '@/components/overlayStack';
import { useDocStore } from '@/stores/doc';

/** `g g` 的两次按键最大间隔（毫秒） */
export const DOUBLE_G_MS = 450;
/** `j` / `k` 的单步距离 */
export const STEP_PX = 120;
/** 翻一屏时保留的重叠比例 */
export const PAGE_RATIO = 0.85;

/**
 * 这些元素上不能抢键。
 *
 * `[role="checkbox"]` 单独列出来：待办项是自绘的 `li.task`，它既不是
 * `button` 也不是 `input`，靠 `role` 才能认出来 —— 而 `Space` 正是勾选它的键。
 *
 * R12-P1-7：`[role="treeitem"]` / `[role="tab"]` / `[role="button"]` 三个
 * 角色也必须列。侧栏文件树（`.tree-item`）、本机浏览器（`.lb-row`）、
 * 标签栏（`.tab`）、搜索与批注条目用的全是 `role` 而不是原生标签 ——
 * 漏掉之后的现象是：焦点在侧栏某一行上按 `Space`（本来就是它的激活键）
 * 会**同时**把阅读区正文滚走一屏。
 */
const INTERACTIVE = [
  'input',
  'textarea',
  'select',
  'button',
  'a[href]',
  '[contenteditable="true"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="treeitem"]',
  '[role="tab"]',
  '[role="button"]',
  '.cm-editor',
].join(', ');

/** 焦点是否落在「按空格有别的含义」的地方 */
function focusBlocks(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest(INTERACTIVE)) return true;
  const active = document.activeElement;
  return active instanceof Element && active.closest(INTERACTIVE) !== null;
}

/**
 * 判断这次按键该不该被翻读逻辑消费，以及消费后做什么。
 *
 * 抽成纯函数是为了能单测 —— 真正的滚动要真实 DOM 尺寸，jsdom 给不出来。
 *
 * @returns 目标滚动位置；`null` 表示不拦截这次按键。
 */
export function readerKeyAction(
  key: string,
  opts: {
    shiftKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
    isComposing: boolean;
    /** 当前焦点元素（用于判断是否在输入框里） */
    target: EventTarget | null;
    /** 上一次按 `g` 的时间戳（0 表示没有） */
    lastGAt: number;
    /** 现在的时间戳 */
    now: number;
  },
): { kind: 'page' | 'step' | 'top' | 'bottom' | 'flip'; gPressed: boolean; flipDir?: number } | null {
  // 闸门 1：输入法组字
  if (opts.isComposing) return null;
  // 闸门 2：修饰键
  if (opts.ctrlKey || opts.altKey || opts.metaKey) return null;
  // 闸门 3：焦点在可交互元素上
  if (focusBlocks(opts.target)) return null;

  if (key === ' ') return { kind: 'page', gPressed: false };
  if (key === 'j') return { kind: 'step', gPressed: false };
  if (key === 'k') return { kind: 'step', gPressed: false };
  if (key === 'G' && opts.shiftKey) return { kind: 'bottom', gPressed: false };
  /* R15-U4：`[` 上一篇、`]` 下一篇（必须在 shift 分支之前判，`{` 是 Shift+[） */
  if (key === '[') return { kind: 'flip', gPressed: false, flipDir: -1 };
  if (key === ']') return { kind: 'flip', gPressed: false, flipDir: 1 };
  if (key === 'g') {
    const doubled = opts.lastGAt > 0 && opts.now - opts.lastGAt <= DOUBLE_G_MS;
    return doubled ? { kind: 'top', gPressed: false } : { kind: 'top', gPressed: true };
  }
  return null;
}

/**
 * 给阅读区挂上单手翻读。
 *
 * @param enabled 是否启用（阅读模式且有文档时由调用方传 true）
 * @param onFlip `[` / `]` 触发时切上/下一篇（-1 上一篇，+1 下一篇）。
 *   省略则这两个键什么也不做 —— 副栏只读渲染就不该能切篇。
 */
export function useReaderKeys(enabled: boolean, onFlip?: (dir: number) => void): void {
  const lastGRef = useRef(0);
  /** 切篇回调走 ref：内联箭头每次渲染都是新身份，进依赖会反复重绑监听 */
  const flipRef = useRef(onFlip);
  flipRef.current = onFlip;

  useEffect(() => {
    if (!enabled) return;

    const scroller = () => document.getElementById('doc-scroll');

    const onKey = (e: KeyboardEvent) => {
      // 闸门 4 / 5：编辑模式、浮层、无文档
      if (useDocStore.getState().editMode) return;
      if (overlayDepth() > 0) return;
      if (!useDocStore.getState().doc) return;

      const action = readerKeyAction(e.key, {
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
        isComposing: e.isComposing || e.keyCode === 229,
        target: e.target,
        lastGAt: lastGRef.current,
        now: Date.now(),
      });
      if (!action) return;

      /* R15-U4：切篇不需要 scroller，先处理掉（欢迎页之外一定在阅读区） */
      if (action.kind === 'flip') {
        const fn = flipRef.current;
        if (!fn) return;
        e.preventDefault();
        fn(action.flipDir ?? 1);
        return;
      }

      const el = scroller();
      if (!el) return;

      // 单按 g：只记时间，不动。等第二个 g 来了才算 `g g`。
      if (action.gPressed) {
        lastGRef.current = Date.now();
        return;
      }

      if (e.key === ' ') e.preventDefault();

      switch (action.kind) {
        case 'page': {
          const delta = el.clientHeight * PAGE_RATIO;
          el.scrollBy({ top: e.shiftKey ? -delta : delta, behavior: 'smooth' });
          break;
        }
        case 'step':
          el.scrollBy({ top: e.key === 'j' ? STEP_PX : -STEP_PX, behavior: 'smooth' });
          break;
        case 'top':
          lastGRef.current = 0;
          el.scrollTo({ top: 0, behavior: 'smooth' });
          break;
        case 'bottom':
          el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          break;
      }
    };

    // 捕获阶段挂：正文里的链接/按钮如果没阻止冒泡，冒泡阶段才处理可能
    // 已经被某些内联处理器吃掉了；捕获阶段能保证我们先看到。
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [enabled]);
}
