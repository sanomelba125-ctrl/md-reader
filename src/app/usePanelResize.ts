/**
 * 面板宽度拖拽（P1-7）。
 *
 * 以前的侧栏宽度是 global.css 里写死的 296px、右栏 280px，用户想宽一点窄一点
 * 都只能将就。这里做两件事：
 *   1. 拖拽时**实时**改宽度 —— 但只写 CSS 变量，不 setState。每帧 setState
 *      会让整棵 App 树重渲染（App.tsx 有一千七百多行，还挂着阅读区），
 *      拖动一个像素卡一次，手感立刻废掉。
 *   2. 松手时才提交到 store（顺带被持久化 effect 写进库）。
 *
 * 为什么用 pointerdown + window 监听，而不是把 onMouseMove 挂在手柄上：
 * 鼠标拖快了会跑出手柄（它只有 6px 宽），甚至跑出窗口。指针事件加
 * setPointerCapture 可以，但指针捕获在 WebView2 里对已经卸载的节点行为
 * 不一致；window 监听简单可靠。
 */

import { useCallback, useRef } from 'react';

import { clampPanel } from '@/stores/ui';

export type PanelSide = 'sidebar' | 'right';

export interface PanelResizeOptions {
  /** 拖拽过程中每帧回调（写 CSS 变量用，不要在这里 setState） */
  onLive: (width: number) => void;
  /** 松手时回调（提交到 store） */
  onCommit: (width: number) => void;
  /** 当前宽度，作为拖拽起点 */
  width: number;
  /** 往哪边拖变宽。侧栏在左 → 鼠标右移变宽；右栏在右 → 左移变宽 */
  grow: 'right' | 'left';
}

export interface PanelResizeHandle {
  /** 绑到手柄元素的 onPointerDown 上 */
  onPointerDown: (e: React.PointerEvent) => void;
}

export function usePanelResize(side: PanelSide, opts: PanelResizeOptions): PanelResizeHandle {
  // 用 ref 存回调，避免每次渲染都重建 pointerdown 处理器
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // 只认左键。右键/中键拖拽会连带弹出菜单或自动滚动
      if (e.button !== 0) return;
      e.preventDefault();

      const startX = e.clientX;
      const startW = optsRef.current.width;
      const grow = optsRef.current.grow;
      let last = startW;

      const onMove = (ev: PointerEvent) => {
        const delta = grow === 'right' ? ev.clientX - startX : startX - ev.clientX;
        const w = clampPanel(side, startW + delta);
        if (w === last) return;
        last = w;
        optsRef.current.onLive(w);
      };

      const finish = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
        document.body.classList.remove('resizing-panel');
        optsRef.current.onCommit(last);
      };

      document.body.classList.add('resizing-panel');
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    [side],
  );

  return { onPointerDown };
}

/**
 * 把宽度写在 `<html>` 上（拖拽过程中用）。
 *
 * 抽出来是因为「拖拽时」和「初始化」两条路径都得写同一个变量，
 * 分开写容易在一边拼错变量名 —— 拼错了不会报错，只会表现为「拖了但没变宽」。
 */
export function setPanelWidthVar(side: PanelSide, width: number): void {
  if (typeof document === 'undefined') return;
  const name = side === 'sidebar' ? '--side-w' : '--right-w';
  document.documentElement.style.setProperty(name, `${width}px`);
}
