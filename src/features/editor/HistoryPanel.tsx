/**
 * 历史版本面板（F29）。
 *
 * 列出某个文件的历史备份，可以预览、载入编辑器。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { backend, toBackendError, type BackupEntry } from '@/backend';
import { pushOverlay } from '@/components/overlayStack';
import { toast } from '@/components/toast';

export interface HistoryPanelProps {
  /** 当前文件绝对路径 */
  path: string;
  /** 载入到编辑器 */
  onLoad: (content: string) => void;
  onClose: () => void;
}

export function HistoryPanel({ path, onLoad, onClose }: HistoryPanelProps) {
  const [list, setList] = useState<BackupEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<{ name: string; text: string } | null>(null);
  /** 预览框的 DOM 节点，供覆盖层栈做焦点圈定（P1-5）。 */
  const previewRef = useRef<HTMLDivElement | null>(null);

  // 第三轮深化审计 P1-5：预览是一个模态浮层，`Esc` 必须由覆盖层栈分派，
  // 否则历史面板开着预览时按 `Esc`，面板自己的关闭逻辑会和别人抢。
  useEffect(() => {
    if (!preview) return;
    return pushOverlay({
      id: 'history-preview',
      onEscape: () => setPreview(null),
      container: () => previewRef.current,
    });
  }, [preview]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const items = await backend.historyList(path);
      setList(items);
    } catch (e) {
      toast.err('读取历史失败：' + toBackendError(e).message);
      setList([]);
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  const openPreview = useCallback(async (b: BackupEntry) => {
    try {
      const text = await backend.historyRead(b.file);
      setPreview({ name: b.at, text });
    } catch (e) {
      toast.err('预览失败：' + toBackendError(e).message);
    }
  }, []);

  return (
    <div className="history-panel">
      <div className="outline-head">
        <span className="outline-title">历史版本</span>
        <span className="outline-count">{list.length}</span>
        <span className="outline-spacer" />
        <button className="icon-btn" onClick={onClose} title="关闭" aria-label="关闭">
          ×
        </button>
      </div>
      <div className="history-body">
        {loading && <div className="outline-empty">读取中…</div>}
        {!loading && list.length === 0 && (
          <div className="outline-empty">
            这个文件还没有历史备份。
            <br />
            <br />
            每次保存或勾选待办前，都会把旧内容备份到
            <code> &lt;数据目录&gt;/history/ </code>，每个文件最多保留 40 份。
          </div>
        )}
        {list.map((b) => (
          <div
            key={b.file}
            className="history-item"
            onClick={() => void openPreview(b)}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void openPreview(b);
            }}
          >
            <span className="history-time">{b.at}</span>
            <span className="history-size">{Math.max(1, Math.round(b.size / 1024))} KB</span>
            <span className="history-act">预览</span>
          </div>
        ))}
      </div>

      {preview && (
        <div className="modal-wrap">
          <div
            ref={previewRef}
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label="历史版本预览"
          >
            <h3>历史版本 · {preview.name}</h3>
            <div className="m-body">
              <div className="preview-box">{preview.text.slice(0, 20000)}</div>
            </div>
            <div className="m-foot">
              <button className="mini-btn" onClick={() => setPreview(null)}>
                关闭
              </button>
              <button
                className="mini-btn primary"
                onClick={() => {
                  onLoad(preview.text);
                  setPreview(null);
                }}
              >
                载入编辑器
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
