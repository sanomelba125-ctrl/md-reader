/**
 * N04 扩展语法单测：`==高亮==`、`[[wiki 链接]]`、KaTeX 公式、front-matter。
 *
 * 这些用例都是「用户真的会这么写」的形状，不是为通过而造的字符串。
 */

import { describe, expect, it } from 'vitest';
import { renderMarkdown, resetRenderCache } from '@/render';
import {
  extractFrontMatter,
  parseWikiInner,
  renderFrontMatterCard,
  wikiHref,
} from '@/render/extended';
import { expandMathPlaceholders, type MathBlock } from '@/render/math';

describe('N04 · ==高亮==', () => {
  it('单个高亮渲染成 mark.hl', () => {
    resetRenderCache();
    const { html } = renderMarkdown('这是 ==重点内容== 结尾');
    expect(html).toContain('<mark class="hl">重点内容</mark>');
  });

  it('同一段里多个高亮都能渲染', () => {
    resetRenderCache();
    const { html } = renderMarkdown('==第一处== 中间 ==第二处==');
    expect((html.match(/<mark class="hl">/g) ?? []).length).toBe(2);
    expect(html).toContain('第一处');
    expect(html).toContain('第二处');
  });

  it('不闭合的两个等号保持原样', () => {
    resetRenderCache();
    const { html } = renderMarkdown('这里只有 == 没闭合');
    expect(html).not.toContain('<mark');
    expect(html).toContain('==');
  });

  it('三个等号不当高亮用', () => {
    resetRenderCache();
    const { html } = renderMarkdown('=== 这是标题线 ===');
    expect(html).not.toContain('<mark');
  });

  it('代码块里的 == 不被高亮', () => {
    resetRenderCache();
    const { html } = renderMarkdown('```\nlet a = ==b==\n```');
    expect(html).not.toContain('<mark');
    expect(html).toContain('==b==');
  });

  it('内侧带空格的不算高亮', () => {
    resetRenderCache();
    const { html } = renderMarkdown('== 前面有空格==');
    expect(html).not.toContain('<mark');
  });

  it('不跨行', () => {
    resetRenderCache();
    const { html } = renderMarkdown('==开头\n结尾==');
    expect(html).not.toContain('<mark');
  });
});

describe('N04 · [[wiki 链接]]', () => {
  it('裸文件名渲染成 wikilink，自动补 .md', () => {
    resetRenderCache();
    const { html } = renderMarkdown('见 [[第01课]]');
    expect(html).toContain('class="wikilink"');
    expect(html).toContain('href="第01课.md"');
    expect(html).toContain('data-wiki="第01课"');
  });

  it('带显示文字用 | 分隔', () => {
    resetRenderCache();
    const { html } = renderMarkdown('见 [[第01课|第一课内容]]');
    expect(html).toContain('>第一课内容</a>');
    expect(html).toContain('href="第01课.md"');
  });

  it('带锚点生成 #锚点', () => {
    resetRenderCache();
    const { html } = renderMarkdown('见 [[第01课#equals方法]]');
    expect(html).toContain('href="第01课.md#equals方法"');
    expect(html).toContain('data-anchor="equals方法"');
  });

  it('已经带 .md 后缀不重复补', () => {
    resetRenderCache();
    const { html } = renderMarkdown('见 [[笔记.md]]');
    expect(html).toContain('href="笔记.md"');
    expect(html).not.toContain('.md.md');
  });

  it('.markdown 后缀也认', () => {
    resetRenderCache();
    const { html } = renderMarkdown('见 [[笔记.markdown]]');
    expect(html).toContain('href="笔记.markdown"');
  });

  it('空 [[ ]] 不当链接', () => {
    resetRenderCache();
    const { html } = renderMarkdown('空的 [[]] 和 [[   ]]');
    expect(html).not.toContain('wikilink');
  });

  it('代码块里的 [[ ]] 不当链接', () => {
    resetRenderCache();
    const { html } = renderMarkdown('```\narr[[0]]\n```');
    expect(html).not.toContain('wikilink');
  });

  it('parseWikiInner 解析三种形态', () => {
    expect(parseWikiInner('a')).toEqual({ target: 'a', label: 'a', anchor: '' });
    expect(parseWikiInner('a|显示')).toEqual({ target: 'a', label: '显示', anchor: '' });
    expect(parseWikiInner('a#x')).toEqual({ target: 'a', label: 'a › x', anchor: 'x' });
    expect(parseWikiInner('a#x|显示')).toEqual({ target: 'a', label: '显示', anchor: 'x' });
    expect(parseWikiInner('   ')).toBeNull();
  });

  it('wikiHref 正确处理锚点与后缀', () => {
    expect(wikiHref({ target: 'a', label: 'a', anchor: '' })).toBe('a.md');
    expect(wikiHref({ target: 'a.md', label: 'a', anchor: 'x' })).toBe('a.md#x');
  });
});

describe('N04 · KaTeX 公式', () => {
  it('行内 $…$ 生成占位容器', () => {
    resetRenderCache();
    const { html, mathBlocks } = renderMarkdown('质能方程 $E=mc^2$ 结尾');
    expect(mathBlocks.length).toBe(1);
    expect(mathBlocks[0]).toMatchObject({ tex: 'E=mc^2', display: false });
    expect(html).toContain('class="math-inline"');
    expect(html).toContain('data-math-index="0"');
  });

  it('块级 $$…$$ 生成块容器', () => {
    resetRenderCache();
    const { html, mathBlocks } = renderMarkdown('$$\n\\int_0^1 x dx\n$$');
    expect(mathBlocks.length).toBe(1);
    expect(mathBlocks[0]?.display).toBe(true);
    expect(mathBlocks[0]?.tex).toContain('\\int_0^1');
    expect(html).toContain('class="math-block"');
  });

  it('单行 $$…$$ 也识别', () => {
    resetRenderCache();
    const { mathBlocks } = renderMarkdown('$$a+b$$');
    expect(mathBlocks.length).toBe(1);
    expect(mathBlocks[0]?.tex).toBe('a+b');
    expect(mathBlocks[0]?.display).toBe(true);
  });

  it('\\(…\\) 行内与 \\[…\\] 块级', () => {
    resetRenderCache();
    const a = renderMarkdown('行内 \\(x^2\\) 结束');
    expect(a.mathBlocks.length).toBe(1);
    expect(a.mathBlocks[0]).toMatchObject({ tex: 'x^2', display: false });

    resetRenderCache();
    const b = renderMarkdown('\\[\ny = 2x\n\\]');
    expect(b.mathBlocks.length).toBe(1);
    expect(b.mathBlocks[0]).toMatchObject({ tex: 'y = 2x', display: true });
  });

  it('金额 $5 和 $10 不当公式', () => {
    resetRenderCache();
    const { mathBlocks } = renderMarkdown('价格是 $5 到 $10 之间');
    expect(mathBlocks.length).toBe(0);
  });

  it('开标记后是空白的不是公式', () => {
    resetRenderCache();
    const { mathBlocks } = renderMarkdown('这个 $ x $ 不算');
    expect(mathBlocks.length).toBe(0);
  });

  it('未闭合的 $ 保持原样', () => {
    resetRenderCache();
    const { mathBlocks, html } = renderMarkdown('孤立的 $ 符号');
    expect(mathBlocks.length).toBe(0);
    expect(html).toContain('$');
  });

  it('代码块里的 $ 不被当公式', () => {
    resetRenderCache();
    const { mathBlocks } = renderMarkdown('```sh\necho $HOME\n```');
    expect(mathBlocks.length).toBe(0);
  });

  it('多个公式各自编号', () => {
    resetRenderCache();
    const { mathBlocks } = renderMarkdown('$a$ 和 $b$ 和 $$c$$');
    expect(mathBlocks.length).toBe(3);
    expect(mathBlocks.map((m) => m.index)).toEqual([0, 1, 2]);
  });

  it('expandMathPlaceholders 正确替换两种占位符', () => {
    const out = expandMathPlaceholders('x\u0000MATHINLINE:0\u0000y\u0000MATHBLOCK:1\u0000z');
    expect(out).toContain('class="math-inline"');
    expect(out).toContain('class="math-block"');
    expect(out).not.toContain('\u0000');
  });

  it('连续两次渲染不会串数据（缓存实例复用）', () => {
    resetRenderCache();
    const a = renderMarkdown('只有 $x$ 一个');
    const b = renderMarkdown('这里有 $y$ 和 $z$ 两个');
    expect(a.mathBlocks.length).toBe(1);
    expect(b.mathBlocks.length).toBe(2);
    expect(a.mathBlocks[0]?.tex).toBe('x');
  });
});

describe('N04 · front-matter', () => {
  it('提取简单键值对并从正文剥离', () => {
    const src = '---\ntitle: 我的笔记\ntags: 复习\n---\n# 正文标题\n\n内容';
    const { body, fm } = extractFrontMatter(src);
    expect(fm).not.toBeNull();
    expect(fm?.data.title).toBe('我的笔记');
    expect(fm?.data.tags).toBe('复习');
    expect(body).not.toContain('title:');
    expect(body).toContain('# 正文标题');
  });

  it('没有 front-matter 时原样返回', () => {
    const src = '# 标题\n\n正文';
    const { body, fm } = extractFrontMatter(src);
    expect(fm).toBeNull();
    expect(body).toBe(src);
  });

  it('正文中间的水平线不误判', () => {
    const src = '# 标题\n\n---\n\n正文';
    const { fm } = extractFrontMatter(src);
    expect(fm).toBeNull();
  });

  it('未闭合的 front-matter 不吞正文', () => {
    const src = '---\ntitle: x\n\n# 正文';
    const { fm, body } = extractFrontMatter(src);
    expect(fm).toBeNull();
    expect(body).toBe(src);
  });

  it('引号值去掉引号', () => {
    const { fm } = extractFrontMatter('---\ntitle: "带引号"\n---\n正文');
    expect(fm?.data.title).toBe('带引号');
  });

  it('行尾注释被剥掉', () => {
    const { fm } = extractFrontMatter('---\ntitle: 值 # 这是注释\n---\n正文');
    expect(fm?.data.title).toBe('值');
  });

  it('BOM 开头也能识别', () => {
    const { fm } = extractFrontMatter('\uFEFF---\ntitle: x\n---\n正文');
    expect(fm?.data.title).toBe('x');
  });

  it('渲染结果里 frontMatter 与 html 都对', () => {
    resetRenderCache();
    const r = renderMarkdown('---\ntitle: 课程笔记\nauthor: 示例作者\n---\n# 第一课\n\n内容');
    expect(r.frontMatter?.data.title).toBe('课程笔记');
    expect(r.frontMatter?.data.author).toBe('示例作者');
    expect(r.html).toContain('第一课');
    expect(r.html).not.toContain('author:');
    // 剥掉 front-matter 后标题仍是 1 级
    expect(r.outline.length).toBe(1);
    expect(r.outline[0]?.level).toBe(1);
  });

  it('元信息卡片可折叠且带徽标', () => {
    const { fm } = extractFrontMatter('---\ntitle: x\ndate: 2026-11-16\n---\n正文');
    const card = renderFrontMatterCard(fm!);
    expect(card).toContain('<details class="fm-card"');
    expect(card).toContain('元信息');
    expect(card).toContain('fm-key');
    expect(card).toContain('title');
    expect(card).toContain('2026-11-16');
  });

  it('卡片对 HTML 做转义（防注入）', () => {
    const { fm } = extractFrontMatter('---\ntitle: <script>alert(1)</script>\n---\n正文');
    const card = renderFrontMatterCard(fm!);
    expect(card).not.toContain('<script>');
    expect(card).toContain('&lt;script&gt;');
  });

  /*
   * R11-P2：以下四条都是本轮新增行为。
   *
   * 前两条测数组解析（行内 `[a, b]` 与多行 `- a`），后两条测「默认折叠」。
   * 断言 `data.tags` 仍是逗号拼接串是有意为之：老代码与老测试都按字符串读，
   * 真正的数组放进了 `lists`，两条通道并存才是向后兼容。
   */
  it('R11-P2：行内数组解析进 lists，data 里仍是逗号串', () => {
    const { fm } = extractFrontMatter('---\ntags: [复习, 数据库, MySQL]\n---\n正文');
    expect(fm?.lists?.tags).toEqual(['复习', '数据库', 'MySQL']);
    // 向后兼容：老调用方读 data.tags 拿到的还是字符串
    expect(fm?.data.tags).toBe('复习, 数据库, MySQL');
  });

  it('R11-P2：多行数组解析进 lists', () => {
    const { fm } = extractFrontMatter('---\ntitle: x\ntags:\n  - 甲\n  - 乙\nauthor: 示例作者\n---\n正文');
    expect(fm?.lists?.tags).toEqual(['甲', '乙']);
    // 数组后面的普通键不能被当成数组项吞掉
    expect(fm?.data.author).toBe('示例作者');
    // 只有一个字段是数组时不要把别的键也塞进 lists
    expect(fm?.lists?.author).toBeUndefined();
  });

  it('R11-P2：卡片默认折叠（不再硬编码 open）', () => {
    const { fm } = extractFrontMatter('---\ntitle: x\ntags: [a]\n---\n正文');
    const card = renderFrontMatterCard(fm!);
    expect(card).toContain('<details class="fm-card">');
    expect(card).not.toContain('<details class="fm-card" open>');
  });

  it('R11-P2：defaultOpen 为 true 时才展开，且摘要行露出 tags 芯片', () => {
    const { fm } = extractFrontMatter('---\ntitle: x\ntags: [甲, 乙, 丙, 丁, 戊]\n---\n正文');
    const open = renderFrontMatterCard(fm!, { defaultOpen: true });
    expect(open).toContain('<details class="fm-card" open>');
    // 最多 4 枚，第 5 枚折成 +1
    expect(open).toContain('<span class="fm-tag">#甲</span>');
    expect(open).toContain('<span class="fm-tag">#丁</span>');
    expect(open).not.toContain('<span class="fm-tag">#戊</span>');
    expect(open).toContain('<span class="fm-tag fm-tag--more">+1</span>');
  });
});

describe('N04 · 扩展语法与既有功能共存', () => {
  it('旧版基础语法不受影响', () => {
    resetRenderCache();
    const r = renderMarkdown(
      '# 标题\n\n- [ ] 待办\n- [x] 完成\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst x = 1;\n```',
    );
    expect(r.outline.length).toBe(1);
    expect(r.tasks.length).toBe(2);
    expect(r.tasks[0]?.checked).toBe(false);
    expect(r.tasks[1]?.checked).toBe(true);
    expect(r.html).toContain('<table ');
    expect(r.html).toContain('<code');
  });

  /*
   * P1-6：原来的断言是 `expect(r.html.toLowerCase()).toContain('note')`——
   * 标题写着「github alerts 仍然工作」，但 `note` 这四个字母在 `<blockquote>`
   * 里那行字面量 `[!NOTE]` 里就有，所以这段测试**从来没验证过 Alerts**，
   * 连实现都没有的时候它也是绿的。审计书点名的「假断言」就是它。
   *
   * 下面换成对 DOM 结构的真断言：五类各渲染一次，逐类核对容器类名与默认标题；
   * 再单独覆盖「自定义标题」「小写不认」「普通引用不误判」「嵌套引用」三种边界。
   */
  const alertCases: Array<[string, string]> = [
    ['NOTE', '注意'],
    ['TIP', '提示'],
    ['IMPORTANT', '重要'],
    ['WARNING', '警告'],
    ['CAUTION', '小心'],
  ];

  for (const [kind, title] of alertCases) {
    it(`github alert ${kind} 渲染成 .alert-${kind.toLowerCase()} 并带中文标题`, () => {
      resetRenderCache();
      const r = renderMarkdown(`> [!${kind}]\n> 正文内容。`);
      expect(r.html).toContain(`class="alert alert-${kind.toLowerCase()}"`);
      expect(r.html).toContain(`<span class="alert-title">${title}</span>`);
      expect(r.html).toContain('正文内容。');
      // 标记本身不能漏到正文里
      expect(r.html).not.toContain('[!');
      // 不能还是普通引用
      expect(r.html).not.toContain('<blockquote');
    });
  }

  it('github alert 支持自定义标题', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!NOTE] 我自己的标题\n> 正文。');
    expect(r.html).toContain('<span class="alert-title">我自己的标题</span>');
    expect(r.html).not.toContain('注意</span>');
  });

  it('同行标记的文字被视为标题（与 GitHub 一致）', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!NOTE] 这样的句子是标题不是正文');
    expect(r.html).toContain('<span class="alert-title">这样的句子是标题不是正文</span>');
  });

  it('小写的 [!note] 不识别，保持普通引用', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!note]\n> 小写。');
    expect(r.html).toContain('<blockquote');
    expect(r.html).not.toContain('class="alert');
  });

  it('普通引用不会被误判成 alert', () => {
    resetRenderCache();
    const r = renderMarkdown('> 就是普通引用。');
    expect(r.html).toContain('<blockquote');
    expect(r.html).not.toContain('class="alert');
  });

  it('嵌套引用里只有外层变成 alert', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!NOTE]\n> 外层。\n>\n> > 内层引用。');
    expect(r.html).toContain('class="alert alert-note"');
    expect(r.html).toContain('<blockquote');
    expect(r.html).toContain('内层引用。');
    // 开闭标签必须配对，不能多出一个 </div>
    const opens = (r.html.match(/<div class="alert /g) ?? []).length;
    expect(opens).toBe(1);
  });

  it('alert 标题里的 HTML 被转义，不会注入', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!NOTE] <img src=x onerror=alert(1)>\n> 正文。');
    expect(r.html).not.toContain('<img src=x');
    expect(r.html).toContain('&lt;img');
  });

  /*
   * R11-P9：可折叠 Callout。
   *
   * GitHub 的写法是 `> [!NOTE]-`（默认收起）/ `> [!NOTE]+`（默认展开）。
   * 关键是**不带符号时输出必须一个字节都不变** —— 老笔记不该因为
   * 这轮改动而换一种 DOM。
   */
  it('R11-P9：不带符号时输出仍是原来的 div 结构', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!NOTE]\n> 正文。');
    expect(r.html).toContain('<div class="alert alert-note">');
    expect(r.html).not.toContain('<details');
    expect(r.html).not.toContain('alert-fold');
  });

  it('R11-P9：[!TIP]- 渲染成默认收起的 details', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!TIP]-\n> 收起的提示。');
    expect(r.html).toContain('<details class="alert alert-tip alert-fold">');
    expect(r.html).not.toContain('<details class="alert alert-tip alert-fold" open>');
    expect(r.html).toContain('<summary class="alert-head">');
    expect(r.html).toContain('<div class="alert-body">');
    expect(r.html).toContain('收起的提示。');
    expect(r.html).not.toContain('[!');
    // 开闭标签配对：一个 details 收，一个 details 闭合
    expect((r.html.match(/<details/g) ?? []).length).toBe(1);
    expect((r.html.match(/<\/details>/g) ?? []).length).toBe(1);
  });

  it('R11-P9：[!WARNING]+ 渲染成默认展开的 details', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!WARNING]+ 自定义标题\n> 展开的警告。');
    expect(r.html).toContain('<details class="alert alert-warning alert-fold" open>');
    expect(r.html).toContain('<span class="alert-title">自定义标题</span>');
    expect((r.html.match(/<\/details>/g) ?? []).length).toBe(1);
  });

  it('R11-P9：折叠 Callout 的标题仍然转义', () => {
    resetRenderCache();
    const r = renderMarkdown('> [!NOTE]- <b>x</b>\n> 正文。');
    expect(r.html).not.toContain('<b>x</b>');
    expect(r.html).toContain('&lt;b&gt;');
  });

  it('脚注仍然工作', () => {
    resetRenderCache();
    const r = renderMarkdown('正文[^1]\n\n[^1]: 脚注内容');
    expect(r.html).toContain('脚注内容');
  });

  it('全部 N04 语法混在一篇里都能渲染', () => {
    resetRenderCache();
    const r = renderMarkdown(
      [
        '---',
        'title: 综合测试',
        '---',
        '# 标题',
        '',
        '这是 ==重点== 和 [[另一篇]] 以及公式 $a^2+b^2=c^2$。',
        '',
        '$$',
        '\\sum_{i=1}^n i',
        '$$',
        '',
        '- [ ] 待办',
      ].join('\n'),
    );
    expect(r.frontMatter?.data.title).toBe('综合测试');
    expect(r.html).toContain('<mark class="hl">重点</mark>');
    expect(r.html).toContain('class="wikilink"');
    expect(r.mathBlocks.length).toBe(2);
    expect(r.tasks.length).toBe(1);
    expect(r.outline.length).toBe(1);
  });
});

describe('N04 · MathBlock 类型自检', () => {
  it('display 与行内标记区分正确', () => {
    resetRenderCache();
    const { mathBlocks } = renderMarkdown('$a$ 和 $$b$$');
    const inline = mathBlocks.find((m: MathBlock) => !m.display);
    const block = mathBlocks.find((m: MathBlock) => m.display);
    expect(inline?.tex).toBe('a');
    expect(block?.tex).toBe('b');
  });
});
