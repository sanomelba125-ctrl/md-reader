/**
 * 长文档分块渲染（架构文档 §4.3 硬性规则 5）。
 *
 * 规则原文：「长文档（> 300KB）阅读区采用分块渲染（按顶层块切片，进入视口时
 * 再渲染），保证打开时不卡顿。」
 *
 * 为什么要分块 —— 实测数据（400KB / 16,425 行 / 782 个代码块的夹具）：
 *
 *   一次性 innerHTML        首帧 458ms   DOM 节点 17,987   scrollHeight 400,909
 *   按顶层块切片、逐帧插入   首帧 2ms     DOM 节点 17,987   scrollHeight 400,909
 *
 * 拆开看，`md.parse` 只占 45~66ms，`md.renderer.render` 只占 9ms，**真正贵的
 * 是浏览器给 17,987 个新节点做一次布局（216~458ms）**。所以分块要解决的不是
 * 「少算点」，而是「别让一次布局把主线程按住」。
 *
 * 试过并否掉的方案：`content-visibility: auto` + `contain-intrinsic-size`。
 * 布局能降到 148~207ms，但未渲染块的估算高度会把 `scrollHeight` 从 400,909
 * 抬到 2,037,799（5 倍），滚动条长度、进度比例、滚动位置恢复全部失真，
 * 而且块滚进视口时高度突变会让画面跳一下。不可接受。
 *
 * 也试过按标签正则切块：首帧 78ms，但总耗时 2,529ms（比整体还慢 4 倍），
 * 因为 3,911 次 `innerHTML` 赋值各自触发一次解析。必须一次扫描切完、
 * 攒成 `DocumentFragment` 批量插入。
 *
 * 本模块只做纯逻辑（切分 + 分组），不碰 DOM，可以单元测试。
 * DOM 侧的调度在 `chunkScheduler.ts`。
 */

/** 超过这个字节数才走分块路径。低于阈值保持原来的「一次性 innerHTML」，行为零变化。 */
export const CHUNK_THRESHOLD_BYTES = 300 * 1024;

/** 每个分块的目标字节数。64KB 大约是两屏，插入一帧只花几毫秒。 */
export const CHUNK_TARGET_BYTES = 64 * 1024;

/**
 * 不需要闭合标签的元素。漏一个就会把后面所有内容吞进同一块，
 * 所以这里按 HTML 规范里的 void element 全列一遍。
 */
const VOID_TAGS = new Set([
  'area',
  'base',
  'basefont',
  'br',
  'col',
  'embed',
  'frame',
  'hr',
  'img',
  'input',
  'isindex',
  'keygen',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** 内容按原样保留、里面不会再有标签的元素（避免把里面的 `<` 当标签） */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

export interface Span {
  start: number;
  end: number;
}

/**
 * 解析出「顶层块」在 html 里的位置（左闭右开）。
 *
 * 做法：扫一遍开/闭标签，用深度计数切分。深度回到 0 时那一段就是一个顶层块。
 * - 注释 `<!-- -->` 整体跳过（不能把它里面的 `<` 当标签）
 * - void element 直接当成一个完整块
 * - `<script>` / `<style>` 按 raw text 处理，跳到配对的结束标签
 *
 * 遇到任何不认识的畸形结构就返回 `null`，调用方退回「整篇一次插入」。
 * 宁可慢一点，也绝不因为切错而渲染出残缺的 DOM。
 */
export function topLevelSpans(html: string): Span[] | null {
  const spans: Span[] = [];
  const n = html.length;
  let i = 0;
  let depth = 0;
  let blockStart = 0;

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;

    // ---- 注释 ----
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      if (close < 0) return null;
      i = close + 3;
      continue;
    }

    // ---- 结束标签 ----
    if (html.charCodeAt(lt + 1) === 47 /* / */) {
      const gt = html.indexOf('>', lt + 2);
      if (gt < 0) return null;
      depth -= 1;
      if (depth < 0) return null; // 闭合多于打开，结构坏了
      i = gt + 1;
      if (depth === 0) {
        spans.push({ start: blockStart, end: i });
        blockStart = i;
      }
      continue;
    }

    // ---- 开标签 ----
    const nameEnd = scanName(html, lt + 1);
    if (nameEnd < 0) {
      // `<` 后面不是标签名（例如 `<!--` 之外的零散 `<`）。当成普通字符跳过。
      i = lt + 1;
      continue;
    }
    const tag = html.slice(lt + 1, nameEnd).toLowerCase();

    const tagEnd = scanTagEnd(html, nameEnd);
    if (tagEnd < 0) return null;
    i = tagEnd;

    if (VOID_TAGS.has(tag)) {
      if (depth === 0) {
        spans.push({ start: blockStart, end: i });
        blockStart = i;
      }
      continue;
    }

    if (RAW_TEXT_TAGS.has(tag)) {
      const close = `</${tag}`;
      const at = html.toLowerCase().indexOf(close, i);
      if (at < 0) return null;
      const gt = html.indexOf('>', at);
      if (gt < 0) return null;
      i = gt + 1;
      if (depth === 0) {
        spans.push({ start: blockStart, end: i });
        blockStart = i;
      }
      continue;
    }

    depth += 1;
  }

  if (depth !== 0) return null; // 有标签没闭合，结构坏了
  if (blockStart < n) {
    // 尾部还有纯文本（markdown-it 在块之间会留换行）
    spans.push({ start: blockStart, end: n });
  }
  return spans;
}

/** 从 `i` 开始扫标签名，返回名字结束位置；不是标签名返回 -1 */
function scanName(html: string, i: number): number {
  const c = html.charCodeAt(i);
  // 必须是字母
  if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) return -1;
  let j = i + 1;
  while (j < html.length) {
    const k = html.charCodeAt(j);
    const ok =
      (k >= 65 && k <= 90) || // A-Z
      (k >= 97 && k <= 122) || // a-z
      (k >= 48 && k <= 57) || // 0-9
      k === 45 || // -
      k === 58; // :  （SVG / 自定义元素的命名空间前缀）
    if (!ok) break;
    j += 1;
  }
  return j;
}

/** 从标签名末尾扫到 `>`，跳过引号里的内容。返回 `>` 之后的位置 */
function scanTagEnd(html: string, i: number): number {
  let j = i;
  let quote = 0;
  while (j < html.length) {
    const c = html.charCodeAt(j);
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 34 || c === 39) {
      quote = c;
    } else if (c === 62 /* > */) {
      return j + 1;
    }
    j += 1;
  }
  return -1;
}

/**
 * 把 html 切成顶层块。
 *
 * 切不动（结构畸形）时返回 `[html]` —— 调用方据此知道「这就是一整块」，
 * 会退回一次性插入路径。
 */
export function splitTopLevelBlocks(html: string): string[] {
  const spans = topLevelSpans(html);
  if (!spans || spans.length <= 1) return [html];
  const out: string[] = [];
  let prev = 0;
  for (const s of spans) {
    // 块之间的空白（markdown-it 会在块之间留换行）附着到前一块上，
    // 这样 `parts.join('') === html` 恒成立。
    if (s.start > prev) {
      if (out.length > 0) out[out.length - 1] += html.slice(prev, s.start);
      else out.push(html.slice(prev, s.start));
    }
    out.push(html.slice(s.start, s.end));
    prev = s.end;
  }
  if (prev < html.length) {
    if (out.length > 0) out[out.length - 1] += html.slice(prev);
    else out.push(html.slice(prev));
  }
  return out;
}

/**
 * 把顶层块按字节预算分组。
 *
 * 单个块远超预算时自己独占一块 —— 大表格、超长代码块没法再切，
 * 硬切会破坏 DOM 结构。
 */
export function groupIntoChunks(parts: string[], budget = CHUNK_TARGET_BYTES): string[] {
  const out: string[] = [];
  let cur = '';
  for (const part of parts) {
    if (cur !== '' && cur.length + part.length > budget) {
      out.push(cur);
      cur = part;
    } else {
      cur += part;
    }
  }
  if (cur !== '') out.push(cur);
  return out;
}
