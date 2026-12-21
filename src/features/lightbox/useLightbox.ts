/**
 * 图片灯箱接入（F05）。
 *
 * 正文图片由 markdown-it 渲染成 `<img>`，React 不管理它们，
 * 所以这里用**事件委托**监听 `.doc` 上的点击，
 * 既能覆盖每次重渲染，也不需要给每张图单独绑事件。
 */

import { useCallback, useEffect, useState } from 'react';

export interface LightboxState {
  images: string[];
  index: number;
}

export interface UseLightboxResult {
  state: LightboxState | null;
  close: () => void;
  openAt: (index: number) => void;
  /**
   * 直接指定一组图片打开（P1-6）。
   *
   * 「全部文件」模式下用户可能在侧栏点了一个图片文件，那张图根本不在正文里，
   * 从 `.doc` 里收集图片列表什么也收不到。这里给调用方一条明路。
   */
  openImages: (images: string[]) => void;
}

/**
 * 在给定容器上委托监听图片点击。
 * @param hostRef 正文容器
 * @param enabled 是否启用（编辑模式下不启用）
 * @param deps 重渲染令牌：正文重渲染后需要重新收集图片列表
 */
export function useLightbox(enabled: boolean, deps: unknown): UseLightboxResult {
  const [state, setState] = useState<LightboxState | null>(null);

  const close = useCallback(() => setState(null), []);

  const openImages = useCallback((images: string[]) => {
    if (images.length === 0) return;
    setState({ images, index: 0 });
  }, []);

  const getHost = () => document.querySelector<HTMLElement>('.doc');

  const openAt = useCallback(
    (index: number) => {
      const host = getHost();
      if (!host) return;
      const imgs = Array.from(host.querySelectorAll<HTMLImageElement>('img')).filter(
        (im) => !im.closest('.mermaid-host') && im.src,
      );
      if (imgs.length === 0) return;
      setState({ images: imgs.map((im) => im.src), index });
    },
    [],
  );

  useEffect(() => {
    if (!enabled) {
      setState(null);
      return;
    }
    const host = getHost();
    if (!host) return;

    const onClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || t.tagName !== 'IMG') return;
      // mermaid 里的图标不放大
      if (t.closest('.mermaid-host')) return;
      e.preventDefault();
      e.stopPropagation();
      const imgs = Array.from(host.querySelectorAll<HTMLImageElement>('img')).filter(
        (im) => !im.closest('.mermaid-host') && im.src,
      );
      const idx = imgs.indexOf(t as HTMLImageElement);
      setState({ images: imgs.map((im) => im.src), index: idx < 0 ? 0 : idx });
    };

    host.addEventListener('click', onClick);
    return () => host.removeEventListener('click', onClick);
    // deps 变化（正文重渲染）后重新绑定，确保拿到的 img 列表是最新的
     
  }, [enabled, deps]);

  return { state, close, openAt, openImages };
}
