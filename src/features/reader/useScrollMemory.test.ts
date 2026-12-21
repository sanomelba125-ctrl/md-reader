/**
 * P2-2（审计）滚动位置记忆：外部修改引发的「自动重载」不能被进度库里的旧值覆盖。
 *
 * 测的是**行为**而不是实现：真挂 hook、真滚、真改 `renderToken`，然后看
 *   1. 它有没有又去读一遍 `progressGet`（库里是几分钟前的旧进度）；
 *   2. 位置有没有被挪走；
 *   3. 有没有多弹一次「已回到上次位置」。
 *
 * 用真 DOM + 真 mock 后端（jsdom 不做排版，所以下面把 `scrollTop` /
 * `offsetHeight` / `getBoundingClientRect` / `scrollHeight` 钉成一套确定的
 * 几何）。**不 stub hook 内部函数** —— 否则「忘了记住刷新前的位置」这种回退
 * 照样能过，测试就白写了。
 */

import { createElement, StrictMode, type ReactNode } from 'react';
import { render, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { backend, type ProgressRecord } from '@/backend';
import { toast, useToastStore } from '@/components/toast';
import { readAnchorRatio } from '@/features/reader/scrollAnchor';
import {
  decideRestore,
  useScrollMemory,
  type RememberedPosition,
} from '@/features/reader/useScrollMemory';

const DOC_A = 'D:/qa/A.md';
const DOC_B = 'D:/qa/B.md';

/* ------------------------------------------------------------------ *
 * 一套钉死的伪几何：4 个块、每块 1000px / 10 行，整篇 40 行 4000px。
 *
 * 行号锚点（scrollAnchor）读的是 `data-line-start` / `data-line-end` +
 * 元素相对滚动容器顶部的内容偏移，所以只要这两样确定，比例 ↔ 像素就是
 * 确定的一对一关系，可以在测试里来回换算。
 * ------------------------------------------------------------------ */

interface BlockSpec {
  start: number;
  end: number;
  top: number;
  height: number;
}

const BLOCKS: BlockSpec[] = [
  { start: 1, end: 10, top: 0, height: 1000 },
  { start: 11, end: 20, top: 1000, height: 1000 },
  { start: 21, end: 30, top: 2000, height: 1000 },
  { start: 31, end: 40, top: 3000, height: 1000 },
];
const CONTENT_HEIGHT = 4000;

function rect(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 0,
    width: 0,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

interface Fixture {
  scroller: HTMLDivElement;
  host: HTMLDivElement;
}

function buildFixture(): Fixture {
  const scroller = document.createElement('div');
  scroller.className = 'doc-scroll';
  const host = document.createElement('div');
  host.className = 'doc';
  scroller.appendChild(host);
  document.body.appendChild(scroller);

  const pos = { top: 0 };
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    get: () => pos.top,
    set: (v: number) => {
      pos.top = v;
    },
  });
  // jsdom 的 scrollHeight / clientHeight 恒为 0，`Math.max(1, 差)` 会把
  // 所有目标夹成 1px —— 必须给出真实高度，比例换算才有意义。
  Object.defineProperty(scroller, 'scrollHeight', {
    configurable: true,
    get: () => CONTENT_HEIGHT,
  });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 0 });
  Object.defineProperty(scroller, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect(0, 0),
  });

  for (const spec of BLOCKS) {
    const b = document.createElement('p');
    b.dataset.lineStart = String(spec.start);
    b.dataset.lineEnd = String(spec.end);
    Object.defineProperty(b, 'offsetHeight', { configurable: true, get: () => spec.height });
    // 真实排版里块相对文档顶部的位置是固定的，视口里的坐标随滚动上移
    Object.defineProperty(b, 'getBoundingClientRect', {
      configurable: true,
      value: () => rect(spec.top - pos.top, spec.height),
    });
    host.appendChild(b);
  }
  return { scroller, host };
}

/** 某个 scrollTop 对应的「相对位置比例」（用生产代码算，避免测试里抄一份公式） */
function ratioAt(scroller: HTMLElement, top: number): number {
  const prev = scroller.scrollTop;
  scroller.scrollTop = top;
  const r = readAnchorRatio(scroller);
  scroller.scrollTop = prev;
  return r;
}

function record(path: string, ratio: number): ProgressRecord {
  return { path, ratio, read: false, reads: 0, lastAt: 0, fingerprint: '', starred: false };
}

/** 派发一次真实的 scroll 事件（hook 的保存是监听事件 + 防抖） */
function emitScroll(el: HTMLElement): void {
  el.dispatchEvent(new Event('scroll'));
}

beforeEach(() => {
  // toast 是模块级单例，用例之间会串（上一个用例的提示还挂在列表里）
  useToastStore.getState().clear();
});

describe('decideRestore（P2-2 的判定核心）', () => {
  const remembered = (path: string, ratio: number): RememberedPosition => ({ path, ratio });

  it('首次挂载 → 读后端的权威值', () => {
    expect(decideRestore(null, DOC_A, null)).toEqual({ source: 'backend' });
  });

  it('换文档 → 读后端的权威值', () => {
    expect(decideRestore(DOC_A, DOC_B, remembered(DOC_A, 0.5))).toEqual({ source: 'backend' });
  });

  it('同一篇文档重渲染 → 用刷新前记住的位置，不读库', () => {
    expect(decideRestore(DOC_A, DOC_A, remembered(DOC_A, 0.42))).toEqual({
      source: 'memory',
      ratio: 0.42,
    });
  });

  it('同一篇文档但没有位置记录 → 什么都不做', () => {
    expect(decideRestore(DOC_A, DOC_A, null)).toEqual({ source: 'none' });
  });

  it('记住的是别的文档 → 不认（不能把 A 的进度当成 B 的）', () => {
    expect(decideRestore(DOC_A, DOC_A, remembered(DOC_B, 0.42))).toEqual({ source: 'none' });
  });

  it('记住的位置在顶部附近 → 不恢复（1% 以下恢复没有意义）', () => {
    expect(decideRestore(DOC_A, DOC_A, remembered(DOC_A, 0.005))).toEqual({ source: 'none' });
  });
});

describe('useScrollMemory 的重载行为（P2-2）', () => {
  it('首次打开：读 progressGet、恢复位置、并弹一次提示', async () => {
    const { scroller } = buildFixture();
    const saved = ratioAt(scroller, 2500);
    const get = vi.spyOn(backend, 'progressGet').mockResolvedValue(record(DOC_A, saved));
    const push = vi.spyOn(toast, 'push');
    const ref = { current: scroller as HTMLDivElement | null };

    const { unmount } = renderHook(() => useScrollMemory(DOC_A, ref, 0));

    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(2500, 0));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(DOC_A);
    expect(push).toHaveBeenCalledTimes(1);
    expect(push.mock.calls[0]?.[0]).toMatch(/已回到上次位置/);
    unmount();
  });

  it('同一篇文档重渲染（外部修改自动重载）：保持刷新前位置，不读库、不写库、不弹提示', async () => {
    const { scroller } = buildFixture();
    // 库里存的是"很久以前"的位置（1000px），用户此刻其实看到 3000px。
    // 如果重载时又去读库，位置就会被拉回 1000 —— 那正是要修的缺陷。
    const get = vi.spyOn(backend, 'progressGet').mockResolvedValue(record(DOC_A, ratioAt(scroller, 1000)));
    const patch = vi
      .spyOn(backend, 'progressPatch')
      .mockResolvedValue(record(DOC_A, 0));
    const push = vi.spyOn(toast, 'push');

    const ref = { current: scroller as HTMLDivElement | null };
    const { rerender, unmount } = renderHook(
      ({ path, token }: { path: string; token: number }) => useScrollMemory(path, ref, token),
      { initialProps: { path: DOC_A, token: 0 } },
    );
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(1000, 0));
    const getCallsAfterOpen = get.mock.calls.length;
    const patchCallsAfterOpen = patch.mock.calls.length;

    // 用户自己滚到 3000px（75%）并等落盘防抖走完
    scroller.scrollTop = 3000;
    emitScroll(scroller);
    await waitFor(() => expect(patch.mock.calls.length).toBeGreaterThan(patchCallsAfterOpen));

    // —— 外部修改文件 → useLiveSync 递增 renderToken，正文重建 ——
    rerender({ path: DOC_A, token: 1 });

    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(3000, 0));
    // 关键三条：没有再读库、没有把库里的旧值写回去、没有弹提示
    expect(get.mock.calls.length).toBe(getCallsAfterOpen);
    expect(patch.mock.calls.length).toBe(patchCallsAfterOpen + 1);
    expect(push).toHaveBeenCalledTimes(1); // 只有首次打开那一次
    unmount();
  });

  it('换文档：重新读 progressGet 并恢复到新文档的位置', async () => {
    const { scroller } = buildFixture();
    const get = vi
      .spyOn(backend, 'progressGet')
      .mockImplementation(async (path: string) =>
        record(path, ratioAt(scroller, path === DOC_A ? 2500 : 1500)),
      );
    const patch = vi.spyOn(backend, 'progressPatch').mockResolvedValue(record(DOC_A, 0));
    const push = vi.spyOn(toast, 'push');

    const ref = { current: scroller as HTMLDivElement | null };
    const { rerender, unmount } = renderHook(
      ({ path, token }: { path: string; token: number }) => useScrollMemory(path, ref, token),
      { initialProps: { path: DOC_A, token: 0 } },
    );
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(2500, 0));

    rerender({ path: DOC_B, token: 1 });
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(1500, 0));

    expect(get.mock.calls.map((c) => c[0])).toEqual([DOC_A, DOC_B]);
    // 换文档时不该顺手写库（位置是读出来的，不是用户滚出来的）
    expect(patch).not.toHaveBeenCalled();
    // 两次都是"换文档"，各自都该提示
    expect(push).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('StrictMode 下首次打开仍然能恢复（effect 重挂不能被当成"重载"）', async () => {
    // React 19 的开发构建会把 effect 卸载再挂回来一次，入参完全没变。
    // 如果那第二轮被误判成"同一篇文档重渲染"，此时内存里还没有任何位置记录
    // （第一轮记下的 lastDocPath 是 A，但 lastRatio 还是空的），
    // 于是 `decideRestore` 返回 none、直接放弃恢复 —— 表现为"打开文档永远停在顶部"。
    //
    // 注意：`renderHook` 在本仓库这套依赖下**不会**双跑 effect（react-dom 解析到
    // 的构建决定），所以这里必须用 `render` 渲染一个真组件，否则这个回归点测不到。
    const { scroller } = buildFixture();
    const get = vi.spyOn(backend, 'progressGet').mockResolvedValue(record(DOC_A, ratioAt(scroller, 2500)));
    const push = vi.spyOn(toast, 'push');
    const ref: { current: HTMLDivElement | null } = { current: scroller };
    function Probe(): ReactNode {
      useScrollMemory(DOC_A, ref, 0);
      return null;
    }

    const { unmount } = render(createElement(StrictMode, null, createElement(Probe)));

    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(2500, 0));
    // 两轮都发起了读库；只有接上的那一轮真的定位 + 提示
    expect(get).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('切换「追底模式」开关不会重跑恢复、也不会把滚动条拽回旧进度（R13b-P1）', async () => {
    /*
     * 这是 R13-P2-3 自己引入的回归，也是最容易被「测试全绿」掩盖的那一类：
     *
     * `followTail` 一旦进了恢复 effect 的依赖数组，用户在**任意**有进度记录的
     * 文档上点一下追底开关，整个恢复 effect 就会重跑。而重跑时
     * `lastRunRef` 里的 `{path, token}` 与当前完全一致 → `sameRun === true`
     * → 决策被固定成 `{source:'backend'}` → 100ms 后真去读库、真把滚动条
     * 拽回旧进度、还真弹一句「已回到上次位置」。
     *
     * 用户只是按了个开关，却被强行拽走 —— 比它本来要修的竞态更糟。
     * 现在 `followTail` 用 ref 读、不进依赖数组，所以下面两步都必须成立：
     *   ① 开关来回切，`progressGet` 的调用次数不变；
     *   ② 用户滚动到的位置（3000px）不被拽回库里的 1000px；
     *   ③ 不再多弹「已回到上次位置」。
     */
    const { scroller } = buildFixture();
    const get = vi
      .spyOn(backend, 'progressGet')
      .mockResolvedValue(record(DOC_A, ratioAt(scroller, 1000)));
    const patch = vi.spyOn(backend, 'progressPatch').mockResolvedValue(record(DOC_A, 0));
    const push = vi.spyOn(toast, 'push');

    const ref = { current: scroller as HTMLDivElement | null };
    const { rerender, unmount } = renderHook(
      ({ path, token, tail }: { path: string; token: number; tail: boolean }) =>
        useScrollMemory(path, ref, token, tail),
      { initialProps: { path: DOC_A, token: 0, tail: false } },
    );

    // 首次打开：读库恢复到 1000px，并弹一次提示
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(1000, 0));
    const getCallsAfterOpen = get.mock.calls.length;
    expect(getCallsAfterOpen).toBe(1);
    expect(push).toHaveBeenCalledTimes(1);

    // 用户自己滚到 3000px（等落盘防抖走完）
    scroller.scrollTop = 3000;
    emitScroll(scroller);
    await waitFor(() => expect(patch.mock.calls.length).toBeGreaterThan(0));

    // —— 点「追底模式」：只翻一个开关，文档、令牌都没变 ——
    rerender({ path: DOC_A, token: 0, tail: true });
    // 给它足够时间跑完 100ms 的延迟恢复（有缺陷时就在这里被拽回去）
    await new Promise((r) => setTimeout(r, 300));

    expect(get.mock.calls.length, '切换追底开关不该再读库').toBe(getCallsAfterOpen);
    expect(scroller.scrollTop, '切换追底开关不该移动滚动条').toBeCloseTo(3000, 0);
    expect(push, '切换追底开关不该再弹「已回到上次位置」').toHaveBeenCalledTimes(1);

    // 再关掉，同样什么都不能发生
    rerender({ path: DOC_A, token: 0, tail: false });
    await new Promise((r) => setTimeout(r, 300));
    expect(get.mock.calls.length).toBe(getCallsAfterOpen);
    expect(scroller.scrollTop).toBeCloseTo(3000, 0);
    expect(push).toHaveBeenCalledTimes(1);

    unmount();
  });

  /**
   * R15-U2：从编辑模式退回阅读模式时，`Reader` 是重新挂载的，而库里存着
   * 上次读到的位置。要是这里照常恢复，100ms 后会把滚动条拽回旧进度，
   * 覆盖掉 `readJumpLine`（用户刚从编辑器那一行出来）—— 表现就是
   * 「按 Esc 回阅读，闪一下又跳回十分钟前读的地方」。
   */
  it('带 skipRestore 挂载：不读库、不动 scrollTop（R15-U2）', async () => {
    const { scroller } = buildFixture();
    // 库里存的旧进度是 800px，可用户刚从编辑器的第 3200px 那一行退出来
    const get = vi.spyOn(backend, 'progressGet').mockResolvedValue(record(DOC_A, ratioAt(scroller, 800)));
    const push = vi.spyOn(toast, 'push');
    scroller.scrollTop = 3200;
    const ref = { current: scroller as HTMLDivElement | null };

    const { unmount } = renderHook(() => useScrollMemory(DOC_A, ref, 0, false, true));

    await new Promise((r) => setTimeout(r, 300));
    expect(get.mock.calls.length, 'skipRestore 时绝不能读库').toBe(0);
    expect(scroller.scrollTop, 'skipRestore 时绝不能移动滚动条').toBeCloseTo(3200, 0);
    expect(push, 'skipRestore 时不该弹「已回到上次位置」').not.toHaveBeenCalled();
    unmount();
  });

  it('不带 skipRestore 时照常恢复（对照组，证明上一条测的是真行为）', async () => {
    const { scroller } = buildFixture();
    const get = vi.spyOn(backend, 'progressGet').mockResolvedValue(record(DOC_A, ratioAt(scroller, 800)));
    scroller.scrollTop = 3200;
    const ref = { current: scroller as HTMLDivElement | null };

    const { unmount } = renderHook(() => useScrollMemory(DOC_A, ref, 0, false, false));

    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(800, 0));
    expect(get).toHaveBeenCalledTimes(1);
    unmount();
  });

  /**
   * 第八轮 P1：`skipRestore` 必须只对「要跳过的那一篇」生效。
   *
   * 旧实现里 `Reader` 那个 ref 整个生命周期都不写回 false，于是从编辑模式
   * 退回来一次之后，切到文档 B/C/D 仍然带着 true —— 每一篇都被
   * `decision={source:'none'}` 扼杀，整个会话再也恢复不了进度。
   * 这条用例直接构造「先跳过 A、再换到 B」，B 必须读到库里的位置。
   */
  it('skipRestore 只作用于那一篇：换到另一篇文档仍然正常恢复（第八轮 P1）', async () => {
    const { scroller } = buildFixture();
    const get = vi
      .spyOn(backend, 'progressGet')
      .mockImplementation(async (p: string) =>
        record(p, ratioAt(scroller, p === DOC_B ? 1600 : 800)),
      );
    const ref = { current: scroller as HTMLDivElement | null };

    const { rerender, unmount } = renderHook(
      (props: { path: string; token: number; skip: boolean }) =>
        useScrollMemory(props.path, ref, props.token, false, props.skip),
      { initialProps: { path: DOC_A, token: 0, skip: true } },
    );

    // 第一篇：通行证生效，不读库、不动
    await new Promise((r) => setTimeout(r, 250));
    expect(get.mock.calls.length, 'A 篇带 skipRestore 时不读库').toBe(0);

    // 换到 B：通行证必须失效，B 该恢复到它自己的 1600px
    rerender({ path: DOC_B, token: 0, skip: true });
    await waitFor(() => expect(scroller.scrollTop).toBeCloseTo(1600, 0));
    expect(get.mock.calls.length, 'B 篇必须真的读过库').toBeGreaterThanOrEqual(1);
    unmount();
  });
});
