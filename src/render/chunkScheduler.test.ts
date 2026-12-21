import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertProgressively, type ProgressiveResult } from './chunkScheduler';

/**
 * `chunkScheduler` 之前**一条单测都没有**，只有 `e2e/p1-8-chunk.mjs` 的
 * 21 条 CDP 断言覆盖那条「新建文档 → 首屏出现」的主路径。第四轮审计 P2-2
 * 给它加了 `finishNow()`（大纲跳转前把剩余分块同步插完），这个函数有三个
 * 容易写错的边界：
 *
 *   1. 已经插完后调用 → 必须什么都不做（否则第二次 append 空 fragment，
 *      白跑 decorate / onBatch）
 *   2. `cancel()` 之后调用 → 必须什么都不做（否则组件都卸载了还往容器里写）
 *   3. 无论如何都不能丢块或重复块（`parts.join('') === innerHTML`）
 *
 * 这三条用 CDP 测代价太大（要造 300KB+ 文档、还要数帧），用 jsdom 正好。
 */

/** jsdom 里 `scrollHeight` 恒为 0，首屏循环会一路插到 firstPartsMax 才停 */
function makeContainer(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

function blocks(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `<p>块${i}</p>`);
}

/** 让所有排队的 rAF / setTimeout 都跑完 */
async function flushFrames(): Promise<void> {
  await new Promise<void>((res) => {
    requestAnimationFrame(() => res());
  });
  await new Promise<void>((res) => {
    setTimeout(res, 0);
  });
}

describe('chunkScheduler / 退化路径', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('只有一块时一次性插完，chunked=false', () => {
    const box = makeContainer();
    const r = insertProgressively(box, ['<p>唯一</p>'], { decorate: () => undefined });
    expect(r.chunked).toBe(false);
    expect(r.firstParts).toBe(1);
    expect(box.innerHTML).toBe('<p>唯一</p>');
  });

  it('退化路径的 finishNow 是空操作，不会重复插入', () => {
    const box = makeContainer();
    const r = insertProgressively(box, ['<p>唯一</p>'], { decorate: () => undefined });
    r.finishNow();
    r.finishNow();
    expect(box.innerHTML).toBe('<p>唯一</p>');
  });
});

describe('chunkScheduler / finishNow', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('把剩余分块同步插完：调用返回时锚点已经在 DOM 里', () => {
    const box = makeContainer();
    // firstPartsMax=2 → 首屏只插 2 块，其余交给逐帧补插
    const r: ProgressiveResult = insertProgressively(box, blocks(10), {
      decorate: () => undefined,
      firstPartsMax: 2,
    });

    expect(r.chunked).toBe(true);
    expect(r.firstParts).toBe(2);
    // 首屏之外的最后那块此刻还不存在 —— 这正是「点大纲没反应」的现场
    expect(document.getElementById('nope')).toBeNull();
    expect(box.textContent).not.toContain('块9');

    r.finishNow();

    // finishNow 是同步的：这一行之后立刻就能查到
    expect(box.textContent).toContain('块9');
    expect(box.querySelectorAll('p').length).toBe(10);
  });

  it('finishNow 不丢块也不重复块', () => {
    const box = makeContainer();
    const parts = blocks(12);
    const r = insertProgressively(box, parts, {
      decorate: () => undefined,
      firstPartsMax: 3,
    });

    r.finishNow();

    expect(box.innerHTML).toBe(parts.join(''));
    expect(box.querySelectorAll('p').length).toBe(12);
  });

  it('finishNow 幂等：第二次调用不再 append', () => {
    const box = makeContainer();
    const decorate = vi.fn();
    const onBatch = vi.fn();
    const r = insertProgressively(box, blocks(8), {
      decorate,
      onBatch,
      firstPartsMax: 2,
    });

    r.finishNow();
    const htmlAfterFirst = box.innerHTML;
    const decorateAfterFirst = decorate.mock.calls.length;
    const batchAfterFirst = onBatch.mock.calls.length;

    r.finishNow();
    r.finishNow();

    expect(box.innerHTML).toBe(htmlAfterFirst);
    expect(decorate.mock.calls.length).toBe(decorateAfterFirst);
    expect(onBatch.mock.calls.length).toBe(batchAfterFirst);
  });

  it('cancel 之后 finishNow 不写 DOM', () => {
    const box = makeContainer();
    const r = insertProgressively(box, blocks(9), {
      decorate: () => undefined,
      firstPartsMax: 2,
    });

    r.cancel();
    const htmlAfterCancel = box.innerHTML;
    r.finishNow();

    expect(box.innerHTML).toBe(htmlAfterCancel);
    expect(box.textContent).not.toContain('块8');
  });

  it('自然插完之后 finishNow 不再改 DOM', async () => {
    const box = makeContainer();
    const r = insertProgressively(box, blocks(6), {
      decorate: () => undefined,
      firstPartsMax: 2,
      // 一帧就把剩下的插完（预算给到整个文档）
      bytesPerFrame: 1 << 20,
    });

    await r.done;
    const htmlAfterDone = box.innerHTML;
    expect(box.querySelectorAll('p').length).toBe(6);

    r.finishNow();
    expect(box.innerHTML).toBe(htmlAfterDone);
  });

  it('decorate 每批都拿到还没进文档的 fragment', () => {
    const box = makeContainer();
    const seen: number[] = [];
    const r = insertProgressively(box, blocks(6), {
      firstPartsMax: 2,
      bytesPerFrame: 1 << 20,
      decorate: (frag) => {
        // fragment 还没进文档 → 查询 document 拿不到它
        seen.push(frag.querySelectorAll('p').length);
        expect(frag.parentNode).toBeNull();
      },
    });
    r.finishNow();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(6);
  });
});

describe('chunkScheduler / 逐帧补插', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('不调 finishNow 也会逐帧把剩余块插完，done 会 resolve', async () => {
    const box = makeContainer();
    const r = insertProgressively(box, blocks(20), {
      decorate: () => undefined,
      firstPartsMax: 2,
      // 每帧插 1 个 p 的量（约 20 字节），逼它真的分很多帧
      bytesPerFrame: 32,
    });

    expect(box.querySelectorAll('p').length).toBe(2);
    await vi.waitFor(
      () => {
        expect(box.querySelectorAll('p').length).toBe(20);
      },
      { timeout: 4000, interval: 40 },
    );
    await r.done;
  });

  it('done 在 cancel 之后也会 resolve（组件卸载不能留下悬着的 promise）', async () => {
    const box = makeContainer();
    const r = insertProgressively(box, blocks(20), {
      decorate: () => undefined,
      firstPartsMax: 2,
      bytesPerFrame: 32,
    });
    const cancelSpy = vi.fn();
    void r.done.then(cancelSpy);
    r.cancel();
    await r.done;
    await flushFrames();
    expect(cancelSpy).toHaveBeenCalled();
    expect(box.querySelectorAll('p').length).toBe(2);
  });
});
