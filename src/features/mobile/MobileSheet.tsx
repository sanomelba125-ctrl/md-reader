/**
 * 移动端浮层的公共外壳（v3.2 Android）。
 *
 * 五个 Sheet（目录抽屉 / 大纲 / 搜索 / 记录 / 外观）长得几乎一样：
 * 遮罩 + 底部或侧边滑出的面板 + 顶部拖动条 + 标题行。这份相同结构写五遍
 * 迟早会走样（遮罩透明度、圆角、安全区各差一点），所以收成一个组件。
 *
 * 两个行为上的硬要求：
 *  1. **必须进覆盖层栈**（`useOverlay`）：手机上没有 Esc，但返回键会调
 *     `window.__mdHandleBack`，而它查的正是 `overlayDepth()` —— 不进栈的话
 *     按返回键会直接退出应用，而不是关掉当前这个 Sheet。
 *  2. **点遮罩关闭、点面板内部不关闭**：用 `e.target === e.currentTarget`
 *     判断，不能用 `stopPropagation`（后者在拖动选择文字时会误触）。
 */

import { useEffect, useRef } from 'react';

import { Icon } from '@/components/Icon';
import { useOverlay } from '@/components/useOverlay';

export interface MobileSheetProps {
  /** 无障碍名称，同时是标题行文字 */
  title: string;
  /** `drawer` 从左侧滑出，`sheet` 从底部滑出，`full` 铺满除安全区外的整屏 */
  variant: 'drawer' | 'sheet' | 'full';
  onClose: () => void;
  /** 标题行右侧的额外按钮（比如「全部折起」） */
  actions?: React.ReactNode;
  children: React.ReactNode;
}

export function MobileSheet({
  title,
  variant,
  onClose,
  actions,
  children,
}: MobileSheetProps): React.JSX.Element {
  const boxRef = useRef<HTMLDivElement>(null);

  // 进覆盖层栈：返回键 / Esc 都走这一层
  useOverlay({
    id: `mobile-${variant}-${title}`,
    onEscape: onClose,
    container: () => boxRef.current,
  });

  // 打开期间锁住背景滚动：不锁的话手指在遮罩上滑会把正文带着一起滚，
  // 关掉 Sheet 之后阅读位置已经跑掉了。
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  return (
    <div
      className={`m-overlay m-overlay--${variant}`}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={boxRef}
        className={`m-sheet m-sheet--${variant}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="m-sheet-grab" aria-hidden="true" />
        <header className="m-sheet-head">
          <h2 className="m-sheet-title">{title}</h2>
          <div className="m-sheet-actions">{actions}</div>
          <button type="button" className="m-icon-btn" aria-label="关闭" onClick={onClose}>
            <Icon name="x" size={18} />
          </button>
        </header>
        <div className="m-sheet-body">{children}</div>
      </div>
    </div>
  );
}
