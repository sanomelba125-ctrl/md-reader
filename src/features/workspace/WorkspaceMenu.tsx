/**
 * 命名工作区菜单（P1-6）。
 *
 * 为什么单独做一个组件：
 *   第三轮深化审计点名的两个「规格里有、界面没有」的东西之一就是多命名工作区。
 *   后端 `store.rs` 早就有 `workspace_save` / `workspace_list` / `workspace_switch`
 *   / `workspace_delete`，`stores/workspace.ts` 也早就把它们包成了 action，
 *   但整个 `src/` 里**一个调用按钮都没有** —— 用户根本不知道有这个功能。
 *
 * 交互设计上的几个取舍：
 *   1. **不用下拉 `<select>`**：工作区要显示「几个根」和「当前」，还要能删，
 *      `<option>` 里放按钮是做不到的。
 *   2. **保存/另存为用应用内输入框**，不用 `window.prompt`（Tauri WebView 会
 *      阻塞事件循环，CDP 也会直接挂住）。
 *   3. **删除要二次确认**，且当前工作区禁止删除（后端也会拒，两边口径一致）。
 *   4. 切换后如果有根在磁盘上不见了，先在菜单里如实标出来（`missing` 字段），
 *      切换完成后由调用方弹一条 toast —— 静默少一个根是最糟的。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { WorkspaceInfo } from '@/backend';
import { Icon } from '@/components/Icon';
import { pushOverlay } from '@/components/overlayStack';

export interface WorkspaceMenuProps {
  /** 已保存的命名工作区（按最近使用倒序） */
  workspaces: WorkspaceInfo[];
  /** 当前正在用的那个（可能是 null：还没保存过） */
  activeId: string | null;
  /** 当前内存里挂着的根数（用于菜单标题） */
  rootCount: number;
  onSave: (name?: string) => Promise<void>;
  /**
   * 另存为**新**工作区（P1-6）。
   *
   * 刻意和 `onSave` 分开：`onSave` 是 upsert，传新名字只是改名，
   * 库里还是只有一条记录；「多个命名工作区」必须走这条。
   */
  onCreate: (name: string) => Promise<void>;
  onSwitch: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  /** 关闭菜单（点外部、按 Esc、选完一项） */
  onClose: () => void;
}

export function WorkspaceMenu(props: WorkspaceMenuProps) {
  const { workspaces, activeId, rootCount, onSave, onCreate, onSwitch, onDelete, onClose } = props;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  /** 正在输入新名字（null = 没在输入） */
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  /** 待确认删除的 id（null = 没有待确认） */
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);

  /** Esc / 焦点陷阱交给覆盖层栈（P1-5）—— 它会吃掉 Esc 并只关掉最上面这层 */
  useEffect(() => {
    return pushOverlay({
      id: 'workspace-menu',
      onEscape: onClose,
      container: () => boxRef.current,
    });
  }, [onClose]);

  /** 点外部关闭。用 `pointerdown` 而不是 `click`：菜单项自己的 click 已经
      处理完了，再叠一个冒泡顺序问题不值得。 */
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const box = boxRef.current;
      const target = e.target;
      if (!box || !(target instanceof Node)) return;
      if (!box.contains(target)) onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [onClose]);

  useEffect(() => {
    if (!naming) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [naming]);

  const beginNaming = useCallback(() => {
    const cur = workspaces.find((w) => w.id === activeId);
    setNaming(true);
    setName(cur ? `${cur.name} 副本` : '');
  }, [workspaces, activeId]);

  const commitName = useCallback(async () => {
    const n = name.trim();
    if (!n || busy) return;
    setBusy(true);
    try {
      // 走「新建」而不是「保存」：输入名字的这条路径是「另存为」，
      // 复用 `onSave` 只会把当前工作区改名，库里还是只有一条。
      await onCreate(n);
      setNaming(false);
      onClose();
    } finally {
      setBusy(false);
    }
  }, [name, busy, onCreate, onClose]);

  const doSwitch = useCallback(
    async (id: string) => {
      if (busy || id === activeId) {
        onClose();
        return;
      }
      setBusy(true);
      try {
        await onSwitch(id);
        onClose();
      } finally {
        setBusy(false);
      }
    },
    [busy, activeId, onSwitch, onClose],
  );

  const doDelete = useCallback(
    async (id: string) => {
      if (busy) return;
      setBusy(true);
      try {
        await onDelete(id);
        setPendingDelete(null);
      } finally {
        setBusy(false);
      }
    },
    [busy, onDelete],
  );

  return (
    <div
      ref={boxRef}
      className="ws-menu"
      role="menu"
      aria-label="命名工作区"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && naming) {
          e.preventDefault();
          void commitName();
        }
      }}
    >
      <div className="ws-menu-head">
        <span className="ws-menu-title">工作区</span>
        <span className="ws-menu-sub">{rootCount} 个根目录</span>
      </div>

      {workspaces.length === 0 && !naming && (
        <div className="ws-menu-empty">
          还没有保存过工作区。
          <br />
          把常用的几个文件夹加进来之后保存一次，下次一键就能恢复。
        </div>
      )}

      <div className="ws-menu-list">
        {workspaces.map((w) => {
          const active = w.id === activeId;
          const deleting = pendingDelete === w.id;
          return (
            <div key={w.id} className={`ws-row${active ? ' on' : ''}`} role="none">
              <button
                className="ws-pick"
                role="menuitem"
                disabled={busy}
                onClick={() => void doSwitch(w.id)}
                title={w.roots.map((r) => r.path).join('\n') || '这个工作区还没有根目录'}
              >
                <span className="ws-name">{w.name}</span>
                <span className="ws-meta">
                  {w.roots.length} 个根
                  {active ? ' · 当前' : ''}
                </span>
              </button>
              {deleting ? (
                <span className="ws-confirm">
                  <button
                    className="mini-btn danger"
                    disabled={busy}
                    onClick={() => void doDelete(w.id)}
                  >
                    删除
                  </button>
                  <button className="mini-btn" onClick={() => setPendingDelete(null)}>
                    取消
                  </button>
                </span>
              ) : (
                <button
                  className="ws-del"
                  disabled={busy || active}
                  onClick={() => setPendingDelete(w.id)}
                  title={active ? '这是当前正在用的工作区，先切换到别的再删' : `删除「${w.name}」`}
                  aria-label={active ? '当前工作区不能删除' : `删除工作区 ${w.name}`}
                >
                  ×
                </button>
              )}
            </div>
          );
        })}
      </div>

      {naming ? (
        <div className="ws-naming">
          <input
            ref={inputRef}
            className="ws-input"
            value={name}
            placeholder="给这个工作区起个名字"
            aria-label="工作区名字"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setNaming(false);
              }
            }}
          />
          <button
            className="mini-btn primary"
            disabled={busy || name.trim() === ''}
            onClick={() => void commitName()}
          >
            保存
          </button>
          <button className="mini-btn" onClick={() => setNaming(false)}>
            取消
          </button>
        </div>
      ) : (
        <div className="ws-actions">
          <button
            className="ws-act"
            role="menuitem"
            disabled={busy || rootCount === 0}
            onClick={() => void onSave().then(onClose)}
            title="把当前的根目录组重新存进当前工作区"
          >
            <Icon name="download" size={13} /> 保存当前
          </button>
          <button
            className="ws-act"
            role="menuitem"
            disabled={busy || rootCount === 0}
            onClick={beginNaming}
            title="用当前根目录组另存成一个新工作区"
          >
            <Icon name="plus" size={13} /> 另存为…
          </button>
        </div>
      )}
    </div>
  );
}
