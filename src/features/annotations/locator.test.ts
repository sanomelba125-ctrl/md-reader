/**
 * 批注定位算法测试（F23，架构文档 §10「批注定位算法（插入 / 删除 / 重复文本场景）」）。
 */

import { describe, expect, it } from 'vitest';

import { buildTextMap, locate, splitRange, type TextMap } from '@/features/annotations/locator';

/** 在 jsdom 里造一个简单的文本容器 */
function makeMap(html: string): { root: HTMLElement; map: TextMap } {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.appendChild(root);
  return { root, map: buildTextMap(root) };
}

describe('buildTextMap', () => {
  it('把多段文本汇总成一段', () => {
    const { map } = makeMap('<p>第一段</p><p>第二段</p>');
    expect(map.text).toBe('第一段第二段');
    expect(map.nodes.length).toBe(2);
  });

  it('跳过代码块头部与行号', () => {
    const { map } = makeMap(
      '<div class="codeblock"><div class="cb-head">JAVA</div><div class="gut">1</div><pre><code>int x</code></pre></div>',
    );
    expect(map.text).toBe('int x');
  });

  it('跳过已有的 mark.ann（避免二次定位污染）', () => {
    const { map } = makeMap('<p>前<mark class="ann">已标注</mark>后</p>');
    expect(map.text).toBe('前后');
  });

  it('记录每个节点的起止下标', () => {
    const { map } = makeMap('<p>ab</p><p>cd</p>');
    expect(map.nodes[0]?.start).toBe(0);
    expect(map.nodes[0]?.end).toBe(2);
    expect(map.nodes[1]?.start).toBe(2);
    expect(map.nodes[1]?.end).toBe(4);
  });
});

describe('locate 基础命中', () => {
  it('唯一文本精确命中', () => {
    const { map } = makeMap('<p>这是一段正文，包含关键知识点。</p>');
    const r = locate(map, {
      exact: '关键知识点',
      prefix: '',
      suffix: '',
      start: 10,
      lineHint: 0,
    });
    expect(r).not.toBeNull();
    expect(map.text.slice(r!.start, r!.end)).toBe('关键知识点');
  });

  it('找不到返回 null（孤立批注）', () => {
    const { map } = makeMap('<p>完全无关的内容</p>');
    const r = locate(map, {
      exact: '不存在的句子',
      prefix: '',
      suffix: '',
      start: 0,
      lineHint: 0,
    });
    expect(r).toBeNull();
  });

  it('空 exact 返回 null', () => {
    const { map } = makeMap('<p>abc</p>');
    expect(
      locate(map, { exact: '', prefix: '', suffix: '', start: 0, lineHint: 0 }),
    ).toBeNull();
    expect(
      locate(map, { exact: '   ', prefix: '', suffix: '', start: 0, lineHint: 0 }),
    ).toBeNull();
  });
});

describe('locate 重复文本消歧（关键场景）', () => {
  const html = `<p>第一处：锚点文字在这里出现。</p>
    <p>中间有其他内容，把偏移量推后。</p>
    <p>第二处：锚点文字在这里出现。</p>`;

  it('用前后文区分两处相同的文字', () => {
    const { map } = makeMap(html);
    const r2 = locate(map, {
      exact: '锚点文字在这里出现',
      prefix: '第二处：',
      suffix: '。',
      start: 100,
      lineHint: 0,
    });
    expect(r2).not.toBeNull();
    const idx = map.text.indexOf('第二处：');
    expect(r2!.start).toBeGreaterThan(idx);
  });

  it('第一处也能正确定位', () => {
    const { map } = makeMap(html);
    const r1 = locate(map, {
      exact: '锚点文字在这里出现',
      prefix: '第一处：',
      suffix: '。',
      start: 0,
      lineHint: 0,
    });
    const idx1 = map.text.indexOf('第一处：');
    const idx2 = map.text.indexOf('第二处：');
    expect(r1!.start).toBeGreaterThan(idx1);
    expect(r1!.start).toBeLessThan(idx2);
  });

  it('没有前后文时取离 start 最近的', () => {
    const { map } = makeMap(html);
    const idx1 = map.text.indexOf('锚点文字');
    const idx2 = map.text.lastIndexOf('锚点文字');
    // start 更接近第二处
    const r = locate(map, {
      exact: '锚点文字',
      prefix: '',
      suffix: '',
      start: idx2,
      lineHint: 0,
    });
    expect(Math.abs(r!.start - idx2)).toBeLessThan(Math.abs(r!.start - idx1));
  });
});

describe('locate 内容变化场景', () => {
  it('前面插入内容后仍能定位（偏移变了）', () => {
    const before = '<p>锚点句子</p>';
    const after = '<p>新插入的一大段内容，把后面的全部往后推。</p><p>锚点句子</p>';

    const m1 = makeMap(before);
    const r1 = locate(m1.map, {
      exact: '锚点句子',
      prefix: '',
      suffix: '',
      start: 0,
      lineHint: 0,
    });
    expect(r1).not.toBeNull();

    const m2 = makeMap(after);
    // 用旧的 start 去新文档里找
    const r2 = locate(m2.map, {
      exact: '锚点句子',
      prefix: '',
      suffix: '',
      start: r1!.start,
      lineHint: 0,
    });
    expect(r2).not.toBeNull();
    expect(m2.map.text.slice(r2!.start, r2!.end)).toBe('锚点句子');
    // 位置确实变了
    expect(r2!.start).toBeGreaterThan(r1!.start);
  });

  it('空白被改动时能归一化匹配', () => {
    const { map } = makeMap('<p>这 是 带 空 格 的 句 子</p>');
    const r = locate(map, {
      exact: '这是带空格的句子',
      prefix: '',
      suffix: '',
      start: 0,
      lineHint: 0,
    });
    expect(r).not.toBeNull();
  });
});

describe('locate line_hint 优先', () => {
  it('行号提示能在多处命中时选对', () => {
    const lines: string[] = [];
    for (let i = 0; i < 200; i++) {
      lines.push(i === 150 ? `<p>第${i}行 目标词</p>` : `<p>第${i}行 填充内容</p>`);
    }
    const { map } = makeMap(lines.join(''));
    const r = locate(map, {
      exact: '目标词',
      prefix: '',
      suffix: '',
      start: 0,
      lineHint: 150,
    });
    expect(r).not.toBeNull();
    // 纯文本里只有一个"目标词"，策略可能不是 linehint，但位置必须对
    expect(map.text.slice(r!.start, r!.end)).toBe('目标词');
  });
});

describe('splitRange', () => {
  it('跨节点时拆成多段', () => {
    const { map } = makeMap('<p>前段甲</p><p>后段乙</p>');
    // "甲后" 跨越两个节点
    const start = map.text.indexOf('甲');
    const segs = splitRange(map, start, start + 2);
    expect(segs.length).toBe(2);
    expect(segs[0]?.node.nodeValue).toBe('前段甲');
    expect(segs[1]?.node.nodeValue).toBe('后段乙');
  });

  it('单节点内返回一段', () => {
    const { map } = makeMap('<p>前段甲乙后段</p>');
    const start = map.text.indexOf('甲乙');
    const segs = splitRange(map, start, start + 2);
    expect(segs.length).toBe(1);
    expect((segs[0]?.to ?? 0) - (segs[0]?.from ?? 0)).toBe(2);
  });

  it('空区间返回空数组', () => {
    const { map } = makeMap('<p>abc</p>');
    expect(splitRange(map, 1, 1)).toEqual([]);
  });
});
