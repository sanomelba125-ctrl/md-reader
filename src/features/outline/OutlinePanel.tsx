/**
 * 右侧大纲面板（F09）。
 *
 * 规格：
 *   - 从 render 产出的 outline 生成
 *   - 滚动时高亮当前所在标题
 *   - 点击跳转
 *   - Ctrl+O 开关
 *   - R11-A5：标题多于 6 条时给一个即时过滤框
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import type { OutlineItem } from '@/render';

export interface OutlinePanelProps {
  outline: OutlineItem[];
  /** 当前激活的标题 id */
  activeId: string | null;
  onJump: (id: string) => void;
  onClose: () => void;
  /**
   * R16-4：一键折起全部章节。
   *
   * 只折 H2–H6，**故意留 H1** —— 一级标题通常就是文档标题，把它折掉
   * 整篇会缩成一行，用户看到的第一反应是「我的内容没了」。
   * 这条规则实现在 `pipeline.ts::foldAllSections` 里，这里只负责发命令。
   */
  onFoldAll?: () => void;
  /** R16-4：一键展开全部章节（包括用户手动折起来的） */
  onUnfoldAll?: () => void;
}

/** 少于这么多条标题时不显示过滤框 —— 三条以内一眼扫完，多个输入框纯属噪音 */
const FILTER_MIN = 6;

export function OutlinePanel({
  outline,
  activeId,
  onJump,
  onClose,
  onFoldAll,
  onUnfoldAll,
}: OutlinePanelProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState('');

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (q === '') return outline;
    return outline.filter((h) => h.text.toLowerCase().includes(q));
  }, [outline, filter]);

  // 让激活项保持可见
  useEffect(() => {
    if (!activeId) return;
    const box = listRef.current;
    if (!box) return;
    const el = box.querySelector<HTMLElement>(`[data-id="${CSS.escape(activeId)}"]`);
    if (!el) return;
    const r = el.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    if (r.top < br.top || r.bottom > br.bottom) {
      box.scrollTop += r.top - br.top - br.height / 2;
    }
  }, [activeId]);

  return (
    <div className="outline-panel">
      <div className="outline-head">
        <span className="outline-title">大纲</span>
        <span className="outline-count">{outline.length}</span>
        <span className="outline-spacer" />
        {/*
          R16-4：一键折展。只在这一篇真的有 H2 及以下标题时才出现 ——
          整篇只有一个 H1 的时候折起是空操作，按钮摆在那儿只会让人怀疑坏了。
          用文字不用图标：仓库里没批准新的折展图标（见 R15 规格书 §2 图标白名单）。
        */}
        {outline.some((h) => h.level >= 2) && (
          <>
            <button
              className="mini-btn ol-fold"
              onClick={onFoldAll}
              title="折起全部章节（保留一级标题）"
              aria-label="折叠全部章节"
            >
              折起
            </button>
            <button
              className="mini-btn ol-fold"
              onClick={onUnfoldAll}
              title="展开全部章节"
              aria-label="展开全部章节"
            >
              展开
            </button>
          </>
        )}
        <button className="icon-btn" onClick={onClose} title="关闭 (Ctrl+Shift+O)" aria-label="关闭大纲">
          ×
        </button>
      </div>
      {outline.length >= FILTER_MIN && (
        <input
          className="ol-filter"
          type="text"
          value={filter}
          placeholder="筛选标题…"
          aria-label="筛选大纲"
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            // Esc 先清空过滤，再按一次才关面板 —— 用户按 Esc 多半是想
            // 「把筛选撤掉」，直接关掉面板反而多一步
            if (e.key === 'Escape' && filter !== '') {
              e.stopPropagation();
              setFilter('');
            }
          }}
        />
      )}
      <div className="outline-body" ref={listRef}>
        {outline.length === 0 && <div className="outline-empty">这篇没有标题</div>}
        {outline.length > 0 && shown.length === 0 && (
          <div className="outline-empty">没有匹配的标题</div>
        )}
        {shown.map((h) => (
          <button
            key={h.id}
            data-id={h.id}
            className={`ol-item lv${Math.min(h.level, 6)}${activeId === h.id ? ' on' : ''}`}
            onClick={() => onJump(h.id)}
            title={h.text}
          >
            {h.text}
          </button>
        ))}
      </div>
    </div>
  );
}
