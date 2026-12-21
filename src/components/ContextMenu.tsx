/**
 * 全站统一的右键菜单（第十一轮 §5 / R11-S6-FE）。
 *
 * 为什么要有这个文件
 * ------------------
 * 第七轮给标签栏补过一个内联的右键菜单（`TabBar.tsx` 里那套 `menu` state +
 * `.ctx-menu` DOM），但正文、文件树、本机面板、最近列表**一处都没有** ——
 * 这些地方右键弹的是 WebView2 自己的菜单（「检查 / 查看源代码 / 重新加载」），
 * 在一个套壳桌面应用里出现浏览器菜单，等于把「这是网页」贴在用户脸上。
 *
 * 那段内联实现有三个问题，正好是抽成组件的三个理由：
 *
 *  1. **Esc 不归覆盖层栈管**。它在菜单容器上挂 `onKeyDown`，而 `Esc` 是在
 *     `window` 上派发的 —— 焦点在正文里时按 `Esc`，React 的合成事件根本到不了
 *     那个容器，于是「菜单关不掉、专注模式却退了」。这里改用 `pushOverlay`，
 *     `Esc` 只消费栈顶那一层（见 `overlayStack.ts` 的长注释）。
 *  2. **没有视口钳位**。菜单在右边缘右键就溢出窗口，得靠拖窗口去看。
 *  3. **没有键盘导航**。鼠标能用，键盘用户用不了。
 *
 * 设计取舍
 * --------
 * - **单实例**：菜单永远只有一份（`openContextMenu` 是模块级函数，不是 hook）。
 *   右键本身就意味着「上一次的菜单我不管了」，多实例只会互相叠。
 * - **不用 Portal**：菜单挂在 `document.body` 下，`position: fixed` 用视口坐标。
 *   既躲开了各个容器的 `overflow: hidden`（侧栏和阅读区都有），也不用管
 *   React 树的层级。
 * - **宽高不写死**：`max-width` 只兜底长路径，实际尺寸靠 `getBoundingClientRect()`
 *   量 —— 菜单项文案长度差别很大（「复制绝对路径」vs「用外部程序打开」）。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { pushOverlay } from '@/components/overlayStack';

/** 一条菜单项。 */
export type ContextMenuItem =
  | {
      /** 分隔线。相邻两条分隔线不会重复渲染。 */
      sep: true;
    }
  | {
      sep?: false;
      label: string;
      /** 右侧灰字提示，比如快捷键或路径。 */
      hint?: string;
      /** 危险动作（删除、覆盖）用红色。 */
      danger?: boolean;
      disabled?: boolean;
      onClick: () => void;
    };

export interface ContextMenuState {
  /** 视口坐标（`clientX` / `clientY`，不是 `pageX`）。 */
  x: number;
  y: number;
  items: ContextMenuItem[];
}

/** 菜单离开视口边缘至少留这么多像素。 */
const EDGE = 8;

/** 当前打开的菜单；模块级保证单实例。 */
let current: ContextMenuState | null = null;
let notify: ((next: ContextMenuState | null) => void) | null = null;

/**
 * 在视口坐标处打开右键菜单。
 *
 * 从任意 DOM 事件处理器里调（`e.clientX` / `e.clientY` 直接传进来即可）。
 * 调用方**不需要**自己管关闭 —— 点外部、`Esc`、选中某一项都会自动关。
 *
 * 为什么这两个函数和组件放在同一个文件里（而非拆成 `contextMenuStore.ts`）：
 * 它们共用一个模块级的 `current` 与 `notify`，拆开后调用方要同时 import 两条
 * 路径，而「菜单数据」和「菜单渲染」本来就是一件事。代价只是开发期的 Fast
 * Refresh 退化成整页刷新（改这个文件时），生产构建完全不受影响 —— 比为了一个
 * 开发期便利把职责拆散更划算。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function openContextMenu(state: ContextMenuState): void {
  current = state;
  notify?.(state);
}

/** 关掉当前菜单（没有就什么都不做）。 */
// eslint-disable-next-line react-refresh/only-export-components
export function closeContextMenu(): void {
  current = null;
  notify?.(null);
}

/**
 * 菜单本体。挂在 `App.tsx` 最外层，整个应用只渲染一个。
 *
 * 返回 `null` 表示没打开 —— 用 `useState` 而不是直接读模块变量，
 * 是为了让 React 知道要重渲染。
 */
export function ContextMenuHost(): React.JSX.Element | null {
  const [menu, setMenu] = useState<ContextMenuState | null>(current);
  const boxRef = useRef<HTMLDivElement | null>(null);
  /** 键盘高亮的下标（`-1` = 没有）。鼠标移动会重置它。 */
  const [active, setActive] = useState(-1);

  // 订阅模块级状态。`notify` 是单例回调，后挂的覆盖先挂的 ——
  // 宿主只有一个，所以这里不用担心覆盖问题。
  useEffect(() => {
    notify = setMenu;
    // 挂载前可能已经有人调过 openContextMenu，补一次同步
    setMenu(current);
    return () => {
      if (notify === setMenu) notify = null;
    };
  }, []);

  // `Esc` 归覆盖层栈：只关菜单，不会再顺带退掉专注模式。
  useEffect(() => {
    if (!menu) return;
    const pop = pushOverlay({ id: 'app-ctx-menu', onEscape: closeContextMenu });
    return pop;
  }, [menu]);

  /**
   * 换菜单时把键盘高亮清掉（R12-P2-3）。
   *
   * `active` 是「上一次那份菜单里高亮到第几项」，换一份菜单后那个下标指向
   * 的是**另一条**命令 —— 用户按 ↑ 之前先按 Enter，执行的就是新菜单里恰好
   * 落在同一位置的那条（可能是「用外部程序打开」这种有副作用的）。跟着清掉
   * 才对得上「刚打开，什么都没选」的直觉。
   */
  useEffect(() => {
    setActive(-1);
  }, [menu]);

  /**
   * 视口钳位：量出真实尺寸再摆位置。
   *
   * 必须是 `useLayoutEffect`（R12-P2-3）：菜单第一次渲染时 `left/top` 还是
   * CSS 里的默认值（(0,0) 附近），`useEffect` 在**浏览器绘制之后**才跑 ——
   * 于是每次右键都会先在左上角闪一帧再跳到鼠标处。`useLayoutEffect` 在绘制
   * 前同步执行，量完写 `style` 后直接以最终位置首次绘制，不给中间帧。
   */
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || !menu) return;
    const r = box.getBoundingClientRect();
    const maxLeft = window.innerWidth - r.width - EDGE;
    const maxTop = window.innerHeight - r.height - EDGE;
    box.style.left = `${Math.max(EDGE, Math.min(menu.x, maxLeft))}px`;
    box.style.top = `${Math.max(EDGE, Math.min(menu.y, maxTop))}px`;
  }, [menu]);

  // 点击外部关闭。用 `mousedown` 而不是 `click`：
  // 右键菜单在别处按下鼠标那一刻就该消失，不等鼠标抬起。
  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      const box = boxRef.current;
      if (box && e.target instanceof Node && box.contains(e.target)) return;
      closeContextMenu();
    };
    // 捕获阶段监听，避免被正文里的 `preventDefault` 吞掉
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [menu]);

  // 滚轮 / 窗口尺寸变化时关掉：菜单是视口坐标定位的，
  // 页面一滚它就脱离了自己描述的那一行，留着只会误导。
  useEffect(() => {
    if (!menu) return;
    const close = () => closeContextMenu();
    window.addEventListener('resize', close);
    window.addEventListener('wheel', close, { passive: true });
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('wheel', close);
    };
  }, [menu]);

  /** 可点项的下标（跳过分隔线与禁用项）。 */
  const enabledIndexes = useCallback((): number[] => {
    if (!menu) return [];
    const out: number[] = [];
    menu.items.forEach((it, i) => {
      if (!it.sep && !it.disabled) out.push(i);
    });
    return out;
  }, [menu]);

  const run = useCallback((it: ContextMenuItem) => {
    if (it.sep || it.disabled) return;
    closeContextMenu();
    // 先关菜单再执行：动作往往要弹对话框或改文档，
    // 让菜单先消失能避免「点了没反应」的错觉。
    it.onClick();
  }, []);

  // 上下方向键 + Enter。挂在 `window` 冒泡阶段：菜单不是模态框，
  // 不需要抢在别人前面 —— 但要在菜单开着时拦住方向键，否则正文会滚动。
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      const list = enabledIndexes();
      if (list.length === 0) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        const at = list.indexOf(active);
        const nextAt = at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length;
        setActive(list[nextAt] ?? -1);
        return;
      }
      if (e.key === 'Enter' && active >= 0) {
        const it = menu.items[active];
        if (it) {
          e.preventDefault();
          run(it);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, active, enabledIndexes, run]);

  if (!menu) return null;

  return (
    <div
      className="ctx-menu ctx-menu--global"
      role="menu"
      aria-label="操作菜单"
      ref={boxRef}
      // 别让菜单内部的按下事件冒到 document 的「点外部关闭」逻辑
      onMouseDown={(e) => e.stopPropagation()}
    >
      {menu.items.map((it, i) => {
        if (it.sep) {
          // 相邻分隔线折叠成一条，避免调用方拼菜单时留下双线
          const prev = menu.items[i - 1];
          if (!prev || prev.sep) return null;
          return <div className="ctx-sep" key={`sep-${i}`} />;
        }
        const cls = [
          active === i ? 'on' : '',
          it.danger ? 'danger' : '',
          it.disabled ? 'disabled' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return (
          <button
            key={`${it.label}-${i}`}
            role="menuitem"
            type="button"
            className={cls || undefined}
            disabled={it.disabled}
            onMouseEnter={() => setActive(i)}
            onClick={() => run(it)}
          >
            <span className="ctx-label">{it.label}</span>
            {it.hint ? <span className="ctx-hint">{it.hint}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
