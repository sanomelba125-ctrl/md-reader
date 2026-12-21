/**
 * `pushOverlay` 的 React 包装（第三轮深化审计 P1-5）。
 *
 * 单独一个文件而不是塞进 `overlayStack.ts`：栈本身是纯逻辑（模块级数组 +
 * 一个 `window` 监听器），不该 import React —— 那样单测里就得连带渲染环境。
 * 这里只管「挂载入栈 / 卸载出栈」这一件事。
 */

import { useEffect, useRef } from 'react';

import { pushOverlay } from '@/components/overlayStack';

export interface UseOverlayOptions {
  /** 是否入栈（浮层自己可能一直挂载着、只是不可见）。默认 true。 */
  active?: boolean;
  /** 调试用标识。 */
  id?: string;
  /** `Esc` 按下时做什么。 */
  onEscape: () => void;
  /** 焦点陷阱范围；省略则不圈定（非模态浮条）。 */
  container?: () => HTMLElement | null;
}

/**
 * 把当前组件登记为一层覆盖层。
 *
 * `onEscape` 走 ref，**不进依赖数组** —— 调用方几乎都是内联箭头函数，
 * 每渲染一次都是新身份，进依赖会导致每次渲染都出栈再入栈：栈顺序被
 * 打乱（会跳到其它浮层上面去），焦点也会被反复挪动。真正变了的只有
 * `active` / `id` / `container`。
 */
export function useOverlay(opts: UseOverlayOptions): void {
  const escapeRef = useRef(opts.onEscape);
  escapeRef.current = opts.onEscape;

  const containerRef = useRef(opts.container);
  containerRef.current = opts.container;

  const active = opts.active ?? true;
  const { id } = opts;

  useEffect(() => {
    if (!active) return;
    return pushOverlay({
      id,
      onEscape: () => escapeRef.current(),
      container: containerRef.current ? () => containerRef.current?.() ?? null : undefined,
    });
  }, [active, id]);
}
