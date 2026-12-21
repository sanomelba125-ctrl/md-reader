/**
 * R11-A8：单手翻读的防误触闸门。
 *
 * 这套键（Space / j / k / g g / G）平时都归浏览器或别的控件，抢过来
 * 误触一次就是「在输入框里打字时正文突然滚动」「待办项勾不上」这类
 * 会被记很久的 bug。所以这里的重点不是「按键能翻页」，而是
 * **「不该抢的时候一个都不抢」**。
 */

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DOUBLE_G_MS, PAGE_RATIO, STEP_PX, readerKeyAction, useReaderKeys } from './useReaderKeys';
import { pushOverlay, resetOverlays } from '@/components/overlayStack';
import { useDocStore } from '@/stores/doc';

/** 造一个「什么都不特殊」的按键参数 */
function base(over: Partial<Parameters<typeof readerKeyAction>[1]> = {}) {
  return {
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    isComposing: false,
    target: null as EventTarget | null,
    lastGAt: 0,
    now: 1_000,
    ...over,
  };
}

describe('readerKeyAction · 键位映射', () => {
  it('Space 与 Shift+Space 都是翻页', () => {
    expect(readerKeyAction(' ', base())?.kind).toBe('page');
    expect(readerKeyAction(' ', base({ shiftKey: true }))?.kind).toBe('page');
  });

  it('j / k 是小步滚动，其余字母不响应', () => {
    expect(readerKeyAction('j', base())?.kind).toBe('step');
    expect(readerKeyAction('k', base())?.kind).toBe('step');
    expect(readerKeyAction('h', base())).toBeNull();
    expect(readerKeyAction('l', base())).toBeNull();
    expect(readerKeyAction('a', base())).toBeNull();
  });

  it('Shift+g 是文末，单独的 g 只是「第一下」不动', () => {
    expect(readerKeyAction('G', base({ shiftKey: true }))?.kind).toBe('bottom');
    const first = readerKeyAction('g', base({ lastGAt: 0 }));
    expect(first).toEqual({ kind: 'top', gPressed: true });
  });

  it('两次 g 在阈值内才算回顶，超时重新计', () => {
    const quick = readerKeyAction('g', base({ lastGAt: 1_000, now: 1_000 + DOUBLE_G_MS }));
    expect(quick).toEqual({ kind: 'top', gPressed: false });

    const slow = readerKeyAction('g', base({ lastGAt: 1_000, now: 1_000 + DOUBLE_G_MS + 1 }));
    expect(slow).toEqual({ kind: 'top', gPressed: true });
  });

  /**
   * R15-U4：`[` / `]` 是「安全切篇」。
   *
   * 裸 `←`/`→` 太容易误触（拖选区、滚长代码行都会被当成切篇），所以
   * 另给了这两个含义唯一的键。它们是**裸键**，必须走同一套闸门 ——
   * 在输入框里敲 `[` 不能切篇。
   */
  it('[ / ] 是切篇，方向由 flipDir 给出', () => {
    expect(readerKeyAction('[', base())).toEqual({ kind: 'flip', gPressed: false, flipDir: -1 });
    expect(readerKeyAction(']', base())).toEqual({ kind: 'flip', gPressed: false, flipDir: 1 });
  });

  it('Shift+[ 是 { ，不是切篇', () => {
    // `{` 与 `[` 在真实键盘上是同一个物理键，但 e.key 已经不同 —— 不能混
    expect(readerKeyAction('{', base({ shiftKey: true }))).toBeNull();
    expect(readerKeyAction('}', base({ shiftKey: true }))).toBeNull();
  });
});

describe('readerKeyAction · 五道闸门', () => {
  it('输入法组字期间一律放行（空格是上屏键）', () => {
    for (const key of [' ', 'j', 'k', 'g', 'G']) {
      expect(readerKeyAction(key, base({ isComposing: true, shiftKey: key === 'G' }))).toBeNull();
    }
  });

  it('带 Ctrl / Alt / Meta 一律放行', () => {
    for (const mod of ['ctrlKey', 'altKey', 'metaKey'] as const) {
      expect(readerKeyAction(' ', base({ [mod]: true }))).toBeNull();
      expect(readerKeyAction('j', base({ [mod]: true }))).toBeNull();
    }
  });

  it('焦点在输入框 / 文本域 / 下拉里放行', () => {
    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    for (const el of [input, textarea, select]) {
      expect(readerKeyAction(' ', base({ target: el }))).toBeNull();
      expect(readerKeyAction('j', base({ target: el }))).toBeNull();
    }
  });

  it('焦点在待办项上放行（Space 要勾选它）', () => {
    const li = document.createElement('li');
    li.setAttribute('role', 'checkbox');
    const span = document.createElement('span');
    li.append(span);
    // 事件 target 是里层的 span，靠 closest 找到 li.task
    expect(readerKeyAction(' ', base({ target: span }))).toBeNull();
  });

  it('焦点在按钮 / 链接 / contenteditable / 编辑器上放行', () => {
    const button = document.createElement('button');
    const a = document.createElement('a');
    a.href = '#x';
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    const cm = document.createElement('div');
    cm.className = 'cm-editor';
    for (const el of [button, a, editable, cm]) {
      expect(readerKeyAction(' ', base({ target: el }))).toBeNull();
    }
  });

  /*
   * R12-P1-7：自绘的列表项只靠 `role` 标识自己。
   *
   * 侧栏文件树（`.tree-item`，role=treeitem）、本机浏览器（`.lb-row`，
   * role=treeitem）、标签栏（`.tab`，role=tab）、搜索与批注条目
   * （`div[role="button"]`）都不是原生可聚焦元素 —— 漏在 `INTERACTIVE`
   * 之外时，用户把焦点停在侧栏某一行、按 `Space` 想打开它，阅读区会**同时**
   * 被滚走一屏。
   */
  it('焦点在 treeitem / tab / button 角色上也要放行', () => {
    for (const role of ['treeitem', 'tab', 'button']) {
      const row = document.createElement('div');
      row.setAttribute('role', role);
      row.tabIndex = 0;
      const inner = document.createElement('span');
      row.append(inner);
      // 事件 target 常常是里层的 span，因此必须靠 closest 认出来
      expect(readerKeyAction(' ', base({ target: inner }))).toBeNull();
      expect(readerKeyAction('j', base({ target: inner }))).toBeNull();
    }
  });

  it('非 Element 的 target（window / document）不挡键', () => {
    expect(readerKeyAction('j', base({ target: window }))?.kind).toBe('step');
    expect(readerKeyAction('j', base({ target: document }))?.kind).toBe('step');
  });
});

describe('useReaderKeys · 与全局状态的联动', () => {
  /** jsdom 不做布局，`clientHeight` 恒为 0，所以这里全用替身 */
  interface FakeScroller {
    clientHeight: number;
    scrollHeight: number;
    scrollBy: ReturnType<typeof vi.fn>;
    scrollTo: ReturnType<typeof vi.fn>;
  }

  let scroller: FakeScroller;

  beforeEach(() => {
    scroller = {
      clientHeight: 800,
      scrollHeight: 10_000,
      scrollBy: vi.fn(),
      scrollTo: vi.fn(),
    };
    vi.spyOn(document, 'getElementById').mockImplementation((id: string) =>
      id === 'doc-scroll' ? (scroller as unknown as HTMLElement) : null,
    );
    useDocStore.setState({ doc: { path: 'D:/x/a.md' } as never, editMode: false });
    resetOverlays();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetOverlays();
    useDocStore.setState({ doc: null, editMode: false });
  });

  function press(key: string, init: KeyboardEventInit = {}) {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  }

  it('只读态：Space 翻一屏、j/k 步进、G 到底、g g 回顶', () => {
    renderHook(() => useReaderKeys(true));

    press(' ');
    expect(scroller.scrollBy).toHaveBeenLastCalledWith({
      top: 800 * PAGE_RATIO,
      behavior: 'smooth',
    });

    press(' ', { shiftKey: true });
    expect(scroller.scrollBy).toHaveBeenLastCalledWith({
      top: -800 * PAGE_RATIO,
      behavior: 'smooth',
    });

    press('j');
    expect(scroller.scrollBy).toHaveBeenLastCalledWith({ top: STEP_PX, behavior: 'smooth' });
    press('k');
    expect(scroller.scrollBy).toHaveBeenLastCalledWith({ top: -STEP_PX, behavior: 'smooth' });

    press('G', { shiftKey: true });
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({
      top: scroller.scrollHeight,
      behavior: 'smooth',
    });

    // 单按 g 不动，第二下才回顶
    press('g');
    expect(scroller.scrollTo).toHaveBeenCalledTimes(1);
    press('g');
    expect(scroller.scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('Space 必须 preventDefault（否则会翻一屏再滚一屏）', () => {
    renderHook(() => useReaderKeys(true));
    const e = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);

    // j 不该 preventDefault —— 浏览器里它没默认行为，但别多抢
    const j = new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true });
    window.dispatchEvent(j);
    expect(j.defaultPrevented).toBe(false);
  });

  it('编辑模式下完全不响应', () => {
    useDocStore.setState({ editMode: true });
    renderHook(() => useReaderKeys(true));
    press(' ');
    expect(scroller.scrollBy).not.toHaveBeenCalled();
  });

  it('有浮层打开时完全不响应（灯箱里按空格不该翻正文）', () => {
    renderHook(() => useReaderKeys(true));
    const pop = pushOverlay({ id: 'test-overlay', onEscape: () => undefined });
    press(' ');
    expect(scroller.scrollBy).not.toHaveBeenCalled();
    pop();
  });

  it('没有文档时完全不响应', () => {
    useDocStore.setState({ doc: null });
    renderHook(() => useReaderKeys(true));
    press(' ');
    expect(scroller.scrollBy).not.toHaveBeenCalled();
  });

  it('enabled 为 false 时连监听都不挂', () => {
    renderHook(() => useReaderKeys(false));
    press(' ');
    expect(scroller.scrollBy).not.toHaveBeenCalled();
  });

  it('卸载后监听被摘掉（不会泄漏到别的页面）', () => {
    const { unmount } = renderHook(() => useReaderKeys(true));
    unmount();
    press(' ');
    expect(scroller.scrollBy).not.toHaveBeenCalled();
  });

  /*
   * R15-U4：`[` / `]` 切篇。
   *
   * 判据不是「回调被调用」这么简单 —— 还要确认
   *  1. `preventDefault()` 真的调了（否则浏览器会把它当输入）；
   *  2. 切篇**不依赖滚动容器**（`scroller()` 返回 null 也得能切）；
   *  3. 不传 `onFlip` 时这两个键什么也不做（副栏只读渲染就是这种情形）。
   */
  it('[ / ] 触发 onFlip，方向分别是 -1 与 +1，且 preventDefault', () => {
    const onFlip = vi.fn();
    renderHook(() => useReaderKeys(true, onFlip));

    const left = new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true });
    window.dispatchEvent(left);
    expect(onFlip).toHaveBeenLastCalledWith(-1);
    expect(left.defaultPrevented).toBe(true);

    press(']');
    expect(onFlip).toHaveBeenLastCalledWith(1);
    expect(onFlip).toHaveBeenCalledTimes(2);
  });

  it('切篇不依赖滚动容器：doc-scroll 不在也能切', () => {
    // 把替身摘掉，`getElementById('doc-scroll')` 返回 null
    vi.spyOn(document, 'getElementById').mockImplementation(() => null);
    const onFlip = vi.fn();
    renderHook(() => useReaderKeys(true, onFlip));

    press(']');
    expect(onFlip).toHaveBeenCalledWith(1);
    // 滚动类按键在这种情况下应当安静地什么都不做，而不是抛异常
    press(' ');
    expect(scroller.scrollBy).not.toHaveBeenCalled();
  });

  it('没传 onFlip 时 [ / ] 什么也不做', () => {
    renderHook(() => useReaderKeys(true));
    const e = new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true });
    window.dispatchEvent(e);
    // 没有回调就不该 preventDefault —— 把键还给浏览器
    expect(e.defaultPrevented).toBe(false);
  });
});
