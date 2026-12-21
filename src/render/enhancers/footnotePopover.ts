/**
 * R11-A2：脚注原位悬浮预览。
 *
 * markdown-it-footnote 把正文里的 `[^1]` 变成一个 `<sup class="footnote-ref">`
 * 里的 `<a href="#fn1">[1]</a>`，正文只留一个数字，注释内容全在文末。
 * 读技术笔记时脚注往往是关键补充（版本号、URL、边界说明），
 * 每次点一下跳到文末再滚回来，读三行就断一次思路。
 *
 * 这里在鼠标停上去 180ms 后把注释内容浮在原地。
 *
 * 三条实现约束：
 *
 * 1. **只有一个气泡节点**，挂在 `document.body` 上复用。每个脚注各建一个
 *    节点的话，长文几百个脚注就是几百个节点常驻内存，而且定位逻辑要
 *    复制几百份。
 *
 * 2. **用 `cloneNode(true)` 搬运内容，绝不拼 `innerHTML`**。脚注里可以有
 *    链接、行内代码、甚至（开了 allowHtml 时）原始 HTML —— 拼字符串等于
 *    把自己变成了第二个注入点，而正文已经过 DOMPurify。克隆是纯 DOM 操作，
 *    一个字节都不重新解释。
 *
 * 3. **延迟出现 + 延迟消失**。立刻出现在鼠标横扫而过时会闪成一片；显示
 *    用 180ms 过滤掉「路过」，消失用 220ms 给用户从数字移到气泡里的时间
 *    （气泡里可能有链接要点、有文字要选中复制）。
 */

const SHOW_DELAY = 180;
const HIDE_DELAY = 220;
/** 气泡与脚注数字之间的垂直间隙 */
const GAP = 8;
/** 与视口边缘的最小距离，贴边看起来像被裁掉了 */
const EDGE = 8;

/** 是不是一个「脚注引用」链接（排除文末那个 ↩︎ 反向跳回箭头） */
function asFootnoteRef(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const a = target.closest('a[href^="#fn"]');
  if (!(a instanceof HTMLAnchorElement)) return null;
  if (a.classList.contains('footnote-backref')) return null;
  if (a.getAttribute('href') === '#') return null;
  return a;
}

/**
 * 从脚注引用找到文末那条注释。
 *
 * 只在 `.footnotes` 区里找，不在整个文档里按 id 找：`#fn1` 这种 id 太通用，
 * 万一某篇笔记自己写了 `id="fn1"` 的锚点，全局查找会命中那个。
 */
function findFootnoteItem(host: HTMLElement, href: string): HTMLElement | null {
  const id = href.slice(1);
  if (!id) return null;
  const section = host.querySelector('.footnotes');
  if (!section) return null;
  const item = section.querySelector(`#${CSS.escape(id)}`);
  return item instanceof HTMLElement ? item : null;
}

let popover: HTMLDivElement | null = null;

function ensurePopover(): HTMLDivElement {
  if (popover && popover.isConnected) return popover;
  const el = document.createElement('div');
  el.className = 'fn-popover';
  el.setAttribute('role', 'tooltip');
  el.hidden = true;
  document.body.appendChild(el);
  popover = el;
  return el;
}

/** 把气泡放到锚点上方；上方放不下就翻到下方；左右钳进视口 */
function placePopover(el: HTMLDivElement, anchor: DOMRect): void {
  // 先量尺寸。此刻元素可能还是 hidden 的，所以先显形再读矩形 ——
  // `hidden` 的元素 `getBoundingClientRect()` 全是 0，量不出高度。
  const wasHidden = el.hidden;
  el.hidden = false;
  const box = el.getBoundingClientRect();
  el.hidden = wasHidden;

  let top = anchor.top - box.height - GAP;
  if (top < EDGE) {
    // 上方不够：翻到下面，并把箭头方向也翻过来（CSS 用 data-side 控制）
    el.dataset.side = 'bottom';
    top = anchor.bottom + GAP;
  } else {
    el.dataset.side = 'top';
  }

  let left = anchor.left + anchor.width / 2 - box.width / 2;
  left = Math.max(EDGE, Math.min(left, window.innerWidth - box.width - EDGE));

  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(Math.max(EDGE, top))}px`;
}

/**
 * 在阅读区挂上脚注悬浮预览。
 *
 * @param host 正文容器（`.doc`）。返回清理函数，换文档/卸载时调用。
 */
export function installFootnotePopover(host: HTMLElement): () => void {
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let current: HTMLElement | null = null;

  const clearTimers = () => {
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
    }
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const hide = () => {
    clearTimers();
    current = null;
    if (popover) popover.hidden = true;
  };

  const show = (item: HTMLElement, anchor: HTMLAnchorElement) => {
    const el = ensurePopover();
    const rect = anchor.getBoundingClientRect();

    // 克隆后剥掉「↩︎ 跳回去」那个箭头：在气泡里点它没有意义，
    // 而它带着 `footnote-backref` 类，视觉上也是一个多余的符号。
    const clone = item.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.footnote-backref').forEach((n) => n.remove());
    clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));

    el.replaceChildren(clone);
    placePopover(el, rect);
    el.hidden = false;
    current = el;
  };

  const onOver = (e: MouseEvent) => {
    const anchor = asFootnoteRef(e.target);
    if (!anchor) return;
    const item = findFootnoteItem(host, anchor.getAttribute('href') ?? '');
    if (!item) return;
    // 已经在显示同一条注释了（鼠标在数字上抖一抖），别重启计时器
    if (current && !current.hidden && current.dataset.for === anchor.id) return;

    clearTimers();
    showTimer = setTimeout(() => {
      showTimer = null;
      const el = ensurePopover();
      el.dataset.for = anchor.id;
      show(item, anchor);
    }, SHOW_DELAY);
  };

  const onOut = (e: MouseEvent) => {
    if (!asFootnoteRef(e.target)) return;
    // 移出去之后可能马上移进来（气泡正好在中间），所以先挂延迟
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
      return;
    }
    clearTimers();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      hide();
    }, HIDE_DELAY);
  };

  /** 鼠标进了气泡本身：取消隐藏（用户可能要在里面选中文字或点链接） */
  const onPopoverEnter = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const onPopoverLeave = () => {
    clearTimers();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      hide();
    }, HIDE_DELAY);
  };

  const onScroll = () => {
    // 滚动时锚点位置已经变了，气泡留在原地会指错地方 —— 直接收掉，
    // 比跟着滚（每帧重排一次）便宜得多，而且用户滚完再停上去就出来了。
    if (popover && !popover.hidden) hide();
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && popover && !popover.hidden) hide();
  };

  host.addEventListener('mouseover', onOver);
  host.addEventListener('mouseout', onOut);
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });
  window.addEventListener('keydown', onKey);
  const el = ensurePopover();
  el.addEventListener('mouseenter', onPopoverEnter);
  el.addEventListener('mouseleave', onPopoverLeave);

  return () => {
    clearTimers();
    host.removeEventListener('mouseover', onOver);
    host.removeEventListener('mouseout', onOut);
    window.removeEventListener('scroll', onScroll, { capture: true });
    window.removeEventListener('keydown', onKey);
    el.removeEventListener('mouseenter', onPopoverEnter);
    el.removeEventListener('mouseleave', onPopoverLeave);
    el.hidden = true;
  };
}
