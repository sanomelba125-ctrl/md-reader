/**
 * 快速打开 / 快速搜索面板（N02 + F17）。
 *
 * 两种用法共用同一个面板：
 * - `Ctrl+P` —— 只按文件名找（含拼音首字母）。这是 N02 的「快速打开」。
 * - `Ctrl+K` —— 顶栏快速搜索。**回车时先匹配文件名，一个都没有才去做全文搜索**
 *   （架构文档第 144 行对 F17 的原话）。所以它比 Ctrl+P 多两个 prop：
 *   `searchFullText` 和 `onPickHit`。
 *
 * 为什么不给两者各写一个面板：它们的输入框、键盘操作、选中逻辑完全一样，
 * 分成两个组件之后「↑↓ 选中」之类的行为迟早会走偏。差别只在「结果从哪来」，
 * 那就把「结果从哪来」做成 prop。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import { useOverlay } from '@/components/useOverlay';

import type { FileEntry, FileHits, RootInfo } from '@/backend';
import type { OutlineItem } from '@/render';
import { stripMdExt } from '@/app/paths';
import { quickOpen } from './quickOpen';

export interface QuickOpenProps {
  files: FileEntry[];
  /** 已打开的根目录；多根工作区下用来把「根目录」这三个字换成真正的根名 */
  roots?: RootInfo[];
  onPick: (f: FileEntry) => void;
  onClose: () => void;
  /**
   * 全文搜索（F17 的第二段）。不传就退化成纯「快速打开」（Ctrl+P 的行为）。
   *
   * 只在**文件名一个都没匹配上**、且用户按下回车时才调用 —— 这一点是
   * 架构文档规定的顺序，也是体验上的最优解：用户输入片段时绝大多数时候
   * 想找的就是文件，全文搜索扫全库要几十到几百毫秒，不该每敲一个字就触发。
   */
  searchFullText?: (q: string) => Promise<FileHits[]>;
  /** 点了某条正文命中。line 是 1 基行号（与 `data-line-start` 同一套坐标）。 */
  onPickHit?: (path: string, line: number) => void;
  /**
   * R16-4：当前文档的大纲。传了之后输入 `@` 就切到「跳当前文档标题」模式。
   *
   * 不传时 `@` 只是一个普通字符 —— 阅读器没有打开的文档时这个面板仍然
   * 要能用来开文件（比如刚启动的欢迎页），那时没有标题可跳。
   */
  outline?: OutlineItem[];
  /** R16-4：选中某个标题。id 是 DOM 的 `id`，由 App 负责展开折叠并滚动。 */
  onPickHeading?: (id: string) => void;
}

/** 路径比较用的归一化：统一分隔符、去尾斜杠、小写 */
function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * 条目右侧那行路径提示。
 *
 * `FileEntry.dir` 是**相对所属根**的目录，根目录下的文件就是空串。单根时
 * 空串显示「根目录」没问题；但多根工作区里两个根下的文件都是空串，于是
 * 列表里出现一排一模一样的「根目录」，用户根本分不清那是哪个根的文件
 * ——P0-4 让快速打开聚合所有根之后，这个问题就成了必须解决的可见缺陷。
 */
function dirLabelOf(f: FileEntry, roots: RootInfo[] | undefined): string {
  if (f.dir) return f.dir;
  if (roots && roots.length > 1) {
    const p = normPath(f.path);
    const owner = roots.find((r) => p.startsWith(`${normPath(r.path)}/`));
    if (owner) return owner.name;
  }
  return '根目录';
}

/** 把命中行里关键词两侧收紧，免得一行几百字全塞进结果条 */
function clipLine(text: string, max = 96): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

export function QuickOpenDialog({
  files,
  roots,
  onPick,
  onClose,
  searchFullText,
  onPickHit,
  outline,
  onPickHeading,
}: QuickOpenProps) {
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  // F17 的第二段：全文命中。null 表示「还没搜过」，
  // 空数组表示「搜过了，确实没有」—— 这两种要给用户不同的提示。
  const [hits, setHits] = useState<FileHits[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** 焦点陷阱的圈定范围（覆盖层栈 P1-5）。 */
  const boxRef = useRef<HTMLDivElement>(null);
  // 防止旧请求的结果盖掉新请求（用户连按两次回车）
  const reqRef = useRef(0);

  const items = useMemo(() => quickOpen(q, files, 60), [q, files]);

  /**
   * R16-4：`@` 开头 = 「跳当前文档的标题」模式。
   *
   * 为什么复用这个面板而不是另写一个：用户按 `Ctrl+P` 时脑子里想的是
   * 「去某个地方」，目标要么是文件、要么是这篇的某一节 —— 分成两个入口
   * 反而要记两套快捷键。`@` 取「at / 锚点」的意思，在文件路径里几乎不会
   * 出现在开头，冲突代价最小。
   *
   * **判据只看 `outline !== undefined`，不看它有没有内容**。以前写成
   * `(outline?.length ?? 0) > 0`，于是「文档没有标题」时 `@xxx` 直接掉回
   * 全文搜索分支 —— 用户想跳标题，得到的是「正文里含 @xxx 的行」，
   * 而那句本该出现的「当前文档没有标题」永远不可达。
   * `onPickHeading` 一并判：没有回调时进了这个模式也没法跳，不如退回去。
   */
  const headingMode = q.startsWith('@') && outline !== undefined && Boolean(onPickHeading);
  const headingRows = useMemo(() => {
    if (!headingMode || !outline) return [];
    const hq = q.slice(1).trim().toLowerCase();
    const rows = hq === '' ? outline : outline.filter((h) => h.text.toLowerCase().includes(hq));
    return rows.slice(0, 80);
  }, [headingMode, outline, q]);

  /** 把全文命中摊平成一层条目，才好和文件名条目共用 ↑↓ 计数 */
  const hitRows = useMemo(() => {
    if (!hits) return [];
    const rows: Array<{ path: string; rel: string; line: number; text: string }> = [];
    for (const f of hits) {
      for (const h of f.hits.slice(0, 3)) {
        rows.push({ path: f.path, rel: f.rel, line: h.line, text: h.text });
      }
    }
    return rows.slice(0, 60);
  }, [hits]);

  // 第三轮深化审计 P1-5：`Esc` 归覆盖层栈，避免连带退出专注模式/编辑模式。
  useOverlay({ id: 'quick-open', onEscape: onClose, container: () => boxRef.current });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // 改输入就退回「文件名」那一段：全文结果是上一次输入留下的，
  // 继续显示会让用户以为它对应现在的关键词。
  useEffect(() => {
    setIdx(0);
    setHits(null);
    setSearchError(null);
  }, [q]);

  // 让选中项进入可视区
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-i="${idx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [idx]);

  const runFullText = (text: string) => {
    if (!searchFullText || !text.trim()) return;
    const token = ++reqRef.current;
    setSearching(true);
    setSearchError(null);
    void searchFullText(text)
      .then((r) => {
        if (token !== reqRef.current) return;
        setHits(r);
        setIdx(0);
      })
      .catch((e: unknown) => {
        if (token !== reqRef.current) return;
        setHits([]);
        setSearchError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (token === reqRef.current) setSearching(false);
      });
  };

  const pick = (i: number) => {
    // R16-4：标题模式优先 —— 那时列表里显示的是标题，不是文件
    if (headingMode) {
      const h = headingRows[i];
      if (h && onPickHeading) onPickHeading(h.id);
      return;
    }
    // 有全文结果时，列表里显示的是命中行，不是文件
    if (hits) {
      const row = hitRows[i];
      if (row && onPickHit) onPickHit(row.path, row.line);
      return;
    }
    const item = items[i];
    if (item) onPick(item.entry);
  };

  const onEnter = () => {
    // R16-4：标题模式下回车只跳标题，**绝不**顺手去搜正文 ——
    // 用户按 `@` 的意图已经明确到「这一篇里的某个标题」，搜全库正文
    // 出来一堆别的文件只会让人困惑。
    if (headingMode) {
      pick(idx);
      return;
    }
    // 顺序照架构文档：有文件名结果就直接开；一个都没有才做全文搜索。
    if (hits) {
      pick(idx);
      return;
    }
    if (items.length > 0) {
      pick(idx);
      return;
    }
    runFullText(q);
  };

  const total = headingMode ? headingRows.length : hits ? hitRows.length : items.length;

  return (
    <div className="qo-overlay" onMouseDown={onClose}>
      <div ref={boxRef} className="qo-box" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="qo-input"
          placeholder={
            searchFullText
              ? '搜文件名，回车没结果再搜正文…（支持拼音首字母；`@` 跳当前标题）'
              : '快速打开文件…（支持拼音首字母，如 fxxl；`@` 跳当前标题）'
          }
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              // 归覆盖层栈管（P1-5）；栈顶不是本框时让事件继续传下去
              return;
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setIdx((i) => Math.min(i + 1, Math.max(total - 1, 0)));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setIdx((i) => Math.max(i - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              onEnter();
            }
          }}
          aria-label="快速打开"
        />
        <div className="qo-list" ref={listRef}>
          {/* R16-4：标题模式（`@`）*/}
          {headingMode && headingRows.length > 0 && (
            <div className="qo-section" data-section="heading">
              当前文档的标题 {headingRows.length} 条
            </div>
          )}
          {headingMode &&
            headingRows.map((h, i) => (
              <div
                key={`h:${h.id}:${i}`}
                data-i={i}
                className={`qo-item qo-heading${i === idx ? ' on' : ''}`}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(i)}
                title={h.text}
                style={{ paddingLeft: 10 + Math.min(h.level - 1, 4) * 10 }}
              >
                <span className="qo-heading-lv">{`H${h.level}`}</span>
                <span className="qo-name">{h.text}</span>
              </div>
            ))}
          {headingMode && headingRows.length === 0 && (
            <div className="qo-empty">
              {q.slice(1).trim() ? '没有匹配的标题' : '当前文档没有标题'}
            </div>
          )}

          {/* 第一段：文件名 */}
          {!headingMode && !hits && items.length === 0 && !searching && (
            <div className="qo-empty">
              {searchFullText && q.trim() ? '文件名没有匹配，按 Enter 搜索正文' : '没有匹配的文件'}
            </div>
          )}
          {!headingMode &&
            !hits &&
            items.map((it, i) => (
              <div
                key={it.entry.path}
                data-i={i}
                className={`qo-item${i === idx ? ' on' : ''}`}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(i)}
                title={it.entry.rel}
              >
                <span className="qo-name">{stripMdExt(it.entry.name)}</span>
                <span className="qo-dir">{dirLabelOf(it.entry, roots)}</span>
              </div>
            ))}

          {/* 第二段：正文命中。R16-4：标题模式下不显示（`@` 的语义是「只在本文找标题」）*/}
          {!headingMode && hits && (
            <div className="qo-section" data-section="fulltext">
              正文命中 {hits.length} 个文件
            </div>
          )}
          {!headingMode &&
            hits &&
            hitRows.map((row, i) => (
              <div
                key={`${row.path}:${row.line}:${i}`}
                data-i={i}
                className={`qo-item qo-hit${i === idx ? ' on' : ''}`}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(i)}
                title={`${row.rel} 第 ${row.line} 行`}
              >
                <span className="qo-hit-line">{row.line}</span>
                <span className="qo-hit-text">{clipLine(row.text)}</span>
                <span className="qo-dir">{row.rel}</span>
              </div>
            ))}
          {!headingMode && hits && hits.length === 0 && (
            <div className="qo-empty">{searchError ? `搜索失败：${searchError}` : '正文里也没有找到'}</div>
          )}
          {searching && <div className="qo-empty">正在搜索正文…</div>}
        </div>
        <div className="qo-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> 选择 · <kbd>Enter</kbd>{' '}
            {headingMode
              ? '跳到标题'
              : hits
                ? '打开命中位置'
                : searchFullText
                  ? '打开 / 搜正文'
                  : '打开'}{' '}
            · <kbd>Esc</kbd> 关闭
          </span>
          <span>
            {headingMode
              ? `${headingRows.length} 个标题`
              : searching
                ? '搜索中…'
                : hits
                  ? `${hitRows.length} 处命中`
                  : `${items.length} 个结果`}
          </span>
        </div>
      </div>
    </div>
  );
}