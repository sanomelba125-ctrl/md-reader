/**
 * F18 滚动位置记忆。
 *
 * 为什么把逻辑放在 Reader 内部（而不是 App 里跨组件操作 DOM）：
 * 滚动容器 `.doc-scroll` 由 Reader 渲染，它的生命周期和 `doc.path` 强绑定。
 * 在 App 里用 getElementById 去找这个节点，会在"节点还没挂上 / 已经换成了
 * 新节点"这两个窗口里静默拿到 null 或旧节点，于是保存和恢复都失效——实测
 * 表现为滚动后进度不落盘、切回停在旧位置。这里的做法是让 Reader 自己持有
 * ref，节点一定在提交后就绪。
 *
 * 编码用内容块锚定（scrollAnchor），对图片/Mermaid 的异步排版免疫。
 *
 * P2-2（审计）：`renderToken` 变化 ≠ 换文档。外部改了文件 → `useLiveSync`
 * 自动重载 → 正文重建、`renderToken` +1，但**用户正看着这篇文档**。
 * 旧实现把它当成"重新打开"，又去读一遍 `progressGet`，把库里那个可能几分钟前
 * 的旧进度盖到眼前（同时 `useLiveSync` 已经按像素比例还原过一次，两边打架）。
 * 现在同一篇文档重渲染 → 按「刷新前记住的相对位置」原地还原，不读库、不写库、
 * 不弹提示；只有真的换文档才走 `progressGet`。
 */

import { useEffect, useRef } from 'react';

import { backend } from '@/backend';
import { useProgressStore } from '@/stores/progress';
import { toast } from '@/components/toast';
import { anchorRatioToScrollTop, readAnchorRatio } from '@/features/reader/scrollAnchor';

/** 恢复位置时最多校正多久（毫秒） */
const RESTORE_WINDOW = 3000;
/** 滚动停止后多久落盘（毫秒） */
const SAVE_DEBOUNCE = 500;
/**
 * 低于这个比例视同「还在顶部」：既不值得恢复，也不值得记住。
 *
 * 它是 [0,1] 里的比例而不是像素 —— 顶部 1% 的篇幅在长文里可能有好几屏。
 */
const RESTORE_MIN_RATIO = 0.01;
/**
 * 恢复位置的提示最多弹一次，且阈值以下的恢复不弹。
 *
 * 为什么不弹：读到 1% 就弹「已回到上次位置（1%）」是噪音。20% 意味着
 * 用户上次确实读进去了，那时候他多半不记得读到哪，提示才有用。
 */
const RESTORE_TOAST_MIN = 0.2;

/**
 * P2-2：上一次渲染时用户所在的相对位置，以及它属于哪篇文档。
 *
 * 带上 `path` 是因为位置是「这篇文档的第几成」——换了文档就不认，
 * 否则会把 A 的进度当成 B 的。
 */
export interface RememberedPosition {
  path: string;
  ratio: number;
}

/**
 * P2-2：这次重渲染该从哪里取位置。
 *
 * - `backend`：换文档（含首次挂载）→ 读 `progressGet` 的权威值，允许弹提示
 * - `memory`：同一篇文档重新渲染（外部修改自动重载 / F5）→ 用刷新前的位置，
 *   不读库、不写库、不提示（用户没离开过，弹提示是噪音）
 * - `none`：确实没有可用位置 → 什么都不做，宁可不动也不要瞎跳
 */
export type RestoreDecision =
  | { source: 'backend' }
  | { source: 'memory'; ratio: number }
  | { source: 'none' };

/**
 * P2-2：把「上次是哪篇 + 记住了哪」翻译成恢复决策。
 *
 * 单独抽出来是为了能直接测：这段判断是本次修复的核心，而 hook 本身的
 * 时序（异步读库、rAF、防抖）在单测里很难断言得干净。
 */
export function decideRestore(
  prevPath: string | null,
  nextPath: string,
  remembered: RememberedPosition | null,
): RestoreDecision {
  // 没跑过（首次挂载）或者换了文档 → 老行为：读后端的权威值
  if (prevPath !== nextPath) return { source: 'backend' };
  // 同一篇文档重渲染，但没有可用的位置记录 → 保持现状
  if (!remembered || remembered.path !== nextPath) return { source: 'none' };
  if (!(remembered.ratio > RESTORE_MIN_RATIO)) return { source: 'none' };
  return { source: 'memory', ratio: remembered.ratio };
}

export function useScrollMemory(
  docPath: string,
  scrollRef: React.RefObject<HTMLDivElement | null>,
  /** 渲染令牌：变化表示正文真的重建了，需要重新定位 */
  renderToken: number,
  /**
   * R13-P2-3：追底模式下**同一篇文档重载**不要还原记忆位置。
   *
   * 竞态是这么来的：外部追加内容 → `useLiveSync` 重载正文 → `renderToken`+1 →
   * 这里按 `decideRestore` 走 `memory` 分支，把位置还原到「刷新前那个比例」；
   * 而 App 的 `onSynced` 在同一时刻想把容器推到底。两边都是写 `scrollTop`，
   * 谁后写谁赢 —— 而记忆还原带 `RESTORE_WINDOW = 3000ms` 的
   * `ResizeObserver` 跟随，图片/Mermaid 每撑高一次它就又拉回中间，
   * 结果就是「追底模式下滚动条在底部和中间来回跳」。
   *
   * 所以开启追底时，同文档重载直接走 `none`（什么都不做），把 `scrollTop`
   * 的决定权完整交给追底逻辑。换文档仍然照常从库里恢复 —— 追底是
   * 「这篇在长」的姿势，不是「每篇都从顶部开始」。
   */
  followTail = false,
  /**
   * R15-U2：本次挂载**完全跳过**进度恢复。
   *
   * 从编辑模式退回阅读模式时，`Reader` 是重新挂载的，而这篇文档库里已经有
   * 保存过的进度 —— 于是 `100ms` 后这里会读库把滚动条拉回「上次读到的地方」，
   * 把 `readJumpLine`（用户刚从编辑器那一行出来）覆盖掉。
   *
   * 用 ref 读、**绝不进 restore effect 的依赖数组**：进了依赖数组就等于把
   * 「参数变化」当成「要重新恢复」，R13b-P1 就是这么踩的（点一下追底开关，
   * effect 重跑、`sameRun` 判成 true、走 backend 分支、100ms 后拽回旧进度）。
   */
  skipRestore = false,
  /**
   * R15-F2：**副栏渲染时完全退出进度记忆**（不读、不写、不监听）。
   *
   * 副栏是「临时看一眼另一篇」的工具，它不应该在库里留下任何痕迹：
   * 保存进度会覆盖主栏那篇的真实阅读位置，恢复进度又会让副栏自己乱跳。
   *
   * 为什么做成参数而不是「不调用这个 hook」：hook 不能条件调用。传
   * `disabled` 让两个 effect 都立刻返回，等价于这个 hook 不存在，
   * 而且滚动监听也不会挂上去 —— 不挂监听比「挂了但不写」更彻底。
   */
  disabled = false,
): void {
  /** 我们自己最后一次写入的位置，用来区分"恢复赋值"和"用户滚动" */
  const selfTopRef = useRef(-1);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * P2-2：用户看到的位置必须**提前**记住，不能等 renderToken 变了再去读。
   *
   * 正文重建是 Reader 自己的渲染 effect 干的，而 useScrollMemory 的 effect
   * 排在同一组件的更后面（hook 调用顺序靠后）—— 轮到这里时 DOM 已经换过，
   * 再读 `readAnchorRatio` 拿到的是新 DOM 的（很可能是被浏览器夹成 0 的）位置。
   */
  const lastRatioRef = useRef<RememberedPosition | null>(null);
  /** P2-2：上一轮渲染的是哪篇文档，用来区分「换文档」和「同一篇重渲染」 */
  const lastDocPathRef = useRef<string | null>(null);
  /**
   * P2-2：上一轮恢复 effect 的入参。
   *
   * React 的 StrictMode 在开发模式下会把 effect 立刻卸载再挂回来一次，入参
   * 完全没变。那一轮如果也走「同一篇重渲染」分支，首次打开文档就不会恢复
   * 位置了（第一轮的异步读库已经被 cleanup 取消掉）。入参与上一轮完全相同时
   * 按首次挂载处理。
   */
  const lastRunRef = useRef<{ path: string; token: number } | null>(null);
  /**
   * R13b-P1：`followTail` 必须用 ref 读，**绝不能进恢复 effect 的依赖数组**。
   *
   * 依赖数组里放它，用户在任意有进度记录的文档上点一下「追底模式」就会
   * 重跑整个恢复 effect：`lastRunRef` 的 `{path, token}` 与当前完全一致 →
   * `sameRun === true` → 决策固定成 `{source:'backend'}` → 100ms 后真去
   * 读库、真把滚动条拽回旧进度、还真弹一句「已回到上次位置」。
   * 用户只是按了个开关，却被强行拽走——比原来的竞态更糟。
   *
   * 改成 ref：效果里读到的永远是最新值，但切换开关本身不再重跑恢复。
   * 追底逻辑要的也只是「重载发生那一刻开关是开是关」，不是「开关一动手就重排」。
   */
  const followTailRef = useRef(followTail);
  followTailRef.current = followTail;
  /**
   * R15-U2 / 第八轮 P1：`skipRestore` 是**一次性通行证**，而且必须按路径限定。
   *
   * 出过的两个错：
   *  1. 以前它从入参每帧重新赋值，而 `Reader` 那个 ref 整个生命周期都不写回
   *     false → 从编辑模式退回来一次之后，切文档 B/C/D 全都还在跳过，
   *     这个会话的进度恢复永久瘫痪。
   *  2. 光在 effect 里「读到就置 false」也不够：`React.StrictMode` 会把
   *     同一个恢复 effect 连跑两遍（mount → cleanup → mount），第二遍就被
   *     当成正常挂载去读库了 —— dev 里从编辑模式回来反而会被拽回旧进度。
   *
   * 所以记的是「要跳过的那篇是谁」：只要 `docPath` 还是它，就一直跳过
   * （StrictMode 第二遍自然继续跳）；一旦换成别的文档，通行证立即失效，
   * 那篇该恢复就恢复。这样两个坑同时堵住，而且不依赖 effect 跑几遍。
   */
  const skipPathRef = useRef<string | null>(skipRestore ? docPath : null);
  /**
   * R15-F2：`disabled` 也走 ref —— 它在这个 hook 的生命周期里是常量
   * （副栏的 Reader 从挂载到卸载一直是副栏），但走 ref 能让两个 effect
   * 保持「依赖数组不变」的一致性，也避免以后有人把它接成可变参数时
   * 又踩一遍 R13b-P1 那个「改开关就重跑恢复」的坑。
   */
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;

  // —— 保存 ——
  useEffect(() => {
    // R15-F2：副栏不记忆阅读进度。连监听都不挂 —— 见入参注释。
    if (disabledRef.current) return;
    const el = scrollRef.current;
    if (!el) return;

    /** P2-2：记下"用户此刻看在哪"，返回同一个比例供落盘复用 */
    const remember = (): number => {
      const ratio = readAnchorRatio(el);
      lastRatioRef.current = { path: docPath, ratio };
      return ratio;
    };

    // readAnchorRatio 要遍历正文里的行号属性，扛不住每个 scroll 事件都跑一遍；
    // 一帧最多算一次，既跟得上滚动又不会拖慢渲染。
    let raf: number | null = null;
    const rememberOnFrame = () => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        remember();
      });
    };

    const save = () => {
      // 「记住位置」和「落盘」是两件事：即使这次不该写后端（还在顶部，或者
      // 位置就是我们自己刚恢复进去的），也要把它记下来供重载时原地还原。
      const ratio = remember();
      if (el.scrollTop < 1) return;
      // 位置正好等于我们自己写进去的值 → 是恢复动作本身，不存
      if (selfTopRef.current >= 0 && Math.abs(el.scrollTop - selfTopRef.current) <= 2) return;
      // 必须走 store 的 saveRatio，不能直接调 backend：
      // store 会把返回的记录写回内存 map，恢复时读到的才是最新值。
      // 绕过 store 会让 map 永远停在旧比例，切回来定位到上一次的位置。
      void useProgressStore.getState().saveRatio(docPath, ratio);
    };

    const onScroll = () => {
      // P2-2：先把位置记进内存（重载时要用），再按既有节奏防抖落盘
      rememberOnFrame();
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        save();
      }, SAVE_DEBOUNCE);
    };

    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf !== null) cancelAnimationFrame(raf);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [docPath, scrollRef]);

  // —— 恢复 ——
  useEffect(() => {
    // R15-F2：副栏既不恢复也不记录，直接退出
    if (disabledRef.current) return;
    const el = scrollRef.current;
    if (!el) return;

    // P2-2：先判断这次重渲染的性质，再决定位置从哪来
    const sameRun =
      lastRunRef.current?.path === docPath && lastRunRef.current.token === renderToken;
    let decision: RestoreDecision = sameRun
      ? { source: 'backend' }
      : decideRestore(lastDocPathRef.current, docPath, lastRatioRef.current);
    /*
     * R13-P2-3：追底模式下，同一篇文档重载不还原（换文档照旧恢复）。
     *
     * `sameRun` 是 StrictMode 的立即重挂，入参完全没变 —— 那一轮本来就该
     * 按首次挂载读库，不能因为开了追底就不恢复。所以这里只掐 `memory` 分支。
     *
     * R13b-P1：读 `followTailRef.current` 而不是闭包里的 `followTail`，
     * 这样切换开关不会重跑本 effect（见上方 ref 声明处的注释）。
     */
    if (followTailRef.current && !sameRun && decision.source === 'memory') {
      decision = { source: 'none' };
    }
    /*
     * 第八轮 P1：从编辑模式退回阅读模式时整轮跳过恢复（一次性通行证）。
     *
     * 判据放在 `sameRun` 之外、无条件生效：这条路径下 `readJumpLine` 已经把
     * 目标位置定了，任何来源的恢复（backend 的旧进度 / memory 的旧比例）
     * 都是在跟它抢 `scrollTop`。`lastRunRef` 仍然要更新，否则下一轮会被
     * 判成 `sameRun=false` 又走一次 decideRestore。
     *
     * 通行证按路径绑定（见 ref 声明处的注释）：只要还是「要跳过的那一篇」
     * 就一直跳过，换成 B/C/D 立刻失效 —— 那才是第八轮修的那个真缺陷。
     */
    if (skipPathRef.current !== null && skipPathRef.current === docPath) {
      decision = { source: 'none' };
    } else if (skipPathRef.current !== null) {
      // 已经换到别的文档了，通行证作废，那篇该恢复就恢复
      skipPathRef.current = null;
    }
    lastRunRef.current = { path: docPath, token: renderToken };
    lastDocPathRef.current = docPath;

    let stopped = false;
    let appliedTop = -1;
    let didApply = false;
    let ro: ResizeObserver | null = null;
    let stopTimer: ReturnType<typeof setTimeout> | null = null;
    let startTimer: ReturnType<typeof setTimeout> | null = null;

    const stop = () => {
      stopped = true;
      ro?.disconnect();
      ro = null;
      if (stopTimer) clearTimeout(stopTimer);
      stopTimer = null;
    };

    /** 用户主动滚动/点按 → 立刻放手，绝不把用户拉回原位 */
    const onUser = () => stop();

    const apply = (target: number) => {
      if (stopped) return;
      const want = anchorRatioToScrollTop(el, target);
      // 已经定位过且位置不等于我们写的值 → 有人在滚，放手
      if (didApply && appliedTop >= 0 && Math.abs(el.scrollTop - appliedTop) > 2) {
        stop();
        return;
      }
      if (Math.abs(el.scrollTop - want) > 2) el.scrollTop = want;
      appliedTop = el.scrollTop;
      selfTopRef.current = el.scrollTop;
      // P2-2：恢复进去的位置也是"用户看到的位置"，下一次重载要沿用它
      lastRatioRef.current = { path: docPath, ratio: target };
      didApply = true;
    };

    el.addEventListener('wheel', onUser, { passive: true });
    el.addEventListener('touchstart', onUser, { passive: true });
    el.addEventListener('keydown', onUser);

    /** 定位一次并开始跟随高度变化（异步图片/Mermaid 会继续改 scrollHeight） */
    const startFollowing = (target: number) => {
      if (stopped) return;
      apply(target);
      if (typeof ResizeObserver !== 'undefined') {
        let n = 0;
        ro = new ResizeObserver(() => {
          if (n++ > 60) {
            stop();
            return;
          }
          apply(target);
        });
        ro.observe(el);
        const inner = el.firstElementChild;
        if (inner) ro.observe(inner);
      }
      stopTimer = setTimeout(stop, RESTORE_WINDOW);
    };

    if (decision.source === 'backend') {
      // 只认后端权威值：前端 store 的 map 是异步更新的，
      // 刚保存完就立刻切回来时它还是旧的比例，用它定位会停在上一次的位置。
      void backend
        .progressGet(docPath)
        .then((rec) => {
          if (stopped) return;
          const exact = rec?.ratio ?? 0;
          if (exact <= RESTORE_MIN_RATIO) return;
          startTimer = setTimeout(() => {
            if (stopped) return;
            startFollowing(exact);
            // 真的跳过去了才提示（用户在这 100ms 里滚了鼠标 → stopped 为真，
            // 硬报「已回到」而实际位置是用户自己给的，那是撒谎）。
            // P2-2：只有「换文档」才走到这里；重载不提示（用户没离开过）。
            if (!stopped && exact >= RESTORE_TOAST_MIN) {
              // toast.info 的第二个参数是动作按钮，不是 TTL —— 要自定义时长
              // 必须走 push(message, kind, action, ttl, onExpire)。
              toast.push(
                `已回到上次位置（${Math.round(exact * 100)}%）`,
                'info',
                undefined,
                2200,
              );
            }
          }, 100);
        })
        .catch(() => {
          /* 读不到就不恢复，停在顶部 */
        });
    } else if (decision.source === 'memory') {
      // P2-2：外部修改重载 / 手动刷新 —— 用户没离开过这篇文档，原地还原。
      //
      // 三件事都不能做：读 `progressGet`（库里是旧值）、写库（见 save 里的
      // selfTopRef 判断，恢复写入的位置不会被再存一遍）、弹提示（噪音）。
      // 延迟 0：正文刚重建完，先让浏览器走一次布局再换算像素。
      startTimer = setTimeout(() => {
        if (stopped) return;
        startFollowing(decision.ratio);
      }, 0);
    }
    // decision.source === 'none'：没有任何可用位置，保持现状

    return () => {
      if (startTimer) clearTimeout(startTimer);
      stop();
      el.removeEventListener('wheel', onUser);
      el.removeEventListener('touchstart', onUser);
      el.removeEventListener('keydown', onUser);
    };
  }, [docPath, renderToken, scrollRef]);
}
