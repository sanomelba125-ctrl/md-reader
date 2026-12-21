/**
 * 由滚动位置推算当前激活的标题（F09 大纲面板）。
 *
 * 为什么不在 `OutlinePanel.tsx` 里：那个文件只该导出组件，
 * 混进普通函数会触发 react-refresh/only-export-components。
 */

import type { OutlineItem } from '@/render';

/**
 * 取「最后一个顶端已经越过阈值线的标题」作为当前标题。
 *
 * 阈值默认 80px：标题被顶栏遮住一点点时就算「读到这里了」，
 * 否则用户滚到标题下方 1px 才高亮，视觉上总是慢半拍。
 *
 * P1-1 之前用 `el.offsetTop <= scrollTop + threshold` 判断。`offsetTop` 是
 * 相对 **offsetParent** 量的，一旦正文里有 `position: relative` 的祖先
 * （或把阅读区放进别的定位上下文），这个值跟 `scrollTop` 就不是同一个坐标系，
 * 高亮会整体偏一截。现在传进滚动容器、用两者的几何位置比较，坐标系天然一致。
 *
 * 拿不到滚动容器时（老调用方、测试）退回 offsetTop 版本。
 */
export function computeActiveHeading(
  outline: OutlineItem[],
  scrollTop: number,
  threshold = 80,
  scrollEl?: HTMLElement | null,
): string | null {
  if (outline.length === 0) return null;
  const target = scrollTop + threshold;
  let active: string | null = outline[0]?.id ?? null;

  if (scrollEl) {
    const base = scrollEl.getBoundingClientRect().top;
    for (const h of outline) {
      const el = document.getElementById(h.id);
      if (!el) continue;
      const top = el.getBoundingClientRect().top - base + scrollEl.scrollTop;
      if (top <= target) active = h.id;
      else break;
    }
    return active;
  }

  for (const h of outline) {
    const el = document.getElementById(h.id);
    if (!el) continue;
    if (el.offsetTop <= target) active = h.id;
    else break;
  }
  return active;
}
