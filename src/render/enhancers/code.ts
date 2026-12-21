/**
 * 代码块增强（F03）。
 *
 * 规格：
 *   - 语法高亮（Shiki，动态加载）
 *   - 行号
 *   - 一键复制
 *   - 超长代码块默认折叠 + 展开
 *   - 单块自动换行开关 + 全局换行开关
 *
 * 设计：先用轻量结构（语言标签 + 行号 + 复制按钮）立刻渲染，
 * 高亮异步补上，避免首屏被 Shiki 阻塞（架构文档 §4.3 硬性规则 4）。
 */

export interface CodeEnhanceOptions {
  /** 全局自动换行 */
  wrap?: boolean;
  /** 超过这个行数默认折叠 */
  collapseAfter?: number;
  /** 复制回调（默认写剪贴板） */
  onCopy?: (text: string, btn: HTMLElement) => void;
}

const DEFAULT_COLLAPSE_AFTER = 30;

/** 从 `<pre><code class="language-xxx">` 提取语言 */
function langOf(code: HTMLElement): string {
  const cls = code.className || '';
  const m = /language-([\w+#.-]+)/i.exec(cls);
  return (m?.[1] ?? '').toLowerCase();
}

/**
 * 增强阅读区里所有代码块。
 * 返回需要异步高亮的任务列表，由调用方决定何时跑。
 */
export function enhanceCodeBlocks(
  root: ParentNode,
  opts: CodeEnhanceOptions = {},
): Array<() => Promise<void>> {
  const collapseAfter = opts.collapseAfter ?? DEFAULT_COLLAPSE_AFTER;
  const pres = Array.from(root.querySelectorAll('pre')).filter(
    (pre) => pre.closest('.codeblock') === null,
  );

  const jobs: Array<() => Promise<void>> = [];

  for (const pre of pres) {
    const codeEl = pre.querySelector('code');
    if (!codeEl) continue;

    const raw = codeEl.textContent ?? '';
    const lang = langOf(codeEl as HTMLElement);
    const lines = raw.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    if (lines.length === 0) lines.push('');

    // ---- 外层容器 ----
    const wrap = document.createElement('div');
    wrap.className = 'codeblock';
    wrap.dataset.lang = lang || 'code';
    // P1-1：行号在 <pre> 上，这里把 <pre> 换掉了，得把行号搬到新容器上，
    // 否则滚动锚点、批注定位、搜索跳转到代码块时全都找不到行号。
    const ls = pre.dataset.lineStart;
    const le = pre.dataset.lineEnd;
    if (ls) wrap.dataset.lineStart = ls;
    if (le) wrap.dataset.lineEnd = le;

    // ---- 头部：语言 + 行数 + 换行 + 复制 ----
    const head = document.createElement('div');
    head.className = 'cb-head';

    const langLabel = document.createElement('span');
    langLabel.className = 'cb-lang';
    langLabel.textContent = lang || 'code';

    const info = document.createElement('span');
    info.className = 'cb-info';
    info.textContent = `${lines.length} 行`;

    const wrapBtn = document.createElement('button');
    wrapBtn.className = 'cb-btn';
    wrapBtn.type = 'button';
    wrapBtn.dataset.act = 'wrap';
    wrapBtn.textContent = '自动换行';
    wrapBtn.title = '在自动换行 / 横向滚动之间切换';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'cb-btn';
    copyBtn.type = 'button';
    copyBtn.dataset.act = 'copy';
    copyBtn.textContent = '复制';
    copyBtn.title = '复制这段代码';

    head.append(langLabel, info, wrapBtn, copyBtn);

    // ---- 主体：行号 + 代码 ----
    const body = document.createElement('div');
    body.className = 'cb-body';

    const gut = document.createElement('div');
    gut.className = 'gut';
    const gutFrag = document.createDocumentFragment();
    for (let i = 1; i <= lines.length; i++) {
      const d = document.createElement('i');
      d.textContent = String(i);
      gutFrag.appendChild(d);
    }
    gut.appendChild(gutFrag);

    const preNew = document.createElement('pre');
    const codeNew = document.createElement('code');
    codeNew.className = 'hljs' + (lang ? ` language-${lang}` : '');
    // 先用纯文本占位，高亮后替换（textContent 天然安全）
    codeNew.textContent = raw.replace(/\n$/, '');
    preNew.appendChild(codeNew);

    body.append(gut, preNew);

    wrap.append(head, body);

    // ---- 超长折叠 ----
    // R11-P3：折叠按钮放在 `.cb-head` 里，不再单独造 `.cb-foot`。
    // 以前展开时直接把 `.cb-foot` 删掉，于是「展开后想再收起」根本做不到 ——
    // 按钮自己把唯一的入口消灭了。现在同一个按钮来回切。
    const foldBtn = document.createElement('button');
    foldBtn.className = 'cb-btn';
    foldBtn.type = 'button';
    foldBtn.dataset.act = 'fold';
    if (lines.length > collapseAfter) {
      wrap.classList.add('collapsed');
      foldBtn.textContent = `展开全部（共 ${lines.length} 行）`;
      foldBtn.title = '展开这段代码';
      // 插在「自动换行」之前：折叠是更高频的动作，靠左一点更顺手
      head.insertBefore(foldBtn, wrapBtn);
    }

    // 全局换行
    if (opts.wrap) {
      wrap.classList.add('wrap');
      wrapBtn.textContent = '取消换行';
    }

    pre.parentNode?.replaceChild(wrap, pre);

    // ---- 交互 ----
    wrap.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'copy') {
        if (opts.onCopy) opts.onCopy(raw, btn);
        else void defaultCopy(raw, btn);
      } else if (act === 'wrap') {
        const on = wrap.classList.toggle('wrap');
        btn.textContent = on ? '取消换行' : '自动换行';
      } else if (act === 'fold') {
        // R11-P3：可来回切。收起时若按钮已经滚出视口上方（长代码块滚到下面
        // 才点），把代码块本身带回视口，否则用户会看到「点了没反应」——
        // 其实是收起来了，只是一屏之外。
        const collapsed = wrap.classList.toggle('collapsed');
        btn.textContent = collapsed ? `展开全部（共 ${lines.length} 行）` : '收起代码';
        btn.title = collapsed ? '展开这段代码' : '收起这段代码';
        if (collapsed) wrap.scrollIntoView({ block: 'nearest' });
      }
    });

    // ---- 异步高亮任务 ----
    if (lang && lang !== 'text' && lang !== 'plaintext') {
      jobs.push(async () => {
        try {
          const { highlightCode } = await import('./shiki-lite');
          const html = await highlightCode(raw, lang);
          if (html && codeNew.isConnected) {
            // MINOR-2（第二轮审计）：Shiki 的 `codeToHtml` 返回的是**完整的**
            // `<pre class="shiki" style="…"><code>…</code></pre>`。
            // 原样塞进我们自己的 `<code>` 里就成了
            // `<pre><code><pre><code>…</code></pre></code></pre>` ——
            // 中间那个 `<pre>` 会被 `.codeblock pre` 的 `padding: 13px 14px`
            // 再吃一遍，于是高亮完成后代码整体右移并多出上边距：
            // 行号栏和代码的左缘对不齐，代码块也突然变高（滚动位置跳）。
            // 这里只取内层 `<code>` 的内容，把 Shiki 的配色搬到我们已有的
            // `<pre>` 上，DOM 形状保持不变。
            const tpl = document.createElement('template');
            tpl.innerHTML = html;
            const shikiPre = tpl.content.querySelector('pre');
            const shikiCode = shikiPre?.querySelector('code');
            if (shikiCode) {
              // P2-2（v3.2 收口）：只搬前景色，**不搬背景色**。
              //
              // Shiki 的 `<pre style>` 带着主题自带的底色 —— `github-light`
              // 与 `vitesse-light` 都是 `background-color:#ffffff`。护眼
              // （sepia）主题用的正是 `vitesse-light`，于是深色 `--code-bg`
              // 的代码块里嵌着一个纯白内框，像贴了一张白纸；行号栏
              // （`.codeblock .gut`）与代码区还会被切成两种底色。
              // 背景统一由 `.codeblock` 的 `var(--code-bg)` 决定，这里只同步
              // 前景色，让三套主题下代码块的底色始终一致。
              const fg = shikiPre?.style.color;
              if (fg) preNew.style.color = fg;
              else preNew.removeAttribute('style');
              codeNew.innerHTML = shikiCode.innerHTML;
            } else {
              codeNew.innerHTML = html;
            }
          }
        } catch {
          /* 高亮失败不影响阅读，保留纯文本 */
        }
      });
    }
  }

  return jobs;
}

/** 默认复制实现：优先 Clipboard API，退化到 execCommand */
async function defaultCopy(text: string, btn: HTMLElement): Promise<void> {
  const original = btn.textContent;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    btn.textContent = '已复制';
    setTimeout(() => {
      btn.textContent = original;
    }, 1200);
  } catch {
    btn.textContent = '复制失败';
    setTimeout(() => {
      btn.textContent = original;
    }, 1200);
  }
}
