/**
 * 渲染管线（架构文档 §4.3 硬性规则 2）。
 *
 * 纯函数：`(markdown, ctx) → { html, outline, tasks, mermaidBlocks }`
 * 不碰 DOM，可以单独做单元测试。
 *
 * 顺序：markdown-it 解析 → 提取 mermaid 块 → DOMPurify 净化 → 交给调用方注入。
 * DOM 后处理放在 render/enhancers/ 里，注入后按顺序执行。
 */

import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';
import anchor from 'markdown-it-anchor';
import footnote from 'markdown-it-footnote';
import DOMPurify from 'dompurify';

import { slugify } from './slug';
import {
  extractFrontMatter,
  installExtendedSyntax,
  type FrontMatter,
} from './extended';
import { expandMathPlaceholders, mathBlockPlugin, mathInlinePlugin, type MathBlock } from './math';

export { renderFrontMatterCard } from './extended';
export type { FrontMatter } from './extended';
export type { MathBlock } from './math';

export interface OutlineItem {
  /** 标题文本 */
  text: string;
  /** 级别 1–6 */
  level: number;
  /** DOM id */
  id: string;
  /** 源码行号（1 基），来自 token.map */
  line: number;
}

export interface TaskItem {
  /** 0 基行号 */
  line: number;
  checked: boolean;
}

export interface MermaidBlock {
  /** 在文档里的序号 */
  index: number;
  /** 源码 */
  code: string;
  /** P1-1：源码起始行（1 基，已补偿 front-matter 偏移），供跳转定位 */
  lineStart?: number;
  /** P1-1：源码结束行（1 基） */
  lineEnd?: number;
}

export interface RenderResult {
  html: string;
  outline: OutlineItem[];
  tasks: TaskItem[];
  mermaidBlocks: MermaidBlock[];
  /** N04：数学公式块（异步渲染，调用方拿到后替换占位符） */
  mathBlocks: MathBlock[];
  /** N04：front-matter（有则已从正文剥离） */
  frontMatter: FrontMatter | null;
}

export interface RenderContext {
  /** 是否允许 md 内嵌原始 HTML（设置项） */
  allowHtml?: boolean;
  /** 标题 id 前缀，避免多文档冲突 */
  idPrefix?: string;
  /** 是否启用脚注 */
  footnotes?: boolean;
}

/** mermaid 代码块的占位标记（净化后再替换回真实容器） */
export const MERMAID_PLACEHOLDER = (i: number) => `\u0000MERMAID:${i}\u0000`;

const MD_EXT_RE = /^mermaid$/i;

let cached: MarkdownIt | null = null;
/** 已注册过数学插件的实例（用 WeakSet 而不是给实例挂自定义属性） */
const mathPlugged = new WeakSet<MarkdownIt>();

function buildMd(ctx: RenderContext): MarkdownIt {
  const md = new MarkdownIt({
    html: ctx.allowHtml !== false,
    linkify: true,
    breaks: false,
    typographer: false,
  });

  // 任务列表：渲染成 checkbox（由前端后处理成可点击的）
  md.use(taskLists, { enabled: false, label: false });

  // 标题锚点：用统一的 slug 规则
  md.use(anchor, {
    slugify: (s: string) => slugify(s, ctx.idPrefix ?? ''),
    level: [1, 2, 3, 4, 5, 6],
    permalink: false,
    uniqueSlugStartIndex: 1,
  });

  if (ctx.footnotes !== false) {
    md.use(footnote);
  }

  // N04：扩展语法（==高亮==、[[wiki 链接]]）
  installExtendedSyntax(md);

  // P1-1：自己接管 fence，把行号放在 `<pre>` 上。
  //
  // markdown-it 默认的 fence 规则把 token.attrs 全部渲染到 `<code>` 上
  // （见 node_modules/markdown-it/lib/renderer.mjs:71/74），可 `<code>` 是行内元素，
  // 而滚动锚点、代码块增强、批注定位作用的对象都是 `<pre>` 这个块级元素。
  // 行号落在 `<code>` 上等于没落。这里照抄默认实现，只把行号挪到外层。
  md.renderer.rules.fence = (tokens, idx, options, _env) => {
    const token = tokens[idx];
    if (!token) return '';
    const info = token.info ? md.utils.unescapeAll(token.info).trim() : '';
    const langName = info ? (info.split(/\s+/)[0] ?? '') : '';
    const highlight = options.highlight;
    const body = highlight ? highlight(token.content, langName, '') || md.utils.escapeHtml(token.content) : md.utils.escapeHtml(token.content);
    // 高亮器自己吐 <pre> 时（我们用不到，但留着不破坏契约）原样返回
    if (body.indexOf('<pre') === 0) return body + '\n';
    const lineAttrs = ['data-line-start', 'data-line-end']
      .map((name) => {
        const v = token.attrGet(name);
        return v === null ? '' : ` ${name}="${md.utils.escapeHtml(v)}"`;
      })
      .join('');
    const cls = langName ? ` class="${options.langPrefix}${md.utils.escapeHtml(langName)}"` : '';
    return `<pre${lineAttrs}><code${cls}>${body}</code></pre>\n`;
  };

  return md;
}

function engine(ctx: RenderContext): MarkdownIt {
  // 缓存默认配置的实例（最常见路径），非默认配置单独构造
  const isDefault = ctx.allowHtml !== false && !ctx.idPrefix && ctx.footnotes !== false;
  if (isDefault) {
    if (!cached) cached = buildMd(ctx);
    return cached;
  }
  return buildMd(ctx);
}

/**
 * 清空缓存（测试用；allowHtml 等设置变化时也要清）
 */
export function resetRenderCache(): void {
  cached = null;
}

/**
 * 主渲染函数。
 */
export function renderMarkdown(source: string, ctx: RenderContext = {}): RenderResult {
  // N04：先剥 front-matter，再交给 markdown-it
  const { body, fm } = extractFrontMatter(source);

  const md = engine(ctx);
  const env: Record<string, unknown> = {};

  // N04：数学公式收集器。插件通过 env 拿到本次渲染的收集器，
  // 这样缓存实例也能安全复用（闭包捕获会串数据）。
  const mathBlocks: MathBlock[] = [];
  env.__mathBlocks = mathBlocks;
  if (!mathPlugged.has(md)) {
    mathPlugged.add(md);
    mathInlinePlugin(md);
    mathBlockPlugin(md);
  }

  // 1) 解析成 token
  const tokens = md.parse(body, env);

  // 2~4) 一次遍历同时做：行号注入、outline 提取、mermaid 占位替换、任务清单扫描
  //      （分三次遍历在 2 万个 token 上会多花约 40ms）
  const outline: OutlineItem[] = [];
  const mermaidBlocks: MermaidBlock[] = [];
  const tasks: TaskItem[] = [];
  // 数学块的实际数量以本次渲染为准
  const math = (env.__mathBlocks as MathBlock[] | undefined) ?? mathBlocks;

  // P1-1（架构文档 §4.3 硬性规则 3）：每个块级元素都要带 data-line-start / data-line-end。
  // extractFrontMatter 已经把 front-matter 从 body 里剥掉了，token.map 是相对 body 的
  // 0 基行号，所以必须补上被剥掉的行数，否则整篇的行号都偏 fm.lines 行——
  // 搜索跳转、反链跳转、批注定位、滚动恢复全都依赖这个属性。
  const fmOffset = fm?.lines ?? 0;
  const lineOf = (t: { map: [number, number] | null }): { start: number; end: number } | null => {
    const map = t.map;
    if (!map) return null;
    // 有些块（如 table 的 tbody_open）map 的结束行还是占位的 0，这种不可信
    if (map[1] <= map[0]) return null;
    return { start: map[0] + 1 + fmOffset, end: map[1] + fmOffset };
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;

    // ——— 行号注入 ———
    // nesting < 0 是闭合 token（*_close 本来就没有 map）；
    // inline 的 map 与父块完全相同，注入了会重复。
    if (t.nesting >= 0 && t.type !== 'inline') {
      const span = lineOf(t);
      if (span) {
        t.attrPush(['data-line-start', String(span.start)]);
        t.attrPush(['data-line-end', String(span.end)]);
        // 公式块是 html_block（渲染规则直接吐 content，不看 attrs），
        // 行号只能从占位符那一层带出去，所以把值记到 MathBlock 上。
        if (t.type === 'html_block') {
          // \u0000 是我们自己的占位符定界符，不是误写
          // eslint-disable-next-line no-control-regex
          const m = /^\u0000MATHBLOCK:(\d+)\u0000$/.exec(t.content);
          const b = m ? math[Number(m[1])] : undefined;
          if (b) {
            b.lineStart = span.start;
            b.lineEnd = span.end;
          }
        }
      }
    }

    switch (t.type) {
      case 'heading_open': {
        const inline = tokens[i + 1];
        const text = inline && inline.type === 'inline' ? inline.content : '';
        outline.push({
          text: cleanInline(text),
          level: Number(t.tag.slice(1)) || 1,
          id: (t.attrGet('id') ?? '') || slugify(text),
          line: t.map ? t.map[0] + 1 + fmOffset : 0,
        });
        break;
      }
      case 'fence': {
        const info = (t.info ?? '').trim().split(/\s+/)[0] ?? '';
        if (!MD_EXT_RE.test(info)) break;
        const idx = mermaidBlocks.length;
        const span = lineOf(t);
        mermaidBlocks.push({
          index: idx,
          code: t.content.replace(/\s+$/, ''),
          ...(span ? { lineStart: span.start, lineEnd: span.end } : {}),
        });
        // 变成 html_block 占位，避免 DOMPurify 清掉
        t.type = 'html_block';
        t.tag = '';
        t.content = MERMAID_PLACEHOLDER(idx);
        t.info = '';
        t.map = null;
        t.markup = '';
        t.nesting = 0;
        t.level = 0;
        t.children = null;
        break;
      }
      case 'inline': {
        const map = t.map;
        if (!map) break;
        const kids = t.children;
        if (!kids) break;
        for (const c of kids) {
          if (c.type === 'html_inline' && c.content.indexOf('type="checkbox"') >= 0) {
            // 待办行号保持 0 基：Reader 拿它直接索引源码行，后端 doc_io::toggle_task_at
            // 也按 0 基取行。改基会连带打破整条回写链。
            //
            // P1-1：但必须补偿 front-matter 偏移。`map[0]` 是相对 **剥离了
            // front-matter 的 body** 的行号，而 Reader 拿它去索引完整源码
            // （`curDoc.content.split('\n')[line]`）。有 4 行 front-matter 时
            // 就会整体差 4 行——勾第 10 行的待办，实际改的是第 6 行。
            tasks.push({ line: map[0] + fmOffset, checked: /checked/i.test(c.content) });
            break;
          }
        }
        break;
      }
      default:
        break;
    }
  }

  // 5) 渲染 + 净化
  const raw = md.renderer.render(tokens, md.options, env);
  const clean = purify(raw, ctx.allowHtml !== false, body);
  // N04：把数学占位符换成真实容器（和 mermaid 同样处理：
  // 占位符要先过净化，否则 DOMPurify 不认识自定义标签）
  const html = expandMathPlaceholders(clean, math);

  return {
    html,
    outline,
    tasks,
    mermaidBlocks,
    mathBlocks: math,
    frontMatter: fm,
  };
}

/** 从 token 里扫任务清单（比正则更可靠：已经跳过了代码围栏） */
export function scanTasksFromTokens(
  tokens: ReturnType<MarkdownIt['parse']>,
): TaskItem[] {
  const out: TaskItem[] = [];
  for (const t of tokens) {
    if (t.type !== 'inline') continue;
    const map = t.map;
    if (!map) continue;
    const kids = t.children;
    if (!kids) continue;
    for (const c of kids) {
      if (c.type === 'html_inline' && c.content.indexOf('type="checkbox"') >= 0) {
        out.push({ line: map[0], checked: /checked/i.test(c.content) });
        break;
      }
    }
  }
  return out;
}

/**
 * 判断源码里是否有需要用 DOMPurify 兜底的"危险元素"。
 *
 * 这是性能关键路径：每次渲染都会跑，所以要尽量便宜。
 * 大多数 Markdown 文档既没有原始 HTML 也没有危险协议，
 * 此时跳过 DOMPurify（185KB HTML 净化要 400ms+，跳过只要 ~0ms）。
 *
 * 危险来源：
 *   1. 原始 HTML 标签（`<div>`、`<img>`…）—— 可能带内联事件
 *   2. 危险协议（`javascript:` / `vbscript:` / `data:text/html`）
 *   3. 内联事件属性（` onclick=`）
 */
function needsSanitize(source: string): boolean {
  // 快速否定：绝大多数文档连 `<` 和这些关键词都没有
  if (
    source.indexOf('<') < 0 &&
    source.indexOf('javascript') < 0 &&
    source.indexOf('vbscript') < 0 &&
    source.indexOf('data:') < 0
  ) {
    return false;
  }

  if (source.indexOf('<') >= 0) {
    // 剔除代码围栏与行内代码，避免 ``` 里的 <div> 误判
    const stripped = source
      .replace(/```[\s\S]*?```/g, '')
      .replace(/~~~[\s\S]*?~~~/g, '')
      .replace(/`[^`\n]*`/g, '');
    if (/<\/?[a-zA-Z][a-zA-Z0-9-]*/.test(stripped)) return true;
    if (/\son[a-z]+\s*=/i.test(stripped)) return true;
  }

  // 危险协议：Markdown 链接语法里的由 markdown-it 自己拦截，
  // 这里是为原始 HTML 里的 href 兜底。
  if (/javascript\s*:|vbscript\s*:|data\s*:\s*text\/html/i.test(source)) return true;

  return false;
}

/**
 * DOMPurify 净化：去掉 script、iframe、内联事件、javascript: 协议。
 *
 * ⚠️ 关键点（P0-6 修复）：`allowHtml === false` 时**不能**把 `input` 加进
 * `FORBID_TAGS`。理由是：作者写的原始 HTML 已经由 markdown-it 的 `html: false`
 * 转义成文本了（`&lt;div&gt;`），净化器根本见不到作者的 `<input>`；
 * 输出里唯一的 `<input>` 来自 `markdown-it-task-lists` 插件，是我们自己
 * 生成的可信标签。早期版本在这里禁掉 `input`，结果「关闭原始 HTML」连带把
 * `- [ ]` 待办复选框一起剥掉，整个待办区块变成纯文本。
 */
function purify(raw: string, allowHtml: boolean, source: string): string {
  // 快路径：源码既没有原始 HTML，也没有危险协议/事件
  // → 渲染结果只由可信的 markdown-it 生成，可以跳过净化。
  // 这能把 70KB 文档的渲染从 ~450ms 降到 ~40ms。
  if (allowHtml && !needsSanitize(source)) {
    return raw;
  }

  if (!allowHtml) {
    // 作者原始 HTML 已由 markdown-it 转义；
    // 这里只保留 md 生成的标签（含 task-lists 的 checkbox）。
    return DOMPurify.sanitize(raw, {
      USE_PROFILES: { html: true },
      ADD_TAGS: ['input'],
      ADD_ATTR: ['checked', 'type', 'disabled', 'id', 'class'],
      FORBID_TAGS: ['style', 'form', 'iframe', 'script', 'object', 'embed', 'base', 'link', 'meta'],
      FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus'],
      // P1-1：data-line-start / data-line-end 是渲染器自己加的行号，必须放过。
      // 少了这一项，用户一旦关掉「允许原始 HTML」，整篇的跳转定位就全失效。
      ALLOW_DATA_ATTR: true,
      ALLOWED_URI_REGEXP: SAFE_URI_RE,
    });
  }
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_TAGS: ['input'], // 任务列表的 checkbox
    ADD_ATTR: ['checked', 'type', 'disabled', 'id', 'class'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'base', 'link', 'meta'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'style'],
    ALLOW_DATA_ATTR: true,
    ALLOWED_URI_REGEXP: SAFE_URI_RE,
  });
}

/**
 * 允许的 URI 协议白名单。
 * 关键：**不含 `javascript:`**，也不含 `data:`（除了图片场景由 DOMPurify 默认处理）。
 */
const SAFE_URI_RE = /^(?:(?:https?|ftp|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i;

/** 去掉行内 markdown 标记，得到纯文本标题 */
function cleanInline(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim();
}
