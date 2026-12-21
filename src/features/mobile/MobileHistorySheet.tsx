/**
 * 记录浮层（v3.2 Android，规格书 §4.2）。
 *
 * 桌面把这些分散在三处：右栏的「历史版本」面板、侧栏「最近」页签、
 * 正文上方的待办统计。手机上一个浮层收掉，因为这三者回答的是同一个问题：
 * 「这篇 / 这批笔记，我读到哪了」。
 *
 * 分三段：
 *  1. **这篇**：标为已读/未读、收藏本篇、打开过的次数。就是「读完打勾」这个
 *     动作 —— 手机上最常做的一件事。
 *  2. **最近阅读**：来自 `progress.recents`（`kind === 'file'`），带读进度。
 *  3. **已收藏**：`progress.map` 里 `starred` 的那批。手机上没有文件名搜索的
 *     输入法成本高，收藏是唯一可靠的「待读队列」。
 */

import { useMemo } from 'react';

import type { DocRead, FileEntry } from '@/backend';
import { Icon } from '@/components/Icon';
import { MobileSheet } from '@/features/mobile/MobileSheet';
import { baseName, stripMdExt } from '@/app/paths';
import { useProgressStore } from '@/stores/progress';

/** 最近阅读最多列这么多条 —— 再多就不是「最近」了 */
const RECENT_LIMIT = 12;

interface RowActions {
  onOpenFile: (path: string) => void;
}

export interface MobileHistorySheetProps {
  /** 当前打开的文档（没有就不显示「这篇」那一段） */
  doc: DocRead | null;
  files: FileEntry[];
  onOpenFile: (path: string) => void;
  onClose: () => void;
}

function nameOf(path: string): string {
  return stripMdExt(baseName(path));
}

export function MobileHistorySheet({
  doc,
  files,
  onOpenFile,
  onClose,
}: MobileHistorySheetProps): React.JSX.Element {
  const map = useProgressStore((s) => s.map);
  const recents = useProgressStore((s) => s.recents);
  const markRead = useProgressStore((s) => s.markRead);
  const toggleStarred = useProgressStore((s) => s.toggleStarred);

  const known = useMemo(() => new Set(files.map((f) => f.path)), [files]);

  const cur = doc ? map[doc.path] : undefined;

  const recentRows = useMemo(() => {
    const rows: Array<{ path: string; name: string }> = [];
    for (const r of recents) {
      if (r.kind !== 'file') continue;
      // 只列还在库里的：外部删掉的文件点进去只会报错
      if (!known.has(r.path)) continue;
      if (rows.some((x) => x.path === r.path)) continue;
      rows.push({ path: r.path, name: nameOf(r.path) });
      if (rows.length >= RECENT_LIMIT) break;
    }
    return rows;
  }, [recents, known]);

  const starredRows = useMemo(() => {
    const rows: Array<{ path: string; name: string }> = [];
    for (const f of files) {
      if (map[f.path]?.starred !== true) continue;
      rows.push({ path: f.path, name: f.title ? f.title : nameOf(f.path) });
    }
    return rows.slice(0, RECENT_LIMIT);
  }, [files, map]);

  const actions: RowActions = { onOpenFile };

  return (
    <MobileSheet title="记录" variant="sheet" onClose={onClose}>
      {doc && (
        <section className="m-hist-sec" aria-label="这篇文档">
          <h3 className="m-hist-h">这篇</h3>
          <div className="m-hist-actions">
            <button
              type="button"
              className={`m-btn-ghost${cur?.read ? ' on' : ''}`}
              aria-pressed={cur?.read === true}
              onClick={() => {
                void markRead(doc.path, cur?.read !== true);
              }}
            >
              {cur?.read ? '标为未读' : '标为已读'}
            </button>
            <button
              type="button"
              className={`m-btn-ghost${cur?.starred ? ' on' : ''}`}
              aria-pressed={cur?.starred === true}
              onClick={() => {
                void toggleStarred(doc.path);
              }}
            >
              {cur?.starred ? '取消收藏' : '收藏本篇'}
            </button>
          </div>
          <p className="m-hist-meta">
            读到 {Math.round(Math.max(0, Math.min(1, cur?.ratio ?? 0)) * 100)}%
            {cur && cur.reads > 0 ? ` · 打开过 ${cur.reads} 次` : ''}
          </p>
        </section>
      )}

      <section className="m-hist-sec" aria-label="最近阅读">
        <h3 className="m-hist-h">最近阅读</h3>
        {recentRows.length === 0 && <p className="m-sheet-empty">还没有阅读记录</p>}
        {recentRows.map((r) => {
          const pct = Math.round(Math.max(0, Math.min(1, map[r.path]?.ratio ?? 0)) * 100);
          return (
            <button
              key={`r:${r.path}`}
              type="button"
              className="m-hist-row"
              onClick={() => actions.onOpenFile(r.path)}
            >
              <span className="m-hist-name">{r.name}</span>
              {map[r.path]?.read ? (
                <span className="m-hist-tag">已读</span>
              ) : (
                <span className="m-hist-pct">{pct}%</span>
              )}
            </button>
          );
        })}
      </section>

      <section className="m-hist-sec" aria-label="已收藏">
        <h3 className="m-hist-h">已收藏</h3>
        {starredRows.length === 0 && <p className="m-sheet-empty">还没有收藏的笔记</p>}
        {starredRows.map((r) => (
          <button
            key={`s:${r.path}`}
            type="button"
            className="m-hist-row"
            onClick={() => actions.onOpenFile(r.path)}
          >
            <span className="m-hist-star" aria-hidden="true">
              <Icon name="starFilled" size={12} />
            </span>
            <span className="m-hist-name">{r.name}</span>
          </button>
        ))}
      </section>
    </MobileSheet>
  );
}
