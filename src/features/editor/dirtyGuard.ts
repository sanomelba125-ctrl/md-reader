/**
 * 未保存修改保护（P0-5）。
 *
 * 问题：编辑器的内容只活在 `EditPane` 的局部 state 里（`text`），
 * 而「离开当前文档」的路径有七八条（点侧栏、点标签、快速打开、搜索结果、
 * 反链跳转、最近打开、wiki 链接、关标签、关窗口……）。任何一条漏了拦截，
 * 用户敲了半天的内容就没了。
 *
 * 做法：
 *   1. `EditPane` 挂载时把自己的 `isDirty` / `save` / `discard` 注册进来；
 *   2. 所有离开路径统一调 `confirmLeave()`，它负责弹三选一对话框；
 *   3. 返回 true 才允许继续，false 一律取消离开。
 *
 * 为什么不用 `beforeunload` 兜全部：WebView2 里 `beforeunload` 只能触发
 * 浏览器原生的「离开此页面？」对话框，既不能保存也不能丢弃，而且提示文案
 * 是英文的、无法定制。它只作为最后一道兜底（比如 devtools 里手改 location）。
 */

import { askChoice } from '@/components/confirm';

export interface DirtyApi {
  /** 当前是否有未保存修改 */
  isDirty: () => boolean;
  /** 保存；返回 true 表示可以继续离开 */
  save: () => Promise<boolean>;
  /** 丢弃修改：把编辑器内容恢复成磁盘版本 */
  discard: () => void;
}

let current: DirtyApi | null = null;

/** 由 EditPane 调用。传 null 注销。 */
export function registerDirty(api: DirtyApi | null): void {
  current = api;
}

/** 有没有未保存修改（关窗口等场景需要同步判断） */
export function hasUnsaved(): boolean {
  try {
    return current?.isDirty() ?? false;
  } catch {
    // 注册对象在卸载瞬间可能已经失效，宁可当「没脏」也不要让关窗口卡死
    return false;
  }
}

export interface LeaveOptions {
  /** 描述用户要去哪，例如「打开另一篇文档」「关闭标签」。会被拼进提示文案 */
  reason?: string;
}

/**
 * 有未保存修改时询问用户，返回 true 表示可以继续离开。
 */
export async function confirmLeave(opts: LeaveOptions = {}): Promise<boolean> {
  const api = current;
  if (!api || !hasUnsaved()) return true;

  const where = opts.reason ? `要${opts.reason}` : '要离开当前文档';
  const v = await askChoice({
    title: '还有没保存的修改',
    body: `${where}，但这篇文档的修改还没保存。`,
    danger: true,
    choices: [
      { value: 'save', label: '保存并继续', variant: 'primary' },
      { value: 'discard', label: '丢弃修改', variant: 'danger' },
      { value: 'cancel', label: '取消', variant: 'plain' },
    ],
    // Esc = 取消（不动数据）；Enter 默认「保存并继续」（最安全的正向动作）
    cancelValue: 'cancel',
    focusValue: 'save',
  });

  if (v === 'cancel' || v === '') return false;

  if (v === 'discard') {
    api.discard();
    return true;
  }

  // 保存失败（冲突、编码问题）时一律不继续：
  // 编辑器里已经弹了自己的冲突/编码对话框，让用户先处理完
  try {
    return await api.save();
  } catch {
    return false;
  }
}
