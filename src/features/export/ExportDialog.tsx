/**
 * 导出对话框（F30 / P2-5）。
 *
 * 第四轮审计 P1-1：补上覆盖层栈接线（此前按 Esc 关不掉弹窗、反而把底层
 * 专注/编辑模式退掉，原因见 `ShortcutsHelp.tsx` 顶部注释）。
 */

import { useRef, useState } from 'react';

import { useOverlay } from '@/components/useOverlay';
import type { ExportKind, ExportOptions } from './exportDoc';

const OPTIONS: { k: ExportKind; label: string; desc: string }[] = [
  {
    k: 'html',
    label: '独立 HTML',
    desc: '把当前渲染结果打包成单个 .html 文件，双击即可用浏览器打开，样式和代码高亮都保留。图表会先渲染完再导出。',
  },
  {
    k: 'pdf',
    label: '打印 / 另存为 PDF',
    desc: '打开系统打印对话框，在「目标打印机」里选「另存为 PDF」即可。这是最省事的 PDF 方案，不需要额外组件。',
  },
  {
    k: 'md',
    label: 'Markdown 原文',
    desc: '导出未经渲染的原始 Markdown 文本，与源文件逐字节一致（含原始换行与编码）。',
  },
  {
    k: 'clipboard',
    label: '复制正文（含格式）',
    desc: '把渲染后的正文复制到剪贴板，粘贴到 Word / 飞书 / 邮件里会保留标题、表格、代码块等格式。',
  },
];

export interface ExportDialogProps {
  onPick: (k: ExportKind, opts: ExportOptions) => void;
  onClose: () => void;
}

export function ExportDialog({ onPick, onClose }: ExportDialogProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [sel, setSel] = useState<ExportKind>('html');
  const [inlineImages, setInline] = useState(false);
  const cur = OPTIONS.find((o) => o.k === sel);

  useOverlay({
    id: 'export',
    onEscape: onClose,
    container: () => boxRef.current,
  });

  return (
    <div className="modal-wrap" onMouseDown={onClose}>
      <div
        className="modal export-modal"
        role="dialog"
        aria-modal="true"
        aria-label="导出文档"
        ref={boxRef}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>导出</h3>
        <div className="m-body">
          <div className="exp-opts">
            {OPTIONS.map((o) => (
              <button
                key={o.k}
                className={`exp-opt${sel === o.k ? ' on' : ''}`}
                onClick={() => setSel(o.k)}
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="exp-desc">{cur?.desc}</div>
          {sel === 'html' && (
            <label className="exp-check">
              <input
                type="checkbox"
                checked={inlineImages}
                onChange={(e) => setInline(e.target.checked)}
              />
              <span className="exp-check-text">
                把本地图片转成 data URL 内嵌
                <span className="exp-check-hint">
                  {' '}
                  —— 换台机器也能直接看，但文件体积会变大（图片本身越大越明显）
                </span>
              </span>
            </label>
          )}
        </div>
        <div className="m-foot">
          <button className="mini-btn" onClick={onClose}>
            取消
          </button>
          <button
            className="mini-btn primary"
            onClick={() => {
              onPick(sel, { inlineImages });
              onClose();
            }}
          >
            导出
          </button>
        </div>
      </div>
    </div>
  );
}
