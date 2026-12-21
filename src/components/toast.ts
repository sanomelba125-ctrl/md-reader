/**
 * Toast 通知（架构文档 §4.3 components/Toast）。
 *
 * 用最简单的 store + 组件，不引第三方。
 */

import { create } from 'zustand';

export type ToastKind = 'ok' | 'err' | 'info' | 'warn';

export interface ToastAction {
  label: string;
  run: () => void | Promise<void>;
}

export interface ToastItem {
  id: number;
  message: string;
  kind: ToastKind;
  /** 可选的「撤销」动作 */
  action?: ToastAction;
  /** 毫秒；带 action 时默认更久 */
  ttl?: number;
  /**
   * 这条提示消失时调用（**只调用一次**）。
   *
   * 消失有三种原因：超时、用户点了动作按钮、被 `clear` 批量清掉。
   * 调用方常需要「无论用户理不理，都要把占用的资源还回去」——比如
   * `features/relink/relinkOffer` 的 `inFlight` 锁：旧版只在动作里解锁，
   * 用户 20 秒内不点，那条路径就再也不会被询问第二次（审计 P1-4）。
   */
  onExpire?: () => void;
}

interface ToastState {
  items: ToastItem[];
  push: (
    message: string,
    kind?: ToastKind,
    action?: ToastAction,
    ttl?: number,
    onExpire?: () => void,
  ) => number;
  remove: (id: number) => void;
  clear: () => void;
  ok: (message: string, action?: ToastAction) => number;
  err: (message: string, action?: ToastAction) => number;
  info: (message: string, action?: ToastAction) => number;
  warn: (message: string, action?: ToastAction) => number;
}

let seq = 0;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
/** 已经跑过 `onExpire` 的 id（保证每种消失原因都只触发一次） */
const expired = new Set<number>();

/** 超时兜底时长：带动作的提示要留足点击时间 */
function defaultTtl(action?: ToastAction): number {
  return action ? 7000 : 2600;
}

/** 取出并执行一次 `onExpire`；重复调用无效 */
function runExpire(id: number, item: ToastItem | undefined): void {
  if (expired.has(id)) return;
  expired.add(id);
  const fn = item?.onExpire;
  if (!fn) return;
  try {
    fn();
  } catch {
    /* 清理回调自己出问题不该影响界面 */
  }
}

export const useToastStore = create<ToastState>((set, get) => ({
  items: [],

  push: (message, kind = 'info', action, ttl, onExpire) => {
    // 同样的提示已经在屏幕上时，刷新那一条而不是再叠一条。
    //
    // 起因是用户截图：未解锁时连续划词，右下角堆了 6 条一模一样的
    // 「划词高亮需要先解锁」。它的调用方（`Reader.tsx` 的 `onMouseUp`）每次
    // 划词都会跑，而"同样的提示"在界面上重复 N 次对用户毫无信息量。
    //
    // 判据用 `message + kind + action.label`：动作不同（比如一个「撤销」
    // 一个「现在解锁」）仍然要各弹一条，否则用户会点错。
    //
    // 复用时的语义：
    //   - **id 不变** → React key 稳定，那条提示不会闪一下重排；
    //   - **计时器重置** → 用户又触发了一次，给足新的阅读时间；
    //   - **`onExpire` 换成新的**（并清掉 expired 标记）→ 旧闭包可能已经
    //     指向过期的状态，而这一条的生命周期是重新开始的，理应重新算一次。
    const key = `${kind}\u0000${message}\u0000${action?.label ?? ''}`;
    const existing = get().items.find(
      (x) => `${x.kind}\u0000${x.message}\u0000${x.action?.label ?? ''}` === key,
    );
    if (existing) {
      const oldTimer = timers.get(existing.id);
      if (oldTimer) clearTimeout(oldTimer);
      expired.delete(existing.id);
      const item: ToastItem = { ...existing, action, ttl, onExpire };
      set({ items: get().items.map((x) => (x.id === existing.id ? item : x)) });
      const life = ttl ?? defaultTtl(action);
      timers.set(
        existing.id,
        setTimeout(() => {
          get().remove(existing.id);
        }, life),
      );
      return existing.id;
    }

    const id = ++seq;
    const item: ToastItem = { id, message, kind, action, ttl, onExpire };
    set({ items: [...get().items, item] });
    const life = ttl ?? defaultTtl(action);
    const timer = setTimeout(() => {
      get().remove(id);
    }, life);
    timers.set(id, timer);
    return id;
  },

  remove: (id) => {
    const t = timers.get(id);
    if (t) {
      clearTimeout(t);
      timers.delete(id);
    }
    const item = get().items.find((x) => x.id === id);
    set({ items: get().items.filter((x) => x.id !== id) });
    runExpire(id, item);
  },

  clear: () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    for (const item of get().items) runExpire(item.id, item);
    set({ items: [] });
  },

  ok: (m, a) => get().push(m, 'ok', a),
  err: (m, a) => get().push(m, 'err', a),
  info: (m, a) => get().push(m, 'info', a),
  warn: (m, a) => get().push(m, 'warn', a),
}));

/** 组件外调用便利函数 */
export const toast = {
  ok: (m: string, a?: ToastAction) => useToastStore.getState().ok(m, a),
  err: (m: string, a?: ToastAction) => useToastStore.getState().err(m, a),
  info: (m: string, a?: ToastAction) => useToastStore.getState().info(m, a),
  warn: (m: string, a?: ToastAction) => useToastStore.getState().warn(m, a),
  push: (
    m: string,
    kind?: ToastKind,
    action?: ToastAction,
    ttl?: number,
    onExpire?: () => void,
  ) => useToastStore.getState().push(m, kind, action, ttl, onExpire),
};
