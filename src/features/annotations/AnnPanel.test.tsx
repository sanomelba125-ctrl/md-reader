/**
 * 第八轮补修（P1）：全库批注视图不能被 App 的无关重渲染带着反复查库。
 *
 * 缺陷现场：`onLoadAll` 是 App 里传下来的内联箭头函数，每次重渲染都是新引用；
 * 它进了 `loadAll` 的依赖数组，于是「App 随便重渲染一次」→ `loadAll` 换引用 →
 * 触发刷新的 effect 依赖全变 → 重发一次全库 IPC，并伴随 `globalLoading` 翻转，
 * 把已渲染的列表整段卸载重挂（白屏闪烁 + 丢滚动位置）。
 *
 * 这里测的是三条**行为**约束，不碰组件内部实现细节：
 *   1. 换 prop 引用（内容不变）连续 rerender 三次 → 只查一次库。
 *   2. 某条批注的 color / note 真的变了 → 必须重查第二次。
 *   3. 后台刷新进行中，已渲染的 `.ann-item` **不能被卸载**（DOM 节点身份不变）。
 */

import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { Annotation } from '@/backend';
import { AnnPanel, type AnnPanelProps } from '@/features/annotations/AnnPanel';

const DOC_A = 'D:/qa/甲.md';
const DOC_B = 'D:/qa/乙.md';

function ann(
  id: string,
  path: string,
  exact: string,
  note = '',
  color: Annotation['color'] = 'yellow',
): Annotation {
  return {
    id,
    path,
    exact,
    prefix: '',
    suffix: '',
    start: 0,
    lineHint: 1,
    note,
    color,
    createdAt: '2026-11-27T00:00:00Z',
    updatedAt: '2026-11-27T00:00:00Z',
  };
}

const ROW_A = ann('a1', DOC_A, '甲的第一段', '第一条备注', 'yellow');
const ROW_B = ann('b1', DOC_B, '乙的第一段', '', 'green');

/** 只关心 onLoadAll / list 两个 prop，其余给不会炸的哑巴实现 */
function props(over: Partial<AnnPanelProps> = {}): AnnPanelProps {
  return {
    list: [],
    orphanIds: new Set<string>(),
    onJump: () => undefined,
    onEdit: () => undefined,
    onDelete: () => undefined,
    onExport: () => undefined,
    onCopy: () => undefined,
    onClearAll: () => undefined,
    onClose: () => undefined,
    onLoadAll: async () => [ROW_A, ROW_B],
    onJumpGlobal: () => undefined,
    ...over,
  };
}

describe('AnnPanel 全库视图的拉取时机', () => {
  it('切到全库只查一次；无关重渲染不重查；批注内容变了才重查；刷新时不卸载列表', async () => {
    let calls = 0;
    // 第二次查询挂在这里，用来观察「后台刷新期间列表是否还在」
    let releaseSecond: () => void = () => undefined;
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r;
    });

    const firstRows = [ROW_A, ROW_B];
    const onLoadAll = async (): Promise<Annotation[]> => {
      calls += 1;
      if (calls === 1) return firstRows;
      await secondGate;
      // 第二轮返回「备注被改写」之后的最新内容
      return [{ ...ROW_A, note: '改过的备注' }, ROW_B];
    };

    const view = render(<AnnPanel {...props({ onLoadAll, list: firstRows })} />);

    // ---- 切到「全库」：effect 拉一次，且**只拉一次**（点按钮与 effect 不能各发一次）
    await act(async () => {
      screen.getByRole('button', { name: '全库' }).click();
    });
    await waitFor(() => expect(screen.getAllByText('「甲的第一段」').length).toBe(1));
    expect(calls).toBe(1);
    expect(screen.getAllByText('第一条备注').length).toBe(1);

    const firstItem = view.container.querySelector('.ann-item');
    expect(firstItem).not.toBeNull();

    // ---- 换 prop 引用（onLoadAll 新内联函数 + list 新数组但内容一致）连续 3 次
    for (let i = 0; i < 3; i += 1) {
      view.rerender(
        <AnnPanel
          {...props({
            // 每次都是新的函数引用，模拟 App 每渲染一次就传一个新箭头函数
            onLoadAll: (): Promise<Annotation[]> => onLoadAll(),
            // 新的数组引用、内容一模一样：这是 store 每次 load() 的常态
            list: [{ ...ROW_A }, { ...ROW_B }],
          })}
        />,
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    expect(calls).toBe(1);
    // 列表节点身份不变 = 一次都没被卸载重挂
    expect(view.container.querySelector('.ann-item')).toBe(firstItem);

    // ---- 真改了内容（note）：必须重查第二次
    view.rerender(
      <AnnPanel
        {...props({
          onLoadAll: (): Promise<Annotation[]> => onLoadAll(),
          list: [{ ...ROW_A, note: '改过的备注' }, { ...ROW_B }],
        })}
      />,
    );
    await waitFor(() => expect(calls).toBe(2));

    // 第二次查询还没返回：列表必须仍然可见、节点身份不变（不闪白屏）
    expect(screen.getAllByText('「甲的第一段」').length).toBe(1);
    expect(view.container.querySelector('.ann-item')).toBe(firstItem);
    // 也没有退化成骨架文案
    expect(screen.queryByText('正在读取全库批注…')).toBeNull();

    // ---- 放行第二次查询：内容换成新的，节点还在（同一批 key 复用）
    await act(async () => {
      releaseSecond();
      await secondGate;
    });
    await waitFor(() => expect(screen.getAllByText('改过的备注').length).toBe(1));
    expect(view.container.querySelector('.ann-item')).toBe(firstItem);
  });

  it('首次进入全库、数据还没回来时显示骨架文案', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const onLoadAll = async (): Promise<Annotation[]> => {
      await gate;
      return [ROW_A];
    };

    render(<AnnPanel {...props({ onLoadAll })} />);
    await act(async () => {
      screen.getByRole('button', { name: '全库' }).click();
    });

    // 首拉未落地 → 骨架（而不是「全库还没有任何批注」这种会误导人的空态）
    await waitFor(() => expect(screen.getByText('正在读取全库批注…')).toBeTruthy());
    expect(screen.queryByText('全库还没有任何批注。')).toBeNull();

    await act(async () => {
      release();
      await gate;
    });
    await waitFor(() => expect(screen.getAllByText('「甲的第一段」').length).toBe(1));
    expect(screen.queryByText('正在读取全库批注…')).toBeNull();
  });
});
