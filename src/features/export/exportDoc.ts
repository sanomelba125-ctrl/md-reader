/**
 * 导出（F30）：独立 HTML / Markdown 原文 / 打印为 PDF。
 *
 * 设计要点：
 *   - 导出是**只读**操作，绝不改动源文件
 *   - 独立 HTML 内联当前主题的样式，图片默认保持相对路径（同目录打开可直接看）
 *   - PDF 走系统打印对话框（用户选"另存为 PDF"），不引入额外依赖
 *   - P2-5：导出前先等 Mermaid / 公式渲染完，否则导出的是一堆「渲染中…」；
 *     可选把本地图片转成 data URL 内嵌（换台机器也能直接看）
 */

import { backend } from '@/backend';
import { stripMdExt } from '@/app/paths';
import { toast } from '@/components/toast';
import { getActiveContent } from '@/render/contentBus';

export type ExportKind = 'html' | 'md' | 'pdf' | 'clipboard';

/** HTML 导出的额外选项（P2-5） */
export interface ExportOptions {
  /**
   * 把本地图片转成 data URL 内嵌进 HTML。
   *
   * 关掉时图片保持相对路径（导出文件小、可读），代价是必须和图片放在
   * 一起才能看；打开后是单个自包含文件，代价是体积可能翻好几倍。
   */
  inlineImages?: boolean;
}

/** 等 Mermaid / 公式这些异步增强器跑完的最长时间 */
const ENHANCER_WAIT_MS = 8000;

/**
 * 等正文里的异步增强器（Mermaid 图表、KaTeX 公式）渲染完。
 *
 * 为什么必须等：`.doc` 里 Mermaid 块的初始内容是一句「渲染中…」，
 * 真正的 `<svg>` 是之后异步塞进去的。以前导出不等，用户在图表刚出现
 * 就点导出，拿到的 HTML 里就只有那句占位文字 —— 而 Mermaid 渲染本身
 * 是几十毫秒到几秒不等（首次还要动态 import 整个 mermaid 包）。
 *
 * 超时兜底：图真的画不出来（语法错误等）时不能把导出卡死，等够
 * `ENHANCER_WAIT_MS` 就带着现阶段的内容导出，用户至少拿到别的东西。
 */
async function waitForEnhancers(): Promise<void> {
  const snap = getActiveContent();
  if (!snap) return;
  const done = Promise.all([snap.rendered.mermaidDone, snap.rendered.mathDone]).then(
    () => undefined,
  );
  await Promise.race([
    done,
    new Promise<void>((resolve) => setTimeout(resolve, ENHANCER_WAIT_MS)),
  ]).catch(() => undefined);
}

/** 收集当前页面的样式（去掉交互相关的） */
function collectStyles(): string {
  const parts: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList | null = null;
    try {
      rules = sheet.cssRules;
    } catch {
      // 跨域样式表读不到，跳过
      continue;
    }
    if (!rules) continue;
    const css: string[] = [];
    for (const rule of Array.from(rules)) {
      // 去掉灯箱 / 拖放提示 / 命令面板等纯交互层
      const text = rule.cssText;
      if (/\.(lb-|drop-hint|cmd-overlay|ctx-menu|tabbar|toast|spinner)/.test(text)) continue;
      css.push(text);
    }
    if (css.length) parts.push(css.join('\n'));
  }
  return parts.join('\n');
}

/**
 * 导出/复制时要去掉的交互层。
 *
 * P1-6：以前这里写的是 `.heading-anchor, .code-copy, .mermaid-zoom` ——
 * 这三个类名**在整个项目里一个都不存在**（渲染层从来没产出过它们），
 * 于是导出的 HTML 里标题锚点按钮、代码块工具条、行号列、待办进度条
 * 全都被原样带出去了，粘到别处就是一排点不动的按钮和一堆行号数字。
 * 下面这些才是 `render/pipeline.ts` 与 `render/enhancers/code.ts` 真正产出的类名，
 * 任何一边改名都要同步改这里。
 */
const EXPORT_DROP_SELECTORS = [
  '.anchor-btn', // pipeline.ts::decorateHeadings 注入的标题锚点
  '.h-fold-btn', // pipeline.ts::decorateHeadings 的章节折叠箭头（R11-A5）
  '.cb-head', // code.ts 的代码块工具条（语言标签 / 折叠 / 换行 / 复制）
  '.cb-foot', // 历史版本的「展开全部」条（R11-P3 后不再生产，留着兼容旧 DOM）
  '.gut', // code.ts 的行号列
  '.task-stat', // pipeline.ts::decorateTasks 的待办进度条
  '.mermaid-bar', // mermaid.ts 的图表工具条（放大 / 导出 / 全屏）
  '.tbl-tools', // pipeline.ts::wrapTables 的表格复制微条（R11-A6）
  '.math-copy-btn', // math.ts 的公式复制按钮（R11-A7）
].join(', ');

/**
 * 判断一个 `src` 是不是本应用的 asset 协议地址（R6-2 ①）。
 *
 * 以前只在 `inlineImages` 里写 `/^asset:/`，于是 Windows 上**一张都内嵌不了**：
 * WebView2 走 http 自定义协议，`convertFileSrc()` 产出的是
 * `http://asset.localhost/<encoded>`；macOS/Linux 才是不带主机名的
 * `asset://localhost/...`。两者都要算本地图。
 *
 * 注意末尾必须是 `/` 或行尾：`asset:foo` 这类畸形值不应被当成合法 asset URL。
 */
function isLocalAssetSrc(src: string): boolean {
  return /^(?:asset:|https?:\/\/asset\.localhost\/)/i.test(src);
}

/**
 * 序列化正文供导出使用（R6-2 ⑤）。
 *
 * 除了去掉交互层，还必须清掉 Mermaid 舞台留下的内联变换 —— `bindStage`
 * 会把用户平移/缩放的结果写成 `svg.style.transform = translate(...) scale(...)`，
 * 直接把节点克隆出去，导出的图会带着当时的缩放偏移，通常表现为整体跑到
 * 画布外或只露出左上角一角。
 *
 * 返回**克隆出来的节点**而不是字符串：`copyDocHtml` 还需要在这份干净的 DOM
 * 上再补一遍内联样式（`inlineRichStyles`），而 `innerHTML` 往返一次会把
 * 已经写好的内联样式再解析一遍，纯属浪费。
 */
function serializeDocNode(host: HTMLElement): HTMLElement {
  const clone = host.cloneNode(true) as HTMLElement;
  // 去掉批注高亮的交互痕迹，但保留视觉高亮
  clone.querySelectorAll('mark.ann').forEach((m) => {
    m.removeAttribute('data-ann-id');
  });
  // 去掉只对屏幕阅读有意义的按钮 / 行号 / 统计条
  clone.querySelectorAll(EXPORT_DROP_SELECTORS).forEach((n) => n.remove());
  // 折叠的代码块在导出里必须完整展开，否则只剩下前 232px
  clone.querySelectorAll('.codeblock.collapsed').forEach((n) => n.classList.remove('collapsed'));
  /*
   * R12-P1-6 ②：章节折叠也必须展开。
   *
   * 这一处是真的会丢内容：`A5` 的折叠实现是给标题后继的兄弟节点加
   * `data-fold-owners` 并打上 `.section-folded`（`display: none`）。
   * 用户折起一章再去「导出 HTML / 打印 PDF / 复制全文」，那一章在产物里
   * 整段消失 —— 而他看到的是「导出成功」。
   *
   * 注意 `.h-folded` 在标题上（只是箭头朝向），`.section-folded` 在后继兄弟上，
   * `data-fold-owners` 也可能残留在已展开的节点上，三个都得清。
   */
  clone.querySelectorAll('.section-folded').forEach((n) => {
    n.classList.remove('section-folded');
  });
  clone.querySelectorAll('[data-fold-owners]').forEach((n) => {
    n.removeAttribute('data-fold-owners');
  });
  clone.querySelectorAll('.h-folded').forEach((n) => {
    n.classList.remove('h-folded');
  });
  // R6-2 ⑤：清掉 Mermaid 的平移/缩放变换，让导出的图回到自身坐标系
  clone.querySelectorAll<SVGSVGElement>('.mermaid-stage svg').forEach((svg) => {
    svg.style.removeProperty('transform');
    svg.style.removeProperty('transform-origin');
    svg.style.removeProperty('transition');
    svg.style.removeProperty('max-width');
  });
  return clone;
}

/** 只取清理后的 HTML 串（导出文件 / 打印 / 分享链接都走这里） */
function serializeDoc(host: HTMLElement): string {
  return serializeDocNode(host).innerHTML;
}

/**
 * 等异步增强器都落地，并且**确保分块文档已经把全部正文插进 DOM**（R6-2 ⑥）。
 *
 * 为什么除了 `waitForEnhancers` 还要 `finishNow`：>300KB 的文档走分块渲染，
 * 首屏只插了若干块，其余在后续帧里补。导出/复制/打印如果在补完之前跑，
 * 拿到的就是一份被截断的正文 —— 而且用户完全看不出来，因为屏幕上只有
 * 首屏可比对。
 */
async function settleContent(): Promise<void> {
  const snap = getActiveContent();
  if (snap && !snap.complete) snap.rendered.finishNow();
  await waitForEnhancers();
}

/** 单张图片内嵌失败时的上限（超过就不嵌了，避免一个 300MB 的扫描件撑爆内存） */
const MAX_INLINE_IMAGE_BYTES = 12 * 1024 * 1024;

/**
 * 导出前统一整理 `<img src>`（R6-2 ①③）。
 *
 * 两个模式都要处理的同一件事：渲染期 `decorateImages` 把相对路径换成了
 * `asset:` / `http://asset.localhost/...`，并把原值存进 `data-raw-src`。
 * 那份 HTML 一旦离开应用就没有 asset 协议可言，直接拿出去必然破图。
 *
 * - **相对路径模式**（`inline=false`）：还原成用户源码里写的相对路径。
 *   导出文件必须和图片放在一起才能看，但这正是用户选这个模式的预期，
 *   而且路径是可读的、可以自己改。
 * - **内嵌模式**（`inline=true`）：只对真正的本地 asset 地址做 `fetch`，
 *   转成 `data:` URL。**失败时若有原路径就强制还原**，绝不把失效的
 *   `http://asset.localhost/...` 留在用户的独立 HTML 里 —— 那种 URL
 *   在导出文件里既打不开也看不懂。
 *
 * 无论成败最后都 `removeAttribute('data-raw-src')`，输出保持干净。
 */
async function finalizeExportImages(
  html: string,
  inline: boolean,
): Promise<{ html: string; embedded: number; failed: number }> {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  const imgs = Array.from(doc.querySelectorAll('img'));
  let embedded = 0;
  let failed = 0;

  for (const img of imgs) {
    const raw = img.getAttribute('data-raw-src');
    const src = img.getAttribute('src') ?? '';

    if (!inline) {
      if (raw) img.setAttribute('src', raw);
      img.removeAttribute('data-raw-src');
      continue;
    }

    // 已经被用户写成 data:/http(s): 的外链图不用动
    if (!isLocalAssetSrc(src)) {
      img.removeAttribute('data-raw-src');
      continue;
    }
    try {
      const res = await fetch(src);
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      if (blob.size > MAX_INLINE_IMAGE_BYTES) throw new Error('too large');
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result));
        fr.onerror = () => reject(new Error('read failed'));
        fr.readAsDataURL(blob);
      });
      img.setAttribute('src', dataUrl);
      embedded += 1;
    } catch {
      failed += 1;
      if (raw) img.setAttribute('src', raw);
    }
    img.removeAttribute('data-raw-src');
  }

  return { html: doc.body.innerHTML, embedded, failed };
}

/** 生成一份可直接双击打开的 HTML */
function buildStandaloneHtml(opts: {
  title: string;
  bodyHtml: string;
  theme: string;
  sourcePath: string;
}): string {
  const css = collectStyles();
  // 转成 <img> 的绝对路径不方便（脱机后失效），保留相对路径，
  // 并提示用户把 html 和图片放一起
  const t = opts.title.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c] ?? c);
  return `<!doctype html>
<html lang="zh-CN" data-theme="${opts.theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t}</title>
<style>
${css}
html,body{margin:0;padding:0;background:var(--bg);color:var(--fg);}
body{padding:32px 16px 96px;}
.export-note{
  max-width:var(--content-width,820px);margin:0 auto 18px;padding:9px 13px;
  border-left:3px solid var(--blue);background:var(--bg3);border-radius:4px;
  color:var(--dim);font-size:12px;line-height:1.6;
}
.doc{max-width:var(--content-width,820px) !important;margin:0 auto;}
@media print{
  .export-note{display:none;}
  body{padding:0;}
  a{color:inherit;text-decoration:none;}
}
</style>
</head>
<body>
<div class="export-note">导出自「MD 阅读器」· 源文件：${opts.sourcePath.replace(/[<>&]/g, '')}</div>
<article class="doc markdown-body">${opts.bodyHtml}</article>
</body>
</html>`;
}

/**
 * 执行导出。
 * @param kind 导出形式
 * @param opts HTML 导出的额外选项（P2-5）
 * @returns 成功时为 true
 */
export async function doExport(kind: ExportKind, opts: ExportOptions = {}): Promise<boolean> {
  const host = document.querySelector<HTMLElement>('.doc');
  if (!host) {
    toast.warn('先在阅读区打开一篇文档');
    return false;
  }

  const { useDocStore } = await import('@/stores/doc');
  const docPath = useDocStore.getState().doc?.path ?? '';
  if (!docPath) {
    toast.warn('拿不到当前文件路径');
    return false;
  }
  // P2-1：导出的文件名也要认全部四个扩展名，
  // 否则 `笔记.mdown` 会导出成「笔记.mdown.html」。
  const fileName = docPath.split(/[\\/]/).pop() ?? 'doc';
  const baseName = stripMdExt(fileName);
  const theme = document.documentElement.dataset.theme ?? 'dark';

  if (kind === 'md') {
    // R6-2 ④：导出原文必须**逐字节**。
    //
    // 旧实现走 `docRead()` 再 `download()`：读回来的是解码后的 JS 字符串，
    // 再按 UTF-8 写出去。GB18030 / Shift_JIS 的笔记就这么被洗成了 UTF-8，
    // UTF-16 的还会多一个 BOM —— 用户点「导出原文」，拿到的却不是原文。
    // 现在由 Rust 读原始字节再原子写，编码、BOM、换行符一个都不动。
    try {
      const res = await backend.exportCopySource({
        title: '导出 Markdown 原文',
        // 保留原扩展名（.md / .mdown / .markdown / .mkd）
        defaultName: fileName,
        srcPath: docPath,
      });
      if (!res.saved) return false; // 用户取消，不提示成功
      toast.ok('已导出 Markdown 原文');
      return true;
    } catch (e) {
      toast.err(`导出原文失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  if (kind === 'html') {
    await settleContent();
    const bodyHtml = await finalizeExportImages(serializeDoc(host), Boolean(opts.inlineImages));
    const html = buildStandaloneHtml({
      title: baseName,
      bodyHtml: bodyHtml.html,
      theme,
      sourcePath: docPath,
    });
    try {
      const res = await backend.exportSaveText({
        title: '导出独立 HTML',
        defaultName: `${baseName}.html`,
        ext: 'html',
        content: html,
      });
      if (!res.saved) return false;
      if (opts.inlineImages) {
        const note = bodyHtml.embedded > 0 ? `，已内嵌 ${bodyHtml.embedded} 张图片` : '';
        const bad = bodyHtml.failed > 0 ? `（${bodyHtml.failed} 张内嵌失败，已回退相对路径）` : '';
        toast.ok(`已导出独立 HTML${note}${bad}`);
      } else {
        toast.ok('已导出独立 HTML（图片请与文件放在同一目录）');
      }
      return true;
    } catch (e) {
      toast.err(`导出 HTML 失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  if (kind === 'clipboard') {
    return copyDocHtml();
  }

  // pdf：用系统打印
  await settleContent();
  const ok = await exportViaPrint(host, baseName);
  return ok;
}

/** 打印时临时挂载正文副本的容器 id（配合 doc.css 的 @media print） */
const PRINT_ROOT_ID = 'print-root';

/**
 * 把要打印的正文塞进一个只在打印时可见的容器。
 *
 * 为什么不沿用「影子文档」那套：`window.open` 在 Tauri 的 WebView2 里
 * 默认是被拦的（wry 没有开新窗口的 handler），实测拿到的往往是 null，
 * 用户只会看到「浏览器拦截了打印窗口」这条无从下手的提示。改成在同一
 * 个窗口打印后，`window.print()` 由 WebView2 自己实现（wry 的
 * `Webview::print()` 内部就是 eval `window.print()`，说明这是官方支持的路径），
 * 打印预览里的分页、页码、另存为 PDF 全部由系统对话框提供。
 */
function mountPrintRoot(bodyHtml: string): HTMLElement {
  document.getElementById(PRINT_ROOT_ID)?.remove();
  const root = document.createElement('div');
  root.id = PRINT_ROOT_ID;
  root.innerHTML = `<article class="doc markdown-body">${bodyHtml}</article>`;
  document.body.appendChild(root);
  document.body.classList.add('printing');
  return root;
}

function unmountPrintRoot(): void {
  document.body.classList.remove('printing');
  document.getElementById(PRINT_ROOT_ID)?.remove();
}

/** 等正文里的图片解码完再打印，否则 PDF 里会留下空白方框 */
function waitForImages(root: HTMLElement): Promise<void> {
  const pending = Array.from(root.querySelectorAll('img')).filter((im) => !im.complete);
  if (pending.length === 0) {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  return new Promise((resolve) => {
    let left = pending.length;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      // 再等一帧，保证已经插入的图片被排版引擎量过尺寸
      requestAnimationFrame(() => resolve());
    };
    const tick = () => {
      left -= 1;
      if (left <= 0) finish();
    };
    for (const im of pending) {
      im.addEventListener('load', tick, { once: true });
      im.addEventListener('error', tick, { once: true });
    }
    // 图裂、网络盘掉线时不至于一直等下去
    setTimeout(finish, 1500);
  });
}

/**
 * 通过系统打印对话框导出 PDF。
 *
 * 打印期间把 `document.title` 换成文档名 —— Chromium 的「另存为 PDF」
 * 默认用标题当文件名，不换的话用户拿到的会是一个叫「MD Reader」的 PDF。
 *
 * 图片这里**不还原相对路径**（与独立 HTML 相反）：打印是在主窗口 DOM 里
 * 发生的，`http://asset.localhost/...` 此刻完全可用；还原成相对路径反而
 * 会以 `tauri.localhost` 为基准去解析，全部破图。只需要把
 * `data-raw-src` 这个内部标记抹掉，别让它出现在打印 DOM 里。
 */
async function exportViaPrint(host: HTMLElement, baseName: string): Promise<boolean> {
  const root = mountPrintRoot(serializeDoc(host));
  root.querySelectorAll('img[data-raw-src]').forEach((im) => im.removeAttribute('data-raw-src'));
  const prevTitle = document.title;
  document.title = baseName;
  await waitForImages(root);
  let ok = true;
  try {
    window.print();
  } catch {
    toast.err('打开打印对话框失败');
    ok = false;
  } finally {
    document.title = prevTitle;
    // window.print() 在 Chromium 里是同步的（对话框关掉才返回），
    // 但万一某天变成异步，留一拍缓冲也不会把预览页抽空。
    setTimeout(unmountPrintRoot, 1000);
  }
  if (ok) toast.info('在打印对话框里选择「另存为 PDF」即可');
  return ok;
}

/**
 * 把主题色变量内联到一段（已克隆、已脱离文档的）DOM 上（R11-P10）。
 *
 * 剪贴板里的 HTML 会被贴进 Outlook / 飞书 / Word —— 那些地方没有本应用的
 * 样式表，`var(--bg3)` 一律变成无效值，于是引用块和代码块掉回纯黑字、
 * 表格没有边框、高亮标签变成透明，看起来像「复制了个假的」。
 *
 * 为什么不能直接 `getComputedStyle(克隆节点)`：节点已经脱离文档，
 * 计算值全是初始值。所以这里读的是**根元素上的主题变量**，再按元素类型
 * 一套套写死。想再精确也做不到了 —— 这正是富文本剪贴板的天花板。
 */
function inlineRichStyles(container: HTMLElement): void {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback;
  const bg2 = v('--bg2', '#ffffff');
  const bg3 = v('--bg3', '#f6f8fa');
  const bg4 = v('--bg4', '#eef1f4');
  const line = v('--line', '#d8dee4');
  const fg = v('--fg', '#1f2328');
  const fg2 = v('--fg2', '#2f363d');
  const blue = v('--blue', '#4a7dff');
  const mono = v('--font-mono', 'Consolas, Monaco, monospace');

  const set = (el: Element, decl: Record<string, string>): void => {
    const s = (el as HTMLElement).style;
    for (const [k, val] of Object.entries(decl)) s.setProperty(k, val);
  };

  container.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((el) => {
    set(el, { color: fg, 'font-weight': '600', 'margin-top': '1.2em', 'margin-bottom': '.6em' });
  });
  container.querySelectorAll('p, li').forEach((el) => set(el, { color: fg2 }));
  container.querySelectorAll('blockquote').forEach((el) => {
    set(el, {
      margin: '.8em 0',
      padding: '.1em 0 .1em 1em',
      'border-left': `3px solid ${line}`,
      color: fg2,
    });
  });
  container.querySelectorAll('pre').forEach((el) => {
    set(el, {
      background: bg3,
      color: fg2,
      border: `1px solid ${line}`,
      'border-radius': '6px',
      padding: '10px 12px',
      'font-family': mono,
      'font-size': '12.5px',
      'line-height': '1.62',
      'white-space': 'pre-wrap',
      'overflow-x': 'auto',
      margin: '.8em 0',
    });
  });
  // 行内 code：`pre code` 不要底色，否则代码块里会出现一块深色补丁
  container.querySelectorAll('code').forEach((el) => {
    const inPre = el.closest('pre') !== null;
    set(
      el,
      inPre
        ? { background: 'transparent', border: 'none', padding: '0', 'font-family': mono }
        : {
            background: bg4,
            color: fg,
            padding: '1px 5px',
            'border-radius': '4px',
            'font-family': mono,
            'font-size': '0.88em',
          },
    );
  });
  container.querySelectorAll('table').forEach((el) => {
    set(el, {
      'border-collapse': 'collapse',
      'border-spacing': '0',
      margin: '.8em 0',
      'font-size': '0.94em',
    });
  });
  container.querySelectorAll('th, td').forEach((el) => {
    set(el, {
      border: `1px solid ${line}`,
      padding: '6px 10px',
      'vertical-align': 'top',
      color: fg2,
    });
  });
  container.querySelectorAll('th').forEach((el) => set(el, { background: bg2, 'font-weight': '600' }));
  container.querySelectorAll('mark.ann').forEach((el) => {
    set(el, { 'background-color': 'rgba(250, 204, 21, 0.35)', color: 'inherit', 'border-radius': '2px' });
  });
  container.querySelectorAll('a').forEach((el) => {
    set(el, { color: blue, 'text-decoration': 'underline', 'text-underline-offset': '2px' });
  });
  container.querySelectorAll('hr').forEach((el) => {
    set(el, { border: 'none', 'border-top': `1px solid ${line}`, margin: '1.4em 0' });
  });
}

/**
 * 复制当前选区为富文本（R11-P10，正文右键菜单调用）。
 *
 * 与 `copyDocHtml` 的区别只在取材范围：那个复制整篇，这个只复制
 * `window.getSelection()` 里的 `range.cloneContents()`。中间那套「克隆 →
 * 去交互壳 → 图片还原成相对路径 → 主题色内联」必须完全一样，否则同一段字
 * 用两种方式复制出来的结果会不一致（一个带行号按钮、一个不带；一个贴过去
 * 有边框、一个没有）。
 *
 * 返回 `false` 的三种情况都不报错只提示：没有选区 / 剪贴板 API 不可用 /
 * 写 ClipboardItem 被拒（部分 WebView 版本对 `text/html` 有限制）。
 */
export async function copySelectionRichText(): Promise<boolean> {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    toast.info('先选中一段文字');
    return false;
  }
  const plain = sel.toString();
  const box = document.createElement('div');
  for (let i = 0; i < sel.rangeCount; i++) {
    const r = sel.getRangeAt(i);
    box.appendChild(r.cloneContents());
  }
  // 走和整篇导出同一条清理链路：删掉只对屏幕有意义的交互层
  box.querySelectorAll(EXPORT_DROP_SELECTORS).forEach((n) => n.remove());
  // 目标编辑器没有我们的样式表，主题色必须写死到节点上
  inlineRichStyles(box);
  try {
    const finalized = await finalizeExportImages(box.innerHTML, false);
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([finalized.html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      }),
    ]);
    toast.ok('已复制（含格式）');
    return true;
  } catch {
    toast.err('复制失败');
    return false;
  }
}

/**
 * 纯文本里算「换行」的块级标签。
 *
 * `textContent` 会把两段拼成一句（`<p>甲</p><p>乙</p>` → `甲乙`），
 * `innerText` 会按布局算换行 —— 但 jsdom 里根本没有 `innerText`，
 * 单测跑起来是 `undefined`。所以自己走一遍 DOM：块级标签前后各补换行，
 * 单元格补制表符，其余按文本节点拼。
 */
const PLAIN_BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'SECTION',
  'ARTICLE',
  'BLOCKQUOTE',
  'PRE',
  'UL',
  'OL',
  'LI',
  'TABLE',
  'THEAD',
  'TBODY',
  'TR',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'DETAILS',
  'SUMMARY',
  'HR',
]);

/**
 * 纯文本里必须整棵跳过的标签（R13-P3）。
 *
 * Mermaid 渲染出来的 `<svg>` 里带 `<style>` 元素，其文本是 CSS 规则
 * （`.node rect { fill: #333 }` 这种）。不跳过的话「复制正文（含格式）」的
 * `text/plain` 会在正文中间插进一大段 CSS —— 用户粘贴出去看到的就是乱码。
 * `noscript` / `template` 同理：它们的内容不是可见正文。
 */
const PLAIN_SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE']);

function collectPlain(node: Node, out: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    out.push(node.nodeValue ?? '');
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as HTMLElement;
  /*
   * 必须 `toUpperCase()`：SVG 是 XML 命名空间，`tagName` **保留大小写**，
   * `<svg><style>` 在 DOM 里是 `style` 而不是 `STYLE`。Mermaid 的 CSS 正好
   * 就藏在 SVG 里 —— 直接拿 `tagName` 比大写集合会整条漏过去。
   * HTML 元素本来就大写，转一下对它们没有影响。
   */
  const tag = el.tagName.toUpperCase();
  if (PLAIN_SKIP_TAGS.has(tag)) return;
  if (tag === 'BR') {
    out.push('\n');
    return;
  }
  const isCell = tag === 'TD' || tag === 'TH';
  const isBlock = PLAIN_BLOCK_TAGS.has(tag);
  if (isCell) out.push('\t');
  else if (isBlock) out.push('\n');
  for (const child of Array.from(el.childNodes)) collectPlain(child, out);
  if (isBlock) out.push('\n');
}

/**
 * 从一个**已经清理过交互层**的节点里取纯文本（R13-P2-2）。
 *
 * 为什么不能沿用 `host.innerText`：那是活 DOM，藏着两个坑 ——
 * ①折叠章节靠 `.section-folded { display: none }` 隐藏，`innerText`
 * 按布局算，于是粘贴出去的无格式文本**少了折起来的那几段**；
 * ②`host` 里还有 `.cb-head`/`.task-stat` 之类按钮，`innerText` 会把
 * 「复制」「收起代码」这些 UI 文案一起带出去。
 *
 * `clone` 是 `serializeDocNode()` 的产物：交互层已删、折叠标记已清，
 * 所以它上面的纯文本正好等于用户想要的正文。
 */
function plainTextOf(root: HTMLElement): string {
  const out: string[] = [];
  collectPlain(root, out);
  return out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 导出为剪贴板（方便贴到别处） */
export async function copyDocHtml(): Promise<boolean> {
  const host = document.querySelector<HTMLElement>('.doc');
  if (!host) return false;
  // R6-2 ⑥：分块文档先把剩下的块插完、异步增强器落地，否则复制到的是首屏
  await settleContent();
  try {
    // R12-P1-6 ①：这里以前只做 `serializeDoc(host)`，**没调 `inlineRichStyles`** ——
    // 于是「复制正文（含格式）」贴进微信/飞书/Word 时，引用块没有左边线、
    // 代码块没有底色、表格没有边框，看起来像纯文本。选区复制那条路径
    // （`copySelectionRichText`）一直是调了的，同一个功能两种结果。
    //
    // 注意必须在**克隆出来、已清理过交互层**的节点上写内联：目标编辑器没有
    // 我们的样式表，也拿不到 `:root` 上的 CSS 变量，只能逐个节点写死色值。
    const clone = serializeDocNode(host);
    inlineRichStyles(clone);
    // R13-P2-2：纯文本也从 clone 取，不能读活 DOM 的 host.innerText
    const plain = plainTextOf(clone);
    // 相对路径模式：剪贴板里的 HTML 多半会被贴进别的编辑器 / 邮件，
    // asset 协议没有任何意义，必须还原成用户源码里的相对路径。
    const finalized = await finalizeExportImages(clone.innerHTML, false);
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([finalized.html], { type: 'text/html' }),
        'text/plain': new Blob([plain], { type: 'text/plain' }),
      }),
    ]);
    toast.ok('已复制正文（含格式）');
    return true;
  } catch {
    toast.err('复制失败');
    return false;
  }
}
