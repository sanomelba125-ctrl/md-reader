/**
 * N04 扩展语法：`==高亮==`、`[[wiki 链接]]`、front-matter。
 *
 * 为什么用 markdown-it 插件而不是后处理 HTML：
 * 后处理会误伤代码块、链接文字、属性值里的同形文本。
 * 在 inline/block 层做，天然避开代码围栏（markdown-it 已经把代码当独立 token）。
 *
 * 全部是纯函数式插件，不碰 DOM，可以单测。
 */

import type MarkdownIt from 'markdown-it';
import type StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs';
import { isMarkdownPath } from '@/app/paths';

/* ============================== ==高亮== ============================== */

/**
 * `==文字==` → `<mark class="hl">文字</mark>`
 *
 * 规则细节：
 * - 开闭标记必须成对，且标记内侧不能是空格（`== 文字 ==` 不算）
 * - 支持多段：`==a== 和 ==b==`
 * - 不支持跨行（跟旧版行为一致，跨行高亮容易误伤整段）
 */
export function markPlugin(md: MarkdownIt): void {
  md.inline.ruler.before('emphasis', 'md_mark', (state: StateInline, silent: boolean) => {
    const start = state.pos;
    const src = state.src;

    // 必须正好两个 '='
    if (src.charCodeAt(start) !== 0x3d || src.charCodeAt(start + 1) !== 0x3d) return false;
    // `===` 之类不处理，交回给普通文本
    if (src.charCodeAt(start + 2) === 0x3d) return false;

    const inner = start + 2;
    // 内侧不能直接是空白
    if (inner >= src.length) return false;
    if (!isMarkable(src.charCodeAt(inner))) return false;

    // 找收尾的 `==`
    let end = inner;
    while (end < src.length) {
      const ch = src.charCodeAt(end);
      if (ch === 0x0a) return false; // 不跨行
      if (ch === 0x3d && src.charCodeAt(end + 1) === 0x3d) {
        // 收尾标记前不能是空格
        if (isMarkable(src.charCodeAt(end - 1))) break;
      }
      end++;
    }
    if (end >= src.length) return false;

    if (!silent) {
      const token = state.push('md_mark_open', 'mark', 1);
      token.markup = '==';
      const text = state.push('text', '', 0);
      text.content = src.slice(inner, end);
      const close = state.push('md_mark_close', 'mark', -1);
      close.markup = '==';
    }

    state.pos = end + 2;
    return true;
  });
}

/** 可以作为高亮边界的字符：非空白、非标点挤压 */
function isMarkable(code: number): boolean {
  if (Number.isNaN(code)) return false;
  // 空白
  if (code === 0x20 || code === 0x09 || code === 0x0a) return false;
  return true;
}

/* ============================== [[wiki 链接]] ============================== */

export interface WikiLinkInfo {
  /** 目标文件名（可能带 .md 后缀，也可能不带） */
  target: string;
  /** `[[目标|显示文字]]` 里的显示文字 */
  label: string;
  /** `[[目标#锚点]]` 里的锚点 */
  anchor: string;
}

/**
 * `[[文件名]]` / `[[文件名|显示文字]]` / `[[文件名#锚点]]`
 * → `<a class="wikilink" href="…">显示文字</a>`
 *
 * 按文件名解析（不需要完整路径），由渲染后的链接分流去 workspace 里找。
 * href 用相对形式 `文件名.md`，交给 classifyLink 判定为 md 链接。
 */
export function wikiLinkPlugin(md: MarkdownIt): void {
  md.inline.ruler.before('link', 'md_wikilink', (state: StateInline, silent: boolean) => {
    const start = state.pos;
    const src = state.src;

    if (src.charCodeAt(start) !== 0x5b || src.charCodeAt(start + 1) !== 0x5b) return false;

    const close = src.indexOf(']]', start + 2);
    if (close < 0) return false;
    // 不跨行
    const raw = src.slice(start + 2, close);
    if (raw.indexOf('\n') >= 0) return false;
    if (raw.trim() === '') return false;
    // `[[[` 这种怪写法不接
    if (src.charCodeAt(start + 2) === 0x5b) return false;

    const info = parseWikiInner(raw);
    if (!info) return false;

    if (!silent) {
      const token = state.push('link_open', 'a', 1);
      token.attrSet('href', wikiHref(info));
      token.attrSet('class', 'wikilink');
      token.attrSet('data-wiki', info.target);
      if (info.anchor) token.attrSet('data-anchor', info.anchor);

      const text = state.push('text', '', 0);
      text.content = info.label;

      state.push('link_close', 'a', -1);
    }

    state.pos = close + 2;
    return true;
  });
}

/** 解析 `目标|显示` 或 `目标#锚点` */
export function parseWikiInner(raw: string): WikiLinkInfo | null {
  let body = raw.trim();
  if (!body) return null;

  let label = '';
  const pipe = body.indexOf('|');
  if (pipe >= 0) {
    label = body.slice(pipe + 1).trim();
    body = body.slice(0, pipe).trim();
  }

  let anchor = '';
  const hash = body.indexOf('#');
  if (hash >= 0) {
    anchor = body.slice(hash + 1).trim();
    body = body.slice(0, hash).trim();
  }

  if (!body) return null;
  // 只接受像文件名的目标，避免把 `[[随便]][[写]]` 当链接
  if (/[[\]]/.test(body)) return null;

  return {
    target: body,
    label: label || (anchor ? `${body} › ${anchor}` : body),
    anchor,
  };
}

/** wiki 链接的 href：优先补 .md 后缀，带锚点 */
export function wikiHref(info: WikiLinkInfo): string {
  // P2-1：四个扩展名都认（`.mdown` / `.mkd` 也是在世的 Markdown 文件，
  // 补成 `.mdown.md` 会指向一个不存在的目标）。
  const name = isMarkdownPath(info.target) ? info.target : `${info.target}.md`;
  return info.anchor ? `${name}#${info.anchor}` : name;
}

/* ============================== front-matter ============================== */

export interface FrontMatter {
  /** 原始 YAML 文本（不含分隔线） */
  raw: string;
  /**
   * 解析出的键值对。
   *
   * 数组字段在这里是**逗号拼接后的字符串**（`['a','b']` → `'a, b'`）。
   * 这样做的原因是历史契约：`extended.test.ts` 一直断言 `fm.data.tags` 是
   * 字符串，改成数组会把所有既有调用方（标题猜名字、搜索）一起弄坏。
   * 需要真正的数组请读 `lists`。
   */
  data: Record<string, string>;
  /**
   * 数组字段（R11-P2）。
   *
   * 只有 YAML 里写成「多行 `- item`」或「行内 `[a, b]`」的键才会出现在这里。
   * `data[key]` 仍然是逗号拼接的字符串，两个视图并存。
   */
  lists?: Record<string, string[]>;
  /** 占用的行数（含两条分隔线） */
  lines: number;
}

/**
 * 从源码里剥掉开头的 front-matter。
 *
 * 只认文件最开头（允许前面有 BOM 或空行）的 `---`，避免误伤正文里的水平线。
 * 返回剩余源码与解析结果；没有 front-matter 时 `fm` 为 null。
 */
export function extractFrontMatter(source: string): { body: string; fm: FrontMatter | null } {
  const text = source.replace(/^\uFEFF/, '');
  // 允许开头有少量空行
  const lead = /^(?:\s*\n)*/.exec(text)?.[0] ?? '';
  const rest = text.slice(lead.length);
  if (!rest.startsWith('---')) return { body: source, fm: null };

  // 第一条分隔线必须在独立一行
  const firstNl = rest.indexOf('\n');
  if (firstNl < 0) return { body: source, fm: null };
  if (rest.slice(0, firstNl).trim() !== '---') return { body: source, fm: null };

  // 找结束分隔线（`---` 或 `...`）
  const lines = rest.split('\n');
  let closeAt = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim();
    if (t === '---' || t === '...') {
      closeAt = i;
      break;
    }
  }
  if (closeAt < 0) return { body: source, fm: null };

  const yamlLines = lines.slice(1, closeAt);
  const data: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  // R11-P2：`tags:` 后面换行接 `  - a` 的多行数组。用 for + 手动推进，
  // 因为一个键的取值可能吃掉后面若干行。
  for (let i = 0; i < yamlLines.length; i += 1) {
    const line = yamlLines[i] ?? '';
    const m = /^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!m || !m[1]) continue;
    const key = m[1];
    const inline = (m[2] ?? '').trim();

    // 行内数组：`tags: [a, b, c]`
    if (inline.startsWith('[') && inline.endsWith(']')) {
      const items = inline
        .slice(1, -1)
        .split(',')
        .map((s) => stripQuotes(s.trim()))
        .filter((s) => s !== '');
      lists[key] = items;
      data[key] = items.join(', ');
      continue;
    }

    // 多行数组：本行取值为空（或只有注释），后续连续 `- item`
    if (inline === '' || inline.startsWith('#')) {
      const items: string[] = [];
      let j = i + 1;
      for (; j < yamlLines.length; j += 1) {
        const next = (yamlLines[j] ?? '').trim();
        if (next === '') continue;
        const dash = /^-\s+(.+)$/.exec(next);
        if (!dash || !dash[1]) break;
        items.push(stripQuotes(dash[1].trim()));
      }
      if (items.length > 0) {
        lists[key] = items;
        data[key] = items.join(', ');
        i = j - 1;
        continue;
      }
    }

    data[key] = stripQuotes(inline);
  }

  const consumed = lead.length ? lead.split('\n').length - 1 : 0;
  return {
    body: lines.slice(closeAt + 1).join('\n'),
    fm: {
      raw: yamlLines.join('\n'),
      data,
      ...(Object.keys(lists).length > 0 ? { lists } : {}),
      lines: closeAt + 1 + consumed,
    },
  };
}

function stripQuotes(s: string): string {
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  // 行尾注释：只在非引号包裹时剥掉
  const hash = s.indexOf(' #');
  return hash > 0 ? s.slice(0, hash).trim() : s;
}

/**
 * 把 front-matter 渲染成元信息卡片（HTML 字符串）。
 *
 * 用 `<details>` 让用户可折叠。
 * 值走 HTML 转义，防止 `title: <script>` 之类注入。
 *
 * R11-P2 的三处变化：
 *  1. **默认折叠**（以前硬编码 `open`，每篇笔记首屏都被一张大表格顶下去）；
 *     需要展开时由调用方传 `{ defaultOpen: true }`。
 *  2. 摘要行右侧直接露出最多 4 枚 `tags` 芯片 —— 标签是「这篇讲什么」的索引，
 *     藏进折叠区就等于没有。
 *  3. 数组字段在展开态用 `.fm-tags` 芯片排布，而不是挤成一长串逗号文本。
 */
export function renderFrontMatterCard(fm: FrontMatter, opts?: { defaultOpen?: boolean }): string {
  const keys = Object.keys(fm.data);
  const lists = fm.lists ?? {};

  const rows = keys
    .map((k) => {
      const arr = lists[k];
      const val =
        arr && arr.length > 0
          ? `<span class="fm-tags">${arr.map((t) => `<span class="fm-tag">${escapeHtml(t)}</span>`).join('')}</span>`
          : escapeHtml(fm.data[k] ?? '');
      return `<div class="fm-row"><span class="fm-key">${escapeHtml(k)}</span>`
        + `<span class="fm-val">${val}</span></div>`;
    })
    .join('');

  const count = keys.length > 0 ? `${keys.length} 项` : '无字段';

  // 摘要行芯片：`tags` 优先，其次 `tag`；最多 4 枚，多出来的用 `+N` 收尾
  const tagList = lists.tags ?? lists.tag ?? [];
  const shown = tagList.slice(0, 4);
  const chips = shown
    .map((t) => `<span class="fm-tag">#${escapeHtml(t)}</span>`)
    .join('');
  const more = tagList.length > shown.length ? `<span class="fm-tag fm-tag--more">+${tagList.length - shown.length}</span>` : '';
  const chipHtml = shown.length > 0 ? `<span class="fm-sum-tags">${chips}${more}</span>` : '';

  return (
    `<details class="fm-card"${opts?.defaultOpen === true ? ' open' : ''}><summary class="fm-sum">`
    + `<span class="fm-badge">元信息</span>`
    + `<span class="fm-hint">${escapeHtml(count)}</span>`
    + chipHtml
    + `</summary><div class="fm-body">${rows}</div></details>`
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ========================== GitHub Alerts ========================== */

/**
 * GitHub 风格的 5 类提示块：`> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` /
 * `[!WARNING]` / `[!CAUTION]`。
 *
 * 以前这里是「假实现」——`extended.test.ts` 里那个用例叫
 * 「github alerts 仍然工作」，但只 `renderMarkdown()` 了一下，一个 DOM 断言都没有，
 * 所以 5 类提示块从来没被渲染成 `.alert`，全部退化成了普通引用块
 * （审计 P1-6 点名）。
 *
 * 为什么在 `blockquote` 的 token 流上改而不是写新的 block ruler：
 * markdown-it 已经正确解析了引用块的边界（嵌套、懒续行这些麻烦事它做对了），
 * 我只需要在 `blockquote_open` 之后偷看第一段是不是 `[!NOTE]` 标记。
 * 自己写 ruler 就得把引用块的复杂度重写一遍。
 *
 * 关键细节：标记必须**独占段落的第一行**，且后面不能有其它内容。
 * `> [!NOTE] 这是提示` （标记与正文同一行）在 GitHub 上不识别，这里也不识别 ——
 * 否则 `> [!NOTE] 这样的句子` 这种正常引用会被误判成提示块。
 */
export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

/** 标记 → 类型。**必须大写**，GitHub 只认大写。 */
const ALERT_KINDS: Record<string, AlertKind> = {
  NOTE: 'note',
  TIP: 'tip',
  IMPORTANT: 'important',
  WARNING: 'warning',
  CAUTION: 'caution',
};

/** 默认标题（用户没在标记后面写自定义标题时用它） */
const ALERT_TITLES: Record<AlertKind, string> = {
  note: '注意',
  tip: '提示',
  important: '重要',
  warning: '警告',
  caution: '小心',
};

/**
 * 从引用块第一段里剥离 `[!KIND]` 标记。
 *
 * 返回 `null` 表示这段不是提示块标记，调用方保持原样。
 * 返回 `{kind, title, fold}` 时，`title` 可能是空串（表示用默认标题）。
 *
 * 只在 `inline` token 的 `content` 上动 —— 那正是段落正文。
 *
 * R11-P9：标记后面可以跟 `-` / `+` 表示「默认折叠 / 默认展开」（Obsidian 的
 * Callout 折叠语法）。这两个符号必须紧贴 `]`，中间有空格就是普通标题文字。
 */
function parseAlertMarker(content: string): { kind: AlertKind; title: string; fold: '-' | '+' | null } | null {
  const m = /^\[!([A-Z]+)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n|$)/.exec(content);
  if (!m || !m[1]) return null;
  const kind = ALERT_KINDS[m[1]];
  if (!kind) return null;
  const sign = m[2];
  return {
    kind,
    title: (m[3] ?? '').trim(),
    fold: sign === '-' || sign === '+' ? sign : null,
  };
}

/**
 * 把 `[!KIND]` 标记从第一个 inline token 里剥掉，并把外层 blockquote 换成
 * 自定义的 `alert_open` / `alert_close` token。
 *
 * **必须在 `inline` 核心规则之前跑**：`inline` 规则会用 `inline.content` 重新解析
 * 出行内子节点。晚于它，子节点里已经躺着字面量 `[!NOTE]`，只改 `content` 不会
 * 让那串文字消失（这个坑第一版就踩了：正文里会多出一行 `[!NOTE]`）。
 *
 * 为什么改成自定义 token 而不是给 blockquote 打 meta：
 * `blockquote_close` 上拿不到 open 的 meta，渲染时要往回扫找匹配的 open，
 * 嵌套引用下容易错，而且是 O(n²)。换成自定义 token 后，开闭各自独立可渲染。
 */
export function alertPlugin(md: MarkdownIt): void {
  md.core.ruler.before('inline', 'md_alerts', (state) => {
    const tokens = state.tokens;
    // 栈记录「待配对的 alert_open 在 tokens 里的下标」，遇到 blockquote_close 时
    // 若栈顶就是它，说明这一对要整体改名。
    const openStack: number[] = [];

    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (!t) continue;

      if (t.type === 'blockquote_open') {
        openStack.push(i);
        continue;
      }

      if (t.type === 'blockquote_close') {
        const openIdx = openStack.pop();
        const open = openIdx === undefined ? undefined : tokens[openIdx];
        if (openIdx !== undefined && open?.meta) {
          const meta = open.meta as { alert?: AlertKind; alertTitle?: string; alertFold?: '-' | '+' | null };
          if (meta.alert) {
            open.type = 'alert_open';
            t.type = 'alert_close';
            // 重建 meta（markdown-it 的 meta 只要求是对象，这里保持纯数据）
            open.meta = { kind: meta.alert, title: meta.alertTitle ?? '', fold: meta.alertFold ?? null };
            // close 也要知道自己配的是 `<div>` 还是 `<details>`，否则收尾标签会错配
            t.meta = { fold: meta.alertFold ?? null };
          }
        }
        continue;
      }

      // 只在「引用块的直接第一段」上找标记：栈顶打开后，紧跟着的
      // paragraph_open + inline 就是第一段。用层深判断比下标硬编码稳。
      const openIdx = openStack[openStack.length - 1];
      if (openIdx === undefined) continue;
      const openTok = tokens[openIdx];
      if (!openTok || openTok.meta) continue; // 已经处理过
      if (t.type !== 'paragraph_open') continue;
      if (i !== openIdx + 1) continue; // 不是第一段

      const inline = tokens[i + 1];
      const paraClose = tokens[i + 2];
      if (!inline || inline.type !== 'inline' || !paraClose || paraClose.type !== 'paragraph_close') continue;

      const hit = parseAlertMarker(inline.content);
      if (!hit) continue;

      const nl = inline.content.indexOf('\n');
      const body = nl < 0 ? '' : inline.content.slice(nl + 1);
      openTok.meta = { alert: hit.kind, alertTitle: hit.title, alertFold: hit.fold };

      if (body === '') {
        // 标记行就是整个第一段（`> [!NOTE]` 后面直接换行）：把这段整个删掉，
        // 否则会渲染出一个空的 <p></p> 把标题顶开。
        tokens.splice(i, 3);
        // splice 之后 i 指向原来的第 4 个 token，for 循环的 i += 1 会跳过它，
        // 所以先退回一格。
        i -= 1;
      } else {
        inline.content = body;
      }
    }
    return true;
  });

  md.renderer.rules.alert_open = (tokens, idx) => {
    const t = tokens[idx];
    const meta = (t?.meta ?? {}) as { kind?: AlertKind; title?: string; fold?: '-' | '+' | null };
    const kind = meta.kind ?? 'note';
    // meta.title 是用户在标记后写的自定义标题；空则用默认中文标题
    const title = (meta.title ?? '').trim() || ALERT_TITLES[kind];
    // 标题走 escapeHtml：`> [!NOTE] <img onerror=...>` 不能注入
    const head =
      `<span class="alert-ico" aria-hidden="true"></span>`
      + `<span class="alert-title">${escapeHtml(title)}</span>`;
    const fold = meta.fold;
    if (fold === '-' || fold === '+') {
      // R11-P9：Obsidian 风格可折叠 Callout。`<summary>` 承担原来的 `.alert-head`
      // 角色（同一个类名，样式与既有断言都不用动），折叠体多一层 `.alert-body`。
      return (
        `<details class="alert alert-${kind} alert-fold"${fold === '+' ? ' open' : ''}>`
        + `<summary class="alert-head">${head}</summary>`
        + `<div class="alert-body">\n`
      );
    }
    return (
      `<div class="alert alert-${kind}">`
      + `<div class="alert-head">${head}</div>`
      + `<div class="alert-body">\n`
    );
  };

  md.renderer.rules.alert_close = (tokens, idx) => {
    // 收尾标签必须与外层开标签配对：`<details>` 配 `</details>`，
    // `<div>` 配 `</div>`。折叠态的信息由上面 alert_open 时写在 close token 的
    // meta 里（blockquote_close 拿不到 open 的 meta，只能提前带过来）。
    const meta = (tokens[idx]?.meta ?? {}) as { fold?: '-' | '+' | null };
    const fold = meta.fold;
    return fold === '-' || fold === '+' ? '</div>\n</details>\n' : '</div>\n</div>\n';
  };
}

/* ============================== 统一注册 ============================== */

/** 注册所有 N04 行内扩展（不含 front-matter，它是预处理） */
export function installExtendedSyntax(md: MarkdownIt): void {
  md.use(markPlugin);
  md.use(wikiLinkPlugin);
  md.use(alertPlugin);
  // mark 需要对应的渲染规则
  md.renderer.rules.md_mark_open = () => '<mark class="hl">';
  md.renderer.rules.md_mark_close = () => '</mark>';
}
