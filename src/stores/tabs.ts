/**
 * 多标签页 store（N01）。
 *
 * 规格：
 *   - 中键关闭、拖动排序、Ctrl+W 关闭、Ctrl+Tab 切换
 *   - 重启后恢复（存 session）
 *
 * **不在这里记滚动位置**：滚动恢复统一走 `useScrollMemory` 的进度比例
 * （`progress.ratio`）。曾经有过 `Tab.scroll` + `setScroll()`，但没有任何
 * 调用方去写它，永远停在 0，`setActive` 里差点据此把 scrollTop 归零 ——
 * 审计 P2-2 点名要清掉，这里直接删字段而不是留个永不更新的摆设。
 */

import { create } from 'zustand';

import { backend } from '@/backend';
import { useDocStore, defaultUnlocked, resolveOwnerRoot } from '@/stores/doc';

export interface Tab {
  /** 稳定 id（用路径） */
  path: string;
  /** 显示名 */
  name: string;
  /** 相对路径 */
  rel: string;
  /** 是否有未保存修改 */
  dirty: boolean;
  /**
   * R11-S4：固定标签。
   *
   * 固定的标签永远排在最左边、不显示关闭按钮、且「关闭其他 / 关闭全部 /
   * 关闭右侧」都会跳过它们。这是浏览器标签的心智模型：固定 = 「我常来，
   * 别让我手滑关掉」。
   */
  pinned?: boolean;
}

/** R11-S4：关闭标签的撤销栈条目（纯内存，不写 session） */
export interface ClosedTab {
  path: string;
  rel: string;
  name: string;
}

/**
 * R11-S4：撤销栈上限。
 *
 * 20 足够覆盖「我刚才手滑关掉的那几个」，再多用户也想不起来要恢复什么；
 * 而且这是纯内存数据，不占磁盘。
 */
const CLOSED_MAX = 20;

/**
 * 标签关了之后，如果没有任何标签再引用这个文件，就收回它的独立文件授权。
 *
 * 第三轮审计 P0-1：`file_allow_standalone` 是**只增不减**的白名单 —— 打开过
 * 桌面上的某篇 md，那篇 md 所在的整个目录就会一直对 `asset://` 开放到进程
 * 结束。用户关了标签、以为已经「离开」了那篇文档，实际上它旁边的图片、
 * 音视频仍然可读。这里补上吊销。
 *
 * 判据用「标签列表里还有没有这条路径」而不是引用计数：标签路径本身唯一
 * （`openTab` 命中已有标签只挪下标），所以「列表里没有」就等于「没人引用」。
 * 当前正文（`doc.path`）也要算一份引用 —— 关掉最后一个标签时阅读区仍然
 * 保留着正文内容，那篇文档的图片还得能显示。
 */
function releaseStandaloneIfUnused(path: string): void {
  // 用 `getState()` 而不是模块级常量：这个函数定义在 `useTabsStore` 之前，
  // 直接引用会撞 TDZ（`const` 在初始化前不可读）。
  const stillOpen = useTabsStore.getState().tabs.some((t) => t.path === path);
  const stillShown = useDocStore.getState().doc?.path === path;
  if (stillOpen || stillShown) return;
  void backend.fileRevokeStandalone(path).catch(() => undefined);
}

/**
 * 把某个标签的文件读进阅读区。
 *
 * 返回 false 表示这个文件已经不在磁盘上了（标签是「死」的）。
 *
 * 为什么要单独抽出来：`closeTab` / `setActive` / `restore` 三条路径都要
 * 「读一个标签的正文」，而且都要处理「读不到就继续试下一个」。
 * 以前三处各写一遍，其中 `restore` 和 `closeTab` 都只试一次就放弃，
 * 于是 session 里但凡留着一个已删除的临时文件，用户就会看到空白的阅读区，
 * 明明旁边还有一打正常标签。
 */
async function readInto(t: Tab): Promise<boolean> {
  try {
    const d = await backend.docRead(t.path);
    // 第四轮审计 P1-2：`ownerRootId` 必须跟着一起更新。
    //
    // 这条路径绕过了 `doc.open()`（直接 setState），而 `ownerRootId` 是
    // P1-4 才引入的字段 —— 加的时候只改了 `doc.open()`。后果是：切标签、
    // 重启恢复会话之后 `ownerRootId` 还停在上一次 `open()` 算出来的根，
    // 反链面板于是拿着 RootA 的 id 去查 RootB 里的笔记，永远是空的。
    // 归属根的算法就写在 `doc.ts` 里（`resolveRelDetail`），直接复用。
    useDocStore.setState((st) => ({
      doc: d,
      relPath: t.rel,
      ownerRootId: resolveOwnerRoot(d.path),
      renderToken: st.renderToken + 1,
      editMode: false,
      dirty: false,
      // MAJOR-1：切标签也是一次「打开一篇新文档」，锁定状态同样要按
      // 「新文档默认锁定」偏好走。以前这里写死 false，于是用户关掉
      // 「默认锁定」后切个标签又变回锁定态。
      unlocked: defaultUnlocked(),
    }));
    // P1-4：这条路径**绕过了 `doc.open()`**（直接 setState），
    // 所以批注加载必须在这里补一次，否则切标签后批注面板是空的。
    void import('@/features/annotations/bind').then(({ bindDocAnnotations }) =>
      bindDocAnnotations(t.path).catch(() => undefined),
    );
    return true;
  } catch {
    return false;
  }
}

/** 从 `start` 开始，先往后、再往前，排出「依次尝试」的标签顺序 */
function tryOrder(list: Tab[], start: number): Tab[] {
  const order: Tab[] = [];
  for (let k = Math.max(0, start); k < list.length; k++) order.push(list[k]!);
  for (let k = Math.min(start, list.length) - 1; k >= 0; k--) order.push(list[k]!);
  return order;
}

export interface TabsState {
  tabs: Tab[];
  activeIndex: number;
  /** R11-S4：最近关掉的标签（新→旧），供 Ctrl+Shift+T 恢复 */
  closedStack: ClosedTab[];

  /** 打开（已存在则切过去） */
  openTab: (path: string, rel: string, name: string) => void;
  closeTab: (path: string) => Promise<void>;
  closeOthers: (keepPath: string) => void;
  closeAll: () => void;
  /** R11-S4：关闭右侧所有非固定标签 */
  closeToRight: (path: string) => void;
  /** R11-S4：恢复最近关掉的一个标签 */
  reopenClosedTab: () => Promise<boolean>;
  /** R11-S4：固定 / 取消固定 */
  togglePin: (path: string) => void;
  /**
   * R15-F1：文件在磁盘上被重命名后，同步标签的路径与显示名。
   *
   * **原地更新，不重开、不换位**：
   *  - 固定态要保留（用户特意钉住的标签不能因为改名掉到未固定区）；
   *  - 标签顺序要保留（改名不该让它在标签栏里跳来跳去）；
   *  - 脏标记要保留（如果这个文件正在编辑、有未保存修改，改名不该把它抹成「已保存」）。
   *
   * @returns 改到了返回 true；标签栏里没有这个路径返回 false
   */
  renameTab: (oldPath: string, newPath: string, newRel: string, newName: string) => boolean;
  setActive: (index: number) => void;
  /** 拖动排序 */
  moveTab: (from: number, to: number) => void;
  setDirty: (path: string, dirty: boolean) => void;
  /** 下一篇/上一篇（在标签内循环） */
  cycle: (delta: number) => void;
  /** 从 session 恢复 */
  restore: () => Promise<void>;
  /** 保存到 session */
  persist: () => Promise<void>;
  active: () => Tab | null;
}

/**
 * R11-S4：把「固定」与「未固定」两个区各自排好，返回新数组。
 *
 * 每次结构变化（固定/取消固定）都跑一次，保证不变量「固定的永远在前」
 * 在任何入口都不会被破坏 —— 散在各个方法里各写一遍迟早会漏。
 */
function normalizePinned(list: Tab[]): Tab[] {
  const pinned = list.filter((t) => t.pinned);
  const rest = list.filter((t) => !t.pinned);
  return [...pinned, ...rest];
}

/** 记一条到撤销栈（去重 + 截断） */
function pushClosed(stack: ClosedTab[], item: ClosedTab): ClosedTab[] {
  const dedup = stack.filter((x) => x.path !== item.path);
  return [item, ...dedup].slice(0, CLOSED_MAX);
}

export const useTabsStore = create<TabsState>((set, get) => ({
  tabs: [],
  activeIndex: -1,
  closedStack: [],

  openTab(path, rel, name) {
    const tabs = get().tabs;
    const i = tabs.findIndex((t) => t.path === path);
    if (i >= 0) {
      set({ activeIndex: i });
      return;
    }
    // R11-S4：新标签排在所有未固定标签之后，也就是列表末尾。
    //
    // 一开始这里写成「插在最后一个固定标签之后」，用 `lastPinned + 1` 当下标 ——
    // 没有固定标签时 `lastPinned` 是 -1，于是 `at` 变成 0，**新开的标签跑到最
    // 前面去了**（开第一篇 README、再开 a.md，标签栏显示成 `a.md README.md`）。
    // 既然 `normalizePinned` 已经保证固定区永远在最左，末尾天然就是「固定区
    // 之后」，直接用 `tabs.length` 既对又不用关心有没有固定标签。
    const next = [...tabs, { path, rel, name, dirty: false }];
    set({ tabs: next, activeIndex: next.length - 1 });
  },

  async closeTab(path) {
    const { tabs, activeIndex } = get();
    const i = tabs.findIndex((t) => t.path === path);
    if (i < 0) return;
    const closed = tabs[i];
    // P0-5：关掉的正是当前文档时，编辑器里的未保存内容会跟着丢
    const cur0 = useDocStore.getState().doc;
    if (cur0?.path === path) {
      const { confirmLeave } = await import('@/features/editor/dirtyGuard');
      if (!(await confirmLeave({ reason: '关闭这个标签' }))) return;
    }
    // 关掉最后一个标签时保留阅读区内容，只把标签去掉
    // （否则用户按 Ctrl+W 会把正在看的文章弄丢，体验很差）
    //
    // R11-S4：顺手记进撤销栈。拖动排序后下标会变，所以存的是「内容的快照」
    // 而不是位置 —— 恢复时重新排到固定区之后。
    if (closed) {
      set({
        closedStack: pushClosed(get().closedStack, {
          path: closed.path,
          rel: closed.rel,
          name: closed.name,
        }),
      });
    }
    const next = tabs.filter((t) => t.path !== path);
    let ni = activeIndex;
    if (i < activeIndex) ni = activeIndex - 1;
    else if (i === activeIndex) ni = Math.min(i, next.length - 1);
    set({ tabs: next, activeIndex: ni });

    // 第三轮审计 P0-1：标签关了就把这条独立文件的授权收回来。
    //
    // 第四轮审计 P1-2 修了一处**顺序缺陷**：这里以前在这次函数刚删完标签就
    // 调 `releaseStandaloneIfUnused(path)`，可那时 `doc.path` 还是这篇文档
    // （切走是下面 `readInto` 的事，得先 await 读盘）。而
    // `releaseStandaloneIfUnused` 的判据里「当前正文仍在显示它」算一份引用
    // → 直接 return，**授权一次都没被收回过**。于是每关一个独立标签，
    // 它所在的整个目录就永久留在 asset 白名单里，直到进程结束。
    //
    // 现在改成「等正文真的换了人再收」：try/finally 保证三条出口
    // （切到别的标签 / 全读不出来清空 / 本来就显示的别的文档）都会走到这里，
    // 而「关掉最后一个标签但保留阅读区」那种情况，`doc.path` 仍是本篇，
    // 判据自然会跳过 —— 那正是我们要的，图片还得能显示。
    try {
      // 关掉的正是当前文档 → 切到还能读出来的那个标签
      const cur = useDocStore.getState().doc;
      if (cur?.path !== path) return;

      // 关掉的是最后一个标签：**保留阅读区内容**，只回到「无标签」状态。
      // 用户按 Ctrl+W 是想关掉标签栏那一格，不是想把正在读的文章扔了。
      if (next.length === 0) return;

      // 依次往后、再往前找第一个读得出来的标签。
      //
      // 以前只试 `next[ni]` 这一个，它读失败就直接 `close()` 把阅读区清空。
      // session 里可能留着已经删掉的临时文件（各种自建夹具），一旦关标签
      // 恰好轮到它，明明还有十几个正常标签，用户却看到一片空白，像笔记全没了。
      // 现在读不出来的顺手摘掉，继续找下一个。
      const dead: string[] = [];
      for (const t of tryOrder(next, ni)) {
        if (await readInto(t)) {
          if (dead.length > 0) {
            const alive = get().tabs.filter((x) => !dead.includes(x.path));
            set({ tabs: alive, activeIndex: alive.findIndex((x) => x.path === t.path) });
          }
          return;
        }
        dead.push(t.path);
        console.warn('[tabs] 这个标签的文件已经不在了，跳过', t.path);
      }

      // 一个都读不出来：摘掉所有死标签，阅读区才清空
      const alive = get().tabs.filter((x) => !dead.includes(x.path));
      set({ tabs: alive, activeIndex: alive.length - 1 });
      useDocStore.getState().close();
    } finally {
      releaseStandaloneIfUnused(path);
    }
  },

  closeOthers(keepPath) {
    // P0-5：被关掉的标签里如果有当前文档，同样会丢未保存内容
    //
    // R6-6（第六轮）：这里以前只把 `tabs` 设成 `[keep]`，**从没切换阅读区正文**。
    // 场景：当前激活的是一篇独立的单文件 A（不在任何工作区里），用户右键
    // 另一个标签 B 选「关闭其他标签」→ A 的标签没了，但 `doc` 还停在 A 上，
    // 随后 `releaseStandaloneIfUnused(A)` 看到 `doc.path === A` 就放弃吊销，
    // A 所在目录的 `asset://` 授权永远留着。而且用户看到的是「标签都关了，
    // 正文却还是那篇已经关掉的」。
    //
    // 修法与 `closeTab` 对齐：**先切走，再吊销**。整段放进
    // `try { … } finally { … }`，三条出口（成功切换 / 读不出来兜底 close /
    // 本来就没开这一篇）都会走到吊销。
    void (async () => {
      const cur = useDocStore.getState().doc;
      const needSwitch = cur?.path !== keepPath;
      if (cur && needSwitch) {
        const { confirmLeave } = await import('@/features/editor/dirtyGuard');
        if (!(await confirmLeave({ reason: '关闭其他标签' }))) return;
      }
      // R11-S4：固定的标签**一条都不关**。用户把它钉住正是为了「不管我怎么
      // 点关闭其他，它都得在」。`keepPath` 本身也可能是固定标签，自然保留。
      const goneTabs = get().tabs.filter((t) => t.path !== keepPath && !t.pinned);
      const gone = goneTabs.map((t) => t.path);
      if (goneTabs.length > 0) {
        set({
          closedStack: goneTabs.reduce(
            (acc, t) => pushClosed(acc, { path: t.path, rel: t.rel, name: t.name }),
            get().closedStack,
          ),
        });
      }
      const keep = get().tabs.filter((t) => !gone.includes(t.path));
      set({ tabs: normalizePinned(keep), activeIndex: Math.max(0, keep.findIndex((t) => t.path === keepPath)) });
      try {
        const first = keep.find((t) => t.path === keepPath) ?? keep[0];
        if (needSwitch && first) {
          // 读不出来（文件已被删）就清空阅读区，别把已关掉的那篇继续显示着
          if (!(await readInto(first))) useDocStore.getState().close();
        }
      } finally {
        for (const p of gone) releaseStandaloneIfUnused(p);
      }
    })();
  },

  closeAll() {
    void (async () => {
      // R11-S4：全部关闭也跳过固定标签。否则「钉住」就只是视觉上的，
      // 一键关光仍然会把它关掉 —— 那不是固定的意思。
      const pinnedLeft = get().tabs.filter((t) => t.pinned);
      const goneTabs = get().tabs.filter((t) => !t.pinned);
      // P1-2：把「阅读区要不要跟着换」提前算出来，`confirmLeave` 也要在
      // 动手之前问 —— 下面 `set` 完再问就已经把标签删了。
      const cur = useDocStore.getState().doc;
      const curGone = cur !== null && goneTabs.some((t) => t.path === cur.path);
      const { confirmLeave } = await import('@/features/editor/dirtyGuard');
      if (!(await confirmLeave({ reason: '关闭全部标签' }))) return;
      const gone = goneTabs.map((t) => t.path);
      if (goneTabs.length > 0) {
        set({
          closedStack: goneTabs.reduce(
            (acc, t) => pushClosed(acc, { path: t.path, rel: t.rel, name: t.name }),
            get().closedStack,
          ),
        });
      }
      set({ tabs: pinnedLeft, activeIndex: pinnedLeft.length > 0 ? 0 : -1 });
      try {
        // P1-2：还有固定标签留着、而被关掉的正好是当前文档 —— 必须把正文
        // 切到那个固定标签上。以前这里只 `if (pinnedLeft.length === 0) close()`，
        // 于是标签栏指着固定项、正文还停在已关掉的那篇，而且
        // `releaseStandaloneIfUnused` 因为 `doc.path` 仍是它而拒绝吊销授权。
        if (curGone && pinnedLeft.length > 0) {
          const first = pinnedLeft[0]!;
          if (!(await readInto(first))) useDocStore.getState().close();
        } else if (pinnedLeft.length === 0) {
          // 一条都不剩：清空阅读区。
          useDocStore.getState().close();
        }
      } finally {
        for (const p of gone) releaseStandaloneIfUnused(p);
      }
    })();
  },

  closeToRight(path) {
    void (async () => {
      const { tabs, activeIndex } = get();
      const i = tabs.findIndex((t) => t.path === path);
      if (i < 0) return;
      // R11-S4：固定标签即使用户把它拖到了右边也不关（固定区永远在最左，
      // 所以实际上不会出现，但判据写全了才不会被后来的排序改动坑到）。
      const goneTabs = tabs.slice(i + 1).filter((t) => !t.pinned);
      if (goneTabs.length === 0) return;

      // P1-2：被关掉的右侧里如果有当前文档，用户那里可能还有没保存的编辑。
      // 以前这里完全没调 `confirmLeave`，脏内容直接被关掉。
      const cur = useDocStore.getState().doc;
      const curGone = cur !== null && goneTabs.some((t) => t.path === cur.path);
      if (curGone) {
        const { confirmLeave } = await import('@/features/editor/dirtyGuard');
        if (!(await confirmLeave({ reason: '关闭右侧标签' }))) return;
      }

      const gone = goneTabs.map((t) => t.path);
      const keep = tabs.filter((t) => !gone.includes(t.path));
      const nextIndex = Math.max(0, Math.min(activeIndex, keep.length - 1));
      set({
        closedStack: goneTabs.reduce(
          (acc, t) => pushClosed(acc, { path: t.path, rel: t.rel, name: t.name }),
          get().closedStack,
        ),
        tabs: keep,
        activeIndex: nextIndex,
      });
      try {
        // P1-2：与 `closeAll` / `closeOthers` 同一套 —— 当前文档被关掉就得
        // 先把正文切到留下的那个标签，再吊销授权。只改 `tabs`/`activeIndex`
        // 会让标签栏与正文脱节，且 `releaseStandaloneIfUnused` 会因为正文
        // 仍显示它而放弃吊销（Round 6 R6-6 同款漏洞）。
        if (curGone) {
          const target = keep[nextIndex];
          if (!target) useDocStore.getState().close();
          else if (!(await readInto(target))) useDocStore.getState().close();
        }
      } finally {
        for (const p of gone) releaseStandaloneIfUnused(p);
      }
    })();
  },

  async reopenClosedTab() {
    const stack = get().closedStack;
    if (stack.length === 0) return false;
    // 一条条试：磁盘上已被删掉的跳过，直到找到一个真的能打开的。
    // 这与 `restore()` 的策略一致 —— 用户按 Ctrl+Shift+T 是想「把我的东西
    // 找回来」，告诉他「最近关掉的那个已经不存在了」然后什么都不做，
    // 等于这个快捷键废了。
    let rest = stack;
    while (rest.length > 0) {
      const item = rest[0]!;
      rest = rest.slice(1);
      // 已经在标签栏里（用户关掉后又手动打开过）：直接从栈里去掉并切过去。
      const existing = get().tabs.findIndex((t) => t.path === item.path);
      if (existing >= 0) {
        set({ closedStack: rest, activeIndex: existing });
        return true;
      }
      /*
       * R11-S4 关键防坑：关闭标签时 `releaseStandaloneIfUnused` 已经把这个
       * 文件的独立授权吊销了，所以恢复一条**工作区外**的文件必须先重新授权，
       * 否则 `docRead` 会抛 OutsideWorkspace，用户看到「文件不存在」。
       *
       * P1-2：判据必须用 `resolveOwnerRoot`（内部按规范化后的路径做真前缀
       * 比较），不能用 `startsWith` —— `D:\notes-extra\a.md` 会被
       * `D:\notes` 前缀命中，于是跳过重新授权、恢复时报越权。正反斜杠混写
       * 也会让 `startsWith` 误判。
       */
      const inRoot = resolveOwnerRoot(item.path) !== null;
      try {
        if (!inRoot) await backend.fileAllowStandalone(item.path);
        const d = await backend.docRead(item.path);
        const tabs = get().tabs;
        // 与 `openTab` 同一规则：追加到末尾（固定区由 normalizePinned 保证最左）。
        const tab: Tab = { path: item.path, rel: item.rel, name: item.name, dirty: false };
        const next = [...tabs, tab];
        set({ tabs: next, activeIndex: next.length - 1, closedStack: rest });
        useDocStore.setState((st) => ({
          doc: d,
          relPath: item.rel,
          ownerRootId: resolveOwnerRoot(d.path),
          renderToken: st.renderToken + 1,
          editMode: false,
          dirty: false,
          unlocked: defaultUnlocked(),
        }));
        void import('@/features/annotations/bind').then(({ bindDocAnnotations }) =>
          bindDocAnnotations(item.path).catch(() => undefined),
        );
        return true;
      } catch {
        // 这篇真的没了，继续试下一条
        console.warn('[tabs] 恢复失败，已跳过', item.path);
      }
    }
    set({ closedStack: [] });
    return false;
  },

  togglePin(path) {
    const { tabs, activeIndex } = get();
    const i = tabs.findIndex((t) => t.path === path);
    if (i < 0) return;
    const activeTab = tabs[activeIndex];
    // 取消固定时把标签挪到「固定区之后的第一位」，而不是留在原位 ——
    // 否则取消固定的瞬间它会跳到所有固定标签右边，看起来像被随机挪走了。
    const flipped = tabs.map((t) => (t.path === path ? { ...t, pinned: !t.pinned } : t));
    const next = normalizePinned(flipped);
    // 取消固定后要插到未固定区开头：normalizePinned 只是分区，这里再修一次顺序。
    const target = next.findIndex((t) => t.path === path);
    let ordered = next;
    if (tabs[i]?.pinned && target >= 0) {
      const [moved] = next.splice(target, 1);
      const firstUnpinned = next.findIndex((t) => !t.pinned);
      const at = firstUnpinned < 0 ? next.length : firstUnpinned;
      if (moved) {
        ordered = [...next.slice(0, at), moved, ...next.slice(at)];
      }
    }
    const ni = activeTab ? ordered.findIndex((t) => t.path === activeTab.path) : -1;
    set({ tabs: ordered, activeIndex: ni });
  },

  renameTab(oldPath, newPath, newRel, newName) {
    const { tabs, activeIndex } = get();
    const i = tabs.findIndex((t) => t.path === oldPath);
    if (i < 0) return false;
    /*
     * 除了 path/rel/name，**一处都不动**：
     *  - `pinned` 保留 —— 用户钉住的是「这一篇笔记」，不是那个文件名；
     *  - `dirty` 保留 —— 改名期间可能有未保存修改，抹掉会出现「界面说已保存、
     *    编辑器里还有草稿」的双重事实；
     *  - 顺序保留 —— 原地 `map` 换掉第 i 项，不调 `normalizePinned`
     *    （那个函数会按 pinned 重新分区，虽然当前顺序通常已经合规，
     *    但没必要为改名动一次排序）。
     *
     * `closedStack` 里如果还有这条旧路径也顺手改掉，否则 `Ctrl+Shift+T`
     * 恢复出来的是个已经不存在的文件。
     */
    const next = tabs.map((t) =>
      t.path === oldPath ? { ...t, path: newPath, rel: newRel, name: newName } : t,
    );
    const closedStack = get().closedStack.map((c) =>
      c.path === oldPath ? { ...c, path: newPath, rel: newRel, name: newName } : c,
    );
    set({ tabs: next, activeIndex, closedStack });
    return true;
  },

  setActive(index) {
    const t = get().tabs[index];
    if (!t) return;
    // 要激活的标签就是「当前正在看的文档」：只挪激活下标，绝不重新读盘。
    //
    // 以前这里无条件 docRead + setState({editMode:false, dirty:false})，
    // 于是用户在编辑模式里手一抖点了自己这个标签，编辑器就被踢回阅读模式、
    // 未保存标记也被抹掉（数据还在编辑器里，但 UI 已经说「已保存」了）。
    if (useDocStore.getState().doc?.path === t.path) {
      set({ activeIndex: index });
      return;
    }
    void (async () => {
      // P0-5：切标签也是「离开当前文档」，脏状态下必须拦。
      // 注意 activeIndex 要等确认完再改：先改再问，用户点取消时
      // 标签栏已经跳到别处了，看起来像没拦住。
      const cur = useDocStore.getState().doc;
      if (cur && cur.path !== t.path) {
        const { confirmLeave } = await import('@/features/editor/dirtyGuard');
        if (!(await confirmLeave({ reason: '切换到另一个标签' }))) return;
      }
      set({ activeIndex: index });
      if (await readInto(t)) return;

      // 文件被删了：关掉这个标签，并继续找下一个读得出来的。
      // 只调 `closeTab` 是不够的 —— 用户点的是别的标签，不该被迫回到
      // 「当前文档」那条路径上（那条路径还会再弹一次 confirmLeave）。
      console.warn('[tabs] 打开失败', t.path);
      const rest = get().tabs.filter((x) => x.path !== t.path);
      set({ tabs: rest, activeIndex: -1 });
      // 从被摘掉的那个位置继续（摘除后原下标的元素正好顶上来），
      // 找不到再往后走、最后往回补。
      const start = Math.min(index, Math.max(0, rest.length - 1));
      for (const cand of tryOrder(rest, start)) {
        if (await readInto(cand)) {
          set({ activeIndex: rest.findIndex((x) => x.path === cand.path) });
          return;
        }
        set({ tabs: get().tabs.filter((x) => x.path !== cand.path) });
      }
      useDocStore.getState().close();
    })();
  },

  moveTab(from, to) {
    const tabs = [...get().tabs];
    if (from < 0 || from >= tabs.length || to < 0 || to >= tabs.length) return;
    const fromTab = tabs[from];
    const toTab = tabs[to];
    // R11-S4：拖拽限同一区。把固定标签拖进未固定区（或反过来）等于「用拖动
    // 偷偷改了固定状态」，而这件事有专门的菜单项 —— 让它走两条不同的路径，
    // 用户会分不清「我到底固定了没」。
    if (!!fromTab?.pinned !== !!toTab?.pinned) return;
    const [moved] = tabs.splice(from, 1);
    if (!moved) return;
    tabs.splice(to, 0, moved);
    // 保持当前激活标签不变（跟踪它的新位置）
    const active = get().tabs[get().activeIndex];
    const ni = active ? tabs.findIndex((t) => t.path === active.path) : -1;
    set({ tabs, activeIndex: ni });
  },

  setDirty(path, dirty) {
    const tabs = get().tabs.map((t) => (t.path === path ? { ...t, dirty } : t));
    set({ tabs });
  },

  cycle(delta) {
    const { tabs, activeIndex } = get();
    if (tabs.length < 2) return;
    const n = tabs.length;
    const ni = ((activeIndex + delta) % n + n) % n;
    get().setActive(ni);
  },

  async restore() {
    try {
      const sess = await backend.sessionGet();
      const raw = sess && Array.isArray((sess as { tabs?: unknown }).tabs)
        ? ((sess as { tabs: unknown[] }).tabs)
        : null;
      if (!raw) return;
      const list = raw
        .filter((x): x is { path: string; rel: string; name: string; pinned?: boolean } =>
          !!x && typeof x === 'object' && typeof (x as { path?: unknown }).path === 'string')
        .slice(0, 20);
      if (list.length === 0) return;
      // 恢复上次激活的那个标签（越界则回落到 0）
      const savedActive = Number((sess as { activeIndex?: unknown })?.activeIndex);
      const ai =
        Number.isInteger(savedActive) && savedActive >= 0 && savedActive < list.length
          ? savedActive
          : 0;
      /** 恢复出来的标签列表：固定区在前，其余保持存盘顺序 */
      const restored = normalizePinned(
        list.map((t) => ({
          path: t.path,
          rel: t.rel,
          name: t.name,
          dirty: false,
          pinned: t.pinned === true,
        })),
      );
      set({
        // R11-S4：`pinned` 也要恢复，且固定区必须排在最左 —— 上次拖到哪就
        // 是哪，但固定与未固定两区的相对顺序不能因为按了 Ctrl+W 就乱掉。
        tabs: restored,
        // 固定标签被排到前面后，记住的 `activeIndex` 可能指向了别的标签。
        // 用路径重新算一次，指向的仍是上次那篇。
        activeIndex: (() => {
          const want = list[ai]?.path;
          const found = want ? restored.findIndex((t) => t.path === want) : -1;
          return found >= 0 ? found : 0;
        })(),
      });
      // 直接尝试读出上次激活的那个，而不是走 `setActive()`。
      //
      // `setActive()` 里有 P0-5 的脏状态确认（刚启动必然不脏，白跑一趟
      // 动态 import）；更重要的是它读失败时依赖 `closeTab` 的邻居逻辑，
      // 而这里我们已经有完整列表，可以自己往下找。
      //
      // session 是上一进程留下的快照，里面可能包含早就删掉的临时文件
      // （各种 E2E 夹具）。以前只试 `list[ai]` 这一个，读不到就整片空白，
      // 用户重开应用发现「我的笔记没了」——其实它们都还在，只是启动时
      // 恰好点了那个死标签。现在把读不出来的摘掉，继续找下一个。
      const tabsNow = get().tabs;
      const dead: string[] = [];
      for (const t of tryOrder(tabsNow, ai)) {
        if (await readInto(t)) {
          if (dead.length > 0) {
            const alive = get().tabs.filter((x) => !dead.includes(x.path));
            set({ tabs: alive, activeIndex: alive.findIndex((x) => x.path === t.path) });
          }
          return;
        }
        dead.push(t.path);
      }
      // 全死了：标签栏清空，阅读区留空等用户自己点
      set({ tabs: [], activeIndex: -1 });
      console.warn('[tabs] 恢复的标签全部读不出来', dead);
    } catch {
      /* 首次启动没有 session */
    }
  },

  async persist() {
    const { tabs: list, activeIndex } = get();
    // R11-S4：`pinned` 要持久化 —— 固定是「我下次还要它」的承诺，重启就丢
    // 等于这个功能只在本进程内有用。`rel` 也从这里一起存（恢复时要重建 body）。
    const tabs = list.map((t) => ({
      path: t.path,
      rel: t.rel,
      name: t.name,
      pinned: t.pinned === true,
    }));
    try {
      // session 是一个整体对象，读出旧值后合并写入
      const prev = (await backend.sessionGet()) ?? {};
      await backend.sessionSet({ ...prev, tabs, activeIndex } as Record<string, unknown>);
    } catch {
      /* 忽略 */
    }
  },

  active() {
    return get().tabs[get().activeIndex] ?? null;
  },
}));
