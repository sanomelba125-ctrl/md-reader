/**
 * 正文内容生命周期总线（第三轮审计 P1-1，架构主线 ②）。
 *
 * ## 为什么需要它
 *
 * `FindBar` 和 `Reader` 是兄弟组件（都在 `ReaderPane` 里）。查找条要在
 * `.doc` 里建文本索引，但它**拿不到** `Reader` 手里的那个 `RenderedDoc`。
 *
 * 于是出现了审计指出的时序倒挂：JSX 里 `<FindBar />` 排在 `<Reader />`
 * 前面，React 按树序跑 effect —— 切文档时 `FindBar` 的 effect 先跑，
 * 它去 `document.querySelector('.doc')` 拿到的还是**上一篇文档的 DOM**
 * （`Reader` 的渲染 effect 还没执行）。后果：
 *
 *  - 命中数是上一篇的，用户看到「3 / 3」实际这篇有 40 处；
 *  - `CSS.highlights` 里登记的 Range 指向马上要被 `replaceChildren` 掉的
 *    节点，静默消失；
 *  - 跳转落在旧节点上，滚不动。
 *
 * 光把 `<FindBar />` 挪到 `<Reader />` 后面能解决「切文档」这一种情况，
 * 但解决不了 **分块文档**：>300KB 的正文是一帧一帧补插进 `.doc` 的，
 * 索引建完以后还会继续长出新内容，用户搜不到后面那一大半，而且事后
 * 没有任何信号可以再建一次索引。
 *
 * ## 做法
 *
 * `Reader` 每次渲染完把 `RenderedDoc` 挂到总线上；`FindBar` 订阅它，
 * 并且订阅它的 `onContent`（首屏 / 补插 / 全部插完）。查找条从此只认
 * 「总线说内容变了」，不再靠 `renderToken` 猜。
 *
 * 这是一个**很窄**的总线：只存「当前正文的渲染句柄」与订阅者，
 * 不掺任何业务状态。`useScrollMemory` / `OutlinePanel` /
 * `paintAnnotations` 将来要接也是同一个入口。
 */

import type { RenderedDoc } from '@/render/pipeline';

/** 内容变化的阶段 */
export type ContentPhase = 'first' | 'more' | 'done';

export interface ContentSnapshot {
  /** 这次渲染对应的文档路径（绝对路径） */
  docPath: string;
  /** 渲染句柄（可调 `contentComplete()` / `refreshLinks()` / `cancel()`） */
  rendered: RenderedDoc;
  /** 内容是否已全部进 DOM */
  complete: boolean;
}

type Listener = (snapshot: ContentSnapshot, phase: ContentPhase | 'new') => void;

let current: ContentSnapshot | null = null;
const listeners = new Set<Listener>();
/** 当前渲染句柄的内容订阅取消函数 */
let unsubscribeRendered: (() => void) | null = null;

function emit(phase: ContentPhase | 'new'): void {
  const snap = current;
  if (!snap) return;
  // 每次都重新构造快照：`complete` 是懒查询的，不能缓存在对象里
  const fresh: ContentSnapshot = { ...snap, complete: snap.rendered.contentComplete() };
  for (const cb of [...listeners]) {
    try {
      cb(fresh, phase);
    } catch {
      // 订阅者自己的异常不能把渲染流程带崩
    }
  }
}

/**
 * 挂上「当前正文」。
 *
 * 由 `Reader` 在 `renderInto` 返回后立即调用 —— 此时 DOM 已经是新的，
 * 订阅者收到 `'new'` 就能安全地建索引。
 */
export function setActiveContent(docPath: string, rendered: RenderedDoc): void {
  unsubscribeRendered?.();
  current = { docPath, rendered, complete: rendered.contentComplete() };
  // 分块路径后续补插时由渲染管线回调通知（不再需要 MutationObserver）
  unsubscribeRendered = rendered.onContent(() => {
    emit(rendered.contentComplete() ? 'done' : 'more');
  });
  emit('new');
}

/**
 * 摘掉「当前正文」。
 *
 * 只在**确实是这一份渲染**时才清 —— 快速切文档时新的一篇可能已经挂上来了，
 * 旧渲染的清理函数不能把新的抹掉。
 */
export function clearActiveContent(rendered: RenderedDoc): void {
  if (!current || current.rendered !== rendered) return;
  unsubscribeRendered?.();
  unsubscribeRendered = null;
  current = null;
}

/** 读当前正文快照（没有时返回 null） */
export function getActiveContent(): ContentSnapshot | null {
  return current;
}

/** 订阅内容变化，返回取消订阅函数 */
export function subscribeContent(cb: Listener): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
