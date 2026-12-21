/**
 * 目录链接弹窗（P0-1，架构文档 §F06 第 4 条）。
 *
 * 点文档里指向目录的链接时，不该去让系统打开资源管理器目录
 * （用户的预期是「看看这个目录里有什么笔记」），
 * 这里列出该目录下的 markdown 并支持直接跳转。
 */

import { useEffect, useRef, useState } from 'react';

import { pushOverlay } from '@/components/overlayStack';

import { toBackendError } from '@/backend';
import { listDirMarkdown, revealInFolder, type DirEntry } from '@/features/links/openLink';

export interface DirListDialogProps {
  /** 目录绝对路径 */
  dirPath: string;
  onPick: (absPath: string) => void;
  onClose: () => void;
}

export function DirListDialog({ dirPath, onPick, onClose }: DirListDialogProps) {
  const [items, setItems] = useState<DirEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState('');
  /** 焦点陷阱的圈定范围（覆盖层栈 P1-5）。 */
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    void listDirMarkdown(dirPath)
      .then((list) => {
        if (alive) setItems(list);
      })
      .catch((e) => {
        if (alive) {
          setErr(toBackendError(e).message);
          setItems([]);
        }
      });
    return () => {
      alive = false;
    };
  }, [dirPath]);

  // 第三轮深化审计 P1-5：`Esc` 交给覆盖层栈统一分派（栈顶才有资格消费）。
  useEffect(
    () => pushOverlay({ id: 'dir-list', onEscape: onClose, container: () => boxRef.current }),
    [onClose],
  );

  const shown = (items ?? []).filter((it) => {
    const k = q.trim().toLowerCase();
    if (!k) return true;
    return it.name.toLowerCase().includes(k) || it.title.toLowerCase().includes(k);
  });

  return (
    <div className="modal-wrap" onMouseDown={onClose}>
      <div
        ref={boxRef}
        className="modal dir-modal"
        role="dialog"
        aria-modal="true"
        aria-label="目录内容"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>目录里的文档</h3>
        <div className="m-body">
          <div className="dir-path" title={dirPath}>
            {dirPath}
          </div>

          <input
            className="dir-search"
            placeholder="筛选文件名或标题…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoFocus
          />

          {items === null && <div className="dir-empty">正在读取…</div>}
          {err && <div className="dir-empty" style={{ color: 'var(--red)' }}>{err}</div>}
          {items !== null && !err && shown.length === 0 && (
            <div className="dir-empty">
              {items.length === 0 ? '这个目录里没有 Markdown 文档' : '没有匹配的文档'}
            </div>
          )}

          {shown.length > 0 && (
            <ul className="dir-list">
              {shown.map((it) => (
                <li key={it.path}>
                  <button
                    className="dir-item"
                    onClick={() => {
                      onPick(it.path);
                      onClose();
                    }}
                    title={it.path}
                  >
                    <span className="dir-item__name">{it.name}</span>
                    {it.title && it.title !== it.name.replace(/\.md$/i, '') && (
                      <span className="dir-item__title">{it.title}</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="m-foot">
          <button className="mini-btn" onClick={() => void revealInFolder(dirPath)}>
            在文件夹中显示
          </button>
          <button className="mini-btn primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}