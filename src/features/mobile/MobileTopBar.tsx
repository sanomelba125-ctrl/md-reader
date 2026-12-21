/**
 * 阅读态顶栏（v3.2 Android，规格书 §4.2）。
 *
 * 结构：内容区固定 48px 高、上下加安全区内边距，底部压一条 2px 进度发丝线。
 * 左「目录」、右「页内查找」「收藏」，中间是单行省略的文档名 —— 点它能看
 * 这篇的元信息（相对路径 / 字数 / 预计阅读分钟 / 上次更新）。
 *
 * 三个不能省的设计点：
 *  1. **安全区**：`padding-top: var(--safe-top)` 由 CSS 挂在 `html[data-platform]`
 *     作用域里。小米 14 的挖孔是居中的，顶栏内容全部避让到挖孔下方（≥40px）。
 *  2. **单行省略**：文件名可能很长（`第 03 章 - 分布式事务的两阶段提交.md`），
 *     中间文案用 `text-overflow: ellipsis`，宽度由 flex 分配，绝不换行 ——
 *     一换行沉浸模式的高度计算就全乱了。
 *  3. **沉浸模式隐藏**：向下滚时整个顶栏上移出去（`transform: translateY(-100%)`），
 *     只留底部那 2px 进度线。所以进度线必须是顶栏的绝对定位子元素，
 *     不能是「顶栏的一部分」。
 */

import { Icon } from '@/components/Icon';
import { formatBytes } from '@/app/format';
import type { DocRead, RootInfo } from '@/backend';
import { fileNameOf, readingMinutes } from '@/features/mobile/docInfo';

export interface MobileTopBarProps {
  doc: DocRead;
  relPath: string | null;
  root: RootInfo | undefined;
  /** 已滚动的比例 0..1，用于底部发丝线 */
  progress: number;
  /** 沉浸模式下隐藏（CSS 类名切换，保留 DOM 以免进度线消失） */
  hidden: boolean;
  starred: boolean;
  onOpenDrawer: () => void;
  onOpenFind: () => void;
  onToggleStar: () => void;
  /** 点文件名弹的元信息卡，由 `MobileShell` 统一渲染 */
  onShowInfo: () => void;
}

export function MobileTopBar({
  doc,
  relPath,
  root,
  progress,
  hidden,
  starred,
  onOpenDrawer,
  onOpenFind,
  onToggleStar,
  onShowInfo,
}: MobileTopBarProps): React.JSX.Element {
  const pct = Math.max(0, Math.min(1, progress));
  return (
    <header className={`m-topbar${hidden ? ' is-hidden' : ''}`} aria-label="阅读顶栏">
      <div className="m-topbar-row">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="目录"
          onClick={onOpenDrawer}
        >
          <Icon name="sidebar" size={19} />
        </button>

        <button
          type="button"
          className="m-title"
          aria-label="文档信息"
          title={doc.path}
          onClick={onShowInfo}
        >
          <span className="m-title-text">{fileNameOf(doc.path)}</span>
          {relPath && relPath !== fileNameOf(doc.path) && (
            <span className="m-title-sub">{relPath}</span>
          )}
        </button>

        <button
          type="button"
          className="m-icon-btn"
          aria-label="页内查找"
          onClick={onOpenFind}
        >
          <Icon name="search" size={19} />
        </button>
        <button
          type="button"
          className={`m-icon-btn${starred ? ' on' : ''}`}
          aria-label={starred ? '取消收藏' : '收藏本篇'}
          aria-pressed={starred}
          onClick={onToggleStar}
        >
          <Icon name={starred ? 'starFilled' : 'star'} size={19} />
        </button>
      </div>
      <div
        className="m-topbar-line"
        role="progressbar"
        aria-label="阅读进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct * 100)}
      >
        <span className="m-topbar-line-fill" style={{ width: `${pct * 100}%` }} />
      </div>
      {/* 供 `MobileShell` 的信息卡直接读取，避免再传一遍 props */}
      <span hidden data-doc-bytes={doc.size} data-root-name={root?.name ?? ''}>
        {formatBytes(doc.size)} · {readingMinutes(doc.content)} 分钟
      </span>
    </header>
  );
}

