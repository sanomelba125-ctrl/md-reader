/**
 * 多标签栏（N01）。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { Icon } from '@/components/Icon';
import { openContextMenu, type ContextMenuItem } from '@/components/ContextMenu';
import type { Tab } from '@/stores/tabs';

export interface TabBarProps {
  tabs: Tab[];
  activeIndex: number;
  onSelect: (i: number) => void;
  onClose: (path: string) => void;
  onMove: (from: number, to: number) => void;
  onCloseOthers: (path: string) => void;
  /** R11-S4：关闭右侧 / 固定 / 复制路径 / 在文件夹中显示 */
  onCloseToRight: (path: string) => void;
  onTogglePin: (path: string) => void;
  onCopyPath: (path: string) => void;
  onRevealInFolder: (path: string) => void;
  /** R11-S6：用外部程序打开（`externalEditor` 为空时弹系统「打开方式」） */
  onOpenWith: (path: string) => void;
  /**
   * R15-F2：在右侧对照栏打开（双栏并排阅读）。
   *
   * 与 `splitPath` 配合决定条目文案：已经是当前副栏那篇时，菜单显示
   * 「关闭右侧分栏」而不是「在右侧分栏打开」—— 否则用户点下去是原地重开
   * 同一篇，看起来像什么都没发生。
   */
  onOpenSplit?: (path: string) => void;
  /** R15-F2：当前副栏正在显示的那篇（用来把右键项翻成「关闭」） */
  splitPath?: string | null;
  onCloseSplit?: () => void;
}

export function TabBar(props: TabBarProps) {
  const {
    tabs,
    activeIndex,
    onSelect,
    onClose,
    onMove,
    onCloseOthers,
    onCloseToRight,
    onTogglePin,
    onCopyPath,
    onRevealInFolder,
    onOpenWith,
    onOpenSplit,
    splitPath,
    onCloseSplit,
  } = props;
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  const handleMiddle = useCallback(
    (e: React.MouseEvent, path: string) => {
      if (e.button === 1) {
        e.preventDefault();
        onClose(path);
      }
    },
    [onClose],
  );

  // 切换标签时把它滚进可见区（标签很多时不至于"消失")
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const el = bar.children[activeIndex] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeIndex, tabs.length]);

  /**
   * 标签右键菜单。
   *
   * R11-S6 之前这里是内联的 `menu` state + `.ctx-menu` DOM（BUG-08 修过一次
   * `Esc` 穿透）。现在统一走 `openContextMenu`：视口钳位、键盘导航、`Esc` 归
   * 覆盖层栈都由 `ContextMenu.tsx` 一份实现负责，五个右键点共用同一套行为。
   *
   * 条目恒为 8 条（含两条分隔线），按规格书 §5.3 A 类：固定/取消固定、关闭、
   * 关闭其他、关闭右侧、—、复制绝对路径、在资源管理器中显示、用外部程序打开。
   * 「全部关闭」按设计不在右键菜单里 —— 那更像个误触，它留在命令面板。
   */
  const showTabMenu = useCallback(
    (e: React.MouseEvent, path: string) => {
      e.preventDefault();
      const tab = tabs.find((t) => t.path === path);
      const pinned = tab?.pinned === true;
      const items: ContextMenuItem[] = [
        { label: pinned ? '取消固定' : '固定标签', onClick: () => onTogglePin(path) },
        { sep: true },
        { label: '关闭', onClick: () => onClose(path) },
        { label: '关闭其他', onClick: () => onCloseOthers(path) },
        { label: '关闭右侧', disabled: tabs[tabs.length - 1]?.path === path, onClick: () => onCloseToRight(path) },
      ];
      /*
       * R15-F2：双栏入口。
       *
       * 位置在「关闭右侧」之后、复制路径之前 —— 它属于「视图」类动作，
       * 与上面那组标签管理动作分开，又比文件路径类动作更靠近日常操作。
       *
       * 已经是当前副栏那篇时给「关闭右侧分栏」：用户在这个标签上右键，
       * 十有八九是想收掉那个对照栏，而不是再开一次同一篇。
       */
      if (onOpenSplit) {
        items.push({ sep: true });
        if (splitPath !== null && splitPath === path) {
          items.push({
            label: '关闭右侧分栏',
            onClick: () => onCloseSplit?.(),
          });
        } else {
          items.push({
            label: '在右侧分栏打开',
            hint: 'Alt+点击正文链接同效',
            onClick: () => onOpenSplit(path),
          });
        }
      }
      items.push({ sep: true });
      items.push({ label: '复制绝对路径', onClick: () => onCopyPath(path) });
      items.push({ label: '在资源管理器中显示', onClick: () => onRevealInFolder(path) });
      items.push({ label: '用外部程序打开', onClick: () => onOpenWith(path) });
      openContextMenu({ x: e.clientX, y: e.clientY, items });
    },
    [
      tabs,
      onTogglePin,
      onClose,
      onCloseOthers,
      onCloseToRight,
      onCopyPath,
      onRevealInFolder,
      onOpenWith,
      onOpenSplit,
      splitPath,
      onCloseSplit,
    ],
  );

  if (tabs.length === 0) return null;

  return (
    <>
      <div
        className="tabbar"
        ref={barRef}
        onWheel={(e) => {
          // 滚轮上下 → 标签栏左右滚动（标签多时非常顺手）
          const el = barRef.current;
          if (!el || el.scrollWidth <= el.clientWidth) return;
          if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
          el.scrollLeft += e.deltaY;
        }}
      >
        {tabs.map((t, i) => (
          <div
            key={t.path}
            className={`tab${i === activeIndex ? ' on' : ''}${t.dirty ? ' dirty' : ''}${
              t.pinned ? ' pinned' : ''
            }${dragOver === i && dragFrom !== null && dragFrom !== i ? ' drop-target' : ''}`}
            draggable
            onDragStart={() => setDragFrom(i)}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(i);
            }}
            onDragEnd={() => {
              setDragFrom(null);
              setDragOver(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (dragFrom !== null && dragFrom !== i) onMove(dragFrom, i);
              setDragFrom(null);
              setDragOver(null);
            }}
            onClick={() => onSelect(i)}
            onMouseDown={(e) => handleMiddle(e, t.path)}
            onContextMenu={(e) => showTabMenu(e, t.path)}
            title={t.path}
            role="tab"
            aria-selected={i === activeIndex}
          >
            {/* R11-S4：固定标签用小图钉代替「关闭」按钮 —— 固定标签不可关，
                留一个灰掉的 × 只会让人反复去点。 */}
            {t.pinned ? (
              <Icon name="pinFilled" size={11} className="tab-pin" />
            ) : null}
            <span className="tab-name">{t.name}</span>
            {t.dirty && <span className="tab-dot" title="未保存" />}
            {!t.pinned && (
              <button
                className="tab-x"
                title="关闭 (Ctrl+W)"
                aria-label="关闭标签"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(t.path);
                }}
              >
                ×
              </button>
            )}
          </div>
        ))}
        <span className="tabbar-spacer" />
      </div>
    </>
  );
}
