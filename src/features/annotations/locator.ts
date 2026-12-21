/**
 * 批注定位（F23）。
 *
 * 架构文档 §5.1：选择器 = TextQuote（exact + prefix/suffix）+ TextPosition（start）+ line_hint。
 * 定位顺序：
 *   1. 在 line_hint 附近 ±50 行精确匹配
 *   2. 全文精确匹配，用前后文消歧
 *   3. 归一化空白后匹配
 *   4. 取离 start 最近的候选
 *   5. 都失败 → 孤立批注
 *
 * 实现要点：把渲染后的 DOM 汇总成一段纯文本，并记录每个字符来自哪个文本节点，
 * 这样就能把「字符区间」精确映射回 DOM 区间。
 */

export interface AnnLocator {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  lineHint: number;
}

/** 文本节点映射：node 与其在全文中的起始位置 */
export interface TextNodeRecord {
  node: Text;
  start: number;
  end: number;
}

export interface TextMap {
  text: string;
  nodes: TextNodeRecord[];
  /**
   * P1-1：源码行号 → 该行在 `text` 里的起始字符下标（按行号升序）。
   *
   * 之所以要在 buildTextMap 里一起算：DOM 的 textContent 里没有换行符，
   * 「文本第几行」和「源码第几行」根本是两回事。以前用 `\n` 切 text 得到
   * 的「行」只反映 `<pre>` 里的真实换行，整篇普通段落会被当成 1 行，
   * 于是批注恢复的高低位窗口完全框错地方。
   */
  lineStarts: Array<{ line: number; start: number }>;
}

/**
 * 判断某个元素是否参与批注定位（跳过代码块行号、按钮等）。
 *
 * 第三轮审计 P2-1：这个常量原来只在 `buildTextMap` 里用，而
 * `annotations.ts::firstTextIn` 另写了一套「只跳 script/style/template」的
 * 口径 —— 两套规则不一致的直接后果是：选区起点落在 `.cb-head`（代码块标题栏）
 * 或 `.gut`（行号槽）里时，`buildTextMap` 认为它不存在、`firstTextIn` 认为
 * 它存在，于是算出一个对不上的字符偏移，批注存下去就落错位置。
 * 现在两边共用这一个导出常量。
 */
export const SKIP_SELECTOR =
  'script,style,svg,.cb-head,.cb-foot,.gut,.task-stat,.anchor-btn,.ann-tip,.ann-editor,mark.ann';

/**
 * 把 root 里的可见文本汇总成 text + 节点映射 + 源码行号索引。
 */
export function buildTextMap(root: HTMLElement): TextMap {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const v = node.nodeValue;
      if (!v) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let text = '';
  const nodes: TextNodeRecord[] = [];
  // 行号 → 首个字符下标；同一个块里的多个文本节点都归到该块的行号上
  const lineMap = new Map<number, number>();
  let n: Node | null;
  while ((n = walker.nextNode())) {
    const t = n as Text;
    const v = t.nodeValue ?? '';
    const start = text.length;
    text += v;
    nodes.push({ node: t, start, end: start + v.length });

    const block = t.parentElement?.closest('[data-line-start]');
    const lineNo = Number(block?.getAttribute('data-line-start') ?? '0');
    if (lineNo > 0 && !lineMap.has(lineNo)) lineMap.set(lineNo, start);
  }

  const lineStarts = Array.from(lineMap, ([line, start]) => ({ line, start })).sort(
    (a, b) => a.line - b.line,
  );
  return { text, nodes, lineStarts };
}

/** 归一化空白：把所有空白**全部去掉**（而不是折叠成一个空格）。
 *
 * 为什么不是折叠成一个空格？因为「这 是 带 空 格」与「这是带空格」的差别
 * 是"多出来的单个空格"，折叠成空格后仍然对不上。中文排版里空格经常被
 * 增删，全去掉最稳。 */
function stripWs(s: string): string {
  return s.replace(/\s+/g, '');
}

export interface LocatedRange {
  start: number;
  end: number;
  /** 命中的策略，调试用 */
  strategy: 'linehint' | 'quote' | 'normalized' | 'nearest';
}

/**
 * 定位一条批注在正文纯文本里的字符区间。
 * 找不到返回 null（= 孤立批注）。
 */
export function locate(map: TextMap, ann: AnnLocator): LocatedRange | null {
  const { text } = map;
  if (!text) return null;

  const exact = ann.exact;
  if (!exact.trim()) return null;

  // 收集所有出现位置
  const all: number[] = [];
  let from = 0;
  for (;;) {
    const p = text.indexOf(exact, from);
    if (p < 0) break;
    all.push(p);
    from = p + 1;
    if (all.length > 500) break;
  }

  const hasQuote = !!(ann.prefix || ann.suffix);

  // 策略 1：line_hint 附近 ±50 行 —— 把行号换成大致字符位置
  //
  // P1-1：lineHint 现在是真实源码行号，窗口边界要从 lineStarts（行号→下标）
  // 里查。以前拿它当「text 里第几个 \n」的序号，整篇普通段落都是 1 行，
  // 于是 ±50 行的窗口要么覆盖全文、要么一个人都框不进去。
  if (all.length > 0 && ann.lineHint > 0 && map.lineStarts.length > 0) {
    const posOfLine = (line: number, fallback: number): number => {
      // 找「行号 ≤ line 的最后一条」，也就是该行（或它前面最近的有文本的行）
      let pos = fallback;
      for (const rec of map.lineStarts) {
        if (rec.line <= line) pos = rec.start;
        else break;
      }
      return pos;
    };
    const hintPos = posOfLine(ann.lineHint, 0);
    const lo = posOfLine(ann.lineHint - 50, 0);
    const hi = posOfLine(ann.lineHint + 50, text.length);
    const near = all.filter((p) => p >= lo && p <= (hi > lo ? Math.max(hi, hintPos) : text.length));
    if (near.length === 1) {
      const p = near[0] as number;
      if (quoteMatches(text, p, exact, ann)) {
        return { start: p, end: p + exact.length, strategy: 'linehint' };
      }
      // 行号范围内唯一，但引文不符时也给一次机会
      return { start: p, end: p + exact.length, strategy: 'linehint' };
    }
    // 多个时按离 hintPos 的距离挑
    if (near.length > 1) {
      const best = pickNearest(near, hintPos);
      if (quoteMatches(text, best, exact, ann) || near.length === 1) {
        return { start: best, end: best + exact.length, strategy: 'linehint' };
      }
    }
  } else if (all.length > 0 && ann.lineHint > 0) {
    // 兜底：没有行号索引（老渲染结果），沿用旧的按 \n 切行
    const lineStarts = computeLineStarts(text);
    const hintPos = lineStarts[Math.min(ann.lineHint, lineStarts.length - 1)] ?? 0;
    const lo = lineStarts[Math.max(0, ann.lineHint - 50)] ?? 0;
    const hi = lineStarts[Math.min(lineStarts.length - 1, ann.lineHint + 50)] ?? text.length;
    const near = all.filter((p) => p >= lo && p <= hi);
    if (near.length === 1) {
      const p = near[0] as number;
      return { start: p, end: p + exact.length, strategy: 'linehint' };
    }
    if (near.length > 1) {
      const best = pickNearest(near, hintPos);
      if (quoteMatches(text, best, exact, ann)) {
        return { start: best, end: best + exact.length, strategy: 'linehint' };
      }
    }
  }

  // 策略 2：全文精确 + 前后文消歧
  if (all.length > 0) {
    const withQuote = hasQuote ? all.filter((p) => quoteMatches(text, p, exact, ann)) : [];
    if (withQuote.length === 1) {
      const p = withQuote[0] as number;
      return { start: p, end: p + exact.length, strategy: 'quote' };
    }
    if (withQuote.length > 1) {
      const p = pickNearest(withQuote, ann.start);
      return { start: p, end: p + exact.length, strategy: 'quote' };
    }
    if (all.length === 1) {
      const p = all[0] as number;
      return { start: p, end: p + exact.length, strategy: 'quote' };
    }
    // 策略 4：取离 start 最近的
    const p = pickNearest(all, ann.start);
    return { start: p, end: p + exact.length, strategy: 'nearest' };
  }

  // 策略 3：去掉全部空白后匹配
  // 中文排版里空格经常被增删，全去掉再比最稳。
  const normText = stripWs(text);
  const normExact = stripWs(exact);
  if (normExact) {
    const normIdx = normText.indexOf(normExact);
    if (normIdx >= 0) {
      const posMap = buildNormPosMap(text);
      const startReal = posMap[normIdx];
      const endNorm = normIdx + normExact.length - 1;
      const endReal = posMap[endNorm];
      if (startReal !== undefined && endReal !== undefined) {
        return { start: startReal, end: endReal + 1, strategy: 'normalized' };
      }
    }
  }

  return null;
}

/**
 * 构建「去空白后的下标 → 原文下标」映射。
 *
 * 规则与 `stripWs` 完全一致：空白字符不占位置。
 */
function buildNormPosMap(text: string): number[] {
  const map: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (/\s/.test(ch)) continue; // 空白被去掉，不占位置
    map.push(i);
  }
  return map;
}

/** 计算每一行的起始字符下标（0 基行号 → 下标） */
function computeLineStarts(text: string): number[] {
  const out: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') out.push(i + 1);
  }
  return out;
}

/** 检查某个出现位置的上下文是否与批注记录的前后文一致 */
function quoteMatches(
  text: string,
  pos: number,
  exact: string,
  ann: AnnLocator,
): boolean {
  const pre = ann.prefix ?? '';
  const suf = ann.suffix ?? '';
  if (!pre && !suf) return true;

  const before = text.slice(Math.max(0, pos - pre.length), pos);
  const after = text.slice(pos + exact.length, pos + exact.length + suf.length);

  const preOk = !pre || before === pre || before.endsWith(pre.slice(-Math.max(4, pre.length)));
  const sufOk = !suf || after === suf || after.startsWith(suf.slice(0, Math.max(4, suf.length)));
  return preOk && sufOk;
}

function pickNearest(list: number[], target: number): number {
  let best = list[0] ?? 0;
  let bestD = Math.abs(best - target);
  for (const p of list) {
    const d = Math.abs(p - target);
    if (d < bestD) {
      bestD = d;
      best = p;
    }
  }
  return best;
}


/**
 * 把字符区间拆成「每个文本节点一段」的区间列表，
 * 用于在多个 DOM 节点上分别插 <mark>。
 */
export function splitRange(
  map: TextMap,
  start: number,
  end: number,
): Array<{ node: Text; from: number; to: number }> {
  const out: Array<{ node: Text; from: number; to: number }> = [];
  for (const rec of map.nodes) {
    if (rec.end <= start) continue;
    if (rec.start >= end) break;
    const from = Math.max(start, rec.start) - rec.start;
    const to = Math.min(end, rec.end) - rec.start;
    if (to > from) {
      out.push({ node: rec.node, from, to });
    }
  }
  return out;
}
