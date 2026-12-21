/**
 * 命令面板（N03，Ctrl+Shift+P）。
 *
 * 所有操作都可以在这里找到，带快捷键提示。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import { useOverlay } from '@/components/useOverlay';

export interface Command {
  id: string;
  /** 显示名 */
  title: string;
  /** 分组 */
  group: string;
  /** 快捷键提示（只是显示） */
  keys?: string;
  /** 执行 */
  run: () => void;
  /** 是否可用（默认都可用） */
  enabled?: boolean;
}

export interface CommandPaletteProps {
  commands: Command[];
  onClose: () => void;
}

export function CommandPalette({ commands, onClose }: CommandPaletteProps) {
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** 焦点陷阱的圈定范围（覆盖层栈 P1-5）。 */
  const boxRef = useRef<HTMLDivElement>(null);

  const items = useMemo(() => {
    const query = q.trim().toLowerCase();
    const usable = commands;
    if (!query) return usable;
    const scored = usable
      .map((c) => {
        const hay = `${c.title} ${c.group} ${c.keys ?? ''}`.toLowerCase();
        // 简单的子序列 + 直接包含打分
        if (hay.includes(query)) {
          return { c, s: 100 - hay.indexOf(query) };
        }
        let qi = 0;
        let consec = 0;
        for (let i = 0; i < hay.length && qi < query.length; i++) {
          if (hay[i] === query[qi]) {
            qi++;
            consec++;
          }
        }
        return qi === query.length ? { c, s: consec } : null;
      })
      .filter((x): x is { c: Command; s: number } => x !== null);
    scored.sort((a, b) => b.s - a.s);
    return scored.map((x) => x.c);
  }, [q, commands]);

  // 第三轮深化审计 P1-5：`Esc` 归覆盖层栈（栈顶才消费），
  // 这样命令面板开着时按 Esc 不会连带退出专注模式/编辑模式。
  useOverlay({ id: 'command-palette', onEscape: onClose, container: () => boxRef.current });

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setIdx(0);
  }, [q]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-i="${idx}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [idx]);

  const pick = (i: number) => {
    const c = items[i];
    if (!c || c.enabled === false) return;
    onClose();
    // 让面板先关闭，再执行命令（避免命令里切面板时状态打架）
    setTimeout(() => c.run(), 30);
  };

  // 按分组显示
  const grouped = useMemo(() => {
    const m = new Map<string, { c: Command; i: number }[]>();
    items.forEach((c, i) => {
      const arr = m.get(c.group) ?? [];
      arr.push({ c, i });
      m.set(c.group, arr);
    });
    return Array.from(m.entries());
  }, [items]);

  return (
    <div className="cmd-overlay" onMouseDown={onClose}>
      <div ref={boxRef} className="cmd-box" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="cmd-input"
          placeholder="输入命令…（↑↓ 选择 · Enter 执行 · Esc 关闭）"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              // 归覆盖层栈管（P1-5）；栈顶不是本面板时让事件继续传下去
              return;
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              setIdx((i) => Math.min(i + 1, items.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setIdx((i) => Math.max(i - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(idx);
            }
          }}
          aria-label="命令面板"
        />
        <div className="cmd-list" ref={listRef}>
          {items.length === 0 && <div className="cmd-empty">没有匹配的命令</div>}
          {grouped.map(([group, list]) => (
            <div key={group} className="cmd-group">
              <div className="cmd-group-title">{group}</div>
              {list.map(({ c, i }) => (
                <div
                  key={c.id}
                  data-i={i}
                  className={`cmd-item${i === idx ? ' on' : ''}${c.enabled === false ? ' disabled' : ''}`}
                  onMouseEnter={() => setIdx(i)}
                  onClick={() => pick(i)}
                >
                  {/*
                    R7 §5.2：命令面板不再带 emoji 图标。原来每条命令前面挂一个
                    📄/📁/💾/⚙️，既跟顶栏的矢量图标是两套语言，也让面板看起来
                    像手机 App 的九宫格。分组标题已经承担了扫读的作用。
                  */}
                  <span className="cmd-title">{c.title}</span>
                  {c.keys && <span className="cmd-keys">{c.keys}</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
