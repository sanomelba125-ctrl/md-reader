/**
 * Toast 去重（用户报告：同样的提示叠了 6 条）。
 *
 * 场景是「未解锁时连续划词」，`Reader.tsx` 的 `onMouseUp` 每次都调
 * `toast.warn('划词高亮需要先解锁（防误触）', { label: '现在解锁', ... })`。
 * 修法是「同 message + kind + action.label 复用同一条」。
 *
 * 这里同时钉住三条**不能被去重搞坏**的语义：
 *   1. 复用时不新增条目（数量恒为 1），且 id 稳定；
 *   2. 复用会重置计时器（用户又触发了一次，要重新给足阅读时间）；
 *   3. `onExpire` 只对**最终**那一次生效，且不重复跑 —— 这是 P1-4 加进来
 *      的资源释放契约（`relinkOffer` 的 `inFlight` 锁靠它）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast, useToastStore } from './toast';

describe('toast 去重（同一条提示不叠罗汉）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.getState().clear();
  });

  afterEach(() => {
    useToastStore.getState().clear();
    vi.useRealTimers();
  });

  it('同样的 message + kind + action 只留一条', () => {
    const a = toast.warn('划词高亮需要先解锁（防误触）', { label: '现在解锁', run: () => undefined });
    const b = toast.warn('划词高亮需要先解锁（防误触）', { label: '现在解锁', run: () => undefined });
    const c = toast.warn('划词高亮需要先解锁（防误触）', { label: '现在解锁', run: () => undefined });

    expect(useToastStore.getState().items).toHaveLength(1);
    // id 稳定 → React key 不变 → 那条提示不会闪一下重排
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('连弹多次仍然是 1 条（用户截图里是 6 条）', () => {
    for (let i = 0; i < 6; i++) {
      toast.warn('划词高亮需要先解锁（防误触）', { label: '现在解锁', run: () => undefined });
    }
    expect(useToastStore.getState().items).toHaveLength(1);
    expect(useToastStore.getState().items[0]?.message).toBe('划词高亮需要先解锁（防误触）');
  });

  it('message 不同照常各弹一条', () => {
    toast.warn('第一条');
    toast.warn('第二条');
    toast.info('第二条');
    // message 相同的 warn 与 info 是两条：级别不同，用户要能分辨
    expect(useToastStore.getState().items).toHaveLength(3);
  });

  it('message 相同但动作标签不同要各弹一条（点错会误事）', () => {
    toast.warn('这条消息', { label: '撤销', run: () => undefined });
    toast.warn('这条消息', { label: '重试', run: () => undefined });
    expect(useToastStore.getState().items).toHaveLength(2);
  });

  it('复用会重置计时器：后一次触发之后再等满 TTL 才消失', () => {
    toast.warn('同样的提示');
    // 默认无动作 2600ms；推到 2000ms 时它还该在
    vi.advanceTimersByTime(2000);
    expect(useToastStore.getState().items).toHaveLength(1);

    // 再触发一次 → 计时器重置
    toast.warn('同样的提示');
    vi.advanceTimersByTime(2000);
    // 若没重置，现在已是 4000ms > 2600ms，会被清掉
    expect(useToastStore.getState().items).toHaveLength(1);

    vi.advanceTimersByTime(700);
    expect(useToastStore.getState().items).toHaveLength(0);
  });

  it('复用不重复跑旧的 onExpire，只跑最后那次的', () => {
    const first = vi.fn();
    const second = vi.fn();
    // 注意：`toast.warn(m, action)` 只吃两个参数，要带 ttl/onExpire 必须用
    // `toast.push(m, kind, action, ttl, onExpire)` —— 便利函数的第二参是
    // 「动作按钮」而不是 ttl（这个坑在 P1-4 已经踩过一次）。
    toast.push('同样的提示', 'warn', undefined, 5000, first);
    toast.push('同样的提示', 'warn', undefined, 5000, second);
    expect(useToastStore.getState().items).toHaveLength(1);

    // 复用之后旧闭包作废：一次都不该跑
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5000);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('用户手动点掉时 onExpire 也跑（且只跑一次）', () => {
    const fn = vi.fn();
    const id = toast.push('同样的提示', 'warn', undefined, 5000, fn);
    useToastStore.getState().remove(id);
    useToastStore.getState().remove(id);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('clear 会把每一条的 onExpire 都跑一遍', () => {
    const a = vi.fn();
    const b = vi.fn();
    toast.push('甲', 'warn', undefined, 5000, a);
    toast.push('乙', 'warn', undefined, 5000, b);
    useToastStore.getState().clear();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().items).toHaveLength(0);
  });

  it('去重后仍能从列表里正常消失并允许再次弹出', () => {
    const a = toast.warn('同样的提示');
    useToastStore.getState().remove(a);
    expect(useToastStore.getState().items).toHaveLength(0);

    // 清掉之后再触发是新的一条（id 必须变，否则 `expired` 会挡住 onExpire）
    const b = toast.warn('同样的提示');
    expect(b).not.toBe(a);
    expect(useToastStore.getState().items).toHaveLength(1);
  });
});
