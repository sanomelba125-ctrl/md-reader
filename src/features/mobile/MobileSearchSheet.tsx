/**
 * 全库搜索浮层（v3.2 Android，规格书 §4.2）。
 *
 * 桌面上搜索是侧栏的一个页签（`SearchPanel`），手机上改成近全屏浮层。
 * 和桌面版的差别只有三处，都是手机特有的：
 *
 *  1. **打开即聚焦**：手机上弹出键盘要一次点击，不自动聚焦就得点两下；
 *     桌面侧栏常驻，抢焦点反而是灾难。
 *  2. **只有两档开关**（正则 / 全词），没有「范围」下拉。手机上文件就几十篇，
 *     用户心里没有「当前文件夹 vs 整个工作区」这个概念 —— 一律搜整个库，
 *     反正都是同一份笔记。
 *  3. **命中行高 44px 起**：一行命中要点得中，桌面是 22px。
 *
 * 搜索结果的状态复用 `useSearchStore`（与桌面同一份），所以从手机搜完
 * 切回桌面会看到同样的结果 —— 这不是巧合，是刻意共用的。
 */

import { useCallback, useEffect, useRef } from 'react';

import type { SearchHit } from '@/backend';
import { Icon } from '@/components/Icon';
import { MobileSheet } from '@/features/mobile/MobileSheet';
import { useSearchStore } from '@/stores/search';

/** 每个文件先显示这么多条命中，其余收在「展开其余 N 处」后面 */
const HITS_PER_FILE = 8;

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * 把命中行按 `ranges` 加上 `<mark>`。
 *
 * `ranges` 是后端按 **UTF-8 字节**下标给的，不能直接拿去切 JS 字符串
 * （一个汉字 3 字节，直接用会让高亮错位）。所以先编码成字节再按区间切、
 * 每段解码回字符串 —— 与 `SearchPanel` 同一套做法，但这里只有手机用得到，
 * 不抽公共函数（抽了就要改桌面那份，风险大于收益）。
 */
function highlightRanges(text: string, ranges: Array<[number, number]>): string {
  if (!ranges.length) return escapeHtml(text);
  const bytes = new TextEncoder().encode(text);
  const cuts: Array<[number, number]> = [];
  let lastEnd = 0;
  for (const [s, e] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (s < lastEnd || s >= bytes.length) continue;
    const end = Math.min(e, bytes.length);
    cuts.push([s, end]);
    lastEnd = end;
  }
  if (!cuts.length) return escapeHtml(text);
  const dec = new TextDecoder('utf-8', { fatal: false });
  let out = '';
  let pos = 0;
  for (const [s, e] of cuts) {
    if (s > pos) out += escapeHtml(dec.decode(bytes.slice(pos, s)));
    out += `<mark class="hit">${escapeHtml(dec.decode(bytes.slice(s, e)))}</mark>`;
    pos = e;
  }
  if (pos < bytes.length) out += escapeHtml(dec.decode(bytes.slice(pos)));
  return out;
}

export interface MobileSearchSheetProps {
  rootId: string | null;
  onJump: (path: string, rel: string, line: number, terms: string[]) => void;
  onClose: () => void;
}

export function MobileSearchSheet({
  rootId,
  onJump,
  onClose,
}: MobileSearchSheetProps): React.JSX.Element {
  const q = useSearchStore((s) => s.q);
  const opts = useSearchStore((s) => s.opts);
  const result = useSearchStore((s) => s.result);
  const loading = useSearchStore((s) => s.loading);
  const error = useSearchStore((s) => s.error);
  const setQ = useSearchStore((s) => s.setQ);
  const setScope = useSearchStore((s) => s.setScope);
  const setOpts = useSearchStore((s) => s.setOpts);
  const run = useSearchStore((s) => s.run);

  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 一律搜整个库：手机上「当前文件夹」这个范围概念没有意义
  useEffect(() => {
    setScope('workspace');
  }, [setScope]);

  // 打开即聚焦（要等浮层动画起帧，否则 iOS/Android 都不弹键盘）
  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 120);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!q.trim()) return;
    timerRef.current = setTimeout(() => {
      void run(rootId, null);
    }, 220);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [q, rootId, run]);

  const jump = useCallback(
    (path: string, rel: string, hit: SearchHit) => {
      onJump(path, rel, hit.line, result?.terms ?? []);
    },
    [onJump, result],
  );

  return (
    <MobileSheet title="搜索" variant="full" onClose={onClose}>
      <div className="m-search-top">
        <div className="m-search-field">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            className="m-search-input"
            type="search"
            inputMode="search"
            placeholder="搜索全部笔记…"
            value={q}
            aria-label="搜索内容"
            onChange={(e) => setQ(e.target.value)}
          />
          {q !== '' && (
            <button
              type="button"
              className="m-icon-btn"
              aria-label="清空"
              onClick={() => setQ('')}
            >
              <Icon name="x" size={13} />
            </button>
          )}
        </div>
        <div className="m-search-opts" role="group" aria-label="搜索选项">
          <button
            type="button"
            className={`m-chip${opts.regex ? ' on' : ''}`}
            aria-pressed={!!opts.regex}
            aria-label="正则表达式"
            onClick={() => setOpts({ regex: !opts.regex })}
          >
            正则
          </button>
          <button
            type="button"
            className={`m-chip${opts.wholeWord ? ' on' : ''}`}
            aria-pressed={!!opts.wholeWord}
            aria-label="全词匹配"
            onClick={() => setOpts({ wholeWord: !opts.wholeWord })}
          >
            全词
          </button>
        </div>
      </div>

      <p className="m-search-meta" role="status">
        {loading && '搜索中…'}
        {!loading && error && <span className="is-err">{error}</span>}
        {!loading && !error && result && (
          <>
            命中 <b>{result.total}</b> 处 · <b>{result.files.length}</b> 个文件
            {result.truncated && '（已截断）'}
          </>
        )}
        {!loading && !error && !result && q.trim() !== '' && `没有找到「${q}」`}
        {!loading && !error && q.trim() === '' && '输入关键词开始搜索'}
      </p>

      <div className="m-search-results">
        {result?.files.map((f) => (
          <section key={f.rel} className="m-search-file">
            <header className="m-search-file-head">
              <span className="m-search-file-name">{f.name}</span>
              <span className="m-search-file-count">{f.count}</span>
            </header>
            {f.hits.slice(0, HITS_PER_FILE).map((h) => (
              <button
                key={`${f.rel}:${h.line}`}
                type="button"
                className="m-search-hit"
                onClick={() => jump(f.path, f.rel, h)}
              >
                <span className="m-search-hit-line">{h.line}</span>
                <span
                  className="m-search-hit-text"
                  // 已转义，只插入 <mark>
                  dangerouslySetInnerHTML={{ __html: highlightRanges(h.text, h.ranges) }}
                />
              </button>
            ))}
            {f.hits.length > HITS_PER_FILE && (
              <p className="m-search-more">
                这个文件还有 {f.hits.length - HITS_PER_FILE} 处，到桌面版或用页内查找看全部
              </p>
            )}
          </section>
        ))}
      </div>
    </MobileSheet>
  );
}
