/**
 * 拖放打开文件（F32）。
 *
 * Windows 上 WebView2 的 HTML5 drop 会被 Tauri 接管，
 * 真正的路径只能从原生的拖放事件拿到。
 * 架构文档 §4.3 硬性规定：`@tauri-apps/api` 只能由 `src/backend/` 引入，
 * 所以这里一律通过 `backend.onDragDrop()` 的通道转发，不直接碰 Tauri API。
 *
 * P0-3 修复：原来的实现监听裸事件 `tauri://drag-drop` 并靠载荷里的
 * `p.type` 判断 enter/over/leave/drop。但 Tauri v2 把四个阶段拆成了
 * 独立事件，裸载荷只有 `{paths, position}`，**没有 type 字段**，
 * 所以四个分支一个都进不去 —— 拖放完全没有反应。现在改由 Backend
 * 用 `getCurrentWebview().onDragDropEvent` 补齐 type 后统一转发。
 *
 * 第二轮审计（Blocker-3 ③ + 追加优化 1）：原来这里有两处错：
 *   1. 只取 `e.paths[0]` —— 拖五个文件进来只开一个，用户会以为拖丢了；
 *   2. 非 Markdown 一律当目录丢给 `addRootByPath`，于是拖一个 `.exe`
 *      得到的是「找不到这个路径（这不是一个文件夹）」，而不是「不支持」。
 * 现在统一走 `openExternalPaths`：Markdown 逐个开标签、目录逐个加根、
 * 其它扩展名明确拒收。
 */

import { useCallback, useEffect, useState } from 'react';

import { openExternalPaths, type AddFolderOutcome } from '@/app/openExternal';
import { backend } from '@/backend';

export interface DragDropResult {
  /** 是否正有文件悬停在窗口上（用于显示提示层） */
  dragging: boolean;
}

export interface DragDropOptions {
  /**
   * 加一个目录进工作区（含大目录三选一确认）。
   * 由 `App.tsx` 传入，与「打开文件夹」按钮共用同一套逻辑。
   */
  onAddFolder: (path: string) => Promise<AddFolderOutcome>;
}

/**
 * 挂载全局拖放处理。
 *
 * `onAddFolder` 必填 —— 以前可以省略，省略时走 `addRootByPath(p, true)`
 * （即 confirm=true，跳过阈值检查），于是误拖一个几万文件的目录会把应用卡死。
 */
export function useDragDrop(opts: DragDropOptions): DragDropResult {
  const [dragging, setDragging] = useState(false);
  const { onAddFolder } = opts;

  const handlePaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      await openExternalPaths(paths, { addFolder: onAddFolder, announceOpened: true });
    },
    [onAddFolder],
  );

  // ---- Tauri 原生拖放事件（唯一能拿到真实路径的通道）----
  useEffect(() => {
    const off = backend.onDragDrop((e) => {
      if (e.type === 'enter' || e.type === 'over') {
        setDragging(true);
        return;
      }
      if (e.type === 'leave') {
        setDragging(false);
        return;
      }
      // drop：全部交给 openExternalPaths，它负责逐个打开/加根/拒收。
      setDragging(false);
      void handlePaths(e.paths);
    });
    return off;
  }, [handlePaths]);

  // ---- HTML5 兜底：只负责显示提示层，不处理文件 ----
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
    };
    const onLeave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  return { dragging };
}
