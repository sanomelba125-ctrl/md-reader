/**
 * 正文查找的「会话状态机」（v3.2 Android 抽取）。
 *
 * 为什么要把这段逻辑从 `FindBar.tsx` 里抽出来：手机上的查找条长得完全不一样
 * —— 400px 宽放不下「正则 / 全词 / 区分大小写」三个开关，只剩「输入框 + 计数
 * + 上/下一处 + 关闭」。但**底下那套行为必须一模一样**：索引要跟着分块渲染
 * 重建、命中要保住当前锚点、越界要夹住、折叠章节里的命中要先展开再滚。
 * 这些是第三轮审计里修了一个多小时的四个缺陷（见各段注释），复制一份出来
 * 迟早会走偏，所以逻辑留在这里，两个视图各自渲染。
 *
 * 调用约定：
 *  - 桌面 `<FindBar />` 与移动 `<MobileFindBar />` **同一时刻只会挂载一个**
 *    （App 按平台分流），所以不需要做多实例协调；
 *  - 返回的 `inputRef` 由视图挂在它自己的 `<input>` 上，聚焦时机由本 hook
 *    控制（只在「真的从关到开」时聚焦一次）。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { pushOverlay } from '@/components/overlayStack';
import { buildFindIndex, matchesToRanges, runFind, type FindIndex } from '@/features/reader/find';
import { getActiveContent, subscribeContent } from '@/render/contentBus';
import { revealSectionFor } from '@/render/pipeline';
import { useFindStore } from '@/stores/find';

/** 全部命中用的高亮名 */
const HL_ALL = 'md-find';
/** 当前这一处用的高亮名（要盖在上一层的上面） */
const HL_CUR = 'md-find-active';

/**
 * 浏览器是否支持 Custom Highlight API。
 * 不支持时查找仍然可用（能跳转、能计数），只是不给视觉高亮 ——
 * 比直接抛异常出来好。
 */
function highlightApi(): HighlightRegistry | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return css?.highlights ?? null;
}

function clearHighlights(): void {
  const reg = highlightApi();
  if (!reg) return;
  reg.delete(HL_ALL);
  reg.delete(HL_CUR);
}

/**
 * 把某个 Range 滚进视野。
 *
 * 不用 `range.startContainer.parentElement.scrollIntoView()`：那会连带
 * 滚动所有祖先容器（包括 window），在全屏/嵌套路由下位置会乱跳。
 * 这里只动滚动容器自己的 scrollTop，并把目标放在中间偏上，
 * 让上下文都看得见。
 */
function scrollRangeIntoView(range: Range, scroller: HTMLElement | null): void {
  if (!scroller) return;
  const rect = range.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0) return;
  const delta = rect.top - box.top - box.height * 0.35;
  if (Math.abs(delta) < 8) return;
  scroller.scrollTop += delta;
}

/**
 * 在新索引里找回「原来那一处命中」（P1-1 ②）。
 *
 * 为什么需要：分块文档补插内容后索引必须重建（否则新内容搜不到），
 * 但重建会让下标指向别的位置 —— 用户看到的高亮会突然跳到几十行之外。
 *
 * 策略：先找锚文本完全相同、且**离旧偏移最近**的那个；找不到就退化成
 * 「第一个起始位置 >= 旧偏移的命中」。分块补插只会往后追加内容，
 * 前面的位置基本不变，所以这个兜底在绝大多数情况下也准。
 */
function relocate(
  needle: string,
  oldOffset: number,
  next: FindIndex,
  matches: Array<[number, number]>,
): number {
  if (matches.length === 0) return 0;
  let best = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    if (!m) continue;
    if (next.text.slice(m[0], m[1]) !== needle) continue;
    const dist = Math.abs(m[0] - oldOffset);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  if (best >= 0) return best;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    if (m && m[0] >= oldOffset) return i;
  }
  return matches.length - 1;
}

export interface FindSession {
  /** 查找条是否开着（视图据此决定要不要渲染任何东西） */
  open: boolean;
  /** 视图自己把它挂到 `<input>` 上（聚焦时机由本 hook 控制） */
  inputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  setQuery: (v: string) => void;
  regex: boolean;
  setRegex: (v: boolean) => void;
  wholeWord: boolean;
  setWholeWord: (v: boolean) => void;
  caseSensitive: boolean;
  setCaseSensitive: (v: boolean) => void;
  /** 查询错误（正则写坏时的提示） */
  error: string | null;
  /** 命中总数 */
  total: number;
  /** 当前命中下标（已夹在合法范围内） */
  at: number;
  /** 状态栏文案：错误 / 空 / `3 / 12` */
  status: string;
  /** 是否被截断（超过 `MAX_MATCHES`） */
  truncated: boolean;
  /** 上下跳（`d = ±1`，自动回绕） */
  step: (d: number) => void;
  close: () => void;
  /**
   * 滚动容器 id。桌面是 `doc-scroll`；移动端也是同一个（`Reader` 在主栏
   * 会给这个 id），所以默认值就够用，留参数只是为了将来可能的特殊宿主。
   */
  scrollerId?: string;
}

/**
 * 挂上正文查找的完整会话。返回视图需要的一切，自己不含任何 DOM。
 *
 * `scrollerId` 只影响「跳到命中时滚哪个容器」。
 */
export function useFindSession(scrollerId = 'doc-scroll'): FindSession {
  const open = useFindStore((s) => s.open);
  const query = useFindStore((s) => s.query);
  const regex = useFindStore((s) => s.regex);
  const wholeWord = useFindStore((s) => s.wholeWord);
  const caseSensitive = useFindStore((s) => s.caseSensitive);
  const closeFind = useFindStore((s) => s.closeFind);
  const setQuery = useFindStore((s) => s.setQuery);
  const setRegex = useFindStore((s) => s.setRegex);
  const setWholeWord = useFindStore((s) => s.setWholeWord);
  const setCaseSensitive = useFindStore((s) => s.setCaseSensitive);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const [index, setIndex] = useState<FindIndex | null>(null);
  const [current, setCurrent] = useState(0);
  /**
   * 索引版本号。内容补插一批就让索引重建一次，这个版本号跟着加 ——
   * 它进定位 effect 的依赖，于是重建后高亮会被重画、滚动会重新落到
   * 当前命中处（而不是停在旧位置上）。
   */
  const [indexEpoch, setIndexEpoch] = useState(0);

  const opts = useMemo(
    () => ({ regex, wholeWord, caseSensitive }),
    [regex, wholeWord, caseSensitive],
  );
  const result = useMemo(
    () => (index ? runFind(index, query, opts) : { error: null, matches: [], truncated: false }),
    [index, query, opts],
  );
  const total = result.matches.length;

  /**
   * 当前命中处的「锚」：命中文本 + 它在全文里的起始偏移。
   * 内容补插后靠它在重建的索引里找回同一处（见 `relocate`）。
   */
  const anchorRef = useRef<{ text: string; offset: number } | null>(null);
  /** 已知的当前文档路径，用来判断「换文档了」还是「同篇重渲染」 */
  const pathRef = useRef<string | null>(null);
  /**
   * `rebuild` 要读最新的 query/opts，但它本身不该因为 query 变化就换身份
   * （否则订阅 effect 每次打字都要重订一次内容总线）。所以走 ref。
   */
  const queryRef = useRef({ query, opts });
  queryRef.current = { query, opts };

  /**
   * 重建索引。
   *
   * `keepAnchor = true` → 内容增多了 / 重渲染了，要把当前命中留在原处；
   * `false` → 换文档或换查询词了，从头开始。
   */
  const rebuild = useCallback((keepAnchor: boolean) => {
    const host = document.querySelector<HTMLElement>('.doc');
    if (!host) {
      setIndex(null);
      return;
    }
    const next = buildFindIndex(host);
    setIndex(next);
    setIndexEpoch((e) => e + 1);

    if (!keepAnchor) {
      anchorRef.current = null;
      setCurrent(0);
      return;
    }
    const a = anchorRef.current;
    if (!a) return;
    const { query: q, opts: o } = queryRef.current;
    const nextResult = runFind(next, q, o);
    setCurrent(relocate(a.text, a.offset, next, nextResult.matches));
  }, []);

  /**
   * 订阅内容总线（P1-1 ①②）。
   *
   * - 挂载时就先按当前快照建一次索引（查找条可能是在内容已经渲染完之后
   *   才被打开的）；
   * - 之后 `'new'` 表示换了一份正文（`Reader` 渲染完、DOM 已就位），
   *   按「换没换文档」决定要不要保锚；
   * - `'more' / 'done'` 表示分块文档又补插了内容，保锚重建。
   */
  useEffect(() => {
    if (!open) {
      setIndex(null);
      clearHighlights();
      pathRef.current = null;
      anchorRef.current = null;
      return;
    }

    const apply = (): void => {
      const snap = getActiveContent();
      const path = snap?.docPath ?? '';
      const changed = pathRef.current !== path;
      pathRef.current = path;
      rebuild(!changed);
    };

    // 开的时候先建一次（快照可能已经是几秒前挂上的）
    apply();

    return subscribeContent((snap, phase) => {
      if (phase === 'new') {
        const changed = pathRef.current !== snap.docPath;
        pathRef.current = snap.docPath;
        rebuild(!changed);
        return;
      }
      // 'more' / 'done'：同一篇正文又长出了新内容，保住当前命中
      rebuild(true);
    });
  }, [open, rebuild]);

  /**
   * 打开那一刻把焦点给输入框（P1-1 ④）。
   *
   * 只在「真的从关到开」时做一次 —— 不能挂在重建索引上，否则分块文档
   * 每补一批内容就把焦点抢回输入框一次。
   */
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const t = window.setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.select();
    }, 0);
    return () => window.clearTimeout(t);
  }, [open]);

  // 查询词/选项变了就回到第一处（清掉锚：用户换了搜索目标）
  useEffect(() => {
    anchorRef.current = null;
    setCurrent(0);
  }, [query, regex, wholeWord, caseSensitive]);

  // 记下当前命中处的锚，供内容补插后找回
  useEffect(() => {
    if (!index || total === 0) {
      anchorRef.current = null;
      return;
    }
    const m = result.matches[Math.min(current, total - 1)];
    if (!m) return;
    anchorRef.current = { text: index.text.slice(m[0], m[1]), offset: m[0] };
  }, [index, result, current, total]);

  /**
   * 把 `current` 夹回合法范围（P1-1 ③）。
   *
   * 换查询词、重建索引、内容变多都会让 `total` 变，而 `current` 停在旧值。
   * 这里回写状态，让后续渲染与键盘操作都基于合法下标。
   */
  useLayoutEffect(() => {
    if (total > 0 && current > total - 1) setCurrent(total - 1);
  }, [current, total]);

  // 画高亮（全部 + 当前）
  useLayoutEffect(() => {
    const reg = highlightApi();
    if (!reg || !open || total === 0) {
      clearHighlights();
      return;
    }
    const ranges = matchesToRanges(index!, result.matches);
    reg.set(HL_ALL, new Highlight(...ranges));
    const cur = ranges[Math.min(current, ranges.length - 1)];
    if (cur) reg.set(HL_CUR, new Highlight(cur.cloneRange()));
    else reg.delete(HL_CUR);
  }, [open, index, result, current, total, indexEpoch]);

  // 当前命中滚进视野
  useEffect(() => {
    if (!open || total === 0) return;
    const ranges = matchesToRanges(index!, [result.matches[Math.min(current, total - 1)]!]);
    const range = ranges[0];
    if (!range) return;
    // R12-P1-5：命中落在一个**被折叠的章节**里时，`getBoundingClientRect()`
    // 是 0×0（祖先 `display:none`），`scrollRangeIntoView` 会直接 return ——
    // 查找条显示「1 / 1」，按回车却纹丝不动，用户以为查找坏了。
    // 所以先把它所在的折叠章节展开，再滚。`revealSectionFor` 内部会从
    // 命中节点往上找出所有折叠它的 owner 并逐个展开。
    const start = range.startContainer;
    revealSectionFor(start instanceof Element ? start : start.parentElement);
    scrollRangeIntoView(range, document.getElementById(scrollerId));
    // result/current 变化即触发；index 变化（重渲染 / 分块补插）也要重新定位
  }, [open, index, result, current, total, indexEpoch, scrollerId]);

  // 关闭时清掉高亮（不依赖组件卸载顺序）
  useEffect(() => {
    if (open) return;
    clearHighlights();
    return () => clearHighlights();
  }, [open]);

  /**
   * 把查找条作为一层覆盖层压进栈（第三轮审计 P1-5）。
   *
   * 查找条不是模态框（没有遮罩，正文照样可读可滚），但它是「用户按 `Esc`
   * 想先关掉的东西」，必须比专注模式/编辑模式更靠栈顶。不传 `container`：
   * 不给它做焦点圈定 —— 非模态浮动条把 `Tab` 锁在输入框里才是 bug。
   */
  useEffect(() => {
    if (!open) return;
    return pushOverlay({ id: 'find-bar', onEscape: closeFind });
  }, [closeFind, open]);

  const step = useCallback(
    (d: number) => {
      if (total === 0) return;
      setCurrent((c) => (((c + d) % total) + total) % total);
    },
    [total],
  );

  // P1-1 ③：`current` 理论上已被上面的 effect 夹住，但 effect 要等一次渲染，
  // 期间（重建索引后 total 突然变小）这一帧照样会算出 `6 / 2`。
  // 状态栏与高亮都用这个夹过的值，读数就不可能越界。
  const at = total === 0 ? 0 : Math.min(current, total - 1);
  const status =
    result.error !== null
      ? result.error
      : query === ''
        ? ''
        : total === 0
          ? '无结果'
          : `${at + 1} / ${total}${result.truncated ? '+' : ''}`;

  return {
    open,
    inputRef,
    query,
    setQuery,
    regex,
    setRegex,
    wholeWord,
    setWholeWord,
    caseSensitive,
    setCaseSensitive,
    error: result.error,
    total,
    at,
    status,
    truncated: result.truncated,
    step,
    close: closeFind,
    scrollerId,
  };
}
