/**
 * 把 document.title 与当前文件同步。
 *
 * 为什么单独一个文件：`src/components/Toasts.tsx` 只该导出组件，
 * 混进一个 hook 会触发 react-refresh/only-export-components
 * （Fast Refresh 无法判断该文件是否可热替换）。这个 hook 又确实
 * 该有——窗口标题栏要显示当前文件名，任务栏/Alt+Tab 才认得出来。
 */

import { useEffect } from 'react';

export const APP_TITLE = 'MD 阅读器';

export function useDocumentTitle(title: string | null): void {
  useEffect(() => {
    document.title = title ? `${title} · ${APP_TITLE}` : APP_TITLE;
  }, [title]);
}
