/**
 * N10：反向链接面板。
 *
 * 显示「谁引用了当前文件」——包括 markdown 链接 `[x](a.md)` 和 wiki 链接
 * `[[a]]`。复习笔记时最常见的问题是「这个知识点在哪些地方被提到过」，
 * 有这个面板就不用靠搜索一个个翻。
 *
 * 交互要点：
 * 1. 点一条就跳到引用处（打开来源文件并滚到对应行）。
 * 2. 区分引用类型（markdown / wiki），用户能一眼看出链接写法。
 * 3. 没有引用时给明确空状态，而不是留一片白。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import { backend } from '@/backend';
import type { BacklinkRef } from '@/backend/types';
import { toBackendError } from '@/backend';

export interface BacklinksPanelProps {
  /** 当前文档的绝对路径 */
  path: string;
  /** 当前文档所在根目录 id（后端按根目录查索引） */
  rootId: string | null;
  /** 点击一条引用：打开来源文件并定位到 line */
  onJump: (ref: BacklinkRef) => void;
  onClose: () => void;
}

/**
 * `fs-changed` 之后的重新查询延迟。
 *
 * 一次保存可能连发好几条（`created` + `modified`），后端 400ms 一拍地推，
 * 前端再攒 250ms 就是「用户感觉不是卡的」和「不要把索引查穿」的折中。
 */
const RELOAD_DEBOUNCE = 250;

/** 引用类型的中文说明 */
function kindLabel(kind: string): string {
  switch (kind) {
    case 'wiki':
      return 'wiki';
    case 'md':
      return 'markdown';
    default:
      return kind;
  }
}

export function BacklinksPanel({ path, rootId, onJump, onClose }: BacklinksPanelProps) {
  const [list, setList] = useState<BacklinkRef[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 事件里只拿到「有变化」，具体要重查的仍是当前的 (rootId, path)；
  // 用 ref 读最新值，避免把 path/rootId 塞进事件订阅的依赖里反复重订阅。
  const queryRef = useRef({ path, rootId });
  queryRef.current = { path, rootId };
  const reloadRef = useRef<() => void>(() => undefined);
  // 每次重查递增；迟到的旧响应靠它丢掉，否则连改两个文件时列表会倒退回中间态。
  const tokenRef = useRef(0);

  useEffect(() => {
    const { path: p, rootId: r } = queryRef.current;
    const myToken = ++tokenRef.current;
    if (!p || !r) {
      setList([]);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);

    backend
      .backlinksGet(r, p)
      .then((refs) => {
        if (myToken === tokenRef.current) setList(refs);
      })
      .catch((e: unknown) => {
        if (myToken !== tokenRef.current) return;
        // 索引还没建好是常见情况（没搜索过），不该报错吓用户
        setError(toBackendError(e).message);
        setList([]);
      })
      .finally(() => {
        if (myToken === tokenRef.current) setLoading(false);
      });
  }, [path, rootId]);

  // MAJOR-3（第二轮审计）：面板开着时，别处的文件改了要自己刷新。
  //
  // 原来这个 effect 只依赖 `[path, rootId]` —— 面板开着、在另一个标签里把引用
  // 这篇文档的笔记改掉，回来看到的还是旧列表，得关掉面板重开才更新。
  // 现在订阅后端 `watcher_push` 推来的 `fs-changed`（不是轮询，也不是定时器）。
  useEffect(() => {
    if (!rootId) return;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const reload = () => {
      void (async () => {
        const { path: p, rootId: r } = queryRef.current;
        if (!p || !r) return;
        const myToken = ++tokenRef.current;
        try {
          const refs = await backend.backlinksGet(r, p);
          if (myToken === tokenRef.current) {
            setList(refs);
            setError(null);
          }
        } catch (e: unknown) {
          if (myToken === tokenRef.current) setError(toBackendError(e).message);
        }
      })();
    };
    reloadRef.current = reload;

    const off = backend.on('fs-changed', () => {
      // 攒一下再查：一次保存常常连发好几条事件。
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        reloadRef.current();
      }, RELOAD_DEBOUNCE);
    });

    return () => {
      if (timer !== null) clearTimeout(timer);
      off();
    };
  }, [rootId]);

  // 按来源文件分组：同一个文件里的多处引用折在一起，列表才不会太碎
  const groups = useMemo(() => {
    const m = new Map<string, BacklinkRef[]>();
    for (const r of list) {
      const arr = m.get(r.sourcePath);
      if (arr) arr.push(r);
      else m.set(r.sourcePath, [r]);
    }
    return Array.from(m.entries()).map(([sourcePath, refs]) => ({
      sourcePath,
      sourceName: refs[0]?.sourceName ?? sourcePath,
      sourceRel: refs[0]?.sourceRel ?? '',
      refs: refs.sort((a, b) => a.line - b.line),
    }));
  }, [list]);

  const total = list.length;

  return (
    <div className="m8-backlinks">
      <div className="m8-bl-head">
        <span>反向链接</span>
        {/* .m8-bl-count 是 margin-left:auto，正好把后面的关闭按钮推到最右 */}
        <span className="m8-bl-count">
          {total} 条{groups.length > 0 ? ` · ${groups.length} 个文件` : ''}
        </span>
        <button className="icon-btn" onClick={onClose} title="关闭面板" aria-label="关闭">
          ×
        </button>
      </div>

      {loading && <div className="m8-bl-empty">正在查找引用…</div>}

      {!loading && error && (
        <div className="m8-bl-empty">
          暂时读不到引用：{error}
          <br />
          <span style={{ fontSize: '11px', opacity: 0.7 }}>
            （搜索索引会在第一次搜索后建立）
          </span>
        </div>
      )}

      {!loading && !error && total === 0 && (
        <div className="m8-bl-empty">
          还没有任何文件引用它
          <br />
          <span style={{ fontSize: '11px', opacity: 0.7 }}>
            用 [[文件名]] 或 [文字](文件名.md) 就能建立引用
          </span>
        </div>
      )}

      {!loading && !error && total > 0 && (
        <div className="m8-bl-list">
          {groups.map((g) => (
            <div key={g.sourcePath}>
              <div className="m8-bl-name" title={g.sourceRel || g.sourcePath}>
                {g.sourceName}
              </div>
              {g.refs.map((r, i) => (
                <div
                  key={`${r.sourcePath}:${r.line}:${i}`}
                  className="m8-bl-item"
                  onClick={() => onJump(r)}
                  // P1-1：r.line 已经是 1 基（search.rs::backlinks 里 line: link.line + 1），
                  // 这里再 +1 会显示成「第 6 行」而实际在第 5 行。
                  title={`第 ${r.line} 行`}
                >
                  <span className="m8-bl-kind">{kindLabel(r.kind)}</span>
                  <span className="m8-bl-ctx">{r.text.trim() || `第 ${r.line} 行`}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
