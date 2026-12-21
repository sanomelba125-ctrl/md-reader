/**
 * 批注渲染与交互（F21–F23）。
 *
 * 职责：
 *   1. 把批注画到正文上（用 <mark class="ann">）
 *   2. 划词后弹浮动条（5 色选择）
 *   3. 点高亮处弹出编辑框（写/改批注、改色、删除）
 *   4. 定位失败时标记为孤立批注
 */

import type { Annotation } from '@/backend';
import { pushOverlay } from '@/components/overlayStack';
import { SKIP_SELECTOR, buildTextMap, locate, splitRange } from './locator';

export const ANN_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;
export type AnnColor = (typeof ANN_COLORS)[number];

export const ANN_COLOR_NAME: Record<AnnColor, string> = {
  yellow: '黄',
  green: '绿',
  blue: '蓝',
  pink: '粉',
  purple: '紫',
};

/** 每条批注的绘制结果 */
export interface PaintedAnn {
  ann: Annotation;
  /** 是否成功定位 */
  ok: boolean;
}

/**
 * 清掉正文里所有批注高亮，恢复成纯文本。
 */
export function clearAnnotations(root: HTMLElement): void {
  const marks = Array.from(root.querySelectorAll('mark.ann'));
  for (const m of marks) {
    if (!m.parentNode) continue;
    const t = document.createTextNode(m.textContent ?? '');
    m.parentNode.replaceChild(t, m);
    t.parentNode?.normalize();
  }
}

/**
 * 把一批批注画到正文上。返回每条的定位结果。
 *
 * 关键：每画一条都要**重新**建文本映射，因为插入 <mark> 会改变节点结构。
 * 批注通常只有几十条，这个成本可以接受，换来的是绝不会算错位置。
 */
export function paintAnnotations(root: HTMLElement, anns: Annotation[]): PaintedAnn[] {
  clearAnnotations(root);
  if (anns.length === 0) return [];

  const out: PaintedAnn[] = [];
  // 先按 start 排序，保证画出来的顺序稳定
  const sorted = [...anns].sort((a, b) => a.start - b.start);

  for (const ann of sorted) {
    const map = buildTextMap(root);
    const range = locate(map, {
      exact: ann.exact,
      prefix: ann.prefix,
      suffix: ann.suffix,
      start: ann.start,
      lineHint: ann.lineHint,
    });

    if (!range) {
      out.push({ ann, ok: false });
      continue;
    }

    const segs = splitRange(map, range.start, range.end);
    if (segs.length === 0) {
      out.push({ ann, ok: false });
      continue;
    }

    // 从后往前替换，避免前面节点变化导致后面区间失效
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i];
      if (!seg) continue;
      const node = seg.node;
      if (!node.parentNode) continue;
      const val = node.nodeValue ?? '';
      const mk = document.createElement('mark');
      mk.className = `ann c-${ann.color}`;
      mk.dataset.annId = ann.id;
      mk.textContent = val.slice(seg.from, seg.to);
      if (ann.note) mk.title = ann.note;
      if (i === 0) mk.dataset.first = '1';
      if (i === segs.length - 1) mk.dataset.last = '1';

      const after = node.splitText(seg.from);
      if (seg.to - seg.from < (after.nodeValue ?? '').length) {
        after.splitText(seg.to - seg.from);
      }
      after.parentNode?.replaceChild(mk, after);
    }
    out.push({ ann, ok: true });
  }

  // 视觉拼接（同一批注的多段不留缝）
  mergeVisual(root);
  return out;
}

/** 给同一批注的多个片段标记首尾，便于 CSS 拼接 */
function mergeVisual(root: HTMLElement): void {
  const byId = new Map<string, HTMLElement[]>();
  root.querySelectorAll<HTMLElement>('mark.ann').forEach((m) => {
    const id = m.dataset.annId ?? '';
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id)?.push(m);
  });
  for (const list of byId.values()) {
    list.forEach((m) => m.classList.remove('ann-first', 'ann-last'));
    list[0]?.classList.add('ann-first');
    list[list.length - 1]?.classList.add('ann-last');
  }
}

/**
 * 从当前选区算出批注锚点（exact / prefix / suffix / start / lineHint）。
 */
export interface SelectionAnchor {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  lineHint: number;
  /** 选区矩形，用于定位浮动条 */
  rect: DOMRect;
}

const CTX_LEN = 32;

/**
 * 从某个节点往下找第一个含非空文本的 Text 节点。
 *
 * 用于「选区起点落在元素节点上」的场景（见 `selectionAnchor`）：
 * 浏览器的 `Range.startOffset` 在元素节点上是**子节点下标**，
 * 必须换算成字符偏移才对得上批注锚点。
 *
 * 第三轮审计 P2-1：跳过规则改成复用 `locator.ts` 的 `SKIP_SELECTOR`。
 * 这里原来自己写了一份（只跳 `script`/`style`/`template`），和
 * `buildTextMap` 的口径不一致 —— 选区起点落在 `.cb-head`/`.gut` 里时，
 * 一边认为这段文本存在、另一边认为不存在，算出来的偏移必然错位。
 * 批注一旦落错位置，之后每次打开都靠 `locator` 的四级兜底去猜，猜不着
 * 就标成「定位失败」。
 */
function firstTextIn(node: Node | null | undefined): Text | null {
  if (!node) return null;
  if (node.nodeType === Node.TEXT_NODE) {
    return (node as Text).data.length > 0 ? (node as Text) : null;
  }
  if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
    return null;
  }
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      if (!n.nodeValue) return NodeFilter.FILTER_REJECT;
      const p = (n as Text).parentElement;
      // 没有父元素（游离文本）按正文处理；在跳过区里的直接拒绝。
      if (p && p.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    return n as Text;
  }
  return null;
}

/**
 * 找某个文本节点所在的源码行号（1 基）。
 *
 * P1-1 之前这里靠「数前面有几个块级兄弟、每个块的 textContent 有几行」
 * 估算，得到的是一个跟源码行号毫无关系的数字——正文里一段写成一行的段落
 * 算是 1「行」，写成长段落的却是 5「行」。批注恢复时拿这个假行号去开
 * ±50 行窗口，窗口根本框不住目标文字，最后总是退化到全文搜索。
 *
 * 现在直接读渲染器注入的 `data-line-start`（架构 §4.3 硬性规则 3）。
 * 只有拿不到时（老渲染结果、纯文本预览）才回退到旧的估算方式。
 */
function lineHintOf(node: Node): number {
  let el: Element | null =
    node.nodeType === 1 ? (node as Element) : (node.parentElement as Element | null);
  const origin = el;
  while (el) {
    const v = el.getAttribute('data-line-start');
    if (v !== null) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    }
    el = el.parentElement;
  }

  // 兜底：老的估算方式（只用于没有行号属性的渲染结果）
  el = origin;
  let lines = 0;
  while (el && el !== document.body) {
    let prev = el.previousElementSibling;
    while (prev) {
      lines += (prev.textContent ?? '').split('\n').length;
      prev = prev.previousElementSibling;
    }
    el = el.parentElement;
  }
  return lines;
}

/**
 * 计算当前选区对应的锚点；没有有效选区返回 null。
 */
export function selectionAnchor(root: HTMLElement): SelectionAnchor | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;

  const exact = sel.toString();
  if (!exact.trim()) return null;

  const map = buildTextMap(root);
  // 计算选区起点在全文里的偏移
  let start = -1;
  const sc = range.startContainer;
  const so = range.startOffset;
  for (const rec of map.nodes) {
    if (rec.node === sc) {
      start = rec.start + so;
      break;
    }
  }
  if (start < 0 && sc.nodeType === Node.ELEMENT_NODE) {
    // 追加优化 3（第二轮审计）：起点落在**元素节点**上时，`startOffset` 是
    // 子节点的下标，不是字符偏移 —— 直接拿去 `map.text.indexOf(exact)` 定位，
    // 当同一句话在文中出现多次时会锚到第一处，批注高亮就漂到别的地方。
    //
    // 正确做法：从 `sc.childNodes[so]` 这个子节点往下找第一个含非空文本的
    // Text 节点，用它（及其在 map 里的起点）作为真正的锚点。
    const startNode = sc.childNodes[so] ?? sc.firstChild;
    const textNode = firstTextIn(startNode);
    if (textNode) {
      const rec = map.nodes.find((r) => r.node === textNode);
      if (rec) start = rec.start;
    }
  }
  if (start < 0) {
    // 真的定位不了（比如选区整个落在图片/代码块上）才退化为按文字查找
    const p = map.text.indexOf(exact);
    start = p >= 0 ? p : 0;
  }

  const prefix = map.text.slice(Math.max(0, start - CTX_LEN), start);
  const suffix = map.text.slice(start + exact.length, start + exact.length + CTX_LEN);
  const rect = range.getBoundingClientRect();

  return {
    exact,
    prefix,
    suffix,
    start,
    lineHint: lineHintOf(sc),
    rect,
  };
}

/* ============================== 浮动条 ============================== */

let tipEl: HTMLElement | null = null;
/**
 * 浮动条/编辑框在覆盖层栈里的出栈函数（第三轮审计 P1-5）。
 *
 * 这两个浮层不是 React 组件（ensureTip/ensureEditor 直接操作 DOM），
 * 所以用不了 useOverlay，改在这里手工入栈。它们不传 container：
 * 浮动条是「选完字点颜色」的小条，把 Tab 锁进去才是 bug。
 */
let popTip: (() => void) | null = null;

function ensureTip(): HTMLElement {
  if (tipEl) return tipEl;
  const tip = document.createElement('div');
  tip.className = 'ann-tip';
  tip.hidden = true;
  // 半区顺序：只读半区（字数/复制/页内搜）→ 分隔线 → 批注半区。
  //
  // R11-P1：只读那半区**永远在**（以前锁定态整根条都不弹，用户连复制都得
  // 自己按 Ctrl+C；现在划词就有按钮）。批注半区按锁态决定内容，见 showAnnTip。
  const read = document.createElement('span');
  read.className = 'ann-tip-read';
  tip.appendChild(read);
  const sep = document.createElement('span');
  sep.className = 'ann-tip-sep';
  tip.appendChild(sep);
  const anns = document.createElement('span');
  anns.className = 'ann-tip-anns';
  tip.appendChild(anns);
  const x = document.createElement('button');
  x.className = 'ann-tip-x';
  x.textContent = '×';
  x.title = '取消';
  tip.appendChild(x);
  document.body.appendChild(tip);
  tipEl = tip;
  return tip;
}

/** 浮条按钮：统一的迷你按钮，避免每个都重复写五段属性 */
function tipButton(label: string, title: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ann-tip-btn';
  b.textContent = label;
  b.title = title;
  return b;
}

export interface AnnTipHandlers {
  onPick: (color: AnnColor) => void;
  /**
   * 只读半区：当前是否锁定。
   *
   * @deprecated 第十五轮 U1：批注与高亮**永久免锁**（它们只写 SQLite，不碰磁盘
   * `.md` 原文），所以这个字段不再影响展示与行为。保留它只是为了不让外部
   * 传参处出现类型报错；新代码不要再读它。
   */
  locked?: boolean;
  /** 只读半区：选中字数，显示成「18 字」 */
  count?: number;
  /** 只读半区：复制选中文本 */
  onCopy?: () => void;
  /** 只读半区：把选中词填进页内查找 */
  onFind?: () => void;
  /**
   * 只读半区：点「解锁高亮」。
   *
   * @deprecated 第十五轮 U1：不再渲染解锁按钮（高亮本来就免锁），保留仅为兼容。
   */
  onUnlock?: () => void;
}

/** 在选区矩形上方显示浮动条 */
export function showAnnTip(rect: DOMRect, handlers: AnnTipHandlers): void {
  const tip = ensureTip();
  tip.hidden = false;
  // 避免重复绑定
  const fresh = tip.cloneNode(true) as HTMLElement;
  tip.parentNode?.replaceChild(fresh, tip);
  tipEl = fresh;

  /* ---------------- 只读半区：填内容 ---------------- */
  //
  // R11-P1：这一段与锁态无关，锁定也照常可用 —— 划词最常做的事是复制，
  // 那件事从来不需要解锁高亮。
  const read = fresh.querySelector<HTMLElement>('.ann-tip-read');
  const sep = fresh.querySelector<HTMLElement>('.ann-tip-sep');
  const anns = fresh.querySelector<HTMLElement>('.ann-tip-anns');
  const hasRead = handlers.count !== undefined || handlers.onCopy || handlers.onFind;
  if (read && hasRead) {
    read.textContent = '';
    if (handlers.count !== undefined) {
      const n = document.createElement('span');
      n.className = 'ann-tip-count';
      n.textContent = `${handlers.count} 字`;
      read.appendChild(n);
    }
    if (handlers.onCopy) {
      read.appendChild(tipButton('复制', '复制选中文字'));
      read.lastElementChild?.classList.add('ann-tip-copy');
    }
    if (handlers.onFind) {
      read.appendChild(tipButton('页内搜', '在本文中查找这段文字'));
      read.lastElementChild?.classList.add('ann-tip-find');
    }
  } else if (read) {
    read.remove();
  }

  /* ---------------- 批注半区：永远可用（R15-U1 免锁） ---------------- */
  //
  // 以前这里按 `handlers.locked` 二选一：锁定态只给一颗「解锁高亮」按钮。
  // 第十五轮 U1 把「保护磁盘原文」和「加批注」拆开了 —— 高亮与批注只写
  // SQLite，从来不会改 `.md` 一个字节，所以没有任何理由要用户先解锁。
  // 现在无论锁态如何，一律展示「高亮」标签 + 5 颗色点。
  if (anns) {
    anns.textContent = '';
    const label = document.createElement('span');
    label.className = 'ann-tip-label';
    label.textContent = '高亮';
    anns.appendChild(label);
    for (const c of ANN_COLORS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ann-swatch c-${c}`;
      b.dataset.color = c;
      b.title = `${ANN_COLOR_NAME[c]}色高亮`;
      anns.appendChild(b);
    }
  }
  // 分隔线只在真正有两半区时显示
  if (sep && (!hasRead || !anns || anns.childElementCount === 0)) sep.hidden = true;

  fresh.addEventListener('mousedown', (e) => e.preventDefault());
  fresh.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const sw = t.closest<HTMLElement>('[data-color]');
    if (sw?.dataset.color) {
      handlers.onPick(sw.dataset.color as AnnColor);
      hideAnnTip();
      return;
    }
    if (t.closest('.ann-tip-copy')) {
      handlers.onCopy?.();
      return;
    }
    if (t.closest('.ann-tip-find')) {
      handlers.onFind?.();
      return;
    }
    if (t.closest('.ann-tip-unlock')) {
      // R15-U1：解锁按钮已不再渲染，这里保留分支只是为了让老 DOM（或用户
      // 恰好留着的旧浮条）点了也不报错。
      handlers.onUnlock?.();
      return;
    }
    if (t.closest('.ann-tip-x')) hideAnnTip();
  });

  // 入栈：`Esc` 归覆盖层栈（第三轮审计 P1-5）。先出旧的再入新的 ——
  // 重选一次会重新 show，不先出栈会留下好几层。
  popTip?.();
  popTip = pushOverlay({ id: 'ann-tip', onEscape: hideAnnTip });

  const w = fresh.offsetWidth || 200;
  const h = fresh.offsetHeight || 36;
  let left = rect.left + rect.width / 2 - w / 2 + window.scrollX;
  let top = rect.top - h - 8 + window.scrollY;
  if (top < window.scrollY + 4) top = rect.bottom + 8 + window.scrollY;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  fresh.style.left = `${left}px`;
  fresh.style.top = `${top}px`;
}

export function hideAnnTip(): void {
  if (tipEl) tipEl.hidden = true;
  popTip?.();
  popTip = null;
}

export function isAnnTipVisible(): boolean {
  return !!tipEl && !tipEl.hidden;
}

/* ============================== 编辑框 ============================== */

export interface AnnEditorHandlers {
  onSave: (note: string, color: AnnColor) => void;
  onDelete: () => void;
  onCancel: () => void;
}

let editorEl: HTMLElement | null = null;
/** 编辑框在覆盖层栈里的出栈函数（见 popTip 的注释）。 */
let popEditor: (() => void) | null = null;
let currentColor: AnnColor = 'yellow';

function ensureEditor(): HTMLElement {
  if (editorEl) return editorEl;
  const ed = document.createElement('div');
  ed.className = 'ann-editor';
  ed.hidden = true;
  ed.innerHTML = `
    <div class="ann-editor-quote"></div>
    <textarea class="ann-editor-note" placeholder="写点批注…（可留空，只做高亮）"></textarea>
    <div class="ann-editor-row">
      <div class="ann-editor-colors"></div>
      <div class="ann-editor-actions">
        <button class="mini-btn danger" data-act="del">删除</button>
        <button class="mini-btn" data-act="cancel">取消</button>
        <button class="mini-btn primary" data-act="save">保存</button>
      </div>
    </div>
  `;
  const colors = ed.querySelector('.ann-editor-colors');
  if (colors) {
    for (const c of ANN_COLORS) {
      const b = document.createElement('button');
      b.className = `ann-swatch c-${c}`;
      b.dataset.color = c;
      b.title = `${ANN_COLOR_NAME[c]}色`;
      colors.appendChild(b);
    }
  }
  document.body.appendChild(ed);
  editorEl = ed;
  return ed;
}

/** 打开编辑框 */
export function showAnnEditor(
  ann: Annotation,
  anchorRect: DOMRect | null,
  handlers: AnnEditorHandlers,
): void {
  const ed = ensureEditor();
  currentColor = (ann.color as AnnColor) ?? 'yellow';

  const quote = ed.querySelector('.ann-editor-quote');
  if (quote) quote.textContent = `「${ann.exact.slice(0, 120)}」`;
  const note = ed.querySelector<HTMLTextAreaElement>('.ann-editor-note');
  if (note) note.value = ann.note ?? '';

  const paintColors = () => {
    ed.querySelectorAll<HTMLElement>('.ann-swatch').forEach((b) => {
      b.classList.toggle('on', b.dataset.color === currentColor);
    });
  };
  paintColors();

  ed.hidden = false;

  // 入栈（第三轮审计 P1-5）：先出旧的再入新的，编辑框重新打开不会叠层。
  popEditor?.();
  popEditor = pushOverlay({
    id: 'ann-editor',
    onEscape: () => {
      handlers.onCancel();
      hideAnnEditor();
    },
  });

  // 重新绑定（避免重复）
  const fresh = ed.cloneNode(true) as HTMLElement;
  ed.parentNode?.replaceChild(fresh, ed);
  editorEl = fresh;

  const quote2 = fresh.querySelector('.ann-editor-quote');
  if (quote2) quote2.textContent = `「${ann.exact.slice(0, 120)}」`;
  const note2 = fresh.querySelector<HTMLTextAreaElement>('.ann-editor-note');
  if (note2) note2.value = ann.note ?? '';
  fresh.querySelectorAll<HTMLElement>('.ann-swatch').forEach((b) => {
    b.classList.toggle('on', b.dataset.color === currentColor);
  });

  fresh.addEventListener('mousedown', (e) => e.stopPropagation());
  fresh.addEventListener('click', (e) => {
    const sw = (e.target as HTMLElement).closest<HTMLElement>('[data-color]');
    if (sw?.dataset.color) {
      currentColor = sw.dataset.color as AnnColor;
      fresh.querySelectorAll<HTMLElement>('.ann-swatch').forEach((b) => {
        b.classList.toggle('on', b.dataset.color === currentColor);
      });
      return;
    }
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!act) return;
    if (act.dataset.act === 'save') {
      handlers.onSave(note2?.value ?? '', currentColor);
      hideAnnEditor();
    } else if (act.dataset.act === 'cancel') {
      handlers.onCancel();
      hideAnnEditor();
    } else if (act.dataset.act === 'del') {
      handlers.onDelete();
      hideAnnEditor();
    }
  });
  note2?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      // 实际上到不了这里：覆盖层栈在 `window` 的捕获阶段就 `stopPropagation()`
      // 了，`Esc` 由栈顶（本编辑框）的 `onEscape` 统一处理。保留这一行是
      // 兜底 —— 万一某个环境里栈没装上，也不会变成「按 Esc 没反应」。
      e.preventDefault();
      handlers.onCancel();
      hideAnnEditor();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      handlers.onSave(note2.value, currentColor);
      hideAnnEditor();
    }
  });

  // 定位
  const w = fresh.offsetWidth || 320;
  const h = fresh.offsetHeight || 180;
  const base = anchorRect ?? {
    left: window.innerWidth / 2,
    top: 120,
    width: 0,
    height: 0,
    bottom: 140,
  } as DOMRect;
  let left = base.left + base.width / 2 - w / 2 + window.scrollX;
  let top = base.bottom + 8 + window.scrollY;
  if (top + h > window.scrollY + window.innerHeight - 10) {
    top = base.top - h - 8 + window.scrollY;
  }
  left = Math.max(10, Math.min(left, window.innerWidth - w - 10));
  top = Math.max(10, top);
  fresh.style.left = `${left}px`;
  fresh.style.top = `${top}px`;

  if (note2 && !ann.note) setTimeout(() => note2.focus(), 60);
}

export function hideAnnEditor(): void {
  if (editorEl) editorEl.hidden = true;
  popEditor?.();
  popEditor = null;
}

export function isAnnEditorVisible(): boolean {
  return !!editorEl && !editorEl.hidden;
}
