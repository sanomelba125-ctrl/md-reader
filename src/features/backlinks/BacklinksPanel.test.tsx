/**
 * MAJOR-3（第二轮审计）：反链面板必须在别的文件变化后自己刷新。
 *
 * 这里测的是**行为**而不是实现：面板挂载后，后端推一条 `fs-changed`，
 * 列表就得跟着变。原来这个 effect 只依赖 `[path, rootId]`，
 * 面板开着时改掉引用它的笔记，回来看到的还是旧列表。
 *
 * 用真实 DOM（jsdom）+ 真实 mock 后端，不 stub 组件内部函数 ——
 * 否则「忘了订阅事件」这种缺陷照样能过。
 */

import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { backend } from '@/backend';
import type { MockBackend } from '@/backend/mock';
import type { BacklinkRef } from '@/backend/types';
import { BacklinksPanel } from '@/features/backlinks/BacklinksPanel';

const DOC = 'D:/qa/被引用.md';
const ROOT = 'qa-root';

function ref(sourceRel: string, line: number): BacklinkRef {
  return {
    sourcePath: `D:/qa/${sourceRel}`,
    sourceRel,
    sourceName: sourceRel,
    title: sourceRel.replace(/\.md$/, ''),
    line,
    text: '引用了它',
    kind: 'md',
  };
}

/**
 * 推一条真实的 `fs-changed`。
 *
 * **用 mock 后端自己的 `__setFile`，不要自己造 emit**：`__setFile` 会走完整的
 * 「写文件 → 组批 → emit」链路（`src/backend/mock.ts:1183-1206`），
 * 正是它才能在测试里证明「组件订阅的是真事件」而不是「有人手动调了 reload」。
 */
function emitFsChanged(): void {
  (backend as unknown as MockBackend).__setFile('引用者.md', '改了一行');
}

describe('BacklinksPanel 的事件驱动刷新', () => {
  it('挂载时先查一次，把结果显示出来', async () => {
    const be = backend as unknown as Record<string, unknown>;
    let calls = 0;
    be.backlinksGet = async () => {
      calls += 1;
      return [ref('引用者.md', 3)];
    };

    render(
      <BacklinksPanel
        path={DOC}
        rootId={ROOT}
        onJump={() => undefined}
        onClose={() => undefined}
      />,
    );

    await waitFor(() => expect(screen.getByText('引用者.md')).toBeTruthy());
    expect(calls).toBe(1);
    expect(screen.getByText(/1 条/)).toBeTruthy();
  });

  it('收到 fs-changed 后会重新查询，并把新结果画出来', async () => {
    const be = backend as unknown as Record<string, unknown>;
    let round = 0;
    be.backlinksGet = async () => {
      round += 1;
      return round === 1 ? [ref('引用者.md', 3)] : [ref('引用者.md', 3), ref('新引用者.md', 9)];
    };

    render(
      <BacklinksPanel
        path={DOC}
        rootId={ROOT}
        onJump={() => undefined}
        onClose={() => undefined}
      />,
    );

    await waitFor(() => expect(screen.getByText(/1 条/)).toBeTruthy());

    await act(async () => {
      emitFsChanged();
      // 组件里攒了 250ms 的防抖
      await new Promise((r) => setTimeout(r, 400));
    });

    await waitFor(() => expect(screen.getByText(/2 条/)).toBeTruthy());
    expect(screen.getByText('新引用者.md')).toBeTruthy();
    expect(round).toBe(2);
  });

  it('卸载后不再因为事件而查询（不泄漏监听）', async () => {
    const be = backend as unknown as Record<string, unknown>;
    let calls = 0;
    be.backlinksGet = async () => {
      calls += 1;
      return [ref('引用者.md', 3)];
    };

    const view = render(
      <BacklinksPanel
        path={DOC}
        rootId={ROOT}
        onJump={() => undefined}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(calls).toBe(1));

    view.unmount();
    const before = calls;
    await act(async () => {
      emitFsChanged();
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(calls).toBe(before);
  });
});
