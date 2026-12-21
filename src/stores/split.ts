/**
 * R15-F2：右侧对照栏（双栏并排阅读）的会话级 store。
 *
 * 为什么单独开一个 store 而不是复用 `useDocStore` / `useTabsStore`：
 * 副栏是「临时看一眼另一篇」的工具，它一旦写进主 store，就会连带改掉
 * 标签栏、阅读进度、批注列表、编辑态、历史栈 —— 用户只是想并排对一下两篇
 * 笔记，回来发现主栏的标签换了、进度被覆盖了，那是不可接受的。
 *
 * 所以这里**只存三样东西**：那篇文档的 `DocRead`、它的 relPath、以及分栏宽度。
 * 不落库、不进 session、不碰任何全局状态。窗口一关就没了，这是故意的。
 */

import { create } from 'zustand';

import { backend, toBackendError, type DocRead } from '@/backend';
import { resolveRelPathOf, resolveOwnerRoot } from '@/stores/doc';

/**
 * 分栏宽度的合法区间。
 *
 * 0.3 是「再窄就看不清一行中文」的界，0.7 是「主栏不能被挤成一条缝」的界。
 * 拖到边界外由 `setRatio` 夹回来，而不是拒绝更新 —— 拒绝会让拖拽看起来卡住。
 */
export const SPLIT_RATIO_MIN = 0.3;
export const SPLIT_RATIO_MAX = 0.7;
export const SPLIT_RATIO_DEFAULT = 0.5;

/**
 * 打开令牌：连点两篇时只认最后一次。
 *
 * 放在模块级而不是 state 里，因为它不该触发重渲染 —— 它纯粹是个竞态阀门。
 */
let openToken = 0;

/**
 * R16-2：把源栏的滚动比例映射成目标栏的 `scrollTop`。
 *
 * 两栏的文档长度几乎不会一样（这才是开分栏的用途：对照两篇不同笔记），
 * 所以同步滚动只能按**比例**做，不能按像素。
 *
 * 抽成纯函数是为了能单测：真实滚动事件在 jsdom 里没有布局，
 * `scrollHeight` 全是 0，验证不了任何东西。
 */
export function mapScrollRatio(
  srcTop: number,
  srcScrollH: number,
  srcClientH: number,
  dstScrollH: number,
  dstClientH: number,
): number {
  const srcMax = srcScrollH - srcClientH;
  const dstMax = dstScrollH - dstClientH;
  // 任一栏没得滚（内容比视口短）就别动 —— 除零之外，硬算出来的是 0 或 NaN，
  // 会把对方的滚动位置无意义地拽到顶上。
  if (!(srcMax > 0) || !(dstMax > 0)) return 0;
  const ratio = Math.min(1, Math.max(0, srcTop / srcMax));
  return Math.round(ratio * dstMax);
}

export interface SplitState {
  /** 副栏正在看的文档（只读快照，与主栏的 `doc` 是两个独立对象） */
  doc: DocRead | null;
  /** 副栏文档在工作区内的相对路径（单文件模式下为 null） */
  relPath: string | null;
  loading: boolean;
  /** 上一次打开失败的原因，显示在副栏顶部条上 */
  error: string | null;
  /** 左栏占的宽度比例（0.3–0.7） */
  ratio: number;
  /**
   * R16-2：两栏滚动同步开关（会话级，初值 false）。
   *
   * 默认关是刻意的：用户开分栏的常见用途是「一边正文一边查另一篇」，
   * 那种时候滚动跟着联动反而碍事。要对照同构文档（同篇不同版本、
   * 中英对照）时才开。
   */
  syncScroll: boolean;

  /**
   * 在副栏打开一篇文档。
   *
   * 返回是否打开成功 —— 调用方（标签右键菜单 / Alt+点击正文链接）需要知道
   * 成败以便决定要不要提示。**不改动 `useDocStore` / `useTabsStore`**。
   */
  openSplit: (path: string, relPath?: string | null) => Promise<boolean>;
  closeSplit: () => void;
  setRatio: (r: number) => void;
  /**
   * 互换两栏的内容。
   *
   * 语义是「把副栏那篇提到主栏、主栏那篇挪到副栏」：主栏走的是正常的
   * `useDocStore.open()`（所以标签、进度、批注都会跟着切），副栏则直接换成
   * 原来主栏那篇。这样用户看到的视觉效果是左右对调，而主栏始终是「当前文档」。
   *
   * 返回是否成功；主栏那边可能因为未保存修改被用户取消（`cancelled`），
   * 那种情况副栏不应该先换掉，否则两边会同时指向同一篇。
   */
  swapWithMain: () => Promise<boolean>;
  /**
   * 文件被改名后同步副栏路径（F1 重命名用）。
   *
   * 不同步的后果很具体：副栏还指着一个已经不存在的路径，用户下一次点「互换」
   * 或右键「在资源管理器中显示」就报 NotFound。
   */
  renameSplitPath: (oldPath: string, newPath: string, newRel: string) => void;
  /** 文件被移入回收站后关掉副栏（F1 删除用） */
  closeIfPath: (path: string) => void;
  /** R16-2：切换滚动同步 */
  toggleSyncScroll: () => void;
}

export const useSplitStore = create<SplitState>((set, get) => ({
  doc: null,
  relPath: null,
  loading: false,
  error: null,
  ratio: SPLIT_RATIO_DEFAULT,
  syncScroll: false,

  async openSplit(path, relPath) {
    const token = ++openToken;
    set({ loading: true, error: null });
    try {
      // 工作区外的文件要先单独授权，否则 asset:// 里的图片全是裂的。
      // 判据用 `resolveOwnerRoot` 而不是字符串前缀 —— 后者会把
      // `D:\notes-extra\a.md` 误判成在 `D:\notes` 里（R12-P1-2 踩过）。
      if (resolveOwnerRoot(path) === null) {
        await backend.fileAllowStandalone(path);
      }
      const doc = await backend.docRead(path);
      if (token !== openToken) return false;
      set({
        doc,
        relPath: relPath ?? resolveRelPathOf(doc.path),
        loading: false,
        error: null,
      });
      return true;
    } catch (e) {
      if (token !== openToken) return false;
      const message = toBackendError(e).message;
      set({ loading: false, error: message });
      return false;
    }
  },

  closeSplit() {
    // 顶掉还在飞的 openSplit：否则它落地后会把刚关掉的栏又填满
    openToken += 1;
    set({ doc: null, relPath: null, loading: false, error: null });
  },

  setRatio(r) {
    if (!Number.isFinite(r)) return;
    set({ ratio: Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, r)) });
  },

  async swapWithMain() {
    const cur = get().doc;
    if (!cur) return false;
    // 动态 import 打断 doc ↔ split 的模块环：doc.ts 不该知道 split 的存在，
    // 否则「副栏」这个概念会渗进所有打开文档的路径里。
    const { useDocStore } = await import('@/stores/doc');
    const main = useDocStore.getState().doc;
    const res = await useDocStore.getState().open(cur.path);
    if (res.status !== 'opened') return false;
    // 主栏换过去之后再回填副栏。主栏原来是空的（单文件模式直接开副栏）就清空。
    if (main && main.path !== cur.path) {
      set({
        doc: main,
        relPath: resolveRelPathOf(main.path),
        loading: false,
        error: null,
      });
    } else {
      set({ doc: null, relPath: null, loading: false, error: null });
    }
    return true;
  },

  renameSplitPath(oldPath, newPath, newRel) {
    const cur = get().doc;
    if (!cur || cur.path !== oldPath) return;
    set({ doc: { ...cur, path: newPath }, relPath: newRel });
  },

  closeIfPath(path) {
    const cur = get().doc;
    if (!cur || cur.path !== path) return;
    openToken += 1;
    set({ doc: null, relPath: null, loading: false, error: null });
  },

  toggleSyncScroll() {
    set((s) => ({ syncScroll: !s.syncScroll }));
  },
}));

/**
 * 测试钩子：把令牌清零，让每个用例从干净状态起跑
 */
export function __resetSplitForTest(): void {
  openToken = 0;
  useSplitStore.setState({
    doc: null,
    relPath: null,
    loading: false,
    error: null,
    ratio: SPLIT_RATIO_DEFAULT,
    syncScroll: false,
  });
}
