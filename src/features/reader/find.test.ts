/**
 * 正文查找的纯逻辑单测（P1-6 · 阅读区 Ctrl+F）。
 *
 * 这一层的价值在于它完全脱离 DOM 事件和 React：给定一段 HTML，
 * 能不能把「拼成一份可搜的纯文本」「块边界不被粘成一个词」
 * 「跨节点命中」「全词匹配对中文有效」这几件容易出错的事做对，
 * 都可以直接断言，不用起 WebView。
 */

import { describe, expect, it } from 'vitest';

import {
  MAX_MATCHES,
  buildFindIndex,
  compileQuery,
  escapeRegExp,
  matchesToRanges,
  runFind,
  type FindOptions,
} from '@/features/reader/find';

const PLAIN: FindOptions = { regex: false, wholeWord: false };

function host(html: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'doc';
  el.innerHTML = html;
  return el;
}

function texts(index: ReturnType<typeof buildFindIndex>, q: string, opts = PLAIN): string[] {
  const r = runFind(index, q, opts);
  return r.matches.map(([s, e]) => index.text.slice(s, e));
}

describe('escapeRegExp', () => {
  it('把正则元字符转义成字面量', () => {
    expect(escapeRegExp('a.b*c')).toBe('a\\.b\\*c');
    expect(escapeRegExp('(x)[y]{z}')).toBe('\\(x\\)\\[y\\]\\{z\\}');
    expect(escapeRegExp('$5 + 10^2')).toBe('\\$5 \\+ 10\\^2');
  });

  it('普通文字原样返回', () => {
    expect(escapeRegExp('普通文字 123')).toBe('普通文字 123');
  });
});

describe('buildFindIndex', () => {
  it('把行内元素里的文本拼成连续文本（跨节点能命中）', () => {
    const idx = buildFindIndex(host('<p>hello <strong>world</strong>!</p>'));
    expect(idx.text).toBe('hello world!');
    expect(idx.pieces).toHaveLength(3);
    expect(texts(idx, 'hello world')).toEqual(['hello world']);
  });

  it('块边界之间插分隔符，不会把两块粘成一个词', () => {
    const idx = buildFindIndex(host('<p>ab</p><p>cd</p>'));
    // 两块之间没有真实字符，但必须有分隔，否则 "abcd" 会误命中
    expect(idx.text).toBe('ab\ncd');
    expect(texts(idx, 'abcd')).toEqual([]);
    expect(texts(idx, 'cd')).toEqual(['cd']);
  });

  it('分隔符不映射到任何文本节点（不会把 Range 定位到不存在的偏移）', () => {
    const idx = buildFindIndex(host('<p>ab</p><p>cd</p>'));
    // 索引里第二个节点的起点必须等于 "ab\n" 的长度 3
    expect(idx.pieces[1]!.start).toBe(3);
    // 所有节点覆盖的文字长度之和 = 去掉分隔符后的长度
    const covered = idx.pieces.reduce((n, p) => n + p.node.data.length, 0);
    expect(covered).toBe(idx.text.replace(/\n/g, '').length);
  });

  it('跳过代码块的外壳（行号、语言标签、按钮）', () => {
    const idx = buildFindIndex(
      host(
        '<div class="codeblock">' +
          '<div class="cb-head"><span>java</span><button>复制</button></div>' +
          '<div class="gut">1<br>2</div>' +
          '<pre><code>int a = 1;</code></pre>' +
          '<div class="cb-foot">展开全部</div>' +
          '</div>',
      ),
    );
    expect(idx.text).toContain('int a = 1;');
    expect(idx.text).not.toContain('java');
    expect(idx.text).not.toContain('复制');
    expect(idx.text).not.toContain('展开全部');
  });

  it('<br> 当作分隔符', () => {
    const idx = buildFindIndex(host('<p>ab<br>cd</p>'));
    expect(texts(idx, 'abcd')).toEqual([]);
    expect(texts(idx, 'cd')).toEqual(['cd']);
  });

  it('表格单元格之间也算块边界', () => {
    const idx = buildFindIndex(host('<table><tr><td>甲</td><td>乙</td></tr></table>'));
    expect(texts(idx, '甲乙')).toEqual([]);
  });

  it('空文档返回空索引', () => {
    const idx = buildFindIndex(host(''));
    expect(idx.text).toBe('');
    expect(idx.pieces).toHaveLength(0);
  });
});

describe('compileQuery', () => {
  it('非正则模式下元字符当字面量', () => {
    const c = compileQuery('a.b', PLAIN);
    expect(c.re).not.toBeNull();
    expect('a.b').toMatch(c.re!);
    expect('axb').not.toMatch(c.re!);
  });

  it('正则模式下按语法解释', () => {
    const c = compileQuery('a.b', { regex: true, wholeWord: false });
    expect('axb').toMatch(c.re!);
  });

  it('正则写错了返回中文错误而不是抛异常', () => {
    const c = compileQuery('a(', { regex: true, wholeWord: false });
    expect(c.re).toBeNull();
    expect(typeof c.error).toBe('string');
    expect(c.error!.length).toBeGreaterThan(0);
  });

  it('全词匹配对中文有效（\\b 做不到这点）', () => {
    // 中文没有空格分词，\b 只认 ASCII，`\b笔记\b` 在「做笔记时」里也会命中
    const idx = buildFindIndex(host('<p>做笔记时随手写</p><p>这篇笔记不错</p>'));
    const loose = texts(idx, '笔记');
    expect(loose).toHaveLength(2);
    const strict = texts(idx, '笔记', { regex: false, wholeWord: true });
    // 「做笔记时」左边是「做」，右边是「时」——都是字母类，不算全词
    expect(strict).toEqual([]);
  });

  it('全词匹配对英文有效', () => {
    const idx = buildFindIndex(host('<p>concat cat category</p>'));
    expect(texts(idx, 'cat')).toHaveLength(3);
    expect(texts(idx, 'cat', { regex: false, wholeWord: true })).toEqual(['cat']);
  });

  it('全词匹配允许两侧是标点或空白', () => {
    const idx = buildFindIndex(host('<p>用 cat, 还有 cat。以及 (cat)</p>'));
    expect(texts(idx, 'cat', { regex: false, wholeWord: true })).toHaveLength(3);
  });
});

describe('runFind', () => {
  it('空查询词返回空结果，不报错', () => {
    const idx = buildFindIndex(host('<p>abc</p>'));
    expect(runFind(idx, '', PLAIN)).toEqual({ error: null, matches: [], truncated: false });
  });

  it('大小写不敏感', () => {
    const idx = buildFindIndex(host('<p>Hello hello HELLO</p>'));
    expect(texts(idx, 'hello')).toHaveLength(3);
  });

  it('返回的是索引里的偏移，可用于还原原文', () => {
    const idx = buildFindIndex(host('<p>一二三一二三</p>'));
    expect(runFind(idx, '一二', PLAIN).matches).toEqual([
      [0, 2],
      [3, 5],
    ]);
  });

  it('命中数超过上限就截断，并置 truncated', () => {
    const idx = buildFindIndex(host(`<p>${'a'.repeat(MAX_MATCHES + 20)}</p>`));
    const r = runFind(idx, 'a', PLAIN);
    expect(r.truncated).toBe(true);
    expect(r.matches).toHaveLength(MAX_MATCHES);
  });

  it('零长度匹配不会死循环', () => {
    const idx = buildFindIndex(host('<p>bbb</p>'));
    const r = runFind(idx, 'a*', { regex: true, wholeWord: false });
    expect(r.error).toBeNull();
    expect(r.matches).toEqual([]);
  });

  it('正则捕获与字符类能用', () => {
    const idx = buildFindIndex(host('<p>case1 case22 case333</p>'));
    expect(texts(idx, 'case\\d+', { regex: true, wholeWord: false })).toEqual([
      'case1',
      'case22',
      'case333',
    ]);
  });

  it('正则写错时 error 有值、matches 为空', () => {
    const idx = buildFindIndex(host('<p>abc</p>'));
    const r = runFind(idx, '[', { regex: true, wholeWord: false });
    expect(r.error).not.toBeNull();
    expect(r.matches).toEqual([]);
    expect(r.truncated).toBe(false);
  });
});

describe('matchesToRanges', () => {
  it('同一节点内的命中映射成单节点 Range', () => {
    const idx = buildFindIndex(host('<p>前言目标后记</p>'));
    const ranges = matchesToRanges(idx, runFind(idx, '目标', PLAIN).matches);
    expect(ranges).toHaveLength(1);
    const r = ranges[0]!;
    expect(r.startContainer).toBe(r.endContainer);
    expect(r.toString()).toBe('目标');
  });

  it('跨节点的命中映射成跨节点 Range（不拼 DOM 也能选中）', () => {
    const idx = buildFindIndex(host('<p>前半<strong>中间</strong>后半</p>'));
    const q = '半中间后';
    const ranges = matchesToRanges(idx, runFind(idx, q, PLAIN).matches);
    expect(ranges).toHaveLength(1);
    const r = ranges[0]!;
    expect(r.startContainer).not.toBe(r.endContainer);
    expect(r.toString()).toBe(q);
  });

  it('多块命中各自成一个 Range', () => {
    const idx = buildFindIndex(host('<p>标记</p><p>无关</p><p>标记</p>'));
    const ranges = matchesToRanges(idx, runFind(idx, '标记', PLAIN).matches);
    expect(ranges).toHaveLength(2);
    expect(ranges.map((r) => r.toString())).toEqual(['标记', '标记']);
  });

  it('命中的是块尾时，结束偏移落在节点末尾而不是分隔符上', () => {
    const idx = buildFindIndex(host('<p>ab</p><p>cd</p>'));
    const ranges = matchesToRanges(idx, runFind(idx, 'ab', PLAIN).matches);
    expect(ranges).toHaveLength(1);
    expect(ranges[0]!.toString()).toBe('ab');
  });

  it('空索引不产生 Range', () => {
    const idx = buildFindIndex(host(''));
    expect(matchesToRanges(idx, [])).toEqual([]);
  });
});