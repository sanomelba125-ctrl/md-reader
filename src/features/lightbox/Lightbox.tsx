/**
 * 图片灯箱（F05）。
 *
 * 规格：点图片放大、可缩放/拖动、Esc 关闭、左右箭头切换同页图片。
 *
 * R11-P6 补了三件阅读时常做的事：旋转 90°（横拍的手机照片）、复制图片
 * （贴到聊天窗口里）、双击在 1:1 与 2× 之间来回。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { pushOverlay } from '@/components/overlayStack';
import { Icon } from '@/components/Icon';
import { copyImageToClipboard } from '@/features/lightbox/copyImage';

export interface LightboxProps {
  /** 同页所有图片的 src */
  images: string[];
  /** 打开时的索引 */
  index: number;
  onClose: () => void;
}

const MIN_SCALE = 0.2;
const MAX_SCALE = 8;
/** 双击放大到的倍数 */
const DOUBLE_CLICK_SCALE = 2;

export function Lightbox({ images, index, onClose }: LightboxProps) {
  const [i, setI] = useState(index);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [rotate, setRotate] = useState(0);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  /** 焦点陷阱的圈定范围（覆盖层栈 P1-5）。 */
  const boxRef = useRef<HTMLDivElement | null>(null);

  const cur = images[i] ?? '';
  const total = images.length;

  const reset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    // 旋转是「这张图正不正」的属性，换图/复位都该清零
    setRotate(0);
  }, []);

  const go = useCallback(
    (delta: number) => {
      if (total < 2) return;
      setI((v) => ((v + delta) % total + total) % total);
      reset();
    },
    [total, reset],
  );

  useEffect(() => {
    reset();
  }, [i, reset]);

  /** 旋转不累计到 360 之后一直涨 —— 到 360 就归零，`%` 同理 */
  const rotate90 = useCallback(() => {
    setRotate((r) => (r + 90) % 360);
  }, []);

  const copyImage = useCallback(() => {
    if (!cur) return;
    void copyImageToClipboard(cur);
  }, [cur]);

  // 键盘
  //
  // 第三轮深化审计 P1-5：`Esc` 交给覆盖层栈统一分派（栈顶才有资格消费），
  // 其余快捷键仍走本地监听 —— 它们不该被栈拦，灯箱开着时按 ←/→ 就该翻页。
  useEffect(() => {
    const pop = pushOverlay({
      id: 'lightbox',
      onEscape: onClose,
      container: () => boxRef.current,
    });
    return pop;
  }, [onClose]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 栈顶不是灯箱时（比如上面又开了确认框）这里什么都不做
        return;
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        go(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        go(1);
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        setScale((s) => Math.min(MAX_SCALE, s * 1.25));
      } else if (e.key === '-') {
        e.preventDefault();
        setScale((s) => Math.max(MIN_SCALE, s / 1.25));
      } else if (e.key === '0') {
        e.preventDefault();
        reset();
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        rotate90();
      } else if ((e.key === 'c' || e.key === 'C') && (e.ctrlKey || e.metaKey)) {
        // Ctrl+C 复制图片本身（不是当前选中文本）—— 灯箱开着时用户
        // 想带走的显然是这张图
        e.preventDefault();
        copyImage();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go, reset, rotate90, copyImage]);

  const onWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    setScale((s) => Math.max(MIN_SCALE, Math.min(MAX_SCALE, s * factor)));
  };

  return (
    <div
      ref={boxRef}
      className="lb-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="图片查看"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="lb-top">
        <span className="lb-count">
          {i + 1} / {total}
        </span>
        <span className="lb-scale">{Math.round(scale * 100)}%</span>
        {rotate !== 0 && <span className="lb-scale lb-rot">{rotate}°</span>}
        <span className="lb-spacer" />
        <button
          className="icon-btn"
          onClick={() => setScale((s) => Math.max(MIN_SCALE, s / 1.25))}
          title="缩小 (-)"
          aria-label="缩小"
        >
          −
        </button>
        <button
          className="icon-btn"
          onClick={() => setScale((s) => Math.min(MAX_SCALE, s * 1.25))}
          title="放大 (+)"
          aria-label="放大"
        >
          +
        </button>
        <button className="icon-btn" onClick={reset} title="原始大小 (0)" aria-label="原始大小">
          1:1
        </button>
        <button
          className="icon-btn"
          onClick={rotate90}
          title="旋转 90° (r)"
          aria-label="旋转 90°"
        >
          <Icon name="rotateCw" size={14} />
        </button>
        <button className="icon-btn" onClick={copyImage} title="复制图片 (Ctrl+C)" aria-label="复制图片">
          <Icon name="copy" size={14} />
        </button>
        <button className="icon-btn" onClick={onClose} title="关闭 (Esc)" aria-label="关闭">
          ×
        </button>
      </div>

      {total > 1 && (
        <button className="lb-nav lb-prev" onClick={() => go(-1)} title="上一张 (←)" aria-label="上一张">
          ‹
        </button>
      )}

      <div
        className={`lb-stage${dragging ? ' dragging' : ''}`}
        onWheel={onWheel}
        onMouseDown={(e) => {
          dragRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
          setDragging(true);
        }}
        onMouseMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          setOffset({ x: d.ox + (e.clientX - d.x), y: d.oy + (e.clientY - d.y) });
        }}
        onMouseUp={() => {
          dragRef.current = null;
          setDragging(false);
        }}
        onMouseLeave={() => {
          dragRef.current = null;
          setDragging(false);
        }}
      >
        {cur && (
          <img
            src={cur}
            alt=""
            className="lb-img"
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale}) rotate(${rotate}deg)`,
            }}
            draggable={false}
            onDoubleClick={() => {
              // 1:1 附近 → 放大到 2×；已经放大了 → 回 1:1。
              // 用 0.05 容差而不是严格等于 1，因为滚轮缩放是乘出来的。
              if (Math.abs(scale - 1) < 0.05) {
                setScale(DOUBLE_CLICK_SCALE);
              } else {
                reset();
              }
            }}
          />
        )}
      </div>

      {total > 1 && (
        <button className="lb-nav lb-next" onClick={() => go(1)} title="下一张 (→)" aria-label="下一张">
          ›
        </button>
      )}
    </div>
  );
}
