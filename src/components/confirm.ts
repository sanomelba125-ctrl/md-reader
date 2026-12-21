/**
 * 应用内确认框（P0-1 / P0-5 共用）。
 *
 * 为什么不用 `window.confirm`：
 *   1. Tauri 的 WebView 里 `window.confirm` 会阻塞整个事件循环，
 *      期间 watcher 事件、渲染任务全部卡住；
 *   2. 它无法显示「红字危险警告」这种需要样式的确认；
 *   3. 它只有两个按钮，而「有未保存修改」必须给三个选择
 *      （保存并继续 / 丢弃修改 / 取消），二选一无论怎么设计都会丢数据；
 *   4. 自动化测试（CDP）里 `window.confirm` 会直接挂住页面。
 *
 * 用法：
 *   `const ok = await confirm({ title, body, danger: true })`
 *   `const v = await askChoice({ title, choices: [...] })`
 * 渲染由 `<ConfirmHost />` 负责，挂在 App 根部。
 */

import { create } from 'zustand';
import type { ReactNode } from 'react';

export type ChoiceVariant = 'primary' | 'danger' | 'plain';

export interface ConfirmChoice {
  value: string;
  label: string;
  variant?: ChoiceVariant;
}

export interface ConfirmOptions {
  title: string;
  /** 正文；可以是字符串也可以是富文本节点 */
  body?: ReactNode;
  okLabel?: string;
  cancelLabel?: string;
  /** 危险操作：正文加警示底色、确认按钮标红 */
  danger?: boolean;
  /** 默认聚焦确认按钮（默认取消，避免误按回车就执行危险操作） */
  focusOk?: boolean;
}

export interface ChoiceOptions {
  title: string;
  body?: ReactNode;
  /** 按钮按数组顺序从左到右渲染 */
  choices: ConfirmChoice[];
  /**
   * 按 Esc 时结算的值。
   * 默认取最后一个选项——按约定「取消」永远排在最后，
   * 这样 Esc 语义和「关掉这个对话框」一致。
   */
  cancelValue?: string;
  /**
   * Enter 触发哪个。默认取 `variant === 'primary'` 的按钮，
   * 没有 primary 就取最后一个（即「取消」）。
   */
  focusValue?: string;
  /** 有没有选项是危险的（只影响标题配色，逐个按钮的颜色由 variant 决定） */
  danger?: boolean;
}

interface Pending {
  id: number;
  title: string;
  body?: ReactNode;
  danger: boolean;
  choices: ConfirmChoice[];
  /** Enter 触发哪个 */
  focusValue: string;
  /** Esc 触发哪个 */
  cancelValue: string;
  resolve: (value: string) => void;
}

interface ConfirmState {
  pending: Pending | null;
  askChoice: (opts: ChoiceOptions) => Promise<string>;
  ask: (opts: ConfirmOptions) => Promise<boolean>;
  /** 由 ConfirmHost 调用：用 value 结算当前对话框 */
  answer: (value: string) => void;
}

let seq = 0;

export const useConfirmStore = create<ConfirmState>((set, get) => ({
  pending: null,

  askChoice(opts) {
    return new Promise<string>((resolve) => {
      // 上一个没答复就被顶掉：按它的「取消」结算，绝不让 Promise 悬着
      const prev = get().pending;
      if (prev) prev.resolve(prev.cancelValue);

      const choices = opts.choices;
      const last = choices[choices.length - 1];
      if (!last) {
        // 没给按钮就没有对话框可言，直接按取消处理
        resolve('');
        return;
      }
      // 默认聚焦：调用方显式指定优先，其次 primary，最后回落到最后一个（取消）
      const primary = choices.find((c) => c.variant === 'primary');
      const focusValue = opts.focusValue ?? (primary ?? last).value;

      set({
        pending: {
          id: ++seq,
          title: opts.title,
          body: opts.body,
          danger: opts.danger ?? false,
          choices,
          focusValue,
          cancelValue: opts.cancelValue ?? last.value,
          resolve,
        },
      });
    });
  },

  ask(opts) {
    const choices: ConfirmChoice[] = [
      { value: 'cancel', label: opts.cancelLabel ?? '取消', variant: 'plain' },
      {
        value: 'ok',
        label: opts.okLabel ?? '确定',
        variant: opts.danger ? 'danger' : 'primary',
      },
    ];
    return get()
      .askChoice({
        title: opts.title,
        body: opts.body,
        choices,
        danger: opts.danger,
        // 危险操作默认焦点落在「取消」上，避免误按回车就执行
        focusValue: opts.focusOk ? 'ok' : 'cancel',
        cancelValue: 'cancel',
      })
      .then((v) => v === 'ok');
  },

  answer(value) {
    const p = get().pending;
    if (!p) return;
    set({ pending: null });
    p.resolve(value);
  },
}));

/** 组件外调用：返回 Promise<boolean>（true = 点了确认） */
export function confirm(opts: ConfirmOptions): Promise<boolean> {
  return useConfirmStore.getState().ask(opts);
}

/** 组件外调用：多选一，返回被点按钮的 value */
export function askChoice(opts: ChoiceOptions): Promise<string> {
  return useConfirmStore.getState().askChoice(opts);
}
