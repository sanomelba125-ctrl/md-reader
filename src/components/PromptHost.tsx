/**
 * 单行输入弹窗宿主（第十五轮 F1）。
 *
 * 挂在 App 根部，全项目只有一个实例。键盘与焦点完全交给 `overlayStack`：
 *
 * - `Esc` → 取消（栈顶消费，不会穿透去退专注模式 / 编辑模式）；
 * - `Tab` / `Shift+Tab` 圈定在弹窗内部；
 * - `Enter` → 提交（在 `<input>` 上由 keydown 处理，天然只影响这一个框）。
 *
 * 为什么把状态放在 zustand store 而不是 `useState`：调用点是
 * `App.tsx` 里的普通事件回调（右键菜单的 `onClick`），需要一个
 * `await promptText(...)` 就能拿到结果的 Promise API —— 和 `confirm()`
 * 完全同一套用法，调用方不需要额外接 props。
 */

import { useEffect, useRef, useState } from 'react';

import { pushOverlay } from '@/components/overlayStack';
import { usePromptStore } from '@/components/prompt';

/**
 * 把初始值里「扩展名之前」的部分选出来。
 *
 * `笔记.md` → 选中 `笔记`；`a.b.md` → 选中 `a.b`；没有扩展名 → 全选。
 * 用 `lastIndexOf('.')` 而不是 `split`：文件名里允许出现点（`v1.2 笔记.md`），
 * 只有最后那个点才是扩展名分隔符。
 */
function stemRange(value: string): [number, number] | null {
  const dot = value.lastIndexOf('.');
  // 点在开头（`.gitignore` 那种隐藏文件）或者没有点：没有「主干」可挑
  if (dot <= 0) return null;
  return [0, dot];
}

export function PromptHost() {
  const pending = usePromptStore((s) => s.pending);
  const answer = usePromptStore((s) => s.answer);

  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  /** 记住当前是哪一次提问，避免把上一轮的值带进下一轮 */
  const idRef = useRef(-1);

  // 每次弹新的输入框：重置值、聚焦、选中
  useEffect(() => {
    if (!pending) return;
    if (idRef.current === pending.id) return;
    idRef.current = pending.id;

    const init = pending.initialValue ?? '';
    setValue(init);

    // 等 React 把值灌进 input 之后再选，否则 selectionStart 会被清掉
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      const range = pending.selectStemOnly ? stemRange(init) : null;
      if (range) el.setSelectionRange(range[0], range[1]);
      else el.select();
    });
  }, [pending]);

  // Esc 交给覆盖层栈（栈顶才消费，不会穿透）
  useEffect(() => {
    if (!pending) return;
    return pushOverlay({
      id: 'prompt-dialog',
      onEscape: () => answer(null),
      container: () => boxRef.current,
    });
  }, [pending, answer]);

  if (!pending) return null;

  /*
   * 实时校验：错误显示在输入框下方，同时禁用确认按钮。
   *
   * 空值单独判（`validate` 由调用方给，可能不检查空串 —— 比如重命名
   * 的校验器只管非法字符；空名字必须是通用的错误）。
   */
  const trimmed = value.trim();
  const customError = pending.validate ? pending.validate(trimmed) : null;
  const error = trimmed.length === 0 ? '名字不能为空' : customError;
  const canSubmit = error === null;

  const submit = (): void => {
    if (!canSubmit) return;
    answer(trimmed);
  };

  return (
    <div className="modal-wrap" onMouseDown={() => answer(null)}>
      <div
        ref={boxRef}
        className="modal prompt-modal"
        role="dialog"
        aria-modal="true"
        aria-label={pending.title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h3>{pending.title}</h3>
        <div className="m-body">
          {pending.hint && <p className="prompt-hint">{pending.hint}</p>}
          <input
            ref={inputRef}
            className="prompt-input"
            type="text"
            value={value}
            placeholder={pending.placeholder}
            aria-label={pending.title}
            aria-invalid={error !== null}
            aria-describedby={error !== null ? 'prompt-error' : undefined}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submit();
              }
            }}
          />
          {error !== null && (
            <p className="prompt-error" id="prompt-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="m-foot">
          <button className="mini-btn" onClick={() => answer(null)}>
            取消
          </button>
          <button className="mini-btn primary" onClick={submit} disabled={!canSubmit}>
            {pending.confirmLabel ?? '确定'}
          </button>
        </div>
      </div>
    </div>
  );
}
