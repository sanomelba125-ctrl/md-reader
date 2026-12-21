/**
 * 分块插入调度器 —— `chunk.ts` 的 DOM 侧搭档。
 *
 * 目标只有一个：**别让一次布局把主线程按住**。
 *
 * 实测（400KB 夹具，见 `chunk.ts` 顶部表）：
 *   一次性插入 → 首帧 458ms
 *   分块插入   → 首帧 2ms，全部插完 ~400ms（但分散在多帧里，界面早就能滚能读）
 *
 * 两个不显然的设计点：
 *
 * 1. **装饰在 DocumentFragment 上做，不是插入后再做。**
 *    enhancer（标题锚点、代码块外壳、待办方框、图片、链接分流）都会改 DOM。
 *    先插进文档再改，等于让浏览器先布局一遍「原始 HTML」再布局一遍改完的，
 *    用户会看到一闪。在 fragment 上先改好，插入就只触发一次布局。
 *
 * 2. **首屏按「顶层块」逐块插，不是按固定字节包。**
 *    固定 64KB 一包在 400KB 文档上是 1/9 篇 ≈ 4 万像素高，首屏照样要
 *    布局一次全篇。首屏必须小步走、真插真量，够了就停；后面的补插才按
 *    字节打包（那时首屏已经能看能滚，多花几十毫秒无所谓）。
 */

import { CHUNK_TARGET_BYTES, groupIntoChunks } from '@/render/chunk';

/** 首屏至少要插到几屏高 */
const FIRST_SCREENS = 3;

/** 首屏最多插几个顶层块（防止全是超小块的文档为了凑够 3 屏插几百次） */
const FIRST_PARTS_MAX = 300;

/** 后续每一帧插多少字节的块 */
const BYTES_PER_FRAME = CHUNK_TARGET_BYTES * 2;

/** 屏幕高度兜底（拿不到 window 时用） */
const FALLBACK_VIEWPORT = 800;

export interface ProgressiveOptions {
  /** 首屏要插到几屏高，默认 3 */
  firstScreens?: number;
  /** 首屏最多插几个顶层块 */
  firstPartsMax?: number;
  /** 后续每帧插多少字节 */
  bytesPerFrame?: number;
  /**
   * 每批插入**之前**调用的同步装饰钩子。
   * 参数是还没进文档的 fragment，在这里改 DOM 不会触发额外布局。
   */
  decorate: (frag: DocumentFragment) => void;
  /** 每批插入之后调用（可以在这里量尺寸、跑异步任务） */
  onBatch?: () => void;
}

export interface ProgressiveResult {
  /** 所有分块都进 DOM 的 promise（永不会 reject） */
  done: Promise<void>;
  /** 中止后续插入（组件卸载时用） */
  cancel: () => void;
  /** 真正走了分块路径吗（false = 一次性插完） */
  chunked: boolean;
  /** 走了分块路径时，首屏一共插了几个顶层块（供测试断言） */
  firstParts: number;
  /**
   * 把**剩下所有**分块同步插完，并 resolve `done`。
   *
   * 第四轮审计 P2-2：`>300KB` 的正文是逐帧补插的，用户点大纲里靠后的标题时
   * 那一段 DOM 还不存在，`document.getElementById()` 拿到 null，跳转就成了
   * 「点了没反应」。调用方先 `finishNow()` 把剩下的插完，再去找锚点 —— 代价是
   * 一次大布局（几百毫秒，这正是分块要避免的），但用户已经明确表达「我要去
   * 那里」，这一次卡顿换来的是一次真正生效的跳转，比无声无息什么都不发生好。
   *
   * 同步执行（而不是再排一帧）是刻意的：调用方紧接着就要 `getElementById`，
   * 中间隔一帧就又变成竞态。已经插完或已取消时是幂等空操作。
   */
  finishNow: () => void;
}

/** 把一段 HTML 变成 fragment（`<template>` 的 content 能容纳任意块级元素） */
export function fragmentOf(html: string): DocumentFragment {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const frag = document.createDocumentFragment();
  frag.append(tpl.content);
  return frag;
}

/**
 * 下一帧执行；标签页在后台时 `requestAnimationFrame` 不触发，
 * 所以加一个定时器兜底，否则 `done` 永远不会 resolve。
 */
function nextFrame(cb: () => void): () => void {
  let fired = false;
  const run = (): void => {
    if (fired) return;
    fired = true;
    cb();
  };
  const raf = requestAnimationFrame(run);
  const timer = setTimeout(run, 120);
  return () => {
    cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
}

/**
 * 把顶层块渐进插入容器。
 *
 * `parts.length <= 1` 时退化成一次性插入（和改动前完全一样）。
 */
export function insertProgressively(
  container: HTMLElement,
  parts: string[],
  opts: ProgressiveOptions,
): ProgressiveResult {
  const firstScreens = opts.firstScreens ?? FIRST_SCREENS;
  const firstPartsMax = opts.firstPartsMax ?? FIRST_PARTS_MAX;
  const bytesPerFrame = opts.bytesPerFrame ?? BYTES_PER_FRAME;

  // ---- 退化：只有一块（含切分失败）→ 老老实实一次插完 ----
  if (parts.length <= 1) {
    const frag = document.createDocumentFragment();
    for (const html of parts) frag.append(fragmentOf(html));
    opts.decorate(frag);
    container.appendChild(frag);
    opts.onBatch?.();
    return {
      done: Promise.resolve(),
      cancel: () => undefined,
      chunked: false,
      firstParts: parts.length,
      finishNow: () => undefined,
    };
  }

  let index = 0;
  let cancelled = false;
  let cleanupFrame: () => void = () => undefined;

  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((res) => {
    resolveDone = res;
  });

  /** 插入 parts[index..to) */
  const insertRange = (to: number): void => {
    const frag = document.createDocumentFragment();
    for (let i = index; i < to; i += 1) {
      const html = parts[i];
      if (html !== undefined) frag.append(fragmentOf(html));
    }
    index = to;
    opts.decorate(frag);
    container.appendChild(frag);
    opts.onBatch?.();
  };

  // ---- 首屏：逐块插，插一块量一次，够高就停 ----
  const viewport =
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : FALLBACK_VIEWPORT;
  const target = viewport * firstScreens;

  let firstParts = 0;
  while (index < parts.length && firstParts < firstPartsMax) {
    insertRange(index + 1);
    firstParts += 1;
    // 刚插进去的内容还很少，这一次 layout 很便宜（实测首屏 ~2ms）
    if (container.scrollHeight >= target) break;
  }

  const finish = (): ProgressiveResult => ({
    done,
    cancel: () => undefined,
    chunked: true,
    firstParts,
    finishNow: () => undefined,
  });

  if (index >= parts.length) {
    resolveDone();
    return finish();
  }

  // ---- 剩下的按字节打包，逐帧补插 ----
  const rest = groupIntoChunks(parts.slice(index), bytesPerFrame);
  let restIndex = 0;

  const step = (): void => {
    if (cancelled) {
      resolveDone();
      return;
    }
    const html = rest[restIndex];
    restIndex += 1;
    if (html !== undefined) {
      const frag = fragmentOf(html);
      opts.decorate(frag);
      container.appendChild(frag);
      opts.onBatch?.();
    }
    if (restIndex >= rest.length) {
      resolveDone();
      return;
    }
    cleanupFrame = nextFrame(step);
  };
  cleanupFrame = nextFrame(step);

  return {
    done,
    cancel: () => {
      cancelled = true;
      cleanupFrame();
      resolveDone();
    },
    chunked: true,
    firstParts,
    /** 把剩下的包一次性插完（大纲跳转前用），见接口注释 */
    finishNow: () => {
      if (cancelled) {
        resolveDone();
        return;
      }
      // 已经插完（或已经 finishNow 过一次）→ 什么都不做。
      // 不加这一条的话第二次调用会塞一个空 fragment 进去，白跑一次
      // decorate + onBatch（onBatch 里可能有 resize 测量）。
      if (restIndex >= rest.length) {
        resolveDone();
        return;
      }
      cleanupFrame();
      // 一个 fragment 装下全部剩余块 → 只触发一次布局
      const frag = document.createDocumentFragment();
      for (let i = restIndex; i < rest.length; i += 1) {
        const html = rest[i];
        if (html !== undefined) frag.append(fragmentOf(html));
      }
      restIndex = rest.length;
      opts.decorate(frag);
      container.appendChild(frag);
      opts.onBatch?.();
      resolveDone();
    },
  };
}
