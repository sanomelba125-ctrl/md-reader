/**
 * 滚动位置锚定（F18）。
 *
 * 为什么不用「scrollTop / (scrollHeight - clientHeight)」这个原始比例：
 * 正文里的 Mermaid、图片、KaTeX 都是打开后异步渲染的，`scrollHeight`
 * 在最初几百毫秒里会从「瞬态高度」涨到「最终高度」。用瞬态高度算出来的
 * 比例会系统性偏大，等页面排版稳定后再按这个比例还原，位置就会整体往下
 * 漂移上千像素。
 *
 * P1-1 之前这里用「第几个顶层块 + 块内偏移」来编码，比原始比例稳，但仍有
 * 一个硬伤：**块的数量会变**。渲染层会插入 front-matter 卡片和待办统计条，
 * 代码块还会被换成 `.codeblock` 外壳——同一个文件改过内容再打开，块序号就
 * 整体错位了。
 *
 * 现在按架构文档 §8 第 5 条改成「源码行号 + 块内偏移」：行号是文件自身的
 * 属性，块怎么增删都不影响它。对外仍然只暴露一个 [0,1] 的 ratio（进度记录
 * 的表结构没变，老数据也能继续用），只是这个 ratio 的含义从「块序号比例」
 * 换成了「行号比例」，因此老数据恢复出来的位置最多差几行，不会整体偏移。
 */

import {
  anchorToScrollTop,
  nearestBlockAtLine,
  readLineAnchor,
} from '@/render/lineIndex';

/** 取正文宿主（渲染器把 markdown 渲染进 `.doc`） */
function docHostOf(scrollEl: HTMLElement): HTMLElement | null {
  return scrollEl.querySelector<HTMLElement>('.doc');
}

/** 元素在滚动内容里的纵向偏移 */
function contentTop(el: HTMLElement, scrollEl: HTMLElement): number {
  return el.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
}

/** 顶层内容块列表（markdown 渲染后的直接子元素，数量稳定） */
function blocksOf(host: HTMLElement): HTMLElement[] {
  return Array.from(host.children).filter((c): c is HTMLElement => c instanceof HTMLElement);
}

/** 正文里最大的源码行号；没有行号属性（纯文本预览、老渲染结果）时返回 0 */
function totalLinesOf(host: HTMLElement): number {
  let max = 0;
  host.querySelectorAll<HTMLElement>('[data-line-end]').forEach((el) => {
    const v = Number(el.dataset.lineEnd ?? '0');
    if (v > max) max = v;
  });
  return max;
}

/**
 * 把当前滚动位置编码成 [0,1] 的比例。
 * 正文里没有行号信息时退回老的「块序号比例」，再没有就退回原始滚动比例。
 */
export function readAnchorRatio(scrollEl: HTMLElement): number {
  const host = docHostOf(scrollEl);
  const top = scrollEl.scrollTop;
  const max = Math.max(1, scrollEl.scrollHeight - scrollEl.clientHeight);
  if (!host) return top / max;

  const total = totalLinesOf(host);
  if (total > 0) {
    const a = readLineAnchor(scrollEl, host);
    if (a.line > 0) return Math.min(1, Math.max(0, (a.line - 1 + a.frac) / total));
  }

  const blocks = blocksOf(host);
  if (blocks.length === 0) return top / max;
  let i = 0;
  for (let k = 0; k < blocks.length; k++) {
    const bk = blocks[k];
    if (!bk) continue;
    if (contentTop(bk, scrollEl) <= top + 1) i = k;
    else break;
  }
  const b = blocks[i];
  if (!b) return top / max;
  const bh = Math.max(1, b.offsetHeight);
  const frac = Math.min(1, Math.max(0, (top - contentTop(b, scrollEl)) / bh));
  return (i + frac) / blocks.length;
}

/**
 * 把比例换算回 scrollTop。
 * 块还没布局完（高度为 0）时也能给出合理值，调用方可以反复调用做校正。
 */
export function anchorRatioToScrollTop(scrollEl: HTMLElement, ratio: number): number {
  const max = Math.max(1, scrollEl.scrollHeight - scrollEl.clientHeight);
  const r = Math.min(1, Math.max(0, ratio));
  const host = docHostOf(scrollEl);
  if (!host) return r * max;

  const total = totalLinesOf(host);
  if (total > 0) {
    const line = Math.max(1, Math.round(r * total));
    const hit = anchorToScrollTop(scrollEl, host, {
      line,
      frac: r * total - (line - 1),
    });
    if (hit !== null) return Math.min(max, Math.max(0, hit));
    const el = nearestBlockAtLine(host, line);
    if (el) return Math.min(max, Math.max(0, contentTop(el, scrollEl)));
  }

  const blocks = blocksOf(host);
  if (blocks.length === 0) return r * max;
  const pos = r * blocks.length;
  const i = Math.min(blocks.length - 1, Math.max(0, Math.floor(pos)));
  const frac = pos - i;
  const b = blocks[i];
  if (!b) return r * max;
  const bh = Math.max(1, b.offsetHeight);
  const want = contentTop(b, scrollEl) + frac * bh;
  return Math.min(max, Math.max(0, want));
}
