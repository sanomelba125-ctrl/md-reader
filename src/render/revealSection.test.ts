/**
 * 章节折叠的「展开」联动测试（R11-A5 的 D-31 与 R12-P1-5）。
 *
 * ## 这条测试要钉住什么
 *
 * 章节折叠的真实载体是**标题后继兄弟节点**上的 `data-fold-owners` +
 * `.section-folded`（CSS 里 `display: none`），标题自己只带一个 `.h-folded`
 * 类管箭头朝向。这套设计让「展开某一节」不能简单地把某个属性删掉，而要从
 * 每一个被遮住的后代身上**精确摘掉这一个 owner**（父子嵌套折叠时要留下
 * 父级那一份）。
 *
 * 这里出过两个真缺陷，用户看到的现象都是「点了没反应」：
 *
 *   - **D-31**：`revealSectionFor` 只沿 `parentElement` 往上找
 *     `data-fold-owners`。但大纲点条目时传进来的 target 正是那个标题，
 *     标题自身干干净净、`data-fold-owners` 全在后继兄弟上 → 收集 0 个
 *     owner，函数直接 return，内容纹丝不动。
 *   - 反方向：如果只删标题的 `h-folded`（改箭头），箭头会显示「已展开」
 *     而内容依然隐藏 —— 比完全没反应更迷惑。
 *
 * 另外 FindBar（R12-P1-5）与大纲跳转都依赖它：折叠章节里的命中项
 * `getBoundingClientRect()` 是 0×0，`scrollRangeIntoView` 会直接 return。
 */

import { beforeEach, describe, expect, it } from 'vitest';

import {
  applyFoldedHeadingIds,
  foldAllSections,
  getFoldedHeadingIds,
  revealSectionFor,
  setHeadingFolded,
} from '@/render/pipeline';

/**
 * 按 `decorateHeadings` 的真实产物造一份正文。
 *
 * 手写而不是走 `renderMarkdown`：这里测的是折叠后的 DOM 状态，
 * 走完整渲染只会引入 mermaid / shiki 的异步噪音，而折叠标记本来就是
 * 那套「点按钮」逻辑加上去的 —— 用 `fold()` 直接加更贴近断言意图。
 */
function mountSection(html: string): HTMLElement {
  const host = document.createElement('div');
  host.className = 'doc';
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

/**
 * 按 `.h-fold-btn` 点击的真实语义折起 `headId` 那一节。
 *
 * 逐字复刻 `pipeline.ts::foldSection`：沿 `nextElementSibling` 扫到
 * 「层级 ≤ 当前」的下一个标题为止，每个节点加 owner + class。
 */
function fold(host: HTMLElement, headId: string): void {
  const head = host.querySelector<HTMLElement>(`#${headId}`);
  if (!head) throw new Error(`no heading #${headId}`);
  head.classList.add('h-folded');
  const level = Number(head.tagName.slice(1)) || 6;
  let node: Element | null = head.nextElementSibling;
  while (node) {
    const tag = node.tagName;
    if (/^H[1-6]$/.test(tag) && Number(tag.slice(1)) <= level) break;
    const owners = new Set((node.getAttribute('data-fold-owners') ?? '').split(' ').filter(Boolean));
    owners.add(headId);
    node.setAttribute('data-fold-owners', Array.from(owners).join(' '));
    node.classList.add('section-folded');
    node = node.nextElementSibling;
  }
}

/** 某个后代的 owner 集合（排序后便于比较） */
function ownersOf(host: HTMLElement, selector: string): string[] {
  const el = host.querySelector(selector);
  if (!el) throw new Error(`no element ${selector}`);
  return (el.getAttribute('data-fold-owners') ?? '').split(' ').filter(Boolean).sort();
}

function isFolded(host: HTMLElement, selector: string): boolean {
  return host.querySelector(selector)?.classList.contains('section-folded') === true;
}

let host: HTMLElement;

beforeEach(() => {
  document.body.innerHTML = '';
  host = mountSection(
    [
      '<h2 id="sec-a">第一章</h2>',
      '<p id="a-1">第一章第一段</p>',
      '<p id="a-2">第一章第二段</p>',
      '<h2 id="sec-b">第二章</h2>',
      '<p id="b-1">第二章第一段</p>',
    ].join(''),
  );
});

describe('revealSectionFor 的两种 target（D-31）', () => {
  it('target 是普通正文：摘掉祖先身上的 owner，内容回到可见', () => {
    fold(host, 'sec-a');
    expect(isFolded(host, '#a-1')).toBe(true);

    revealSectionFor(host.querySelector('#a-1'));

    expect(isFolded(host, '#a-1')).toBe(false);
    expect(isFolded(host, '#a-2')).toBe(false);
    expect(ownersOf(host, '#a-1')).toEqual([]);
  });

  it('target 就是被折叠的那个标题：也必须展开（旧实现这里一个 owner 都收不到）', () => {
    fold(host, 'sec-a');
    expect(isFolded(host, '#a-1')).toBe(true);

    // 大纲点击传进来的正是标题元素本身
    revealSectionFor(host.querySelector('#sec-a'));

    expect(isFolded(host, '#a-1')).toBe(false);
    expect(isFolded(host, '#a-2')).toBe(false);
    // 箭头也要同步，否则界面上写「已折叠」而内容其实展开了
    expect(host.querySelector('#sec-a')?.classList.contains('h-folded')).toBe(false);
    const btn = host.querySelector<HTMLElement>('#sec-a .h-fold-btn');
    if (btn) expect(btn.getAttribute('aria-expanded')).toBe('true');
  });

  it('没被折叠的标题：展开是无副作用的空操作', () => {
    const before = host.innerHTML;
    revealSectionFor(host.querySelector('#sec-b'));
    expect(host.innerHTML).toBe(before);
  });
});

describe('revealSectionFor 的嵌套折叠（只摘自己那一份）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    host = mountSection(
      [
        '<h2 id="outer">外层</h2>',
        '<p id="o-1">外层正文</p>',
        '<h3 id="inner">内层</h3>',
        '<p id="i-1">内层正文</p>',
        '<h2 id="tail">收尾</h2>',
        '<p id="t-1">收尾正文</p>',
      ].join(''),
    );
  });

  it('先折内层再折外层，然后展开外层：内层那一份必须留下', () => {
    /*
     * 这是「单值属性做不到」的那个场景，也是这套
     * `data-fold-owners` 多值设计存在的全部理由：
     *
     *   fold(inner) → #i-1 拿到 "inner"
     *   fold(outer) → #o-1 / #inner / #i-1 各加一份 "outer"
     *   → #i-1 = "inner outer"
     *
     * 现在展开了**外层**。如果实现是把 `data-fold-owners` 整个删掉（或者
     * 用一个 `data-folded-by="outer"` 单值属性），"inner" 那份会跟着丢失，
     * 内层内容在用户没点内层的情况下自己冒出来。
     */
    fold(host, 'inner');
    fold(host, 'outer');
    expect(ownersOf(host, '#i-1')).toEqual(['inner', 'outer']);

    revealSectionFor(host.querySelector('#outer'));

    // 只摘掉 outer，inner 仍盖着
    expect(ownersOf(host, '#i-1')).toEqual(['inner']);
    expect(isFolded(host, '#i-1')).toBe(true);
    // 外层自己的正文放出来了
    expect(ownersOf(host, '#o-1')).toEqual([]);
    expect(isFolded(host, '#o-1')).toBe(false);
  });

  it('目标是内层正文元素（带齐两层 owner）：两层一起摘，内容真的可见', () => {
    /*
     * FindBar 的路径：命中在 `<p id="i-1">` 里的文字上，调用方取
     * `parentElement` 传进来。这个元素身上有完整的 `"outer inner"`，
     * 于是两层都被展开 —— 正是要的效果：用户按回车跳到命中处，
     * 那一段就必须真的看得见。
     */
    fold(host, 'outer');
    fold(host, 'inner');

    revealSectionFor(host.querySelector('#i-1'));

    expect(ownersOf(host, '#i-1')).toEqual([]);
    expect(isFolded(host, '#i-1')).toBe(false);
  });

  it('目标是内层标题（自己带外层的 owner）：两层也都能摘', () => {
    /*
     * 内层标题被外层折叠时自己也挨了 `data-fold-owners="outer"`，
     * 加上它是 `h-folded`，两条来源合起来正好凑齐两层。
     */
    fold(host, 'outer');
    fold(host, 'inner');
    expect(ownersOf(host, '#inner')).toEqual(['outer']);

    revealSectionFor(host.querySelector('#inner'));

    expect(ownersOf(host, '#i-1')).toEqual([]);
  });

  it('只折了内层时展开内层标题：只摘 inner，外层本来就没折', () => {
    fold(host, 'inner');

    revealSectionFor(host.querySelector('#inner'));

    expect(ownersOf(host, '#i-1')).toEqual([]);
    expect(ownersOf(host, '#o-1')).toEqual([]);
  });
});

describe('revealSectionFor 的输入边界', () => {
  it('null / 不在 .doc 里的元素：静默返回，不抛', () => {
    expect(() => revealSectionFor(null)).not.toThrow();
    const orphan = document.createElement('p');
    expect(() => revealSectionFor(orphan)).not.toThrow();
  });
});

/**
 * R16-4：一键折展与会话折叠记忆。
 *
 * 这一组测的全部是「大纲里点一个按钮」背后的纯函数。它们跟
 * `revealSectionFor` 共享同一套折叠载体，所以放在同一个文件里。
 */
describe('R16-4 一键折展（foldAllSections 必须留 H1）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    host = mountSection(
      [
        '<h1 id="title">文档标题</h1>',
        '<p id="lead">开篇段落</p>',
        '<h2 id="s1">第一节</h2>',
        '<p id="s1-p">第一节正文</p>',
        '<h2 id="s2">第二节</h2>',
        '<h3 id="s2-1">第二节之一</h3>',
        '<p id="s2-1-p">子节正文</p>',
      ].join(''),
    );
  });

  it('折起时只折 H2–H6，H1 与它后面的正文必须留在外面', () => {
    /*
     * 规格书 §3 Phase 2 的原话是「留 H1 折 H2–H6」。理由是不折的话
     * 整篇会缩成一行标题 —— 用户的第一反应是「内容丢了」。
     *
     * 变异验证点：把 `foldAllSections` 里的 `continue` 去掉（连 h1 一起折），
     * 这条断言立刻红：`#lead` 会带上 section-folded。
     */
    const ids = foldAllSections(host, true);

    // 返回的是「真正被改动的标题 id」（DOM 顺序），不含 h1
    expect(ids.sort()).toEqual(['s1', 's2', 's2-1']);
    expect(host.querySelector('#title')?.classList.contains('h-folded')).toBe(false);
    expect(isFolded(host, '#lead')).toBe(false);
    // H2 自己的标题必须还看得见（被折的是它后面的内容，不是它本身）
    expect(isFolded(host, '#s1')).toBe(false);
    expect(host.querySelector('#s1')?.classList.contains('h-folded')).toBe(true);
    expect(isFolded(host, '#s1-p')).toBe(true);
    /*
     * s1 的折叠范围在下一个 h2（`#s2`）处就停了 —— h3 是同级的下一章的子节，
     * 不归 s1 管。所以 `#s2-1-p` 身上的 owner 是 "s2 s2-1"（父章节 + 自己），
     * 与 s1 无关。这条断言同时钉住「foldSection 遇到同级或更高级标题就 break」。
     */
    expect(ownersOf(host, '#s2-1-p').sort()).toEqual(['s2', 's2-1']);
  });

  it('展开时不跳过任何层级（连手动折起来的 H1 也要放开）', () => {
    foldAllSections(host, true);
    // 手动再折一下 H1，模拟「用户自己折了文档标题」或上一版连 H1 都折过
    setHeadingFolded(host.querySelector('#title'), true);
    expect(isFolded(host, '#lead')).toBe(true);

    const ids = foldAllSections(host, false);

    // 返回的是「真正被改动的 id」—— 四个都折着，所以四个都在
    expect(ids.sort()).toEqual(['s1', 's2', 's2-1', 'title']);
    expect(host.querySelector('#title')?.classList.contains('h-folded')).toBe(false);
    expect(isFolded(host, '#lead')).toBe(false);
    expect(isFolded(host, '#s1-p')).toBe(false);
    expect(isFolded(host, '#s2-1-p')).toBe(false);
    // 已经全展开之后再展开一次：没有任何改动
    expect(foldAllSections(host, false)).toEqual([]);
  });

  it('对 null / 空文档：返回空数组，不抛', () => {
    expect(foldAllSections(null, true)).toEqual([]);
    expect(foldAllSections(document.createElement('div'), true)).toEqual([]);
  });
});

describe('R16-4 折叠状态的读取与恢复', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    host = mountSection(
      [
        '<h2 id="a">甲</h2>',
        '<p id="a-p">甲正文</p>',
        '<h2 id="b">乙</h2>',
        '<p id="b-p">乙正文</p>',
      ].join(''),
    );
  });

  it('getFoldedHeadingIds 只报「真折了且有 id」的标题', () => {
    setHeadingFolded(host.querySelector('#a'), true);
    expect(getFoldedHeadingIds(host)).toEqual(['a']);

    setHeadingFolded(host.querySelector('#b'), true);
    expect(getFoldedHeadingIds(host).sort()).toEqual(['a', 'b']);

    setHeadingFolded(host.querySelector('#a'), false);
    expect(getFoldedHeadingIds(host)).toEqual(['b']);
  });

  it('setHeadingFolded 对同一状态重复调用返回 false（不做无谓的 DOM 改写）', () => {
    const head = host.querySelector<HTMLElement>('#a');
    expect(setHeadingFolded(head, true)).toBe(true);
    expect(setHeadingFolded(head, true)).toBe(false);
    expect(setHeadingFolded(head, false)).toBe(true);
    expect(setHeadingFolded(head, false)).toBe(false);
  });

  it('setHeadingFolded 对非标题元素 / null / 无 id 的标题返回 false', () => {
    expect(setHeadingFolded(null, true)).toBe(false);
    expect(setHeadingFolded(host.querySelector('#a-p'), true)).toBe(false);
    const noId = document.createElement('h2');
    host.appendChild(noId);
    expect(setHeadingFolded(noId, true)).toBe(false);
    expect(noId.classList.contains('h-folded')).toBe(false);
  });

  it('applyFoldedHeadingIds 恢复上次的折叠；找不到的 id 直接跳过', () => {
    /*
     * 用户可能删掉过某一节，或者改过标题（`id` 由文本派生，改标题就换 id）。
     * 记下来的 id 里混着不存在的值是完全正常的情况，不是错误 ——
     * 抛异常会让「打开文档」整个失败。
     */
    applyFoldedHeadingIds(host, ['a', 'section-that-is-gone']);

    expect(host.querySelector('#a')?.classList.contains('h-folded')).toBe(true);
    expect(isFolded(host, '#a-p')).toBe(true);
    expect(host.querySelector('#b')?.classList.contains('h-folded')).toBe(false);
    // 返回实际生效的那些
    expect(getFoldedHeadingIds(host)).toEqual(['a']);
  });

  it('applyFoldedHeadingIds 对 null / 空数组是空操作', () => {
    expect(() => applyFoldedHeadingIds(null, ['a'])).not.toThrow();
    applyFoldedHeadingIds(host, []);
    expect(getFoldedHeadingIds(host)).toEqual([]);
  });
});
