/**
 * R15-F3：收藏开关的单测。
 *
 * `toggleStarred` 有两个容易写错的地方，这组用例就盯这两点：
 *
 *  1. **乐观更新**：点下去要立刻变，不能等 IPC 往返 —— 星星是开关类控件，
 *     延迟 200ms 用户会以为没点上，再点第二下变成「开了又关」。
 *  2. **失败回滚**：后端报错时必须变回原值，否则界面上显示已收藏、库里没有。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { backend, type ProgressRecord } from '@/backend';
import { useProgressStore } from '@/stores/progress';

const PATH = 'D:\\mock-root\\r15star\\笔记.md';

function rec(over: Partial<ProgressRecord> = {}): ProgressRecord {
  return {
    path: PATH,
    ratio: 0.25,
    read: false,
    reads: 2,
    lastAt: 1000,
    fingerprint: 'fp-1',
    starred: false,
    ...over,
  };
}

beforeEach(() => {
  useProgressStore.setState({ map: {}, recents: [], loading: false });
});

describe('toggleStarred（R15-F3）', () => {
  it('没收藏过就收藏，并且只动 starred 一个字段', async () => {
    useProgressStore.setState({ map: { [PATH]: rec() } });
    const spy = vi
      .spyOn(backend, 'progressPatch')
      .mockResolvedValue(rec({ starred: true }));

    const next = await useProgressStore.getState().toggleStarred(PATH);

    expect(next).toBe(true);
    expect(useProgressStore.getState().map[PATH]?.starred).toBe(true);
    // 其余字段原样保留 —— 星标不该顺手把阅读进度清零
    const after = useProgressStore.getState().map[PATH]!;
    expect(after.ratio).toBe(0.25);
    expect(after.reads).toBe(2);
    expect(after.fingerprint).toBe('fp-1');
    expect(spy).toHaveBeenCalledWith({ path: PATH, starred: true });
    spy.mockRestore();
  });

  it('已收藏再点一下就取消', async () => {
    useProgressStore.setState({ map: { [PATH]: rec({ starred: true }) } });
    const spy = vi
      .spyOn(backend, 'progressPatch')
      .mockResolvedValue(rec({ starred: false }));

    const next = await useProgressStore.getState().toggleStarred(PATH);

    expect(next).toBe(false);
    expect(useProgressStore.getState().map[PATH]?.starred).toBe(false);
    expect(spy).toHaveBeenCalledWith({ path: PATH, starred: false });
    spy.mockRestore();
  });

  it('先乐观变过去：IPC 还没回来时 map 已经是新值', async () => {
    useProgressStore.setState({ map: { [PATH]: rec() } });
    // 造一个「永远不 resolve」的调用，观察此刻的 map
    const spy = vi.spyOn(backend, 'progressPatch').mockImplementation(
      () => new Promise<ProgressRecord>(() => undefined),
    );

    void useProgressStore.getState().toggleStarred(PATH);

    // 同步读：不等任何 tick，星星必须已经点亮
    expect(useProgressStore.getState().map[PATH]?.starred).toBe(true);
    spy.mockRestore();
  });

  it('后端失败时回滚成原值并把错误抛给调用方', async () => {
    useProgressStore.setState({ map: { [PATH]: rec() } });
    const spy = vi
      .spyOn(backend, 'progressPatch')
      .mockRejectedValue(new Error('磁盘满了'));

    await expect(useProgressStore.getState().toggleStarred(PATH)).rejects.toThrow('磁盘满了');

    // 回滚：界面上不该显示「已收藏」
    expect(useProgressStore.getState().map[PATH]?.starred).toBe(false);
    expect(useProgressStore.getState().map[PATH]?.ratio).toBe(0.25);
    spy.mockRestore();
  });

  it('map 里没有这篇记录时也能收藏（不崩、不写脏数据）', async () => {
    const spy = vi
      .spyOn(backend, 'progressPatch')
      .mockResolvedValue(rec({ starred: true }));

    const next = await useProgressStore.getState().toggleStarred(PATH);

    expect(next).toBe(true);
    expect(useProgressStore.getState().map[PATH]?.starred).toBe(true);
    spy.mockRestore();
  });
});
