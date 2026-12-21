/**
 * 搜索面板（F16 / F17 / N05）。
 *
 * * 多词 AND、正则、全词匹配
 * * 范围：当前根目录 / 当前工作区 / 当前文件
 * * 显示命中行与上下文，命中处高亮
 * * 点击跳到对应位置（由父组件的 onJump 处理）
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { SearchHit } from '@/backend';
import { useSearchStore } from '@/stores/search';

export interface SearchPanelProps {
  rootId: string | null;
  currentRel: string | null;
  onJump: (path: string, rel: string, line: number, terms: string[]) => void;
  /**
   * R16-2：Alt+点击某条命中，在右侧分栏打开那篇。
   *
   * 不传则 Alt+点击退化成普通跳转（老宿主不受影响）。
   */
  onOpenSplit?: (path: string) => void;
  /** 是否显示当前文件范围选项 */
  hasCurrent: boolean;
}

/** 把命中行按 ranges 高亮成 HTML（文本已转义） */
function highlightRanges(text: string, ranges: Array<[number, number]>): string {
  if (!ranges.length) return escapeHtml(text);
  // 按字节位置切；对 UTF-8 多字节字符，ranges 来自服务端按字节算，
  // 这里用 TextEncoder 做一次安全映射，避免切坏中文。
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  const cuts: Array<[number, number]> = [];
  let lastEnd = 0;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  for (const [s, e] of sorted) {
    if (s < lastEnd || s >= bytes.length) continue;
    const clampedEnd = Math.min(e, bytes.length);
    cuts.push([s, clampedEnd]);
    lastEnd = clampedEnd;
  }
  if (!cuts.length) return escapeHtml(text);

  const decoder = new TextDecoder('utf-8', { fatal: false });
  let out = '';
  let pos = 0;
  for (const [s, e] of cuts) {
    if (s > pos) out += escapeHtml(decoder.decode(bytes.slice(pos, s)));
    out += `<mark class="hit">${escapeHtml(decoder.decode(bytes.slice(s, e)))}</mark>`;
    pos = e;
  }
  if (pos < bytes.length) out += escapeHtml(decoder.decode(bytes.slice(pos)));
  return out;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function SearchPanel({
  rootId,
  currentRel,
  onJump,
  onOpenSplit,
  hasCurrent,
}: SearchPanelProps) {
  const q = useSearchStore((s) => s.q);
  const scope = useSearchStore((s) => s.scope);
  const opts = useSearchStore((s) => s.opts);
  const result = useSearchStore((s) => s.result);
  const loading = useSearchStore((s) => s.loading);
  const error = useSearchStore((s) => s.error);
  const setQ = useSearchStore((s) => s.setQ);
  const setScope = useSearchStore((s) => s.setScope);
  const setOpts = useSearchStore((s) => s.setOpts);
  const run = useSearchStore((s) => s.run);
  const clear = useSearchStore((s) => s.clear);

  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * R11-P5：哪些文件被展开了「其余 N 处」。
   *
   * 以前 `f.hits.length > 10` 只渲染一句静态的「还有 N 处…」，用户点不动 ——
   * 想看到第 11 条命中没有任何入口。结果集一变就清空（`rel` 可能指向别的
   * 文件了，保留展开状态只会让人困惑）。
   */
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setExpandedFiles({});
  }, [result]);

  // 防抖搜索
  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!q.trim()) {
      void run(rootId, currentRel);
      return;
    }
    timerRef.current = setTimeout(() => {
      void run(rootId, currentRel);
    }, 220);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [q, rootId, currentRel, run]);

  // 范围变化立即重搜
  useEffect(() => {
    if (q.trim()) void run(rootId, currentRel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, opts.regex, opts.wholeWord]);

  const handleJump = useCallback(
    (path: string, rel: string, hit: SearchHit) => {
      const terms = result?.terms ?? [];
      onJump(path, rel, hit.line, terms);
    },
    [onJump, result],
  );

  /**
   * R16-2：Alt+点击某条命中 → 右侧分栏打开。
   *
   * 与文件树的 Alt+点击同一套语义，但这里落在**命中行**上（不是文件行）：
   * 用户搜到一个结果想「左边看这篇、右边看那篇」时，最自然的落点就是那条
   * 命中本身。副栏里不会再定位到那一行 —— `openSplit` 只接路径，这是
   * 有意的简化（副栏没有「跳转」这个概念，它就是个静态对照面）。
   */
  const jumpOrSplit = useCallback(
    (e: React.MouseEvent, path: string, rel: string, hit: SearchHit) => {
      if (e.altKey && onOpenSplit) {
        e.preventDefault();
        e.stopPropagation();
        onOpenSplit(path);
        return;
      }
      handleJump(path, rel, hit);
    },
    [handleJump, onOpenSplit],
  );

  return (
    <div className="search-panel">
      <div className="sp-top">
        <div className="sp-input-wrap">
          <input
            ref={inputRef}
            className="sp-input"
            type="search"
            placeholder="全库搜索…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                // 侧栏搜索框不是浮层（它一直挂在侧栏里），所以不进覆盖层栈。
                // 但这里必须 `stopPropagation()`：不然 `Esc` 会冒泡到 `window`，
                // `App` 的全局 `Esc` 会顺手退出专注模式 —— 用户只想清掉搜索词。
                // （浮层之间的 `Esc` 竞争由 `components/overlayStack` 处理，
                // 那里的问题恰恰是 `stopPropagation()` 不管用，场景不同。）
                e.stopPropagation();
                clear();
                inputRef.current?.blur();
              }
            }}
            aria-label="搜索内容"
          />
        </div>

        <div className="sp-opts">
          <select
            className="sp-select"
            value={scope}
            onChange={(e) => setScope(e.target.value as typeof scope)}
            aria-label="搜索范围"
          >
            <option value="root">当前文件夹</option>
            <option value="workspace">整个工作区</option>
            {hasCurrent && <option value="file">当前文件</option>}
          </select>
          <button
            className={`sp-toggle${opts.regex ? ' on' : ''}`}
            onClick={() => setOpts({ regex: !opts.regex })}
            title="正则表达式"
            aria-label="正则表达式"
            aria-pressed={!!opts.regex}
          >
            .*
          </button>
          <button
            className={`sp-toggle${opts.wholeWord ? ' on' : ''}`}
            onClick={() => setOpts({ wholeWord: !opts.wholeWord })}
            title="全词匹配（对英文有效）"
            aria-label="全词匹配"
            aria-pressed={!!opts.wholeWord}
          >
            ab
          </button>
        </div>
      </div>

      <div className="sp-meta">
        {loading && <span>搜索中…</span>}
        {!loading && error && <span style={{ color: 'var(--red)' }}>{error}</span>}
        {!loading && !error && result && (
          <span>
            命中 <b>{result.total}</b> 处，分布在 <b>{result.files.length}</b> 个文件
            {result.truncated && '（结果已截断）'}
          </span>
        )}
        {!loading && !result && q.trim() && <span>没有找到「{q}」</span>}
        {!result && !q.trim() && <span style={{ color: 'var(--dim2)' }}>输入关键词开始搜索</span>}
      </div>

      <div className="sp-results">
        {result?.files.map((f) => (
          <div key={f.rel} className="sp-file">
            <div
              className="sp-file-head"
              onClick={(e) => {
                const first = f.hits[0];
                if (first) jumpOrSplit(e, f.path, f.rel, first);
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && f.hits[0]) handleJump(f.path, f.rel, f.hits[0]);
              }}
            >
              <span className="sp-file-name">{f.name}</span>
              <span className="sp-file-count">{f.count}</span>
            </div>
            {(expandedFiles[f.path] ? f.hits : f.hits.slice(0, 10)).map((h) => (
              <div
                key={`${f.rel}:${h.line}`}
                className="sp-hit"
                onClick={(e) => jumpOrSplit(e, f.path, f.rel, h)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleJump(f.path, f.rel, h);
                }}
                title={`第 ${h.line} 行`}
              >
                <span className="sp-hit-line">{h.line}</span>
                <span
                  className="sp-hit-text"
                  // 已转义，只插入 <mark>
                  dangerouslySetInnerHTML={{ __html: highlightRanges(h.text, h.ranges) }}
                />
              </div>
            ))}
            {f.hits.length > 10 && (
              <button
                type="button"
                className="sp-hit-more"
                onClick={() =>
                  setExpandedFiles((prev) => ({ ...prev, [f.path]: !prev[f.path] }))
                }
              >
                {expandedFiles[f.path] ? '收起' : `展开其余 ${f.hits.length - 10} 处`}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
