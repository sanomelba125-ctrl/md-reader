/**
 * Mermaid 增强（F04）。
 *
 * 规格（沿用旧版 `app.js` 的修复经验）：
 *   - 跟随主题渲染
 *   - 源码预处理容错（`preprocessMermaid`：处理节点文本里的 < > 与 **）
 *   - 按内容哈希缓存
 *   - 每张图上带一条工具条：缩小 / 放大 / 适应宽度 / 1:1 / 导出 SVG / 导出 PNG / 全屏
 *   - 滚轮缩放 / 拖拽平移 / 双击全屏
 *
 * Mermaid 体积大（3MB+），只在文档里真的有 mermaid 块时才动态 import。
 *
 * P1-6 修的三件事（审计书点名）：
 *   1. 以前没有工具条，`exportSvg` / `exportPng` 两个函数写好了却**零调用方**，
 *      用户根本点不到导出。现在工具条把它俩接上了。
 *   2. 以前 `renderMermaidBlocks` 内部虽然是一个 `for...of` + `await`，
 *      但**两次调用之间没有互斥**——切主题会再跑一遍，两轮 `api.render`
 *      交错执行时 mermaid 内部的临时 DOM（同一个 `#dmmd...` 容器）会串味，
 *      表现为图表错乱或抛 `Cannot read properties of null`。现在有模块级串行锁。
 *   3. 全屏浮层的 `×` 按钮只 `overlay.remove()`，**没有解绑 window 上的 keydown**，
 *      每开一次全屏就泄漏一个监听器，按 Esc 时会同时触发好几个已经关掉的浮层。
 */

import { backend } from '@/backend';
import { pushOverlay } from '@/components/overlayStack';
import { toast } from '@/components/toast';
import type { MermaidBlock } from '@/render';

type ThemeName = 'dark' | 'light' | 'sepia';

interface MermaidApi {
  initialize: (cfg: Record<string, unknown>) => void;
  render: (id: string, code: string) => Promise<{ svg: string }>;
}

let mermaidPromise: Promise<MermaidApi | null> | null = null;
let currentTheme: ThemeName | null = null;
let initialized = false;

async function getMermaid(theme: ThemeName): Promise<MermaidApi | null> {
  if (!mermaidPromise) {
    mermaidPromise = import('mermaid').then((m) => (m.default ?? m) as unknown as MermaidApi);
  }
  const api = await mermaidPromise;
  if (!api) return null;

  // 主题变化时重新 initialize。
  // 注意：mermaid v11 的 initialize 是"合并配置"，但 htmlLabels 属于
  // flowchart 级配置，必须在每次 initialize 时显式带上，否则会被忽略。
  if (!initialized || currentTheme !== theme) {
    api.initialize(mermaidConfig(theme));
    initialized = true;
    currentTheme = theme;
  }
  return api;
}

/** 主题配置：深色/浅色分别用 mermaid 自带主题 + 我们的颜色变量 */
function mermaidConfig(theme: ThemeName): Record<string, unknown> {
  const dark = theme === 'dark';
  const light = theme === 'light';
  const bg = dark ? '#0a0e14' : light ? '#ffffff' : '#efe7d6';
  const fg = dark ? '#e6edf3' : light ? '#1f2328' : '#3b3226';
  const line = dark ? '#8b949e' : light ? '#57606a' : '#7a6b56';
  const nodeBg = dark ? '#161b22' : light ? '#f6f8fa' : '#e7dcc6';

  return {
    startOnLoad: false,
    securityLevel: 'loose',
    theme: dark ? 'dark' : 'default',

    // ★ 关键：mermaid 11.x 起 `flowchart.htmlLabels` 已废弃
    //   （源码里会 issueWarning("FLOWCHART_HTML_LABELS_DEPRECATED") 并忽略），
    //   必须用**顶层** htmlLabels。设为 false 后节点文字变成纯 SVG <text>，
    //   与图形一起等比缩放，才不会出现旧版那个"文字撑破节点框被裁掉"的问题。
    htmlLabels: false,

    themeVariables: {
      primaryColor: dark ? '#1f6feb' : '#ddf4ff',
      primaryTextColor: dark ? '#ffffff' : '#1f2328',
      primaryBorderColor: dark ? '#58a6ff' : '#0969da',
      lineColor: line,
      textColor: fg,
      mainBkg: nodeBg,
      nodeBorder: dark ? '#58a6ff' : '#0969da',
      clusterBkg: nodeBg,
      clusterBorder: dark ? '#30363d' : '#d0d7de',
      titleColor: fg,
      edgeLabelBackground: nodeBg,
      background: bg,
      fontSize: '15px',
    },
    flowchart: { curve: 'basis', useMaxWidth: true, nodeSpacing: 45, rankSpacing: 50 },
    sequence: { useMaxWidth: true, wrap: true, actorMargin: 60, messageFontSize: 13 },
    class: { useMaxWidth: true },
    state: { useMaxWidth: true },
    er: { useMaxWidth: true },
    gantt: { useMaxWidth: true },
    pie: { useMaxWidth: true },
  };
}

/** 导出 PNG 时的底色（要与 mermaidConfig 里的 background 一致，否则导出的图会镶一圈白边） */
function themeBg(theme: ThemeName): string {
  return theme === 'dark' ? '#0a0e14' : theme === 'light' ? '#ffffff' : '#efe7d6';
}

/**
 * 源码预处理：沿用旧版的容错规则。
 *
 * 1) 去掉节点文本里的 `**加粗**` 星号（纯 SVG 文本不认 markdown）；
 * 2) 只处理「被引号或括号包围的节点文本」里的 `<` `>`，绝不碰
 *    `-->`、`---`、`===` 这些语法符号。
 */
export function preprocessMermaid(code: string): string {
  let s = code.replace(/\*\*([^*\n]+?)\*\*/g, '$1');

  const fixText = (inner: string): string => {
    const tags: string[] = [];
    let t = inner.replace(/<\/?[a-zA-Z][^>]*\/?>/g, (m) => {
      tags.push(m);
      return `\u0001${tags.length - 1}\u0001`;
    });
    t = t
      .replace(/>=/g, '≥')
      .replace(/<=/g, '≤')
      .replace(/>/g, '＞')
      .replace(/</g, '＜');
    // \u0001 是我们自己插入的占位符定界符（正文里不可能出现），不是误写
    // eslint-disable-next-line no-control-regex
    return t.replace(/\u0001(\d+)\u0001/g, (_m, n: string) => tags[Number(n)] ?? '');
  };

  // ["..."]、{'...'}、("...")、('...')
  s = s.replace(/([[{(])(["'])((?:\\.|(?!\2)[\s\S])*?)\2([\]})])/g, (_m, open, q, inner, close) =>
    `${open}${q}${fixText(inner as string)}${q}${close}`,
  );
  // 边标签 |...|
  s = s.replace(/\|([^|\n]+)\|/g, (_m, inner: string) => `|${fixText(inner)}|`);

  return s;
}

/** 内容哈希缓存：同一张图重复渲染直接复用 */
const svgCache = new Map<string, string>();

function hashStr(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/**
 * 生成 mermaid 渲染用的 id。
 *
 * 关键：**只能含字母数字下划线连字符**。
 * mermaid 内部会用它拼 `#${id}` 传给 querySelector，
 * 一旦 id 里有 `:`（比如把主题名拼进去）就会抛
 * `'#dmmd_0_dark:abc:200' is not a valid selector`。
 */
let mmIdSeq = 0;
function makeRenderId(index: number, key: string): string {
  mmIdSeq += 1;
  return `mmd${index}x${mmIdSeq}x${key}`.replace(/[^A-Za-z0-9_-]/g, '');
}

/**
 * 渲染串行锁。
 *
 * `api.render` 内部会往 `document.body` 塞一个临时容器、用完再删。两轮渲染
 * 交错时（切主题会立刻再跑一轮，上一轮还没结束）临时容器会互相踩，表现为
 * 图表错乱、或者直接抛 `Cannot read properties of null (reading 'firstChild')`。
 * 这里用一条 promise 链把所有渲染排成队，前一轮结束才轮到下一轮。
 *
 * 注意链上挂的是「已 catch 的版本」：上一轮失败不能让后面所有轮次跟着挂掉。
 */
let renderChain: Promise<void> = Promise.resolve();

/**
 * 在容器里渲染所有 mermaid 块。
 * 返回 Promise 以便调用方等图都出来再恢复滚动位置。
 */
export function renderMermaidBlocks(
  root: HTMLElement,
  blocks: MermaidBlock[],
  theme: ThemeName,
): Promise<void> {
  const run = renderChain.then(() => doRenderBlocks(root, blocks, theme));
  // 链上不留拒绝态，否则后续轮次会直接短路
  renderChain = run.catch(() => undefined);
  return run;
}

async function doRenderBlocks(
  root: HTMLElement,
  blocks: MermaidBlock[],
  theme: ThemeName,
): Promise<void> {
  const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-mermaid-index]'));
  if (cards.length === 0) return;

  const api = await getMermaid(theme);
  if (!api) {
    cards.forEach((c) => {
      const stage = c.querySelector<HTMLElement>('.mermaid-stage');
      if (stage) stage.textContent = 'Mermaid 加载失败，无法渲染图表';
    });
    return;
  }

  for (const card of cards) {
    const idx = Number(card.dataset.mermaidIndex ?? '-1');
    const block = blocks[idx];
    if (!block) continue;

    // 首次渲染时卡片里只有一个「渲染中…」占位；之后换成正式结构。
    // 每次都重建 stage 而不是复用，避免上一轮遗留的 transform / 事件处理器。
    const stage = ensureStage(card);

    const key = `${theme}:${hashStr(block.code)}:${block.code.length}`;
    const cached = svgCache.get(key);
    if (cached) {
      stage.innerHTML = cached;
      bindStage(card, stage, theme);
      continue;
    }

    const id = makeRenderId(idx, hashStr(block.code));
    try {
      const { svg } = await api.render(id, preprocessMermaid(block.code));
      svgCache.set(key, svg);
      if (svgCache.size > 200) {
        const first = svgCache.keys().next().value;
        if (first) svgCache.delete(first);
      }
      if (!card.isConnected) continue;
      stage.innerHTML = svg;
      bindStage(card, stage, theme);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!card.isConnected) continue;
      card.textContent = `图表渲染失败：${msg}`;
      card.classList.add('mermaid-err');
    }
  }
}

/**
 * 拿到（必要时创建）卡片里的 stage 容器。
 *
 * ## 第三轮审计 P1-2：每次都必须重建，不能复用
 *
 * `bindStage` 往 stage 上挂了 5 个监听器（`wheel` / `mousedown` / `mousemove` /
 * `mouseup` / `mouseleave`），它们的闭包里带着 `scale` / `tx` / `ty` / `dragging`
 * 这套缩放状态。切主题会触发 `refreshHighlight` → `renderMermaidBlocks`，
 * 如果 stage 复用，监听器就在同一个节点上一层层叠加：切 5 次主题后滚一格
 * 放大 5 个 0.12，拖拽位移也按倍数翻。
 *
 * 所以这里**先把旧 stage 整个摘掉**，再建新的。旧节点上的监听器随节点一起
 * 被垃圾回收，不存在"忘记解绑"的可能 —— 这比逐个 `removeEventListener`
 * 可靠（后者要求闭包引用完全相同，而闭包每次都是新的）。
 */
function ensureStage(card: HTMLElement): HTMLElement {
  card.querySelector<HTMLElement>('.mermaid-stage')?.remove();
  const stage = document.createElement('div');
  stage.className = 'mermaid-stage';
  card.appendChild(stage);
  card.classList.remove('mermaid-err');
  card.classList.remove('failed');
  return stage;
}

/** 工具条按钮定义：`act` 是 data-act 的值 */
const BAR_BUTTONS: Array<{ act: string; text: string; title: string }> = [
  { act: 'out', text: '−', title: '缩小' },
  { act: 'in', text: '+', title: '放大' },
  { act: 'fit', text: '适应', title: '缩放到适合宽度' },
  { act: 'one', text: '1:1', title: '原始大小' },
];

const BAR_RIGHT: Array<{ act: string; text: string; title: string }> = [
  { act: 'svg', text: 'SVG', title: '导出为 SVG 矢量图' },
  { act: 'png', text: 'PNG', title: '导出为 PNG 图片（2 倍分辨率）' },
  { act: 'full', text: '全屏', title: '全屏查看（也可以双击图表）' },
];

/** 给渲染好的图绑定工具条 + 缩放/平移/全屏/导出 */
function bindStage(card: HTMLElement, stage: HTMLElement, theme: ThemeName): void {
  const svg = stage.querySelector<SVGSVGElement>('svg');
  if (!svg) return;
  svg.removeAttribute('height');

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let dragging = false;
  let sx = 0;
  let sy = 0;
  let ox = 0;
  let oy = 0;

  const apply = () => {
    svg.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`;
    const label = card.querySelector<HTMLElement>('.mb-zoom');
    if (label) label.textContent = `${Math.round(scale * 100)}%`;
  };

  const naturalWidth = () => {
    const prevT = svg.style.transition;
    const prevX = svg.style.transform;
    svg.style.transition = 'none';
    svg.style.transform = 'none';
    const w = svg.getBoundingClientRect().width;
    svg.style.transition = prevT;
    svg.style.transform = prevX;
    return w;
  };

  /** 缩到刚好放得下（只会缩小，不会把小结放大糊掉） */
  const fitWidth = () => {
    const box = stage.clientWidth - 32;
    const w = naturalWidth();
    scale = w > 0 && w > box ? Math.max(0.2, box / w) : 1;
    tx = 0;
    ty = 0;
    apply();
  };

  // —— 工具条 ——
  let bar = card.querySelector<HTMLElement>('.mermaid-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'mermaid-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', '图表工具');
    for (const b of BAR_BUTTONS) bar.appendChild(makeBarBtn(b));
    const zoom = document.createElement('span');
    zoom.className = 'mb-zoom';
    zoom.textContent = '100%';
    // 放大按钮之后插缩放比例：缩小 − / 100% / +
    const plusBtn = bar.querySelector('[data-act="in"]');
    if (plusBtn?.parentElement === bar) bar.insertBefore(zoom, plusBtn.nextSibling);
    else bar.appendChild(zoom);

    const sp = document.createElement('span');
    sp.className = 'mb-sp';
    bar.appendChild(sp);
    for (const b of BAR_RIGHT) bar.appendChild(makeBarBtn(b));
    card.insertBefore(bar, stage);
  } else {
    card.insertBefore(bar, stage);
  }

  bar.onclick = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!btn) return;
    e.preventDefault();
    switch (btn.dataset.act) {
      case 'out':
        scale = Math.max(0.2, scale - 0.15);
        apply();
        break;
      case 'in':
        scale = Math.min(4, scale + 0.15);
        apply();
        break;
      case 'fit':
        fitWidth();
        break;
      case 'one':
        scale = 1;
        tx = 0;
        ty = 0;
        apply();
        break;
      case 'svg':
        exportSvg(svg, `mermaid-${Date.now()}`);
        break;
      case 'png':
        exportPng(svg, `mermaid-${Date.now()}`, themeBg(theme));
        break;
      case 'full':
        openFullscreen(svg, theme);
        break;
      default:
        break;
    }
  };

  stage.addEventListener(
    'wheel',
    (e) => {
      // 只有按住修饰键才缩放，否则交给页面滚动
      if (!(e.ctrlKey || e.shiftKey || e.altKey)) return;
      e.preventDefault();
      scale = Math.min(4, Math.max(0.2, scale + (e.deltaY > 0 ? -0.12 : 0.12)));
      apply();
    },
    { passive: false },
  );

  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    sx = e.clientX;
    sy = e.clientY;
    ox = tx;
    oy = ty;
    stage.classList.add('grabbing');
    e.preventDefault();
  });
  stage.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    tx = ox + (e.clientX - sx);
    ty = oy + (e.clientY - sy);
    apply();
  });
  const stop = () => {
    dragging = false;
    stage.classList.remove('grabbing');
  };
  stage.addEventListener('mouseup', stop);
  stage.addEventListener('mouseleave', stop);

  svg.addEventListener('dblclick', () => openFullscreen(svg, theme));

  // 首次自动适应宽度
  requestAnimationFrame(() => {
    if (!svg.isConnected) return;
    fitWidth();
  });
  apply();
}

function makeBarBtn(def: { act: string; text: string; title: string }): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'mb-btn';
  btn.dataset.act = def.act;
  btn.textContent = def.text;
  btn.title = def.title;
  btn.setAttribute('aria-label', def.title);
  return btn;
}

/** 位图模式导出时单个边的上限（超过 WebView2 会拿到 0×0 画布） */
const MAX_CANVAS_EDGE = 8192;

/** 兜底尺寸：所有尺寸推断都失败时用的逻辑像素宽高 */
const FALLBACK_W = 1200;
const FALLBACK_H = 800;

/**
 * 把 Mermaid 的 `<svg>` 整理成「可以直接写进文件」的独立 SVG（R6-3 ①）。
 *
 * 为什么需要这一步：屏幕上那个 `<svg>` 并不自带完整信息。
 *   1. `bindStage` 第一件事就是 `svg.removeAttribute('height')`，宽高靠
 *      CSS `width: 100%` 撑满容器。把它原样序列化出去，是**一个没有高度
 *      的 SVG**，光栅化时 0 高、某些查看器直接不显示。
 *   2. 用户平移/缩放后 `style.transform = translate(...) scale(...)` 会留在
 *      元素上。克隆出去等于把「当时恰好放大到 37%、往左拖了 120px」这个
 *      临时视图固化进文件，导出的图往往只剩左上角一角。
 *   3. 全屏里还会加 `style.maxWidth = 'none'`，同理。
 *
 * 尺寸按「显式 viewBox → 实测 bbox → 布局尺寸 → 兜底」的顺序推断，最后
 * 一定写出确定的像素 `width`/`height`，光栅化与矢量软件都能正确解读。
 *
 * 抽成纯函数（除了读 DOM 几何）是为了能单测：中文节点、无 height、
 * 带 transform 这三种情况都是真实踩过的。
 */
export function prepareSvgForExport(svg: SVGSVGElement): {
  xml: string;
  width: number;
  height: number;
} {
  const clone = svg.cloneNode(true) as SVGSVGElement;

  // ① 清掉交互污染
  for (const prop of ['transform', 'transform-origin', 'transition', 'max-width']) {
    clone.style.removeProperty(prop);
  }

  // ② 推断逻辑尺寸
  let w = 0;
  let h = 0;

  // 2a. viewBox 是最权威的：Mermaid 自己算好的坐标系
  const viewBox = svg.getAttribute('viewBox') ?? svg.viewBox?.baseVal
    ? (svg.getAttribute('viewBox') ?? '')
    : '';
  const vb = viewBox.match(/^\s*(-?[\d.]+)[\s,]+(-?[\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
  if (vb) {
    const vw = Number(vb[3]);
    const vh = Number(vb[4]);
    if (Number.isFinite(vw) && Number.isFinite(vh) && vw > 0 && vh > 0) {
      // 加一点边距，避免 stroke / 阴影贴着边界被裁掉
      const pad = 16;
      w = Math.ceil(vw + pad);
      h = Math.ceil(vh + pad);
      const vx = Number(vb[1]) || 0;
      const vy = Number(vb[2]) || 0;
      clone.setAttribute('viewBox', `${vx - pad / 2} ${vy - pad / 2} ${w} ${h}`);
    }
  }

  // 2b. 没有可用 viewBox 时实测 bbox（transform 已被清掉，量的是自身坐标系）
  if (w <= 0 || h <= 0) {
    try {
      const bb = clone.getBBox();
      if (bb.width > 0 && bb.height > 0) {
        const pad = 16;
        w = Math.ceil(bb.width + pad);
        h = Math.ceil(bb.height + pad);
        clone.setAttribute(
          'viewBox',
          `${bb.x - pad / 2} ${bb.y - pad / 2} ${w} ${h}`,
        );
      }
    } catch {
      /* getBBox 在未挂载节点上可能抛，落到下一档 */
    }
  }

  // 2c. 布局尺寸
  if (w <= 0 || h <= 0) {
    const rect = svg.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      w = Math.ceil(rect.width);
      h = Math.ceil(rect.height);
    }
  }

  // 2d. 兜底
  if (!(w > 0) || !(h > 0)) {
    w = FALLBACK_W;
    h = FALLBACK_H;
  }

  // ③ 写死像素尺寸 —— `bindStage` 删掉的 height 在这里补回来
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink');

  const raw = new XMLSerializer().serializeToString(clone);
  return { xml: `<?xml version="1.0" encoding="UTF-8"?>\n${raw}`, width: w, height: h };
}

/**
 * UTF-8 安全的 Base64（R6-3 ②）。
 *
 * `btoa()` 只接受每个字符都是一个字节的字符串，图表里有中文标签时直接抛
 * `InvalidCharacterError`。先 `TextEncoder` 成字节再按 8K 分片喂给
 * `String.fromCharCode`，既避开单个字符宽度问题，也避开
 * `fromCharCode(...bigArray)` 的调用栈上限。
 */
function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** 导出 SVG */
export async function exportSvg(svg: SVGSVGElement, name: string): Promise<void> {
  try {
    const { xml } = prepareSvgForExport(svg);
    const res = await backend.exportSaveText({
      title: '导出 Mermaid SVG',
      defaultName: `${name}.svg`,
      ext: 'svg',
      content: xml,
    });
    if (res.saved) toast.ok('已导出 SVG 图表');
  } catch (e) {
    toast.err(`导出 SVG 失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 导出 PNG（2 倍分辨率）。
 *
 * 为什么整个重写（R6-3 ②）：旧实现先 `URL.createObjectURL(svgBlob)` 再
 * `img.onload → canvas.toBlob(→ <a download>.click())`。在 WebView2 里
 * 这条链**每一环都能成功**（实测能拿到 22,591 字节的合法 PNG），但
 * `toBlob` 回调里那个游离的 `<a download>.click()` 不会被兑现 ——
 * 两级异步之后已经脱离用户手势，下载被静默丢弃，用户点了只看到什么都没发生。
 *
 * 现在分两步走：
 *   - 用 `data:image/svg+xml;base64,...` 而不是 blob URL，避免 WebView2 对
 *     blob SVG 的解码差异（同时天然规避了中文 `btoa` 异常）；
 *   - 取到 PNG 的 Base64 后交给 `exportSaveBinary`，由 Rust 弹原生另存为
 *     并原子写盘，不再依赖浏览器的下载策略。
 *
 * 每一步都有 toast 报错，不再有「点了没反应」这条路径。
 */
export async function exportPng(svg: SVGSVGElement, name: string, bg: string): Promise<void> {
  let prepared: { xml: string; width: number; height: number };
  try {
    prepared = prepareSvgForExport(svg);
  } catch (e) {
    toast.err(`导出 PNG 失败：无法读取图表尺寸（${e instanceof Error ? e.message : String(e)}）`);
    return;
  }

  let dataUrl: string;
  try {
    dataUrl = `data:image/svg+xml;base64,${utf8ToBase64(prepared.xml)}`;
  } catch (e) {
    toast.err(`导出 PNG 失败：图表编码异常（${e instanceof Error ? e.message : String(e)}）`);
    return;
  }

  // 2 倍分辨率，但单边钳到 8192 —— 超过这个尺寸 WebView2 分配画布会失败
  let scale = 2;
  const longest = Math.max(prepared.width, prepared.height);
  if (longest * scale > MAX_CANVAS_EDGE) scale = MAX_CANVAS_EDGE / longest;
  const canvasW = Math.max(1, Math.round(prepared.width * scale));
  const canvasH = Math.max(1, Math.round(prepared.height * scale));

  const base64 = await new Promise<string | null>((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (v: string | null) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    // 解码卡住时不至于永远转圈
    const timer = setTimeout(() => finish(null), 10_000);
    img.onerror = () => {
      clearTimeout(timer);
      finish(null);
    };
    img.onload = () => {
      clearTimeout(timer);
      try {
        const canvas = document.createElement('canvas');
        canvas.width = canvasW;
        canvas.height = canvasH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.fillStyle = bg || '#ffffff';
        ctx.fillRect(0, 0, canvasW, canvasH);
        ctx.drawImage(img, 0, 0, canvasW, canvasH);
        // toDataURL 在画布被污染（跨源图）时抛 SecurityError，必须 try
        const out = canvas.toDataURL('image/png');
        const comma = out.indexOf(',');
        finish(comma >= 0 ? out.slice(comma + 1) : null);
      } catch {
        finish(null);
      }
    };
    img.src = dataUrl;
  });

  if (!base64) {
    toast.err('导出 PNG 失败：图表光栅化没有成功（可以改用 SVG 导出）');
    return;
  }

  try {
    const res = await backend.exportSaveBinary({
      title: '导出 Mermaid PNG',
      defaultName: `${name}.png`,
      ext: 'png',
      base64,
    });
    if (res.saved) toast.ok('已导出 PNG 图片');
  } catch (e) {
    toast.err(`导出 PNG 失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 全屏查看。
 *
 * 关闭路径有两条（`×` 按钮 / Esc），**两条都必须把 window 上的 keydown 解绑**，
 * 否则每开一次就漏一个监听器；旧版只有 Esc 那条解绑，点 × 关掉之后按 Esc
 * 会去 remove 一个已经不存在的 overlay（虽然不报错，但监听器会无限累积）。
 * 另外全屏里也放了导出按钮——用户放大到全屏往往就是为了截图/导出。
 */
function openFullscreen(svg: SVGSVGElement, theme: ThemeName): void {
  const overlay = document.createElement('div');
  overlay.className = 'mermaid-fullscreen';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', '图表全屏');

  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.removeAttribute('height');
  clone.style.maxWidth = 'none';
  clone.style.transformOrigin = '0 0';
  clone.style.transform = 'none';

  // 全屏里的工具条：导出 + 关闭
  const bar = document.createElement('div');
  bar.className = 'mfs-bar';
  const exportSvgBtn = document.createElement('button');
  exportSvgBtn.type = 'button';
  exportSvgBtn.className = 'mfs-btn';
  exportSvgBtn.textContent = '导出 SVG';
  exportSvgBtn.onclick = () => exportSvg(clone, `mermaid-${Date.now()}`);
  const exportPngBtn = document.createElement('button');
  exportPngBtn.type = 'button';
  exportPngBtn.className = 'mfs-btn';
  exportPngBtn.textContent = '导出 PNG';
  exportPngBtn.onclick = () => exportPng(clone, `mermaid-${Date.now()}`, themeBg(theme));

  const close = document.createElement('button');
  close.className = 'mfs-close';
  close.textContent = '×';
  close.title = '关闭 (Esc)';
  close.setAttribute('aria-label', '关闭');
  bar.append(exportSvgBtn, exportPngBtn, close);

  overlay.append(bar, clone);
  document.body.appendChild(overlay);

  let scale = 1;
  let tx = 0;
  let ty = 0;
  const apply = () => {
    clone.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`;
  };

  /**
   * 唯一的关闭入口：出栈 → 移除。重复调用是安全的（overlay 已经不在文档里）。
   *
   * 第三轮深化审计 P1-5：`Esc` 不再由这里自己的 `window` 监听器处理 —— 那套
   * 「每个浮层挂一个 keydown」的写法正是审计点名的问题（`stopPropagation()`
   * 拦不住同目标的其它监听器，`stopImmediatePropagation()` 又依赖注册顺序）。
   * 现在出栈函数同时承担解绑，所以「三条关闭路径都要解绑」这件事不再需要
   * 靠人记 —— `×` 按钮、`Esc`、以及外部强制关闭都走同一个 `destroy`。
   */
  const destroy = () => {
    popOverlay();
    overlay.remove();
  };

  close.onclick = destroy;

  overlay.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      scale = Math.min(6, Math.max(0.15, scale + (e.deltaY > 0 ? -0.15 : 0.15)));
      apply();
    },
    { passive: false },
  );
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === close || bar.contains(e.target as Node)) return;
    const startX = e.clientX - tx;
    const startY = e.clientY - ty;
    const move = (ev: MouseEvent) => {
      tx = ev.clientX - startX;
      ty = ev.clientY - startY;
      apply();
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // `Esc` 交给覆盖层栈（第三轮审计 P1-5）。入栈必须在 `destroy` 定义之后，
  // 因为栈顶回调就是 `destroy` 本身。
  const popOverlay = pushOverlay({
    id: 'mermaid-fullscreen',
    onEscape: destroy,
    container: () => overlay,
  });
  // 兜底：如果 overlay 被别的代码直接摘掉（`overlay.remove()`），栈里那一层
  // 不能留着 —— 否则后面每次 `Esc` 都会去关一个已经不存在的东西，并且把
  // 本该关掉的浮层挡住了。
  const mo = new MutationObserver(() => {
    if (!overlay.isConnected) {
      mo.disconnect();
      popOverlay();
    }
  });
  mo.observe(document.body, { childList: true });

  // 全屏打开时先按容器尺寸缩到放得下
  requestAnimationFrame(() => {
    const box = overlay.clientWidth - 80;
    const w = clone.getBoundingClientRect().width;
    if (w > box && w > 0) {
      scale = Math.max(0.15, box / w);
      apply();
    }
  });
}

/** 测试用：清缓存 */
export function __resetMermaid(): void {
  mermaidPromise = null;
  currentTheme = null;
  initialized = false;
  svgCache.clear();
  renderChain = Promise.resolve();
}
