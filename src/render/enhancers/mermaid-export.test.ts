/**
 * Mermaid 导出前处理测试（第六轮 R6-3 ①）。
 *
 * ## 这条测试要钉住什么
 *
 * 屏幕上的那个 `<svg>` 是被 `bindStage` 改造过的，带着三类「只对屏幕有意义」
 * 的状态，任何一个漏进导出文件都会让用户拿到坏图：
 *
 *   1. `bindStage` 第一行就 `svg.removeAttribute('height')`，宽度靠 CSS
 *      `width: 100%` 撑。序列化出去是一个**没有高度的 SVG** —— 光栅化得 0
 *      像素高，很多看图软件直接不显示。
 *   2. 用户缩放/拖拽后 `style.transform = translate(...) scale(...)` 留在元素上。
 *      原样导出等于把「当时恰好放大到 37%、往左拖了 120px」这个临时视图
 *      固化进文件，通常表现为图只剩左上角一角。
 *   3. 全屏时还会加 `style.maxWidth = 'none'`。
 *
 * 所以 `prepareSvgForExport` 必须：清掉这三样，并根据 viewBox / bbox /
 * 布局尺寸推断出一个确定的像素宽高写回去。
 *
 * jsdom 里 `getBBox` 与 `getBoundingClientRect` 都是 0，所以下面用
 * `viewBox` 分支验证主路径，用「连 viewBox 都没有」验证兜底分支。
 */

import { describe, expect, it } from 'vitest';

import { prepareSvgForExport } from '@/render/enhancers/mermaid';

/** 造一个挂在文档里的 SVG（`getBBox` 之类需要真实节点） */
function mountSvg(attrs: Record<string, string>, inner = '<text>节点</text>'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  svg.innerHTML = inner;
  document.body.appendChild(svg);
  return svg;
}

describe('prepareSvgForExport（R6-3 ①）', () => {
  it('清掉 transform / transition / max-width 这些交互痕迹', () => {
    const svg = mountSvg({ viewBox: '0 0 400 200' });
    svg.style.transform = 'translate(120px,40px) scale(0.37)';
    svg.style.transformOrigin = '0 0';
    svg.style.transition = 'transform 0.2s';
    svg.style.maxWidth = 'none';

    const { xml } = prepareSvgForExport(svg);

    expect(xml).not.toContain('translate(120px');
    expect(xml).not.toContain('scale(0.37)');
    expect(xml).not.toContain('transition');
    expect(xml).not.toContain('max-width');
    // 原始节点没被改动（导出是只读操作）
    expect(svg.style.transform).toContain('translate(120px');
  });

  it('把 bindStage 删掉的 height 补回来，并写出确定像素尺寸', () => {
    const svg = mountSvg({ viewBox: '0 0 400 200', width: '100%' });
    svg.removeAttribute('height');

    const { width, height, xml } = prepareSvgForExport(svg);

    // viewBox 400×200 + 每边 8px 边距
    expect(width).toBe(416);
    expect(height).toBe(216);
    expect(xml).toContain('width="416"');
    expect(xml).toContain('height="216"');
    // 不再是 width="100%"
    expect(xml).not.toContain('width="100%"');
    // viewBox 也扩了同样的边距，防止描边被裁
    expect(xml).toContain('viewBox="-8 -8 416 216"');
  });

  it('viewBox 有偏移量时保留原点，只在两侧加边距', () => {
    const svg = mountSvg({ viewBox: '10 20 300 100' });

    const { xml } = prepareSvgForExport(svg);

    expect(xml).toContain('viewBox="2 12 316 116"');
    expect(xml).toContain('width="316"');
    expect(xml).toContain('height="116"');
  });

  it('没有可用尺寸时落到 1200×800 兜底，绝不产出 0 宽高', () => {
    // jsdom 里 getBBox 返回全 0、getBoundingClientRect 也是 0
    const svg = mountSvg({});

    const { width, height, xml } = prepareSvgForExport(svg);

    expect(width).toBe(1200);
    expect(height).toBe(800);
    expect(xml).toContain('width="1200"');
    expect(xml).toContain('height="800"');
  });

  it('补齐 xmlns，保证文件能被独立打开', () => {
    const svg = mountSvg({ viewBox: '0 0 100 50' });

    const { xml } = prepareSvgForExport(svg);

    expect(xml).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(xml).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
  });

  it('输出带 XML 声明，中文节点保持可读', () => {
    const svg = mountSvg({ viewBox: '0 0 100 50' }, '<text>开始 → 结束</text>');

    const { xml } = prepareSvgForExport(svg);

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(xml).toContain('开始 → 结束');
  });

  it('克隆是深拷贝：只改克隆，不动屏幕上那份', () => {
    const svg = mountSvg({ viewBox: '0 0 200 100', width: '100%' });
    svg.removeAttribute('height');

    prepareSvgForExport(svg);

    // 原始节点保持 bindStage 留下的状态
    expect(svg.getAttribute('height')).toBeNull();
    expect(svg.getAttribute('width')).toBe('100%');
  });
});
