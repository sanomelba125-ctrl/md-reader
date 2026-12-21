/**
 * 正文查找的纯逻辑层（P1-6 · 阅读区 Ctrl+F）。
 *
 * 为什么要分成「索引 + 匹配 + 映射回 DOM」三步：
 *  - 匹配本身是字符串操作，跟 DOM 无关，可以单独跑单测（`find.test.ts`）；
 *  - 高亮不能改 DOM。阅读区的内容是渲染管线一次性写进 `.doc` 的，
 *    React 只持有这个容器的引用、不持有里面的节点，但如果查找条自己去
 *    包 `<mark>`，就会跟 `paintAnnotations`（批注高亮也是 `<mark>`）、
 *    `decorateHeadings`、`useScrollMemory` 抢同一批节点，
 *    滚动位置和批注定位都会乱。所以高亮走 CSS Custom Highlight API
 *    （`CSS.highlights`），只登记 Range，一个节点都不动。
 *
 * 三段之间的数据是「拼接后的纯文本 + 每段文本节点在其中的起始偏移」。
 * 拼接时会插入 `\n` 当作分隔符，避免把相邻两个块的尾巴和头部粘成一个词
 * （不然搜 "abcd" 会在 `<p>ab</p><p>cd</p>` 里误命中）。
 */

/** 这些是渲染管线注入的交互外壳，不属于正文，查找时要跳过 */
const SKIP_SELECTOR = [
  '.cb-head', // 代码块语言标签 + 复制/换行按钮
  '.cb-foot', // 代码块「展开全部」
  '.gut', // 代码块行号列
  '.mermaid-bar', // 图表工具条
  '.mfs-bar', // 图表全屏工具条
  '.anchor-btn', // 标题锚点按钮
  '.task-stat', // 待办统计条
  '.ann-mark-menu', // 批注气泡菜单
].join(', ');

/**
 * 块级标签。用来判断「两个文本节点之间要不要插分隔符」。
 *
 * 刻意用标签名而不是 `getComputedStyle().display`：
 *  - 查找是同步路径，每个文本节点都算一次样式会很慢（几千个文本节点）；
 *  - jsdom 里的 computed display 不可靠，单测会跟真实浏览器不一致。
 */
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIALOG', 'DIV', 'DL',
  'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4',
  'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION',
  'SUMMARY', 'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);

/** 拼接后的正文里，一段文本节点的位置 */
export interface FindPiece {
  node: Text;
  /** 这段文本在 `FindIndex.text` 里的起始下标 */
  start: number;
}

export interface FindIndex {
  /** 所有文本节点按文档顺序拼起来，块边界处补 `\n` */
  text: string;
  pieces: FindPiece[];
}

export interface FindOptions {
  /** 用正则语法解释查询词 */
  regex: boolean;
  /** 全词匹配（中英混排下用「字母/数字/下划线」当词边界） */
  wholeWord: boolean;
  /**
   * 区分大小写（R11-P5）。
   *
   * 默认关：读笔记时搜 `Redis` 也想搜到 `redis`，这是绝大多数时候的期望。
   * 真要找「首字母大写那个标识符」才打开。
   */
  caseSensitive?: boolean;
}

export interface FindResult {
  /** 正则写错时的提示，正常为 null */
  error: string | null;
  /** 命中的区间，`[start, end)`，下标对应 `FindIndex.text` */
  matches: Array<[number, number]>;
  /** 命中数超过上限被截断了 */
  truncated: boolean;
}

/** 命中上限。一份几千行的文档搜「的」能命中上万次，全画出来只会卡住主线程 */
export const MAX_MATCHES = 3000;

/** 把字符串里的正则元字符转义掉（非正则模式下按字面量搜） */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 遍历 `root` 下的文本节点，拼成一份可搜索的索引。
 *
 * `root` 一般是阅读区的 `.doc`。
 */
export function buildFindIndex(root: Element): FindIndex {
  const pieces: FindPiece[] = [];
  let text = '';
  const st = { sep: false };

  const walk = (el: Element): void => {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3) {
        const node = child as Text;
        const data = node.data;
        if (data.length === 0) continue;
        if (st.sep && text.length > 0) {
          // 分隔符本身不映射到任何节点：它只负责让块边界两侧不会被粘成一个词
          text += '\n';
        }
        st.sep = false;
        pieces.push({ node, start: text.length });
        text += data;
        continue;
      }
      if (child.nodeType !== 1) continue;
      const e = child as Element;
      if (e.tagName === 'BR') {
        st.sep = true;
        continue;
      }
      if (e.matches(SKIP_SELECTOR)) continue;
      walk(e);
      // 一个块结束后，下一个文本节点必须跟它隔开
      if (BLOCK_TAGS.has(e.tagName)) st.sep = true;
    }
  };

  walk(root);
  return { text, pieces };
}

/** 一个字符是不是「词字符」（字母 / 数字 / 下划线） */
const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;

/**
 * 取 `i` 之前的一个完整字符（可能是代理对）。
 *
 * 不能直接 `text[i-1]`：emoji、生僻字是 UTF-16 代理对，
 * 只取半个会出现「孤立代理」，`\p{L}` 测出来是假，
 * 于是「😀cat」这种会被误判成词边界。
 */
function charBefore(text: string, i: number): string | undefined {
  if (i <= 0) return undefined;
  const lo = text.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = text.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(i - 2, i);
  }
  return text.slice(i - 1, i);
}

/** 取 `i` 处的一个完整字符（可能是代理对） */
function charAt(text: string, i: number): string | undefined {
  if (i >= text.length) return undefined;
  const hi = text.charCodeAt(i);
  if (hi >= 0xd800 && hi <= 0xdbff && i + 1 < text.length) {
    const lo = text.charCodeAt(i + 1);
    if (lo >= 0xdc00 && lo <= 0xdfff) return text.slice(i, i + 2);
  }
  return text.slice(i, i + 1);
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR_RE.test(ch);
}

/**
 * 全词匹配的真判断：命中区间两边都不能紧挨着词字符。
 *
 * 为什么不写成 `(?<![\p{L}\p{N}_])(?:body)(?![\p{L}\p{N}_])` 塞进正则：
 *  - `\p{L}` 这类 Unicode 属性转义**只在带 `u` 标志时才生效**，
 *    不然 `[\p{L}\p{N}_]` 会被当成字面量字符类 `[p{L}p{N}_]`
 *    （只匹配 p、{、L、}、N、_ 六个字符），全词匹配静默失效；
 *  - 而给用户输入的正则统一加 `u` 又会让一部分原本合法的写法
 *    （`\-`、`[\w-]` 之类）直接抛 `Invalid regular expression`。
 *
 * 所以词边界改成手工判码点，两边的诉求都不牺牲。
 * 也不能用 `\b`：它只认 ASCII 单词字符，对中文完全不起作用
 * （`\b笔记\b` 在「做笔记时」里照样命中）。
 */
function wholeWordOk(text: string, start: number, end: number): boolean {
  return !isWordChar(charBefore(text, start)) && !isWordChar(charAt(text, end));
}

/** 编译查询词。返回正则或者一句中文错误提示。 */
export function compileQuery(
  query: string,
  opts: FindOptions,
): { re: RegExp; error: null } | { re: null; error: string } {
  const body = opts.regex ? query : escapeRegExp(query);
  try {
    // 全词匹配的边界条件由 runFind 逐条判码点（见 wholeWordOk），
    // 这里只负责「按字面量还是按正则」与「大小写敏不敏感」
    return { re: new RegExp(body, opts.caseSensitive ? 'g' : 'gi'), error: null };
  } catch (e) {
    return { re: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 在索引上跑一遍匹配。查询词为空时返回空结果（不是错误）。 */
export function runFind(index: FindIndex, query: string, opts: FindOptions): FindResult {
  const empty: FindResult = { error: null, matches: [], truncated: false };
  if (query === '') return empty;

  const compiled = compileQuery(query, opts);
  if (!compiled.re) return { error: compiled.error, matches: [], truncated: false };
  const re = compiled.re;

  const matches: Array<[number, number]> = [];
  let truncated = false;
  let guard = 0;
  for (;;) {
    const m = re.exec(index.text);
    if (!m) break;
    const start = m.index;
    const end = start + m[0].length;
    if (m[0].length === 0) {
      // 零长度匹配（`a*`、`(?:)` 之类）会永远停在原地，必须手动推进
      re.lastIndex = start + 1;
      continue;
    }
    if (opts.wholeWord && !wholeWordOk(index.text, start, end)) continue;
    matches.push([start, end]);
    if (matches.length >= MAX_MATCHES) {
      truncated = true;
      break;
    }
    // 防御：某些正则在极端输入下可能不让 lastIndex 前进
    guard++;
    if (guard > MAX_MATCHES * 4) break;
  }
  return { error: null, matches, truncated };
}

/** 找出 offset 落在哪一段文本节点里（二分）。 */
function locate(pieces: FindPiece[], offset: number): { node: Text; offset: number } | null {
  if (pieces.length === 0) return null;
  let lo = 0;
  let hi = pieces.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = pieces[mid]!;
    if (p.start <= offset) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const p = pieces[best]!;
  // 偏移可能落在分隔符上（或超出这段的长度），夹回节点范围内
  const off = Math.min(Math.max(offset - p.start, 0), p.node.data.length);
  return { node: p.node, offset: off };
}

/**
 * 把匹配区间转成 DOM Range，交给 `CSS.highlights` 去画。
 *
 * 跨节点的命中（`**加粗**正文` 里搜「加粗正文」）会被映射成一个跨节点的
 * Range —— Range 本来就允许起点和终点在不相邻的节点里，不需要中间拼 DOM。
 */
export function matchesToRanges(index: FindIndex, matches: Array<[number, number]>): Range[] {
  const out: Range[] = [];
  for (const [start, end] of matches) {
    const a = locate(index.pieces, start);
    const b = locate(index.pieces, end);
    if (!a || !b) continue;
    const range = document.createRange();
    try {
      range.setStart(a.node, a.offset);
      range.setEnd(b.node, b.offset);
    } catch {
      continue;
    }
    if (range.collapsed) continue;
    out.push(range);
  }
  return out;
}
