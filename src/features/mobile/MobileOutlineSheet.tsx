/**
 * 大纲浮层（v3.2 Android，规格书 §4.2）。
 *
 * 桌面的大纲是右栏常驻面板（`OutlinePanel`），手机上横向没地方，改成底部
 * 浮层。三处针对性改动：
 *
 *  1. **折展变成两个大按钮**（「全部折起」「全部展开」）。桌面上它们是
 *     11px 的 `mini-btn`，手指点不中；手机上必须是 ≥44px 高的整块按钮。
 *  2. **当前标题用左侧竖条标记**，而不是桌面那种整行底色 —— 深色 OLED 上
 *     整行底色会把文字对比度压下去，竖条既明显又不影响读字。
 *  3. **不做过滤框**。桌面上标题满 6 条会给一个「筛选标题…」输入框，手机上
 *     那个框会占掉 44px 高度、把列表压得更短，而 400px 宽的列表滑两下就到
 *     底了，筛选省下的滑动远不如输入花的时间。要搜内容用底栏的「搜索」。
 */

import { useEffect, useRef } from 'react';

import type { OutlineItem } from '@/render';
import { MobileSheet } from '@/features/mobile/MobileSheet';

export interface MobileOutlineSheetProps {
  outline: OutlineItem[];
  activeId: string | null;
  onJump: (id: string) => void;
  onClose: () => void;
  onFoldAll: () => void;
  onUnfoldAll: () => void;
}

export function MobileOutlineSheet({
  outline,
  activeId,
  onJump,
  onClose,
  onFoldAll,
  onUnfoldAll,
}: MobileOutlineSheetProps): React.JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);
  const hasSub = outline.some((h) => h.level >= 2);

  // 打开时把当前标题滚进视野中间：直接落在顶部的话上面几条看不见，
  // 而阅读时最常要看的是「我在哪一节、下一节叫什么」。
  useEffect(() => {
    if (!activeId) return;
    const box = listRef.current;
    if (!box) return;
    const el = box.querySelector<HTMLElement>(`[data-id="${CSS.escape(activeId)}"]`);
    if (!el) return;
    box.scrollTop = el.offsetTop - box.clientHeight / 2 + el.offsetHeight / 2;
  }, [activeId]);

  const shown = outline;

  return (
    <MobileSheet title="大纲" variant="sheet" onClose={onClose}>
      {hasSub && (
        <div className="m-sheet-toolbar" role="group" aria-label="章节折展">
          <button type="button" className="m-btn-ghost" onClick={onFoldAll}>
            全部折起
          </button>
          <button type="button" className="m-btn-ghost" onClick={onUnfoldAll}>
            全部展开
          </button>
        </div>
      )}

      <div className="m-outline" ref={listRef} role="list">
        {outline.length === 0 && <p className="m-sheet-empty">这篇文档没有标题</p>}
        {shown.map((h) => (
          <button
            key={h.id}
            type="button"
            role="listitem"
            data-id={h.id}
            className={`m-outline-row lv${Math.min(h.level, 6)}${activeId === h.id ? ' on' : ''}`}
            style={{ paddingLeft: 12 + Math.min(h.level - 1, 4) * 14 }}
            aria-current={activeId === h.id ? 'location' : undefined}
            onClick={() => onJump(h.id)}
          >
            <span className="m-outline-bar" aria-hidden="true" />
            <span className="m-outline-text">{h.text}</span>
          </button>
        ))}
      </div>
    </MobileSheet>
  );
}
