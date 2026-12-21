import { describe, expect, it } from 'vitest';
import {
  CHUNK_TARGET_BYTES,
  CHUNK_THRESHOLD_BYTES,
  groupIntoChunks,
  splitTopLevelBlocks,
  topLevelSpans,
} from './chunk';

/**
 * 分块切分是「>300KB 文档渐进渲染」的地基：切错一个字节就会渲染出残缺 DOM。
 * 这里只测纯逻辑（不碰 DOM），重点永远是**拼回去必须与原文逐字节相同**。
 */
describe('chunk / topLevelSpans', () => {
  it('切分多个顶层块', () => {
    const html = '<h1>一</h1>\n<p>二</p>\n<pre>三</pre>';
    const spans = topLevelSpans(html);
    expect(spans).not.toBeNull();
    // 块之间的空白留在后一块的开头（拼回去仍然与原文逐字节相同）
    expect(spans?.map((s) => html.slice(s.start, s.end))).toEqual([
      '<h1>一</h1>',
      '\n<p>二</p>',
      '\n<pre>三</pre>',
    ]);
  });

  it('嵌套块只算顶层', () => {
    const html = '<div><div><p>深</p></div></div><p>浅</p>';
    const spans = topLevelSpans(html);
    expect(spans?.map((s) => html.slice(s.start, s.end))).toEqual([
      '<div><div><p>深</p></div></div>',
      '<p>浅</p>',
    ]);
  });

  it('自闭合与空元素（19 个 void 标签）不会把深度算歪', () => {
    const html = '<hr><p>甲<br>乙</p><img src="x.png"><p>丙</p>';
    const spans = topLevelSpans(html);
    expect(spans?.map((s) => html.slice(s.start, s.end))).toEqual([
      '<hr>',
      '<p>甲<br>乙</p>',
      '<img src="x.png">',
      '<p>丙</p>',
    ]);
  });

  it('属性里的 > 与引号不会提前截断标签', () => {
    const html = '<p title="a > b">文字</p><p title=\'x>y\'>二</p>';
    const spans = topLevelSpans(html);
    expect(spans?.map((s) => html.slice(s.start, s.end))).toEqual([
      '<p title="a > b">文字</p>',
      "<p title='x>y'>二</p>",
    ]);
  });

  it('raw text 元素（script/style/textarea）内部的尖括号不算标签', () => {
    const html = '<script>if (a < b) { }</script><p>后</p>';
    const spans = topLevelSpans(html);
    expect(spans?.map((s) => html.slice(s.start, s.end))).toEqual([
      '<script>if (a < b) { }</script>',
      '<p>后</p>',
    ]);
  });

  it('注释里的标签不参与深度计算', () => {
    const html = '<!-- <div> --><p>甲</p><p>乙</p>';
    const spans = topLevelSpans(html);
    // 注释不推进块的起点，所以它和前一个（这里是首个）块合并成一个 span
    expect(spans?.map((s) => html.slice(s.start, s.end))).toEqual([
      '<!-- <div> --><p>甲</p>',
      '<p>乙</p>',
    ]);
    // 但不管怎么切，拼回去必须和原文一样
    expect(spans?.map((s) => html.slice(s.start, s.end)).join('')).toBe(html);
  });

  it('自闭合写法 <br/> 也能识别', () => {
    const html = '<p>甲<br/>乙</p><p>丙</p>';
    const spans = topLevelSpans(html);
    expect(spans?.map((s) => html.slice(s.start, s.end))).toEqual(['<p>甲<br/>乙</p>', '<p>丙</p>']);
  });

  // ---- 结构畸形必须返回 null（调用方退回一次性插入，宁可慢不残缺） ----
  it('闭合标签多于打开时返回 null', () => {
    expect(topLevelSpans('<p>甲</p></div>')).toBeNull();
  });

  it('结尾深度不为 0（有未闭合标签）时返回 null', () => {
    expect(topLevelSpans('<div><p>甲</p>')).toBeNull();
  });

  it('注释没有结束符时返回 null', () => {
    expect(topLevelSpans('<!-- 没关<p>甲</p>')).toBeNull();
  });

  it('空字符串返回空数组而不是 null', () => {
    expect(topLevelSpans('')).toEqual([]);
  });

  it('纯文本（没有标签）整体算一个尾部块', () => {
    const spans = topLevelSpans('只有文字');
    // 尾部残留（markdown-it 不会产出纯文本顶层块，但兜底逻辑要一致）
    expect(spans).toEqual([{ start: 0, end: 4 }]);
  });
});

describe('chunk / splitTopLevelBlocks', () => {
  it('拼回去必须与原文完全一样', () => {
    const html = '<h1>标题</h1>\n\n<p>段落一</p>\n\n<ul>\n<li>项</li>\n</ul>\n';
    const parts = splitTopLevelBlocks(html);
    expect(parts.join('')).toBe(html);
  });

  it('块之间的空白附着到前一块（首块之前的部分单独成块）', () => {
    const html = '  <p>甲</p>\n<p>乙</p>  ';
    const parts = splitTopLevelBlocks(html);
    expect(parts.join('')).toBe(html);
    expect(parts[0]).toContain('甲');
  });

  it('结构畸形时原样返回一整块', () => {
    const html = '<p>甲</div>';
    expect(splitTopLevelBlocks(html)).toEqual([html]);
  });

  it('只有一个块时返回单元素数组', () => {
    const html = '<p>只有一块</p>';
    expect(splitTopLevelBlocks(html)).toEqual([html]);
  });

  it('空字符串返回 [""]', () => {
    expect(splitTopLevelBlocks('')).toEqual(['']);
  });

  it('中文、emoji、代理对内容不会被切坏', () => {
    const html = '<p>中文😀段落</p><p>𠮷野家</p>';
    const parts = splitTopLevelBlocks(html);
    expect(parts.join('')).toBe(html);
    expect(parts).toHaveLength(2);
  });
});

describe('chunk / groupIntoChunks', () => {
  it('按预算分组，拼回去不变', () => {
    const parts = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
    const chunks = groupIntoChunks(parts, 100);
    expect(chunks.join('')).toBe(parts.join(''));
    expect(chunks).toHaveLength(2); // 80 + 40
  });

  it('单块超预算时自己独占一块（大表格切不动）', () => {
    const big = 'x'.repeat(500);
    const chunks = groupIntoChunks(['a', big, 'b'], 100);
    expect(chunks).toContain(big);
    expect(chunks.join('')).toBe('a' + big + 'b');
  });

  it('空数组返回空数组', () => {
    expect(groupIntoChunks([])).toEqual([]);
  });

  it('默认预算就是 CHUNK_TARGET_BYTES', () => {
    const parts = ['a'.repeat(CHUNK_TARGET_BYTES), 'b'.repeat(10)];
    const chunks = groupIntoChunks(parts);
    expect(chunks).toHaveLength(2);
  });
});

describe('chunk / 常量', () => {
  it('阈值是 300KB（架构文档 §4.3 规则 5 的原文）', () => {
    expect(CHUNK_THRESHOLD_BYTES).toBe(300 * 1024);
  });

  it('单块预算明显小于阈值，否则分组没有意义', () => {
    expect(CHUNK_TARGET_BYTES).toBeLessThan(CHUNK_THRESHOLD_BYTES);
  });
});
