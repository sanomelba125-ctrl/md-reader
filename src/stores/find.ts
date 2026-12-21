/**
 * 正文查找条的状态（P1-6 · 阅读区 Ctrl+F）。
 *
 * 单独一个 store 而不是塞进组件里的原因：快捷键（App.tsx 的全局
 * keydown）、命令面板、「更多」菜单三处都要能打开它，而查找条本身
 * 挂在 ReaderPane 里。用一个 store 当汇合点，比往下传 ref 干净。
 *
 * 也刻意不复用 `stores/search.ts`：那个是全库搜索（走 SQLite FTS），
 * 有自己的查询词、范围、结果列表，跟「在眼前这篇文档里找一段字」
 * 是两件不同的事，共用状态会互相覆盖。
 */

import { create } from 'zustand';

export interface FindState {
  /** 查找条是否可见 */
  open: boolean;
  /** 查询词。关掉再打开时保留，跟浏览器一致 */
  query: string;
  /** 按正则解释查询词 */
  regex: boolean;
  /** 全词匹配 */
  wholeWord: boolean;
  /** R11-P5：区分大小写 */
  caseSensitive: boolean;

  /** 打开并把焦点交给输入框 */
  openFind: () => void;
  closeFind: () => void;
  setQuery: (q: string) => void;
  setRegex: (v: boolean) => void;
  setWholeWord: (v: boolean) => void;
  setCaseSensitive: (v: boolean) => void;
}

export const useFindStore = create<FindState>((set) => ({
  open: false,
  query: '',
  regex: false,
  wholeWord: false,
  caseSensitive: false,

  openFind: () => set({ open: true }),
  closeFind: () => set({ open: false }),
  setQuery: (query) => set({ query }),
  setRegex: (regex) => set({ regex }),
  setWholeWord: (wholeWord) => set({ wholeWord }),
  setCaseSensitive: (caseSensitive) => set({ caseSensitive }),
}));