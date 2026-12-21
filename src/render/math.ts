/**
 * N04：KaTeX 公式。
 *
 * 两种写法：
 * - 行内 `$E=mc^2$` 或 `\(E=mc^2\)`
 * - 块级 `$$\n…\n$$` 或 `\[ … \]`
 *
 * 为什么不在 markdown-it 里同步渲染：KaTeX 体积大（~280KB），
 * 同步 import 会拖慢首屏。这里走「占位符 + 异步渲染」，
 * 和 mermaid 同一套路——先出占位 div，渲染好再填进去。
 *
 * 防御要点：
 * - `$` 不能跟金额混淆：要求开 `$` 后紧跟非空白，闭 `$` 前是非空白，
 *   且闭 `$` 后面不是数字（`$5 and $10` 不当公式）。
 * - 代码围栏里的 `$` 不会被处理（markdown-it 已把代码切成独立 token）。
 * - KaTeX 自身 `throwOnError: false`，写错公式显示红字而不是崩掉整篇。
 */

import type MarkdownIt from 'markdown-it';
import type StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs';
import { copyToClipboard } from '@/render/clipboard';

/** 块级公式占位符（净化后再替换成真实容器） */
export const MATH_BLOCK_PLACEHOLDER = (i: number) => `\u0000MATHBLOCK:${i}\u0000`;
/** 行内公式占位符 */
export const MATH_INLINE_PLACEHOLDER = (i: number) => `\u0000MATHINLINE:${i}\u0000`;

export interface MathBlock {
  index: number;
  tex: string;
  display: boolean;
  /** P1-1：源码起始行（1 基，已补偿 front-matter 偏移） */
  lineStart?: number;
  /** P1-1：源码结束行（1 基） */
  lineEnd?: number;
}

/**
 * 取本次渲染的数学块收集器。
 *
 * markdown-it 的 `state.env` 就是 `md.parse(src, env)` 传进来的那个对象，
 * 所以每次渲染天然隔离，缓存实例也不会串。
 */
function mathSink(env: unknown): MathBlock[] {
  const e = env as { __mathBlocks?: MathBlock[] } | null | undefined;
  if (e && Array.isArray(e.__mathBlocks)) return e.__mathBlocks;
  // 兜底：调用方没准备收集器时也能工作（例如单测直接调 md.parse）
  const created: MathBlock[] = [];
  if (e && typeof e === 'object') e.__mathBlocks = created;
  return created;
}

/**
 * 行内数学：`$…$` / `\(…\)`
 *
 * 收集器从 `state.env.__mathBlocks` 取——不能用闭包捕获，
 * 否则缓存 md 实例在多次渲染之间会串数据。
 */
export function mathInlinePlugin(md: MarkdownIt): void {
  md.inline.ruler.before('escape', 'md_math_inline', (state: StateInline, silent: boolean) => {
    const sink = mathSink(state.env);
    const start = state.pos;
    const src = state.src;

    let bodyStart = -1;
    let closeAt = -1;

    if (src.charCodeAt(start) === 0x24) {
      // `$`
      // `$$` 出现在行中间时（不占整行）也当块级公式处理，
      // 否则用户写 `文字 $$E=mc^2$$ 文字` 会看到原样两个美元符，很困惑。
      if (src.charCodeAt(start + 1) === 0x24) {
        const closeDd = src.indexOf('$$', start + 2);
        if (closeDd < 0) return false;
        const tex = src.slice(start + 2, closeDd).trim();
        if (!tex) return false;
        if (!silent) {
          const i = sink.length;
          sink.push({ index: i, tex, display: true });
          const token = state.push('html_inline', '', 0);
          token.content = MATH_BLOCK_PLACEHOLDER(i);
        }
        state.pos = closeDd + 2;
        return true;
      }
      // 开标记后必须是非空白
      const first = src.charCodeAt(start + 1);
      if (first === 0x20 || first === 0x09 || first === 0x0a) return false;
      // 找闭 `$`
      for (let i = start + 1; i < src.length; i++) {
        const ch = src.charCodeAt(i);
        if (ch === 0x0a) return false; // 不跨行
        if (ch === 0x5c) {
          i++; // 跳过转义
          continue;
        }
        if (ch === 0x24) {
          // 闭标记前不能是空白
          if (src.charCodeAt(i - 1) === 0x20) return false;
          // 闭标记后不能紧跟数字（`$5 and $10` 这种金额）
          const after = src.charCodeAt(i + 1);
          if (after >= 0x30 && after <= 0x39) return false;
          closeAt = i;
          break;
        }
      }
      if (closeAt < 0) return false;
      bodyStart = start + 1;
    } else if (
      src.charCodeAt(start) === 0x5c &&
      (src.charCodeAt(start + 1) === 0x28 /* ( */ || src.charCodeAt(start + 1) === 0x5b) /* [ */
    ) {
      // `\( … \)` 或 `\[ … \]`
      const open = src.charCodeAt(start + 1);
      const closer = open === 0x28 ? '\\)' : '\\]';
      const idx = src.indexOf(closer, start + 2);
      if (idx < 0) return false;
      const body = src.slice(start + 2, idx);
      if (body.indexOf('\n') >= 0 && open === 0x28) return false;
      closeAt = idx;
      bodyStart = start + 2;
      const closeLen = 2;
      if (!silent) {
        const i = sink.length;
        sink.push({ index: i, tex: body.trim(), display: open === 0x5b });
        const token = state.push('html_inline', '', 0);
        token.content = applyPlaceholder(sink, i);
      }
      state.pos = idx + closeLen;
      return true;
    } else {
      return false;
    }

    const tex = src.slice(bodyStart, closeAt);
    if (!tex.trim()) return false;

    if (!silent) {
      const i = sink.length;
      sink.push({ index: i, tex: tex.trim(), display: false });
      const token = state.push('html_inline', '', 0);
      token.content = MATH_INLINE_PLACEHOLDER(i);
    }
    state.pos = closeAt + 1;
    return true;
  });
}

/** `\(…\)` 是 display 时用块级占位，否则行内 */
function applyPlaceholder(sink: MathBlock[], i: number): string {
  const b = sink[i];
  return b && b.display ? MATH_BLOCK_PLACEHOLDER(i) : MATH_INLINE_PLACEHOLDER(i);
}

/**
 * 块级数学：`$$ … $$` 或 `\[ … \]`
 *
 * 也支持单行 `$$E=mc^2$$`（前后无换行）。
 */
export function mathBlockPlugin(md: MarkdownIt): void {
  md.block.ruler.before('fence', 'md_math_block', (state, startLine, _endLine, silent) => {
    const sink = mathSink(state.env);
    const src = state.src;
    const lineStart = state.bMarks[startLine]! + state.tShift[startLine]!;
    const lineEnd = state.eMarks[startLine]!;
    const firstLine = src.slice(lineStart, lineEnd);

    let opener: '$$' | '\\[' | null = null;
    let closer = '';
    if (firstLine.startsWith('$$')) {
      opener = '$$';
      closer = '$$';
    } else if (firstLine.startsWith('\\[')) {
      opener = '\\[';
      closer = '\\]';
    }
    if (!opener) return false;

    if (silent) return true;

    // 单行情形：`$$…$$`
    const afterOpen = firstLine.slice(opener.length);
    const sameLineClose = afterOpen.indexOf(closer);
    if (sameLineClose >= 0) {
      const tex = afterOpen.slice(0, sameLineClose).trim();
      const i = sink.length;
      sink.push({ index: i, tex, display: true });
      const token = state.push('html_block', '', 0);
      token.content = MATH_BLOCK_PLACEHOLDER(i);
      token.map = [startLine, startLine + 1];
      state.line = startLine + 1;
      return true;
    }

    // 多行：找收尾行
    let next = startLine + 1;
    const buf = afterOpen.trim() ? [afterOpen] : [];
    let found = false;
    for (; next < state.lineMax; next++) {
      const s = state.bMarks[next]! + state.tShift[next]!;
      const e = state.eMarks[next]!;
      const line = src.slice(s, e);
      if (line.trim() === closer) {
        found = true;
        break;
      }
      buf.push(line);
    }
    if (!found) return false;

    const i = sink.length;
    sink.push({ index: i, tex: buf.join('\n').trim(), display: true });
    const token = state.push('html_block', '', 0);
    token.content = MATH_BLOCK_PLACEHOLDER(i);
    token.map = [startLine, next + 1];
    state.line = next + 1;
    return true;
  });
}

/**
 * 把占位符替换成真实容器（在注入 innerHTML 前调用）。
 * 真正的 KaTeX 渲染在后面异步做，这样首屏不等 280KB。
 */
export function expandMathPlaceholders(html: string, blocks?: MathBlock[]): string {
  // 用 NUL 做占位符分隔，保证不会和正文冲突。
  // 这里用字符串拼接构造正则，而不是写字面量 \u0000——
  // 源码里的控制字符会让 no-control-regex 规则报错，也不好读。
  const NUL = String.fromCharCode(0);
  const blockRe = new RegExp(`${NUL}MATHBLOCK:(\\d+)${NUL}`, 'g');
  const inlineRe = new RegExp(`${NUL}MATHINLINE:(\\d+)${NUL}`, 'g');

  // P1-1：块级公式必须自带行号。markdown-it 的 html_block 渲染规则直接输出
  // token.content，不看 token.attrs，所以行号只能从占位符这一层带出去。
  const span = (i: string): string => {
    const b = blocks?.[Number(i)];
    if (
      !b ||
      b.lineStart === null ||
      b.lineStart === undefined ||
      b.lineEnd === null ||
      b.lineEnd === undefined
    )
      return '';
    return ` data-line-start="${b.lineStart}" data-line-end="${b.lineEnd}"`;
  };

  let out = html;
  out = out.replace(
    blockRe,
    (_m, i: string) =>
      `<div class="math-block" data-math-index="${i}"${span(i)}><span class="math-loading">公式加载中…</span></div>`,
  );
  out = out.replace(
    inlineRe,
    (_m, i: string) => `<span class="math-inline" data-math-index="${i}"></span>`,
  );
  return out;
}

/**
 * 异步渲染所有公式。返回 promise，调用方可以等它完成再恢复滚动位置。
 *
 * 失败时把源码以纯文本显示（而不是留空白），用户至少能看到写的是什么。
 */
export async function renderMath(
  root: HTMLElement,
  blocks: MathBlock[],
  theme: 'dark' | 'light' | 'sepia',
): Promise<void> {
  const hosts = root.querySelectorAll<HTMLElement>('[data-math-index]');
  if (hosts.length === 0) return;

  // P1-8：CSS 与 JS 一起在这里按需加载。
  //
  // 以前 `katex/dist/katex.min.css` 是 `main.tsx` 里的静态 import，于是
  // 它进了首屏静态依赖图，`index.html` 会 modulepreload 整个 vendor-katex
  // chunk（258.9KB JS + 28.8KB CSS）——**一篇公式都没有的文档**也得先下 288KB。
  // 现在只有真的出现公式才会走到这个函数，CSS 也就不再是首屏资源。
  //
  // 动态 import CSS 是 Vite 支持的特性：它会返回一个模块，副作用是注入样式。
  // 失败不影响渲染（只是公式排版会退化），所以两边都 catch。
  const [katex] = await Promise.all([
    import('katex'),
    import('katex/dist/katex.min.css').catch(() => undefined),
  ]);
  const k = katex.default ?? katex;

  hosts.forEach((host) => {
    const idx = Number(host.dataset.mathIndex);
    const block = blocks[idx];
    if (!block) {
      host.textContent = '';
      return;
    }
    try {
      k.render(block.tex, host, {
        displayMode: block.display,
        throwOnError: false,
        errorColor: theme === 'dark' ? '#ff8f8f' : '#c0392b',
        trust: false,
        strict: false,
        output: 'html',
      });
      host.classList.add('math-ready');
      // R11-A7：把原始 TeX 挂在 DOM 上，供正文右键菜单「复制 LaTeX 源码」
      // 与 `.math-copy-btn` 取用。渲染完的 KaTeX DOM 是几百个嵌套 span，
      // 反推回 TeX 是不可能的，只能在这一刻留底。
      host.dataset.tex = block.tex;
      if (block.display) {
        // 块级公式给一颗悬停淡显的复制按钮；行内公式不插 —— 行内公式
        // 只有一行高，塞个按钮进去会把行高撑开，整段文字的基线全乱。
        if (!host.querySelector('.math-copy-btn')) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'math-copy-btn';
          btn.textContent = '复制';
          btn.title = '复制 LaTeX 源码';
          btn.setAttribute('aria-label', '复制 LaTeX 源码');
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            void copyToClipboard(block.tex).then((ok) => {
              btn.textContent = ok ? '已复制' : '失败';
              setTimeout(() => {
                btn.textContent = '复制';
              }, 1200);
            });
          });
          host.appendChild(btn);
        }
      } else {
        // 行内公式：没法插按钮，用 tooltip 告诉用户右键能复制
        host.title = '右键可复制 LaTeX';
      }
    } catch {
      host.textContent = block.tex;
      host.classList.add('math-error');
    }
    host.querySelector('.math-loading')?.remove();
  });
}