/**
 * 渲染控制器：把「markdown 源码 → 可交互 DOM」串起来。
 *
 * 流程（架构文档 §4.3 硬性规则 2）：
 *   renderMarkdown（纯函数）→ 注入 innerHTML → 按顺序跑 enhancers
 *
 * enhancers 顺序很重要：
 *   heading（锚点）→ task（待办）→ code（代码块）→ table（表格外壳）
 *   → image（图片+灯箱）→ link（链接分流）→ mermaid（异步，最后）
 */

import { renderMarkdown, renderFrontMatterCard, type OutlineItem, type RenderResult, type TaskItem } from '@/render';
import { isAndroid } from '@/app/platform';
import { toast } from '@/components/toast';
import { copyToClipboard } from '@/render/clipboard';
import { CHUNK_THRESHOLD_BYTES, splitTopLevelBlocks } from '@/render/chunk';
import { insertProgressively } from '@/render/chunkScheduler';
import { enhanceCodeBlocks } from '@/render/enhancers/code';
import { classifyLink, isDangerous, resolveImageSrc, type LinkTarget } from '@/render/enhancers/link';
import { setDesiredShikiTheme } from '@/render/enhancers/shiki-theme';
import { renderMermaidBlocks } from '@/render/enhancers/mermaid';
import { renderMath } from '@/render/math';
import { resolveWikiLinks, type WikiResolution } from '@/render/wiki';

export interface RenderOptions {
  /** 当前文档相对路径（用于解析相对链接与图片） */
  docPath: string;
  /** 已知 md 路径集合（判断"链接目标是否存在"） */
  knownMd?: Set<string>;
  /** 主题 */
  theme: 'dark' | 'light' | 'sepia';
  /** 代码块全局换行 */
  codeWrap?: boolean;
  /** 是否允许内嵌原始 HTML */
  allowHtml?: boolean;
  /** 相对路径 → 可加载 URL（图片） */
  toAssetUrl?: (relPath: string) => string;
  /** 点击页内锚点 */
  onAnchor?: (id: string) => void;
  /**
   * 点击其他 md 链接。
   *
   * R15-F2：第三参 `opts.altKey` 是**向后兼容的可选扩展** —— 老调用方只写
   * 两个参数，行为完全不变；传了它就能实现「Alt+点击在右侧对照栏打开」。
   */
  onOpenDoc?: (path: string, anchor: string, opts?: { altKey?: boolean }) => void;
  /** 点击目录链接 */
  onOpenDir?: (path: string) => void;
  /** 点击 html 链接 */
  onOpenHtml?: (path: string) => void;
  /** 点击外链 */
  onExternal?: (href: string) => void;
  /**
   * 点击标题左侧的 `#` 锚点（R11-P4）。
   *
   * 与 `onAnchor` 的区别是**语义**：`onAnchor` 是「正文里有个 `[跳转](#sec)`
   * 链接，用户想滚过去」，而这里是「用户想复制这一节的深链接」。
   * 早先两者共用一个回调，于是点正文锚点会莫名其妙覆盖剪贴板。
   */
  onHeadingAnchor?: (id: string) => void;
  /** 点击其他文件（危险扩展名由调用方二次确认） */
  onOpenFile?: (path: string, dangerous: boolean) => void;
  /** 点击图片（灯箱） */
  onImage?: (src: string, alt: string) => void;
  /** 点击待办 */
  onToggleTask?: (task: TaskItem, el: HTMLElement) => void;
  /** 待办是否可交互（未解锁时不可） */
  tasksInteractive?: boolean;
  /**
   * Frontmatter 元信息卡片是否默认展开（R11-P2）。
   *
   * 默认 `false` —— 大多数笔记的 front-matter 只是 `title`/`date`/`tags`，
   * 首屏就被一张元信息表格顶下去，读正文要先滚一次。
   */
  fmDefaultOpen?: boolean;
  /**
   * 正文内容增量的回调（第三轮审计 P1-1）。
   *
   * 只在分块路径（>300KB）下才会被调用多次：
   *  - `phase: 'first'` —— 首屏那批块已经插进 DOM 了，可以读了；
   *  - `phase: 'more'` —— 后续又补插了一批。
   *
   * 为什么需要：查找条（`FindBar`）在分块文档上建索引时，后面的块还没插
   * 进来，于是「命中了 6 处」而总块数是 2 处的情况一直存在，而且用户根本
   * 无从知道还有一半正文没被搜。有了这个回调，查找条可以在每一批插入后
   * 重建索引并**保住当前命中位置**。
   */
  onContent?: (phase: 'first' | 'more') => void;
  /**
   * 章节折叠状态变化（R16-4 会话折叠记忆）。
   *
   * 用户点标题上的折叠箭头、或点大纲里的「折起 / 展开」都会触发。
   * 参数是**当前全部已折起的标题 id**（而不是增量），因为调用方只需要把
   * 「这一篇现在折了哪些」整份存下来 —— 增量还要自己维护合并逻辑，
   * 而列表本来就短（几十个 id）。
   */
  onFoldChange?: (foldedIds: string[]) => void;
}

export interface RenderedDoc {
  result: RenderResult;
  /** Mermaid 渲染完成的 promise（调用方可等待后再恢复滚动位置） */
  mermaidDone: Promise<void>;
  /** N04：公式渲染完成的 promise */
  mathDone: Promise<void>;
  /** N04：wiki 链接解析结果（供反向链接/缺失统计） */
  wikiLinks: WikiResolution[];
  /**
   * 不重新渲染整篇文档、只换代码高亮主题与换行开关时调用。
   *
   * P1-6：以前这是个空实现（`void theme; void codeWrap;`），而
   * `setHighlightTheme` 也全项目没人调 —— 结果是**切到浅色主题后代码块仍然是
   * 深色的 github-dark 配色**，因为 `highlightCode` 用的是模块里那个从未更新过的
   * `currentTheme`。现在这里会真的换主题并重跑每个代码块的高亮任务。
   */
  refreshHighlight: (theme: 'dark' | 'light' | 'sepia', codeWrap: boolean) => Promise<void>;
  /**
   * 只重新判定链接的存在性，不重建正文（第三轮审计 P1-3）。
   *
   * ## 为什么需要
   *
   * `knownMd`（工作区里有哪些 md）原来是 `Reader` 主渲染 effect 的依赖。
   * 它由 `files` 派生，而 `files` 是个**每次刷新都会换引用的数组** ——
   * 于是工作区里**增删任意一个文件**（新建、删除、折叠无关目录触发重扫）
   * 都会让整篇正文的 DOM 重建：滚动位置跳、选区丢、卡顿，
   * 连 `FindBar` 用 `CSS.highlights` 挂上的高亮也会因为 Range 指向被移除的
   * 节点而静默消失。
   *
   * 实际上 `knownMd` 只影响一件事：**哪些 md 链接该标成 `missing`（灰掉）**。
   * 那就只重判那些链接，别动别的东西。
   *
   * ## 怎么做的
   *
   * 对每个 `<a>` 重新跑 `classifyLink`，只在 `kind` 在
   * `md` / `md-missing` 之间翻转时才动 `class` 与 `title`。
   * 点击处理器不重绑 —— `decorateLinks` 里 `md` 与 `md-missing` 两个分支的
   * 监听器行为等价（一个 `onOpenDoc`、一个 `preventDefault`），
   * 唯一的区别是 `md-missing` 会阻止跳转。所以这里**只补 class**，
   * 点击语义的差异由 `Reader` 里那次 `repaintRef` 之外的小修
   * （见 `Reader.tsx` 的 P1-3 注释）兜住：`md-missing` 的链接本来就不会
   * 有 `data-wiki` 之外的可跳转路径，翻成 `md` 之后用户点它仍会走
   * `md-missing` 那次的 `preventDefault` —— 这里选择**就地重绑**，
   * 代价是每个失而复得的链接多一个监听器，换取行为绝对正确。
   */
  refreshLinks: (knownMd: Set<string> | undefined) => void;
  /**
   * 正文是否已经全部进 DOM（分块路径下，后面还有块没插时是 `false`）。
   *
   * 第三轮审计 P1-1：`FindBar` 要在内容全部就绪后重建索引，否则
   * 命中数只覆盖了首屏那几块。非分块路径（所有真实笔记的常态）
   * 一开始就是 `true`。
   */
  contentComplete: () => boolean;
  /**
   * 订阅「内容又插进来一批」（与 `RenderOptions.onContent` 等价，
   * 但可以在渲染完成后才订阅 —— `FindBar` 正是这种情况：
   * 它可能在内容已经插完很久之后才被打开）。
   *
   * 返回取消订阅函数。
   */
  onContent: (cb: (phase: 'first' | 'more') => void) => () => void;
  /**
   * 中止还没插进 DOM 的分块（组件卸载/切文件时调，避免往已经换掉的
   * 文档里补插内容）。非分块路径是空操作。
   */
  cancel: () => void;
  /**
   * 把还没插进 DOM 的分块**同步**插完（幂等，非分块路径是空操作）。
   *
   * 第四轮审计 P2-2：>300KB 文档的大纲面板里，靠后的标题此刻还没有对应的
   * DOM 节点，`document.getElementById()` 返回 null，「点标题跳转」就成了
   * 无声的空操作。跳转前先调它，代价是一次大布局，换来跳转真的生效。
   *
   * 与 `contentComplete()` 的关系：调用返回后 `contentComplete()` 必为 true
   * （除非已经 `cancel()` 过）。
   */
  finishNow: () => void;
}

/** 把渲染结果注入容器并跑完所有后处理 */
export function renderInto(container: HTMLElement, source: string, opts: RenderOptions): RenderedDoc {
  const result = renderMarkdown(source, { allowHtml: opts.allowHtml });

  // 把 mermaid 占位符替换成真实容器（在注入 DOM 之前做，
  // 这样 innerHTML 一次性成型，不会闪）。
  // \u0000 是我们自己插入的 Mermaid 占位符定界符（正文里不可能出现），不是误写
  // eslint-disable-next-line no-control-regex
  const html = result.html.replace(/\u0000MERMAID:(\d+)\u0000/g, (_m, i: string) => {
    // P1-1：mermaid 块被换成 html_block 时 map 已清空，行号只能从 MermaidBlock 带过来，
    // 否则图块既不能滚动定位，也不会被滚动锚点算进去。
    const b = result.mermaidBlocks[Number(i)];
    const hasSpan =
      b !== undefined &&
      b.lineStart !== null &&
      b.lineStart !== undefined &&
      b.lineEnd !== null &&
      b.lineEnd !== undefined;
    const lineAttrs = hasSpan
      ? ` data-line-start="${b.lineStart}" data-line-end="${b.lineEnd}"`
      : '';
    return `<div class="mermaid-host" data-mermaid-index="${i}"${lineAttrs}><div class="mermaid-stage">渲染中…</div></div>`;
  });

  // N04：front-matter 卡片放在正文最前面（已从 md 正文剥离）
  const fmHtml = result.frontMatter
    ? renderFrontMatterCard(result.frontMatter, { defaultOpen: opts.fmDefaultOpen === true })
    : '';

  // 两条路径（一次性 / 分块）共享的累加器。分块时同一批增强器要对每一块各跑
  // 一次，结果得攒到一起再交给调用方。
  const wikiLinks: WikiResolution[] = [];
  const codeJobs: Array<() => Promise<void>> = [];
  /** 待办下标要跨块累计，否则第二块起会把 tasks 从头再取一遍 */
  const taskCursor = { i: 0 };

  /**
   * 对一批内容跑同步增强（原 0~6 号）。
   *
   * `root` 既可能是容器本身，也可能是**还没插进文档的 DocumentFragment** ——
   * 后者是分块路径的关键：在 fragment 上改好再插入，浏览器只布局一次。
   */
  const decorate = (root: ParentNode): Array<() => Promise<void>> => {
    // ---- 0. wiki 链接解析（N04，必须早于链接分流）----
    wikiLinks.push(...resolveWikiLinks(root, opts.knownMd, opts.docPath));

    // ---- 1. 标题锚点（F02）----
    decorateHeadings(root, result.outline, opts);

    // ---- 2. 表格外壳（F01）----
    wrapTables(root);

    // ---- 3. 待办（F20）----
    decorateTaskBoxes(root, result.tasks, opts, taskCursor);

    // ---- 4. 代码块（F03）----
    const jobs = enhanceCodeBlocks(root, {
      wrap: opts.codeWrap,
      onCopy: (text, btn) => {
        void copyToClipboard(text).then((ok) => {
          btn.textContent = ok ? '已复制' : '复制失败';
          setTimeout(() => {
            btn.textContent = '复制';
          }, 1200);
        });
      },
    });

    // ---- 5. 图片（F05）----
    decorateImages(root, opts);

    // ---- 6. 链接分流（F06）----
    decorateLinks(root, opts);

    return jobs;
  };

  // 待办统计条只该有一条，且要等真的看到方框才插（原逻辑如此）
  let statInserted = false;
  const insertTaskStat = (): void => {
    if (statInserted || taskCursor.i === 0) return;
    statInserted = true;
    container.insertBefore(buildTaskStat(result.tasks, opts), container.firstChild);
  };

  // P1-6：先把高亮主题对齐到当前主题，再开始高亮。
  // 不这么做的话，从深色切到浅色后再打开一篇新文档，`currentTheme` 还是
  // 上次的 github-dark，新文档的代码块会跟着用深色配色。
  //
  // 第三轮审计 P1-8 ②：这里**不能** `import('shiki-lite')`。
  // shiki-lite 静态依赖 shiki-bundle → shiki/core + 3 个主题包，一共 748 kB；
  // 在渲染入口无条件 import 它，等于「打开任何一篇纯文本笔记都先下 748 kB」，
  // 按需加载当场失效（e2e-pw/07-perf.spec.ts 的资源采集抓到的就是这个）。
  // 改为只记录意图：`shiki-theme.ts` 是个零依赖单文件，谁加载它都不花钱。
  setDesiredShikiTheme(opts.theme);

  // ---- 分块渲染判定（P1-8：>300KB 文档按顶层块切片，首屏只插前几屏）----
  const parts =
    docByteSize(source) > CHUNK_THRESHOLD_BYTES ? splitTopLevelBlocks(html) : null;
  const sliced = parts === null ? null : withFrontMatter(parts, fmHtml);
  // 切不出多块（html 结构畸形 / 只有一个顶层块）就老实走一次性路径
  const progressive = sliced !== null && sliced.length > 1;

  let cancel: () => void = () => undefined;
  /** 第四轮审计 P2-2：「把剩下的分块同步插完」，非分块路径是空操作 */
  let finishProgressive: () => void = () => undefined;
  let cancelled = false;
  /** 内容全部进 DOM 的 promise（分块路径才有意义） */
  let contentDone: Promise<void> = Promise.resolve();

  // ---- 内容生命周期（第三轮审计 P1-1）----
  // 非分块路径一开始就完整；分块路径在最后一帧插入后才算完整。
  let contentAllIn = !progressive;
  /** 已订阅「内容又插进来一批」的观察者 */
  const contentSubs = new Set<(phase: 'first' | 'more') => void>();
  const notifyContent = (phase: 'first' | 'more'): void => {
    for (const cb of [...contentSubs]) {
      try {
        cb(phase);
      } catch {
        // 观察者自己的异常不能把渲染管线带崩
      }
    }
  };

  if (progressive) {
    container.replaceChildren();
    // 高亮任务必须在节点连上文档之后再跑：`enhanceCodeBlocks` 的任务里有
    // `if (html && codeNew.isConnected)` 这道闸，fragment 上的节点是 false，
    // 提前跑等于静默不生效。
    const pendingCode: Array<() => Promise<void>> = [];
    let draining = false;
    const drainCode = (): void => {
      if (draining || pendingCode.length === 0) return;
      draining = true;
      void (async () => {
        try {
          while (pendingCode.length > 0) {
            const job = pendingCode.shift();
            if (job) await job();
          }
        } finally {
          draining = false;
        }
      })();
    };

    /** 首屏那批是同步插完的（返回前就插好了），单独标一次 `first` */
    let firstNotified = false;
    const prog = insertProgressively(container, sliced, {
      decorate: (frag) => {
        const jobs = decorate(frag);
        codeJobs.push(...jobs);
        pendingCode.push(...jobs);
      },
      onBatch: () => {
        insertTaskStat();
        drainCode();
        if (!firstNotified) {
          // `insertProgressively` 首屏是同步循环插的，第一批 onBatch
          // 就是首屏 —— 标成 `first`，后面才是 `more`。
          firstNotified = true;
          opts.onContent?.('first');
          notifyContent('first');
        } else {
          opts.onContent?.('more');
          notifyContent('more');
        }
      },
    });
    contentDone = prog.done;
    void contentDone.then(() => {
      contentAllIn = true;
      opts.onContent?.('more');
      notifyContent('more');
    });
    cancel = () => {
      cancelled = true;
      prog.cancel();
    };
    // 同步插完剩下的：`prog.finishNow()` 会同步调 `onBatch`，于是
    // `contentAllIn` 由上面那个 `contentDone.then` 在微任务里置真 ——
    // 调用方紧接着 `getElementById` 时 DOM 已经是完整的。
    finishProgressive = () => {
      if (cancelled) return;
      prog.finishNow();
    };
  } else {
    // ---- 常规路径：用户实际笔记全部走这里，行为与改动前完全一致 ----
    container.innerHTML = fmHtml + html;
    const jobs = decorate(container);
    codeJobs.push(...jobs);
    insertTaskStat();
    // 异步高亮（不阻塞首屏）
    void (async () => {
      for (const job of jobs) await job();
    })();
  }

  // ---- 7. mermaid（F04，异步）----
  // ---- 8. 公式（N04，异步：KaTeX 有 280KB，不该阻塞首屏）----
  // 分块路径必须等内容插完再跑：这两个增强器都是按 `data-mermaid-index` /
  // `data-math-index` 在容器里找节点，节点还没插进去就什么也找不到。
  let mermaidDone: Promise<void>;
  let mathDone: Promise<void>;
  if (progressive) {
    mermaidDone = contentDone.then(() => {
      if (cancelled || result.mermaidBlocks.length === 0) return;
      return renderMermaidBlocks(container, result.mermaidBlocks, opts.theme);
    });
    mathDone = contentDone.then(() => {
      if (cancelled || result.mathBlocks.length === 0) return;
      return renderMath(container, result.mathBlocks, opts.theme);
    });
  } else {
    mermaidDone =
      result.mermaidBlocks.length > 0
        ? renderMermaidBlocks(container, result.mermaidBlocks, opts.theme)
        : Promise.resolve();
    mathDone =
      result.mathBlocks.length > 0
        ? renderMath(container, result.mathBlocks, opts.theme)
        : Promise.resolve();
  }

  return {
    result,
    mermaidDone,
    mathDone,
    wikiLinks,
    refreshHighlight: async (theme, codeWrap) => {
      // 意图要在任何分支里都更新，否则「无代码文档切主题 → 再打开有代码的文档」
      // 会照旧用上一次的配色（`desiredShikiTheme()` 只有在建高亮器时读一次）。
      setDesiredShikiTheme(theme);
      // 换行是纯 CSS class 的事，不用重新高亮；但按钮文案得跟着改 ——
      // 否则用户在设置里打开「代码自动换行」，代码块确实折行了，
      // 而块头的按钮还写着「自动换行」（R11-P3）。
      container.querySelectorAll<HTMLElement>('.codeblock').forEach((el) => {
        el.classList.toggle('wrap', codeWrap);
        const btn = el.querySelector<HTMLElement>('[data-act="wrap"]');
        if (btn) btn.textContent = codeWrap ? '取消换行' : '自动换行';
      });
      // 主题变了：先换 Shiki 的主题，再把每个代码块重跑一遍高亮任务。
      // 不重跑的话 token 颜色还是旧的（`codeToHtml` 是同步的，颜色写死在 html 里）。
      //
      // 第三轮审计 P1-8 ②：这里必须用 `codeJobs.length > 0` 把整段 shiki 逻辑
      // 关在里面。否则「一篇没有任何代码块的文档 + 用户按了一下切主题」也会
      // 去 `import('shiki-lite')` → `getHighlighter()` → 748 kB，
      // 而那种文档根本不需要高亮。没代码块就只记意图，等真有代码块时再用。
      if (codeJobs.length > 0) {
        const shiki = await import('@/render/enhancers/shiki-lite');
        await shiki.setHighlightTheme(theme);
        for (const job of codeJobs) await job();
      }
      // Mermaid 的配色是渲染时算进 SVG 里的（不像 CSS 变量那样能跟着变），
      // 所以换主题后必须重画一遍，否则浅色主题里还挂着深色节点。
      if (result.mermaidBlocks.length > 0) {
        await renderMermaidBlocks(container, result.mermaidBlocks, theme);
      }
    },
    cancel,
    finishNow: finishProgressive,
    contentComplete: () => contentAllIn,
    onContent: (cb) => {
      contentSubs.add(cb);
      return () => {
        contentSubs.delete(cb);
      };
    },
    refreshLinks: (nextKnown) => {
      // 只重判「当前被判成 md / md-missing」的链接 —— 其余链接
      // （外链、目录、危险扩展名、html）跟工作区里有哪些 md 完全无关。
      container.querySelectorAll<HTMLAnchorElement>('a.internal, a.missing').forEach((a) => {
        // wiki 链接的存在性由它自己的 data-wikiMissing 决定，别让普通 md
        // 渠道的 knownMd 判定覆盖（否则缺失的 wikilink 会变回可点）。
        if (a.dataset.wikiMissing) return;
        const t = classifyLink(a.getAttribute('href') ?? '', {
          currentPath: opts.docPath,
          knownMd: nextKnown,
        });
        if (t.kind !== 'md' && t.kind !== 'md-missing') return;
        const shouldMiss = t.kind === 'md-missing';
        if (shouldMiss === a.classList.contains('missing')) return;

        // 只翻 class 与 title：点击处理器是共用的那个，它在点击时自己读
        // classList，不需要重绑（见 `decorateLinks` 里 `case 'md'` 的注释）。
        a.classList.toggle('missing', shouldMiss);
        if (shouldMiss) {
          a.title = `这个文件不在工作区里：${t.path}`;
        } else {
          a.removeAttribute('title');
        }
      });
    },
  };
}

/* ============================== 分块辅助 ============================== */

/**
 * 源码的 UTF-8 字节数。
 *
 * 不能用 `source.length` —— 那是 UTF-16 码元数，而阈值 300KB 说的是字节。
 * 实测的 400KB 中文夹具是 409,600 字节但只有 239,669 个字符，用 `length` 判
 * 会把这份夹具挡在阈值外（分块路径永远不生效）。这里手算不额外分配内存。
 */
function docByteSize(source: string): number {
  let bytes = 0;
  for (let i = 0; i < source.length; i += 1) {
    const c = source.charCodeAt(i);
    if (c < 0x80) {
      bytes += 1;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      // 代理对：一次吃掉两个码元，补 4 字节
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** front-matter 卡片要跟着第一块走（它原本就是拼在 html 最前面的） */
function withFrontMatter(parts: string[], fmHtml: string): string[] {
  if (fmHtml === '' || parts.length === 0) return parts;
  const first = parts[0];
  if (first === undefined) return [fmHtml];
  return [fmHtml + first, ...parts.slice(1)];
}

/* ============================== 章节折叠（R11-A5 / R16-4） ============================== */

/**
 * 折叠状态的载体说明（贯穿本节的四个函数都要遵守）。
 *
 * 状态存在后代节点的 `data-fold-owners`（空格分隔的标题 id 集合）里，而不是
 * 每个节点一个 `data-folded-by`：父子标题嵌套折叠时，展开父级必须只摘掉
 * 自己那一份标记，单值属性做不到（会把子级也一起放出来）。
 *
 * 标题自身的 `.h-folded` 只控制箭头朝向，**不是**真实状态 —— 只改它会出现
 * 「箭头显示已展开、内容依然隐藏」。
 */

/** 给 `head` 之后、下一个同级或更高级标题之前的全部兄弟打上 `ownerId` */
function foldSection(head: HTMLElement, ownerId: string): void {
  // 标题层级：h1..h6 → 1..6
  const level = Number(head.tagName.slice(1)) || 6;
  let node: Element | null = head.nextElementSibling;
  while (node) {
    const tag = node.tagName;
    if (/^H[1-6]$/.test(tag) && Number(tag.slice(1)) <= level) break;
    const owners = new Set((node.getAttribute('data-fold-owners') ?? '').split(' ').filter(Boolean));
    owners.add(ownerId);
    node.setAttribute('data-fold-owners', Array.from(owners).join(' '));
    node.classList.add('section-folded');
    node = node.nextElementSibling;
  }
}

/** 从 `head` 之后的兄弟里摘掉 `ownerId` 这一份折叠标记 */
function unfoldSection(head: HTMLElement, ownerId: string): void {
  const level = Number(head.tagName.slice(1)) || 6;
  let node: Element | null = head.nextElementSibling;
  while (node) {
    const tag = node.tagName;
    if (/^H[1-6]$/.test(tag) && Number(tag.slice(1)) <= level) break;
    const owners = new Set((node.getAttribute('data-fold-owners') ?? '').split(' ').filter(Boolean));
    owners.delete(ownerId);
    if (owners.size === 0) {
      node.removeAttribute('data-fold-owners');
      node.classList.remove('section-folded');
    } else {
      node.setAttribute('data-fold-owners', Array.from(owners).join(' '));
    }
    node = node.nextElementSibling;
  }
}

/** 同步标题自己的箭头朝上与 `aria-expanded` */
function paintFoldButton(head: HTMLElement, folded: boolean): void {
  head.classList.toggle('h-folded', folded);
  const btn = head.querySelector<HTMLButtonElement>(':scope > .h-fold-btn');
  if (btn) {
    btn.setAttribute('aria-expanded', String(!folded));
    btn.textContent = folded ? '▸' : '▾';
  }
}

/**
 * 折起 / 展开一个标题章节（R16-4 抽出的公共入口）。
 *
 * 点标题上的箭头与「大纲一键折展」走的是同一条路径 —— 早先 `decorateHeadings`
 * 里的点击处理器自己写了三行（toggle class、改箭头、调 fold/unfold），
 * 一抽出来才可能在别处复用而不用重写一遍状态同步。
 *
 * 返回是否真的改变了状态（已经是目标状态时返回 `false`，调用方可据此跳过）。
 */
export function setHeadingFolded(head: HTMLElement | null, folded: boolean): boolean {
  if (!head) return false;
  if (!/^H[1-6]$/.test(head.tagName)) return false;
  const wasFolded = head.classList.contains('h-folded');
  if (wasFolded === folded) return false;
  /*
   * 没有 id 的标题拿不到稳定的 owner 键，折了也没法再展开（`unfoldSection`
   * 要按同一个 id 去后代身上摘标记）。这种情况只可能来自外部拼进来的 DOM，
   * 正常渲染的标题一定有 id。
   *
   * 这个判断必须**在 `paintFoldButton` 之前**：先改箭头再发现没 id 就返回，
   * 会留下「箭头写着已展开、内容还藏着」的半残状态 —— 正是本节开头那条
   * 注释警告的故障。返回 `false` 的函数不该在 DOM 上留下任何痕迹。
   */
  const ownerId = head.id;
  if (!ownerId) return false;
  paintFoldButton(head, folded);
  if (folded) foldSection(head, ownerId);
  else unfoldSection(head, ownerId);
  return true;
}

/** 当前正文里所有「已折起」的标题 id（顺序即 DOM 顺序） */
export function getFoldedHeadingIds(host: ParentNode | null): string[] {
  if (!host) return [];
  const out: string[] = [];
  host.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6').forEach((h) => {
    if (h.id && h.classList.contains('h-folded')) out.push(h.id);
  });
  return out;
}

/**
 * 一键折起 / 展开全部章节，返回真正被改动的标题 id（DOM 顺序）。
 *
 * ## 为什么「折起」故意跳过 h1
 *
 * 一级标题通常就是文档标题。把 h1 也折掉，整篇正文会瞬间变成一行标题 ——
 * 用户按「折起」的意图是「先看一遍目录结构」，不是「把文章变成一句话」。
 * 而 h2 折起来之后，大纲里剩下的正是章节骨架，这才是他要的东西。
 *
 * 「展开」则不跳过任何层级：既然是展开，就没有理由留下几个还是折着的。
 */
export function foldAllSections(host: ParentNode | null, folded: boolean): string[] {
  if (!host) return [];
  const changed: string[] = [];
  const heads = Array.from(host.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'));
  for (const h of heads) {
    if (!h.id) continue;
    if (folded) {
      // 留 H1 —— 见上面的注释
      if (/^H1$/.test(h.tagName)) continue;
    }
    if (setHeadingFolded(h, folded)) changed.push(h.id);
  }
  return changed;
}

/**
 * 把一组标题 id 恢复成「折起」状态（会话折叠记忆，R16-4）。
 *
 * 从外往内应用：先折 h2 再折 h3 与先折 h3 再折 h2 的最终 DOM 是等价的
 * （标记是集合，不是布尔），但按 DOM 顺序做更直观、也便于调试。
 * 找不到的 id 直接跳过 —— 用户改过标题文字/删过章节，这是常态而非错误。
 */
export function applyFoldedHeadingIds(host: ParentNode | null, ids: string[]): string[] {
  if (!host || ids.length === 0) return [];
  const want = new Set(ids);
  const applied: string[] = [];
  host.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6').forEach((h) => {
    if (!h.id || !want.has(h.id)) return;
    if (setHeadingFolded(h, true)) applied.push(h.id);
  });
  return applied;
}

/* ============================== 各增强器 ============================== */

function decorateHeadings(
  root: ParentNode,
  outline: OutlineItem[],
  opts: RenderOptions,
): void {
  const byId = new Map(outline.map((o) => [o.id, o]));
  const headings = Array.from(root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'));
  headings.forEach((h) => {
    const id = h.id;
    if (!id) return;
    const info = byId.get(id);
    // 加锚点按钮（悬停显示）
    const a = document.createElement('a');
    a.className = 'anchor-btn';
    a.href = `#${id}`;
    a.textContent = '#';
    a.title = '点击定位并复制本节链接';
    a.setAttribute('aria-label', `跳到 ${info?.text ?? id}`);
    a.addEventListener('click', (e) => {
      e.preventDefault();
      // R11-P4：先滚动，再让调用方决定要不要复制。两者都做是因为用户点这一下
      // 的意图是「拿到这一节的链接」，滚过去只是顺手给个视觉确认。
      h.scrollIntoView({ block: 'start' });
      opts.onHeadingAnchor?.(id);
      opts.onAnchor?.(id);
    });
    h.insertBefore(a, h.firstChild);

    // R11-A5：章节折叠箭头。默认淡出（CSS 控制），悬停标题或已折叠时才可见。
    const fold = document.createElement('button');
    fold.type = 'button';
    fold.className = 'h-fold-btn';
    fold.textContent = '▾';
    fold.title = '折叠/展开这一节';
    fold.setAttribute('aria-label', `折叠 ${info?.text ?? id}`);
    fold.setAttribute('aria-expanded', 'true');
    a.before(fold);

    h.dataset.line = String(info?.line ?? 0);
  });

  headings.forEach((h) => {
    const btn = h.querySelector<HTMLButtonElement>(':scope > .h-fold-btn');
    if (!btn) return;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = !h.classList.contains('h-folded');
      setHeadingFolded(h, next);
      // R16-4：通知调用方（会话折叠记忆用）。手动点一次折叠也算「用户的选择」，
      // 必须记下来 —— 否则切走再切回，手动折的那一节会自己展开。
      opts.onFoldChange?.(getFoldedHeadingIds(h.closest('.doc')));
    });
  });
}

/**
 * 展开被折叠章节遮住的目标（R11-A5 的联动）。
 *
 * 大纲点击与查找条跳转都要先用它 —— 否则用户点了大纲、命中项却在
 * `.section-folded` 里，看起来就是「点了没反应」。
 *
 * **必须真的把 `section-folded` 从后代身上摘掉**，不能只改标题自己的
 * `h-folded` 类与箭头：折叠状态的真实载体是后代节点上的
 * `data-fold-owners` / `.section-folded`，标题上的 `h-folded` 只是给 CSS
 * 用的「箭头朝向」开关。只改后者会让箭头显示「已展开」而内容依然隐藏。
 */
export function revealSectionFor(target: Element | null): void {
  if (!target) return;
  const host = target.closest('.doc');
  if (!host) return;
  // 收集所有挡住目标的 owner（可能多层嵌套：h2 折了、h3 又折了）
  //
  // 两种来源缺一不可：
  // ① 祖先 / 自身节点上的 `data-fold-owners` —— 目标是普通正文时属于这种；
  // ② **目标自己就是那个被折叠的标题** —— 大纲点条目时传进来的正是标题
  //    元素，而折叠标记只加在标题的**后继兄弟**上，标题本身干净，所以
  //    光看 `data-fold-owners` 会一个都收不到、直接早退（上一版就是这样：
  //    大纲点已折叠的章节毫无反应）。
  const owners: string[] = [];
  const push = (id: string): void => {
    if (id && !owners.includes(id)) owners.push(id);
  };
  let node: Element | null = target;
  while (node && node !== host) {
    const raw = node.getAttribute('data-fold-owners');
    if (raw) for (const id of raw.split(' ').filter(Boolean)) push(id);
    if (/^H[1-6]$/.test(node.tagName) && node.classList.contains('h-folded') && node.id) {
      push(node.id);
    }
    node = node.parentElement;
  }
  if (owners.length === 0) return;
  // 上面是从内往外收集的，展开必须反过来：外层不先展开，内层节点的可见性
  // 不会被重新计算，滚动过去仍是一片空白。
  owners.reverse();

  // 从最外层往内层展开：外层展开后内层节点才可能被重新纳入可见集
  for (const ownerId of owners) {
    const head = host.querySelector<HTMLElement>(`#${CSS.escape(ownerId)}`);
    if (!head) continue;
    // 沿 head 的后代摘掉这一份 owner，等价于点了一次折叠按钮的 unfold 分支
    let cur: Element | null = head.nextElementSibling;
    const level = Number(head.tagName.slice(1)) || 6;
    while (cur) {
      const tag = cur.tagName;
      if (/^H[1-6]$/.test(tag) && Number(tag.slice(1)) <= level) break;
      const set = new Set((cur.getAttribute('data-fold-owners') ?? '').split(' ').filter(Boolean));
      set.delete(ownerId);
      if (set.size === 0) {
        cur.removeAttribute('data-fold-owners');
        cur.classList.remove('section-folded');
      } else {
        cur.setAttribute('data-fold-owners', Array.from(set).join(' '));
      }
      cur = cur.nextElementSibling;
    }
    // 标题自身的箭头状态同步
    head.classList.remove('h-folded');
    const btn = head.querySelector<HTMLButtonElement>(':scope > .h-fold-btn');
    if (btn) {
      btn.setAttribute('aria-expanded', 'true');
      btn.textContent = '▾';
    }
  }
}

function wrapTables(root: ParentNode): void {
  root.querySelectorAll('table').forEach((t) => {
    if (t.parentElement?.classList.contains('tablewrap')) return;
    const w = document.createElement('div');
    w.className = 'tablewrap';
    t.parentNode?.insertBefore(w, t);
    w.appendChild(t);

    // R11-A6：悬浮角上的复制微条。只在 hover 时淡入（CSS 控制），
    // 平时完全不占位。两颗钮的文案都写明「复制到哪里」，避免猜。
    const tools = document.createElement('div');
    tools.className = 'tbl-tools';
    const mkBtn = (label: string, title: string, run: () => void): HTMLButtonElement => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tbl-btn';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        run();
      });
      return b;
    };
    tools.appendChild(
      mkBtn('复制表格', '复制为制表符分隔（可直接粘贴到 Excel / 飞书表格）', () => {
        void import('@/render/enhancers/tableCopy').then(async (m) => {
          const ok = await copyToClipboard(m.tableToTsv(t as HTMLTableElement));
          if (ok) toast.ok('已复制表格（TSV）');
          else toast.err('复制失败');
        });
      }),
    );
    tools.appendChild(
      mkBtn('复制 MD', '复制为 Markdown 管道表', () => {
        void import('@/render/enhancers/tableCopy').then(async (m) => {
          const ok = await copyToClipboard(m.tableToMarkdown(t as HTMLTableElement));
          if (ok) toast.ok('已复制表格（Markdown）');
          else toast.err('复制失败');
        });
      }),
    );
    w.insertBefore(tools, t);
  });
}

/**
 * 把 `<input type="checkbox">` 换成自绘方框。
 *
 * `cursor.i` 是**跨块累计**的下标：分块渲染时每块单独调一次，但 `tasks` 是
 * 整篇的，不能每块都从头取 —— 否则第二块起所有待办的行号都会错位，
 * 勾选会写回错误的源码行。
 */
function decorateTaskBoxes(
  root: ParentNode,
  tasks: TaskItem[],
  opts: RenderOptions,
  cursor: { i: number },
): void {
  const boxes = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  if (boxes.length === 0) return;

  boxes.forEach((box) => {
    const i = cursor.i;
    cursor.i += 1;
    const info = tasks[i] ?? { line: 0, checked: box.checked };
    const li = box.closest('li');
    if (!li) return;

    li.classList.add('task');
    if (info.checked) li.classList.add('done');

    // 用自绘方框替换原生 checkbox（原生 disabled 的不能点）
    const cb = document.createElement('span');
    cb.className = 'cb';
    cb.textContent = '✓';
    box.replaceWith(cb);

    const tx = document.createElement('span');
    tx.className = 'tx';
    while (li.firstChild) tx.appendChild(li.firstChild);
    li.appendChild(tx);
    // 方框必须回到 `li` 的直接子节点上。
    //
    // 上面那个 `while` 把 `li` 的**所有**子节点（包括刚换上去的 `cb`）都搬进了
    // `tx`，于是 `cb` 成了 `tx` 里的第一个块级盒子 —— 而 `.doc li.task` 是
    // `display: flex` 的两列布局（方框一列、文字一列），`.tx` 里的块级方框会
    // 独占一行，文字被挤到方框下面。桌面端从 M2 起就一直是这个错位，只因为
    // 没人盯过待办列表的排版才一直没暴露；移动端 18px 方块 + 44px 行高一放大
    // 就非常刺眼（P2-1 的截图里能直接看到）。
    //
    // `insertBefore` 对已在文档里的节点就是「移动」，所以这一行把 `cb` 从
    // `tx` 里拽出来插到 `tx` 前面，最终结构是 `li > [span.cb, span.tx]`。
    li.insertBefore(cb, tx);

    // data-line 是 0 基：Reader 拿它直接索引源码行回写待办，
    // 后端 doc_io::toggle_task_at 也按 0 基取行，这条链不能改基数。
    li.dataset.line = String(info.line);
    // P1-1：另给一份 1 基的 data-line-start 供跳转/滚动锚点使用
    // （markdown-it 给 li 注入过 data-line-start，这里是覆盖成与 data-line 一致的 1 基）
    li.dataset.lineStart = String(info.line + 1);
    li.dataset.lineEnd = String(info.line + 1);
    li.dataset.checked = String(info.checked);

    if (opts.tasksInteractive) {
      li.setAttribute('role', 'checkbox');
      li.setAttribute('aria-checked', String(info.checked));
      li.tabIndex = 0;
      li.classList.add('interactive');
      li.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('a')) return;
        opts.onToggleTask?.(info, li);
      });
      li.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          opts.onToggleTask?.(info, li);
        }
      });
    }
    (li.parentElement as HTMLElement | null)?.classList.add('tasklist');
  });
}

/** 待办统计条（分块路径下由调用方插到容器最前面，只插一条） */
function buildTaskStat(tasks: TaskItem[], opts: RenderOptions): HTMLElement {
  const stat = document.createElement('div');
  stat.className = 'task-stat';
  const done = tasks.filter((t) => t.checked).length;
  const total = tasks.length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  stat.innerHTML = `<b>☑ <span class="task-done">${done}</span> / <span class="task-total">${total}</span></b>`
    + `<span class="bar"><i style="width:${pct}%"></i></span>`
    + '<span class="task-pct">' + pct + '%</span>'
    + (isAndroid()
      /*
       * v3.2 NO-GO P1-7：移动端待办**严格只读**。
       *
       * 原来手机上也走 `tasksInteractive` 那条分支，于是提示语是
       * 「点击方框即可勾选（同步写回原文件）」—— 而移动壳子里根本没有
       * 解锁入口（没有 Ctrl+L、编辑模式也不挂），点下去只会弹
       * 「请先解锁」再弹一个没人点的按钮。等于承诺了一个做不到的动作。
       *
       * 现在手机上一律这句，`Reader.onToggleTask` 也在最前面硬拦，
       * 保证既不写盘也不弹解锁提示。
       */
      ? '<span class="task-hint">手机端只读 · 勾选请用桌面版</span>'
      : opts.tasksInteractive
        // BUG-11：这段文案必须和 Reader 里 `unlocked` 变化时原地改写的那两句
        // 完全一致 —— 否则渲染出来的第一句和切锁后的第二句互相打架，
        // 用户会觉得「提示一会儿一个说法」。
        ? '<span class="task-hint">点击方框即可勾选（同步写回原文件）</span>'
        : '<span class="task-hint">当前只读 · 按 Ctrl+L 解锁后可勾选</span>');
  return stat;
}

function decorateImages(root: ParentNode, opts: RenderOptions): void {
  root.querySelectorAll<HTMLImageElement>('img').forEach((img) => {
    const src = img.getAttribute('src') ?? '';
    if (opts.toAssetUrl && !/^(https?:|data:|blob:|asset:)/i.test(src)) {
      const resolved = resolveImageSrc(src, opts.docPath, opts.toAssetUrl);
      if (resolved) {
        // R6-2 ①：**保留原始相对路径**，供独立 HTML 导出在不内嵌（或内嵌
        // 失败回退）时还原。
        //
        // 为什么存 `src` 本身而不是从 `asset.localhost` URL 反解：用户源码
        // 里可能是 `./图片/图.png`、`../assets/a.png`、`img/a%20b.png`，
        // 反解要处理 URL 解码 + 相对路径还原 + 反斜杠，每一步都可能猜错；
        // 原样存下来是最无损的方案。属性名带 `data-` 前缀，导出时会被
        // `removeAttribute` 清掉，不污染用户拿到的 HTML。
        img.dataset.rawSrc = src;
        img.src = resolved;
      }
    }
    img.loading = 'lazy';
    img.addEventListener('click', () => {
      opts.onImage?.(img.src, img.alt ?? '');
    });
  });
}

function decorateLinks(root: ParentNode, opts: RenderOptions): void {
  const known = opts.knownMd;
  root.querySelectorAll<HTMLAnchorElement>('a').forEach((a) => {
    const href = a.getAttribute('href') ?? '';
    const t: LinkTarget = classifyLink(href, { currentPath: opts.docPath, knownMd: known });

    switch (t.kind) {
      case 'anchor':
        a.addEventListener('click', (e) => {
          e.preventDefault();
          opts.onAnchor?.(t.anchor);
        });
        break;
      case 'md':
      case 'md-missing': {
        // 第三轮审计 P1-3：这两类**必须共用同一个点击处理器**，判断放在点击时做。
        //
        // 原因是 `refreshLinks` 会在工作区变化后原地翻转链接的 `missing` class。
        // 如果按 kind 各绑一个处理器，翻转之后旧处理器还在：
        // - `md` → `md-missing`：旧的 `onOpenDoc` 仍然会去打开一个不存在的文件；
        // - `md-missing` → `md`：旧的 `preventDefault` 仍然会拦住跳转。
        // 两个方向都错，而且都会让用户以为「链接坏了」。
        //
        // 共用一个处理器、在点击时读 `classList`，就没有陈旧状态可言。
        if (t.kind === 'md-missing') {
          a.classList.add('missing');
          // wiki 链接在 resolveWikiLinks 里已经给了更贴切的提示，别覆盖
          if (!a.dataset.wikiMissing) {
            a.title = `这个文件不在工作区里：${t.path}`;
          }
        } else {
          a.classList.add('internal');
        }
        a.addEventListener('click', (e) => {
          e.preventDefault();
          // 点的时候再看一次：可能刚刚被 refreshLinks 翻转过
          if (a.classList.contains('missing')) return;
          /*
           * R15-F2：把 Alt 键透传给宿主。
           *
           * 「Alt+点击内部链接 = 在右侧对照栏打开」是这一轮的双栏入口之一
           * （另一个是标签右键菜单）。为什么用 Alt：Ctrl+点击在浏览器里是
           * 「新标签页打开」，用户的肌肉记忆指向「另开一处看」，语义最接近；
           * 而 Ctrl 在应用里已经被大量快捷键占用，Alt 相对空闲，且单手可达。
           *
           * `opts` 是可选参，老调用方（不传）行为完全不变 —— 向后兼容。
           */
          opts.onOpenDoc?.(t.path, t.anchor, { altKey: e.altKey });
        });
        break;
      }
      case 'dir':
        a.addEventListener('click', (e) => {
          e.preventDefault();
          opts.onOpenDir?.(t.path);
        });
        break;
      case 'html':
        a.classList.add('ext');
        a.addEventListener('click', (e) => {
          e.preventDefault();
          opts.onOpenHtml?.(t.path);
        });
        break;
      case 'external':
        a.classList.add('ext');
        a.rel = 'noopener noreferrer';
        a.addEventListener('click', (e) => {
          e.preventDefault();
          opts.onExternal?.(t.href);
        });
        break;
      case 'file':
        a.classList.add(isDangerous(t.path) ? 'dangerous' : 'ext');
        a.addEventListener('click', (e) => {
          e.preventDefault();
          opts.onOpenFile?.(t.path, isDangerous(t.path));
        });
        break;
      default:
        break;
    }
  });
}

/**
 * 复制到剪贴板。
 *
 * 实现搬到了 `@/render/clipboard`：`math.ts` 的「复制 LaTeX」按钮也要用它，
 * 而这个函数原来在这里，就变成 pipeline ↔ math 互相 import。这里保留
 * re-export，既有调用方（Reader / App）的 import 路径不用变。
 */
export { copyToClipboard } from '@/render/clipboard';
