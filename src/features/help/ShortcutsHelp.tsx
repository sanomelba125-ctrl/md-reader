/**
 * 快捷键帮助（F31）。
 *
 * 第四轮审计 P1-1：这里以前只有 `role="dialog" aria-modal="true"`，**没有**
 * 接入覆盖层栈。`App.tsx` 删掉 `anyModalOpen` 之后，按 Esc 时栈是空的，
 * 事件冒泡到 `view.zenExit` 把底层专注模式退掉了，这个弹窗自己却没关。
 * 现在入栈，栈顶独占 Esc；`container` 让 Tab 圈在弹窗内，关窗自动回焦。
 */

import { useRef } from 'react';

import { useOverlay } from '@/components/useOverlay';
import { SHORTCUT_GROUPS } from '@/features/help/shortcuts';

export interface ShortcutsHelpProps {
  onClose: () => void;
}

export function ShortcutsHelp({ onClose }: ShortcutsHelpProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);

  useOverlay({
    id: 'shortcuts-help',
    onEscape: onClose,
    container: () => boxRef.current,
  });

  return (
    <div className="modal-wrap" onMouseDown={onClose}>
      <div
        className="modal shortcuts-modal"
        role="dialog"
        aria-modal="true"
        aria-label="快捷键"
        ref={boxRef}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>快捷键</h3>
        <div className="m-body">
          <div className="sc-grid">
            {SHORTCUT_GROUPS.map((g) => (
              <div key={g.group} className="sc-group">
                <div className="sc-group-title">{g.group}</div>
                {g.items.map((it) => (
                  <div key={`${g.group}-${it.keys}`} className="sc-row">
                    <kbd>{it.keys}</kbd>
                    <span>{it.desc}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
        <div className="m-foot">
          <button className="mini-btn primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}
