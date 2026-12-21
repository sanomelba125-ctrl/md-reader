/**
 * 覆盖层栈 + 焦点陷阱（第三轮深化审计 P1-5 / 架构主线 ④）。
 *
 * 为什么需要它
 * ------------
 * 全项目原本有 11 个地方各自 `window.addEventListener('keydown', …)` 处理 `Esc`。
 * 这些监听器全都挂在同一个目标（`window`）上，于是：
 *
 * - `stopPropagation()` 拦不住**同目标**的其它监听器（它只阻止事件继续传播到
 *   别的节点，不阻止同节点上的其它回调）—— 专注模式里打开查找条按 `Esc`，
 *   查找条关了、专注模式也退了，一次按掉两层。
 * - `stopImmediatePropagation()` 能拦住，但它依赖「谁先注册」这个隐式顺序：
 *   先挂上的那个说停就停，后挂上的完全没机会。这个顺序和 React 的组件树
 *   顺序、effect 的执行顺序、StrictMode 的双跑都纠缠在一起，改一处布局就
 *   可能让另一个浮层的 `Esc` 失效 —— 排查成本极高。
 * - 最要命的一例：编辑模式下弹出确认框（`ConfirmHost`）时按 `Esc`，
 *   确认框用 `stopPropagation()` 取消自己，`EditPane` 的监听器**照样触发**，
 *   带着未保存的草稿退出编辑模式 → 进保存确认 → 用户莫名其妙。
 *
 * 解法
 * ----
 * 只保留**一个** `window` 上的 `keydown` 捕获监听器：
 *
 *   `window.addEventListener('keydown', …, true)`
 *
 * 捕获阶段从 `window` 往下走，所以它在任何组件的冒泡监听器（包括 React 的
 * `onKeyDown`）之前执行；在这里 `stopPropagation()` 会让整个事件停止传播，
 * 后面所有监听器都收不到。于是「`Esc` 只由栈顶消费」变成一个**可以被代码
 * 直接读出来的事实**，而不是靠注册顺序碰运气。
 *
 * 浮层按打开顺序入栈，最后打开的在栈顶。`Esc` 只调栈顶那一层的
 * `onEscape`；栈空了才轮到模式类行为（专注模式、编辑模式），它们由
 * `App.tsx` 在栈空时处理。
 *
 * 焦点陷阱
 * --------
 * 入栈时记下 `document.activeElement`，出栈时还回去（元素还在文档里才还）；
 * 传入 `container` 时顺带把 `Tab` / `Shift+Tab` 圈定在容器内部，避免键盘
 * 用户 Tab 到浮层背后的正文里（视觉上看得见浮层，焦点却跑到下面去了）。
 */

/** 一层浮层。 */
interface OverlayEntry {
  /** 仅用于调试与测试断言，不参与逻辑。 */
  id: string;
  /** `Esc` 按下时做什么。 */
  onEscape: () => void;
  /** 焦点陷阱的圈定范围；省略则不圈（非模态的浮动条）。 */
  container?: () => HTMLElement | null;
  /** 入栈前的焦点，出栈时还回去。 */
  restoreFocus: Element | null;
}

export interface OverlayOptions {
  /** 调试用标识，会出现在 `overlayDepth()` 的返回值里。 */
  id?: string;
  /** `Esc` 按下时调用。 */
  onEscape: () => void;
  /**
   * 焦点圈定范围。传函数而不是元素：元素在入栈那一刻可能还没渲染好
   * （比如浮层自己就是刚挂载的），延迟到按 `Tab` 时再取才是最新的。
   */
  container?: () => HTMLElement | null;
}

const stack: OverlayEntry[] = [];

/** 单例监听器是否已安装。模块级布尔而非 `useRef`，因为栈本身也是模块级的。 */
let installed = false;

/** 焦点陷阱里算「可聚焦元素」用的选择器。 */
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[hidden]')) return false;
    // `checkVisibility` 是 Chromium 105+ 的 API，能一次性判掉 `display:none`、
    // `visibility:hidden`、`hidden` 属性这些情况。**不能用 `offsetParent` 或
    // `getClientRects()` 判可见** —— jsdom（单测环境）不做布局，两者恒为空，
    // 会把所有按钮都当成隐藏、焦点陷阱整体失效。
    const probe = el as HTMLElement & { checkVisibility?: () => boolean };
    if (typeof probe.checkVisibility === 'function') return probe.checkVisibility();
    return true;
  });
}

/** 栈顶往下找第一层带 `container` 的（非模态浮动条不参与 Tab 圈定）。 */
function trapRoot(): HTMLElement | null {
  for (let i = stack.length - 1; i >= 0; i--) {
    const el = stack[i]?.container?.();
    if (el) return el;
  }
  return null;
}

function onKeyDown(e: KeyboardEvent): void {
  const top = stack[stack.length - 1];
  if (!top) return;

  // 第四轮审计 P2-1：输入法组词期间的 `Esc` 是「取消这次候选」，
  // 归 IME 自己消费，不能顺手把浮层关掉 —— 用户按 Esc 想撤掉刚打的拼音，
  // 结果设置页整个没了，还得重新打开。`isComposing` 在 Chromium 上覆盖了
  // 组词期；`keyCode === 229` 是旧式 IME 的补充信号（部分输入法 / Safari
  // 只给 229 不给 isComposing）。
  if (e.isComposing || e.keyCode === 229) return;

  if (e.key === 'Escape') {
    // 顺序：先摘栈，再回调。回调里通常会卸载组件，卸载的清理函数又会
    // 尝试出栈 —— 先摘掉可以保证清理函数拿到的是「已经不是栈顶」，
    // 从而不会把上一层误弹。
    stack.pop();
    e.preventDefault();
    // 捕获阶段调这两个，后面所有冒泡监听器（含 React 的 onKeyDown）都收不到。
    e.stopPropagation();
    e.stopImmediatePropagation();
    try {
      top.onEscape();
    } catch (err) {
      console.error('覆盖层 onEscape 抛错', err);
    }
    restoreFocus(top);
    return;
  }

  if (e.key === 'Tab') {
    const root = trapRoot();
    if (!root) return;
    const items = focusableIn(root);
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) {
      // 浮层里没有任何可聚焦元素时别把 Tab 吃掉 —— 用户还得用键盘离开。
      return;
    }
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !root.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !root.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }
}

function restoreFocus(entry: OverlayEntry): void {
  const el = entry.restoreFocus;
  if (!el || !(el instanceof HTMLElement)) return;
  if (!el.isConnected) return;
  // `preventScroll`：还焦点不该把正文滚回去
  try {
    el.focus({ preventScroll: true });
  } catch {
    // 元素变成不可聚焦（比如出栈时它已经 disabled）就算了
  }
}

function install(): void {
  if (installed) return;
  installed = true;
  window.addEventListener('keydown', onKeyDown, true);
}

/**
 * 把一层浮层压进栈。返回出栈函数（幂等）。
 *
 * 必须在浮层挂载的 effect 里调用，并在清理函数里调用返回值 —— 清理函数
 * 是「浮层消失」的唯一汇合点（显式关闭、`Esc` 关闭、父组件卸载都经过它）。
 */
export function pushOverlay(opts: OverlayOptions): () => void {
  install();
  const entry: OverlayEntry = {
    id: opts.id ?? `overlay-${stack.length}`,
    onEscape: opts.onEscape,
    container: opts.container,
    restoreFocus: document.activeElement,
  };
  stack.push(entry);

  let popped = false;
  return () => {
    if (popped) return;
    popped = true;
    const at = stack.indexOf(entry);
    if (at < 0) return;
    stack.splice(at, 1);
    // 只有本来就是栈顶的那层才还焦点：用户先关了下面那层，焦点不该跳过去。
    if (at === stack.length) restoreFocus(entry);
  };
}

/** 当前栈深，测试与调试用。 */
export function overlayDepth(): number {
  return stack.length;
}

/**
 * 主动弹出栈顶那层（v3.2 NO-GO P1-6）。
 *
 * 为什么需要它：`Esc` 那条路径是键盘事件驱动的，而安卓的返回手势走的是
 * `window.__mdHandleBack`。原来 `MobileShell` 只写了
 * `if (overlayDepth() > 0) return true;` —— **只报告「栈不空」，不真的关掉
 * 任何东西**。于是用户在任意浮层上按返回键，界面一动不动，手感就是「返回键
 * 坏了」，只有连按两次才退出应用。
 *
 * 这里把「栈顶出栈 + 调它的 `onEscape`」这件事收成一个函数，语义与
 * `keydown` 的 `Escape` 分支完全一致（先摘栈再回调 —— 回调里卸载组件的清理
 * 函数会再尝试出栈，先摘掉才能保证它拿到的是「已经不是栈顶」）。
 *
 * @returns 有没有真的弹掉一层（栈本来就是空的话返回 `false`）
 */
export function popTopOverlay(): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  stack.pop();
  try {
    top.onEscape();
  } catch (err) {
    console.error('覆盖层 onEscape 抛错', err);
  }
  restoreFocus(top);
  return true;
}

/** 栈顶那一层的 id，测试与调试用。 */
export function overlayTopId(): string | null {
  return stack[stack.length - 1]?.id ?? null;
}

/** 清空栈（测试用；生产代码不要调）。 */
export function resetOverlays(): void {
  stack.length = 0;
}
