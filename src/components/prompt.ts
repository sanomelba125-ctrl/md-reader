/**
 * 应用内单行输入弹窗（第十五轮 F1 新建 / 重命名用）。
 *
 * 为什么不用 `window.prompt`
 * -------------------------
 * 和 `confirm.ts` 里 `window.confirm` 的三条理由完全一样，而且更严重：
 *
 * 1. Tauri 的 WebView2 里 `window.prompt` **直接返回 null**（wry 没实现
 *    JS 对话框），用户根本敲不了字 —— 这是硬缺陷，不是体验问题；
 * 2. 它阻塞整个事件循环，期间 watcher 事件与渲染任务全部卡住；
 * 3. 无法做实时校验（文件名里的 `/ \ : * ? " < > |` 与保留设备名），
 *    只能等用户点确定之后再报错，白输一遍；
 * 4. 自动化测试（CDP / Playwright）里原生对话框会直接把页面挂住。
 *
 * 用法（组件外，和 `confirm()` 同一套风格）
 * ----------------------------------------
 *   const name = await promptText({
 *     title: '新建笔记',
 *     placeholder: '如：学习笔记',
 *     initialValue: '新笔记',
 *     selectStemOnly: true,          // 重命名时只选中 `.md` 之前的文本
 *     validate: (v) => (v.includes('/') ? '文件名不能包含 /' : null),
 *   });
 *   if (name === null) return;       // 取消
 *
 * 渲染由 `<PromptHost />` 负责，挂在 App 根部（紧挨 `<ConfirmHost />`）。
 */

import { create } from 'zustand';

export interface PromptOptions {
  title: string;
  /** 输入框下方的一行说明 */
  hint?: string;
  /** 输入框占位符 */
  placeholder?: string;
  /** 初始值；打开时自动全选 */
  initialValue?: string;
  /**
   * 只自动选中扩展名之前的文本（重命名 `笔记.md` → 光标选中 `笔记`）。
   *
   * 重命名时用户十次有九次只想改主干，把 `.md` 一起选中会让人不小心
   * 把扩展名删掉，然后后端又默默补回去 —— 看起来像「后缀没改成功」。
   */
  selectStemOnly?: boolean;
  /** 确认按钮文案，默认「确定」 */
  confirmLabel?: string;
  /**
   * 实时校验：返回字符串表示错误（同时禁用确认按钮），返回 null 表示通过。
   *
   * 注意这是**前端即时提示**，不是安全边界 —— 真正的合法性由 Rust 侧
   * `fs_ops::validate_single_file_name` 兜底。这里做只是为了让用户
   * 在敲第二个字符时就看见问题。
   */
  validate?: (value: string) => string | null;
}

interface Pending extends PromptOptions {
  id: number;
  resolve: (value: string | null) => void;
}

interface PromptState {
  pending: Pending | null;
  ask: (opts: PromptOptions) => Promise<string | null>;
  /** 由 PromptHost 调用：`value === null` 表示取消 */
  answer: (value: string | null) => void;
}

let seq = 0;

export const usePromptStore = create<PromptState>((set, get) => ({
  pending: null,

  ask(opts) {
    return new Promise<string | null>((resolve) => {
      // 上一个没答复就被顶掉：按「取消」结算，绝不让 Promise 悬着
      const prev = get().pending;
      if (prev) prev.resolve(null);
      set({ pending: { ...opts, id: ++seq, resolve } });
    });
  },

  answer(value) {
    const p = get().pending;
    if (!p) return;
    set({ pending: null });
    p.resolve(value);
  },
}));

/**
 * 组件外调用：返回用户输入的字符串，取消时返回 `null`。
 *
 * 用 `null` 而不是空串区分「取消」与「输入了空串」—— 调用方据此决定
 * 是中止还是报「名字不能为空」，这两种情况的行为完全不同。
 */
export function promptText(opts: PromptOptions): Promise<string | null> {
  return usePromptStore.getState().ask(opts);
}
