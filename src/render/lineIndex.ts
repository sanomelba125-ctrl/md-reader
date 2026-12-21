/**
 * P1-1：按源码行号找 DOM 块。
 *
 * 架构文档 §4.3 硬性规则 3 要求每个块级元素都带 `data-line-start` /
 * `data-line-end`，§8 又要求「搜索跳转 → 找到 `data-line-start ≤ 行号 ≤ data-line-end`
 * 的块 → 滚动到该块」。这里就是那一句话的实现，统一给搜索跳转、反链跳转、
 * 批注定位、滚动锚点用同一套逻辑。
 *
 * 为什么不用「第 N 个块」的序号法：渲染层会插入 front-matter 卡片、待办统计条，
 * 代码块还会被换成 `.codeblock` 外壳，块数量和源码行数从来就不是一一对应的。
 * 之前反链跳转拿 1 基行号直接当块序号（`blocks[ref.line]`），跳到哪一块全看运气。
 */

/** 页面里所有带行号的块级元素（按文档顺序） */
const BLOCK_SELECTOR = '[data-line-start]';

function startOf(el: HTMLElement): number {
  return Number(el.dataset.lineStart ?? '0');
}

function endOf(el: HTMLElement): number {
  const v = el.dataset.lineEnd;
  return v === undefined ? startOf(el) : Number(v);
}

/**
 * 找出覆盖指定源码行（1 基）的最内层块。
 *
 * 同时命中多个时取最深的那个——外层 `ul` 覆盖 1–20 行、内层 `li` 覆盖 3–3 行，
 * 跳到第 3 行当然是找 li 更准。
 */
export function blockAtLine(root: HTMLElement, line: number): HTMLElement | null {
  const all = Array.from(root.querySelectorAll<HTMLElement>(BLOCK_SELECTOR));
  let best: HTMLElement | null = null;
  let bestDepth = -1;
  for (const el of all) {
    const s = startOf(el);
    const e = endOf(el);
    if (line < s || line > e) continue;
    let depth = 0;
    for (let p = el.parentElement; p && p !== root; p = p.parentElement) depth++;
    if (depth > bestDepth) {
      best = el;
      bestDepth = depth;
    }
  }
  return best;
}

/**
 * 找「最接近但不越过」该行的块，用于行号落在两行之间（空行）的情形。
 * 返回最后一块 start ≤ line 的块；一块都没有时返回第一块。
 */
export function nearestBlockAtLine(root: HTMLElement, line: number): HTMLElement | null {
  const hit = blockAtLine(root, line);
  if (hit) return hit;
  const all = Array.from(root.querySelectorAll<HTMLElement>(BLOCK_SELECTOR));
  if (all.length === 0) return null;
  let best: HTMLElement | null = null;
  for (const el of all) {
    if (startOf(el) <= line) best = el;
    else break;
  }
  // 文档里没有任何块起点 ≤ 目标行（行号是 1、文档第一块从 3 开始之类）→ 用第一块
  return best ?? all[0] ?? null;
}

/**
 * 滚动到指定源码行，返回是否找到了目标块。
 *
 * 顶层块（p / ul / blockquote / pre 一类）把顶边对齐到视口上方更符合阅读习惯；
 * 列表项、表格行这类「块里的块」则居中，否则用户看不到上下文。
 */
export function scrollToLine(root: HTMLElement, line: number): boolean {
  const el = nearestBlockAtLine(root, line);
  if (!el) return false;
  const blockLike = /^(P|UL|OL|BLOCKQUOTE|PRE|H[1-6]|DIV|TABLE)$/.test(el.tagName);
  el.scrollIntoView({ block: blockLike ? 'start' : 'center', behavior: 'auto' });
  return true;
}

/**
 * 读出滚动容器的「阅读锚点」：当前视口顶部对应的源码行 + 块内偏移比例。
 *
 * 架构文档 §8 要求用「最近可见块的 `data-line-start` + 块内偏移」恢复位置，
 * 比例只作兜底——因为文件改过之后块序号会整体错位，行号却基本对得上。
 */
export interface ReadAnchor {
  /** 源码行号（1 基）；没有可用行号时为 0 */
  line: number;
  /** 该块为 0 时，视口顶部落在块内的比例（0–1） */
  frac: number;
}

export function readLineAnchor(scrollEl: HTMLElement, root: HTMLElement): ReadAnchor {
  const top = scrollEl.scrollTop;
  const scrollTop = scrollEl.getBoundingClientRect().top;
  let best: HTMLElement | null = null;
  let bestTop = -Infinity;
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(BLOCK_SELECTOR))) {
    const t = el.getBoundingClientRect().top - scrollTop + top;
    if (t <= top + 1 && t > bestTop) {
      bestTop = t;
      best = el;
    }
  }
  if (!best) {
    // 视口还在第一块上方（刚打开、还没滚动）
    const first = root.querySelector<HTMLElement>(BLOCK_SELECTOR);
    return { line: first ? startOf(first) : 0, frac: 0 };
  }
  const h = Math.max(1, best.offsetHeight);
  const frac = Math.min(1, Math.max(0, (top - bestTop) / h));
  return { line: startOf(best), frac };
}

/** 把 `readLineAnchor` 的结果换算回 scrollTop */
export function anchorToScrollTop(
  scrollEl: HTMLElement,
  root: HTMLElement,
  anchor: ReadAnchor,
): number | null {
  if (!anchor.line) return null;
  const el = nearestBlockAtLine(root, anchor.line);
  if (!el) return null;
  const top = scrollEl.scrollTop;
  const scrollTop = scrollEl.getBoundingClientRect().top;
  const elTop = el.getBoundingClientRect().top - scrollTop + top;
  return elTop + anchor.frac * Math.max(1, el.offsetHeight);
}
