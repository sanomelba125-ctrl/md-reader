/**
 * 确认框宿主组件（P0-1 / P0-5）。
 *
 * 挂在 App 根部，全局只有一个实例。
 *
 * 第三轮深化审计 P1-5：`Esc` 交给 `overlayStack` 统一分派，不再自己挂
 * `window` 监听 —— 确认框是最典型的「打开时正好还有别的监听器在旁边」
 * 的场景（编辑模式下：`EditPane` 的 `Esc` 兜底也在 `window` 上），
 * 旧实现用 `stopPropagation()` 拦不住同目标的另一个监听器，按 `Esc` 取消
 * 一次确认框会把编辑模式一起退掉。
 */

import { useEffect, useRef } from 'react';

import { useConfirmStore } from '@/components/confirm';
import { pushOverlay } from '@/components/overlayStack';

export function ConfirmHost() {
  const pending = useConfirmStore((s) => s.pending);
  const answer = useConfirmStore((s) => s.answer);

  const btnRefs = useRef(new Map<string, HTMLButtonElement>());
  const boxRef = useRef<HTMLDivElement | null>(null);

  // 焦点与键盘：Enter 走默认按钮，Esc 取消
  useEffect(() => {
    if (!pending) return;
    btnRefs.current.get(pending.focusValue)?.focus();

    // `Esc` / `Tab` 圈定交给覆盖层栈（栈顶才有资格消费）
    const pop = pushOverlay({
      id: 'confirm',
      onEscape: () => answer(pending.cancelValue),
      container: () => boxRef.current,
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter') return;
      // 不拦 textarea/input 里的回车
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;
      e.preventDefault();
      e.stopPropagation();
      answer(pending.focusValue);
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      pop();
    };
  }, [pending, answer]);

  if (!pending) return null;

  return (
    <div className="modal-wrap" onMouseDown={() => answer(pending.cancelValue)}>
      <div
        ref={boxRef}
        className={`modal confirm-modal${pending.danger ? ' danger' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={pending.title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>{pending.title}</h3>
        <div className="m-body">{pending.body}</div>
        <div className="m-foot">
          {pending.choices.map((c) => (
            <button
              key={c.value}
              ref={(el) => {
                if (el) btnRefs.current.set(c.value, el);
                else btnRefs.current.delete(c.value);
              }}
              className={`mini-btn${
                c.variant === 'danger' ? ' danger' : c.variant === 'primary' ? ' primary' : ''
              }`}
              onClick={() => answer(c.value)}
            >
              {c.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
