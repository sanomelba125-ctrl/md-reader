/**
 * 文档 store（架构文档 §4.3 stores/doc）。
 *
 * 当前打开的文档 + 相对路径 + 锁定状态 + 编辑模式状态。
 */

import { create } from 'zustand';

import { backend, toBackendError, type DocRead } from '@/backend';
import { joinPath } from '@/app/paths';
import { useProgressStore } from '@/stores/progress';
import { useUiStore } from '@/stores/ui';
import { useWorkspaceStore } from '@/stores/workspace';

/**
 * 一篇新文档打开时要不要默认锁定。
 *
 * 第二轮审计 MAJOR-1：`defaultLocked` 这个偏好在设置页里能改、能持久化，
 * 但**从来没有人读它** —— `doc` store 里 `unlocked` 写死 `false`，
 * `tabs.ts::readInto` 也只写死 `false`。用户把「新文档默认锁定」关掉，
 * 下次打开还是锁着，设置项等于装饰品。
 *
 * 这里读出真值，供 `open()` / `readInto()` 使用。
 * 之所以做成函数而不是常量：store 是模块级单例，读配置必须在**调用时**
 * 取，否则启动早期（`hydrateUi` 还没跑）拿到的永远是默认值。
 */
export function defaultUnlocked(): boolean {
  return !useUiStore.getState().defaultLocked;
}

/**
 * 一次「打开文档」尝试的结果（第三轮深化审计 P1-7）。
 *
 * 为什么不能再用 `DocRead | null`：`null` 把三件完全不同的事糊在一起 ——
 *   1. 用户在未保存确认框里点了「取消」（什么都没发生，**不该报错**）；
 *   2. 后端读盘失败（文件没了、越权、解码不了，**该报错**）；
 *   3. 这次 open 被更新的一次 open 顶掉了（静默丢弃即可）。
 *
 * 拖放 / 命令行 / 文件框支持一次传多个文件，循环里只要拿到 `null` 就
 * `toast.err('打开失败')` 并继续问下一个 —— 于是用户在第一个确认框点「取消」
 * 之后，后面九个文件还会各弹一次确认框，外加一堆「打开失败」红条。
 * 审计原文的验收标准就是「遇 cancelled 立即静默中止批打开循环」。
 */
export type OpenStatus = 'opened' | 'cancelled' | 'failed';

export interface OpenResult {
  status: OpenStatus;
  /** status === 'opened' 时是新文档，否则为 null */
  doc: DocRead | null;
  /** status === 'failed' 时的错误文案，其余情况为 null */
  error: string | null;
}

/** 结果构造器：调用点只关心自己那一种时用它，别手搓对象字面量 */
export const OPEN_CANCELLED: OpenResult = { status: 'cancelled', doc: null, error: null };
export function openFailed(error: string): OpenResult {
  return { status: 'failed', doc: null, error };
}
export function openOk(doc: DocRead): OpenResult {
  return { status: 'opened', doc, error: null };
}

export interface DocState {
  doc: DocRead | null;
  /** 当前文档相对根目录的路径（/ 分隔），相对链接解析要用 */
  relPath: string | null;
  /**
   * 当前文档**真正所属**的根 id（第三轮深化审计 P1-4）。
   *
   * 和 `workspace.activeRootId` 是两件事：侧栏可以停在 RootA，而正文里
   * 打开的是从反链 / 最近记录 / 搜索结果点进来的 RootB 的笔记。
   * 以前 `App.tsx` 把 `activeRootId` 传给 `BacklinksPanel`，这种跨根场景下
   * `backlinks_get(root_id, path)` 会拿着错的根去查，反链必然是空的。
   *
   * 单文件模式（不在任何根里）为 `null`。
   */
  ownerRootId: string | null;
  loading: boolean;
  error: string | null;
  /** 是否已解锁（可编辑、可勾选待办） */
  unlocked: boolean;
  /** 是否在编辑模式 */
  editMode: boolean;
  /** 是否有未保存修改 */
  dirty: boolean;
  /** 打开 token，用于丢弃过期的异步结果 */
  openToken: number;
  /**
   * 渲染令牌：只有它变化时才重建正文 DOM。
   * 勾选待办后内容会变，但**不能**重建 DOM（否则滚动位置和批注高亮都没了），
   * 所以那条路径只改 content/hash，不动 renderToken。
   */
  renderToken: number;
  /**
   * 内容替换令牌（P1-5）。
   *
   * `renderToken` 表达的是"要重建正文 DOM"，这条路不能用来同步编辑器：
   * 勾选待办、保存这类只改内容的路径**不该**把编辑器里的光标和撤销历史冲掉。
   *
   * 而"载入历史版本"是另一回事 —— 路径没变、内容被整个换掉，
   * 编辑器的换文件 effect 只盯着 `doc.path`，于是永远不刷新（审计 P1-5 第 3 项）。
   * 所以单独给一个令牌：只有真正"把内容替换掉"的地方（载入历史版本、外部改动覆盖）
   * 才递增它，`EditPane` 依赖它来重置编辑器文本。
   */
  contentToken: number;
  /**
   * 第十五轮 U2：进入编辑模式时希望编辑器把光标停在哪一行（1 基）。
   *
   * **会话级、不持久化**（绝不进 `ui` 表）：它表达的是「这一次切换」的意图，
   * 存下来下次启动打开同一篇会莫名其妙跳到那一行。
   * `open()` / `close()` 都要重置成 `null`，否则上一篇的遗留行会串到下一篇。
   */
  editJumpLine: number | null;
  /**
   * 第十五轮 U2：退出编辑模式时希望阅读区滚到哪一行（1 基）。
   *
   * 和 `editJumpLine` 一样是会话级的单向通道：写入后由 `Reader` 消费一次就清空。
   */
  readJumpLine: number | null;
  /**
   * 第十六轮 R16-5：刚从 SQLite 里捞出来的未保存草稿（还没被用户处理）。
   *
   * 为什么放在 store 而不是 `EditPane` 内部：草稿条的宿主是 `App`（它要在
   * 阅读模式顶部显示），而「进编辑模式时把草稿灌进编辑器」的宿主是
   * `EditPane` —— 两个组件不构成父子关系，只能靠 store 传。
   *
   * 语义是「待消费的一次性载荷」：`EditPane` 读走之后立刻 `setPendingDraft(null)`，
   * 否则退出编辑再进来会一次次把旧草稿重新灌进去，用户刚改的内容被覆盖。
   * `open()` / `close()` 都要重置成 null —— 换文档了，上一篇的草稿不该跟过来。
   */
  pendingDraft: string | null;

  open: (path: string) => Promise<OpenResult>;
  /** 按相对路径打开（在当前根目录内） */
  openByRel: (rel: string, rootId: string | null) => Promise<OpenResult>;
  close: () => void;
  setUnlocked: (v: boolean) => void;
  toggleUnlocked: () => void;
  setEditMode: (v: boolean) => void;
  /** R15-U2：写「进编辑后跳到第几行」的意图（`null` = 清空） */
  setEditJumpLine: (line: number | null) => void;
  /** R15-U2：写「出编辑后阅读区滚到第几行」的意图（`null` = 清空） */
  setReadJumpLine: (line: number | null) => void;
  /** R16-5：写/清「刚捞出来的草稿」（`null` = 已消费或没有草稿） */
  setPendingDraft: (v: string | null) => void;
  setDirty: (v: boolean) => void;
  /**
   * 只改内容，不重建 DOM。
   *
   * P1-5 起第 5 个参数可以带上保存后磁盘上的真实编码/换行/BOM ——
   * 用户选"另存为 UTF-8"之后，界面上的编码提示要跟着变。
   */
  patchContent: (
    content: string,
    mtime: number,
    hash: string,
    tasks: DocRead['tasks'],
    meta?: { encoding?: string; eol?: string; bom?: boolean },
  ) => void;
  /** 整个替换内容并让编辑器重新载入（载入历史版本 / 强制覆盖） */
  replaceContent: (content: string) => void;
  canEdit: () => boolean;
  /** 读某文件的进度比例（用于恢复滚动位置） */
  scrollRatio: (path: string) => number;
}

/**
 * 从绝对路径推相对路径（在 files 里找）
 *
 * 第三轮深化审计 P1-4：返回值同时带出**这个文件属于哪个根**。以前只有
 * `relPath`，于是「按相对路径对当前文件」这条路在多根工作区里必然出错：
 * RootA 和 RootB 各有一篇 `README.md` 时，两边的 `rel` 都是 `README.md`，
 * `useLiveSync` 拿它比对改动，改 RootB 的那篇会误判成「当前文件被改了」。
 */
function resolveRelDetail(path: string): { rel: string | null; rootId: string | null } {
  const norm = path.replace(/\\/g, '/');
  const roots = useWorkspaceStore.getState().roots;
  const files = useWorkspaceStore.getState().files;
  const hit = files.find((f) => f.path.replace(/\\/g, '/') === norm);
  if (hit) {
    // `files` 只有「当前活动根」的文件，所以能在这里找到就说明它属于活动根。
    return { rel: hit.rel, rootId: useWorkspaceStore.getState().activeRootId };
  }

  // P1-7：多根工作区里，从最近记录、反链、深链接、搜索结果直接打开另一根里的
  // 笔记时，这里就找不到它 —— 于是 relPath 变成 null，标签栏名字退化成绝对路径
  // 的尾段，「复制本文链接」更是直接静默什么都不做（它靠 relPath 拼 file= 参数）。
  // rel 本身是能算的：相对它所在的那个根。所以兜底按根前缀切一刀。
  //
  // P1-4：既然是在这一步确定归属的，`rootId` 也在这里一并给出 ——
  // 谁算出 rel 谁就知道它是相对哪个根算的。
  const lower = norm.toLowerCase();
  // 长根优先：`D:/a` 与 `D:/a/b` 同时是根时，`D:/a/b/x.md` 属于后者。
  // 以前按插入序取第一个匹配，结果取决于用户先加了哪个目录。
  const candidates = roots
    .map((r) => ({
      id: r.id,
      key: String(r.path ?? '')
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .toLowerCase(),
    }))
    .filter((r) => r.key !== '' && lower.startsWith(`${r.key}/`))
    .sort((a, b) => b.key.length - a.key.length);
  const owner = candidates[0];
  if (owner) return { rel: norm.slice(owner.key.length + 1), rootId: owner.id };
  return { rel: null, rootId: null };
}

/**
 * 只算「这个绝对路径属于哪个根」，不读盘、不改状态。
 *
 * 第四轮审计 P1-2：`tabs.ts::readInto` 绕过了 `open()` 直接 setState，
 * 于是 `ownerRootId` 一直停在上一次 `open()` 算出来的根上。把归属算法
 * 单独暴露出来，让「所有写 doc 的路径」都能算出同一个答案 ——
 * 复制一遍逻辑迟早会分叉。
 */
export function resolveOwnerRoot(path: string): string | null {
  return resolveRelDetail(path).rootId;
}

/**
 * R15-F2：把绝对路径换算成工作区内的相对路径（不在任何根里返回 null）。
 *
 * 副栏（split store）要显示面包屑与链接解析，但它不经过 `useDocStore.open()`
 * —— 那条路会顺手改主栏的标签与进度，正是 5 条隔离铁律要拦住的事。
 * 所以它需要自己算一次 rel，而算 rel 的规则必须和主栏一模一样，否则同一篇
 * 文件在两栏里的标题与图片路径会长得不一样。这里把私有的 `resolveRelDetail`
 * 开一个只读出口，避免复制第二份逻辑。
 */
export function resolveRelPathOf(path: string): string | null {
  return resolveRelDetail(path).rel;
}

export const useDocStore = create<DocState>((set, get) => ({
  doc: null,
  relPath: null,
  ownerRootId: null,
  loading: false,
  error: null,
  unlocked: false,
  editMode: false,
  dirty: false,
  openToken: 0,
  renderToken: 0,
  contentToken: 0,
  editJumpLine: null,
  readJumpLine: null,
  pendingDraft: null,

  async open(path) {
    // P0-5：所有「打开另一篇文档」的路径最终都走这里（侧栏、搜索、反链、
    // wiki 链接、快速打开、最近打开、拖放、启动参数……），所以未保存修改
    // 的拦截放在这一层，就不用指望每个调用点都记得加。
    // confirmLeave 在没有脏数据时立即返回 true，不会弹框。
    //
    // P1-7：用户点「取消」时返回 `cancelled`，**不再返回 null** ——
    // 以前调用方分不清「取消」和「读盘失败」，批打开时点一次取消会连弹
    // 一串错误红条 + 继续为后面每个文件弹确认框。
    const { confirmLeave } = await import('@/features/editor/dirtyGuard');
    if (!(await confirmLeave({ reason: '打开另一篇文档' }))) return OPEN_CANCELLED;

    // 第三轮审计 P0-1：记住换掉的是哪一篇，新文档落地后给旧的那篇收授权。
    const previous = get().doc?.path ?? null;

    const token = ++get().openToken;
    set({ loading: true, error: null });
    try {
      const doc = await backend.docRead(path);
      // 被更新的一次 open 顶掉了：静默返回，不 toast 也不能算失败
      if (token !== get().openToken) return OPEN_CANCELLED;
      const detail = resolveRelDetail(doc.path);
      const rel = detail.rel;
      set({
        doc,
        relPath: rel,
        // P1-4：当前文档归属的根。反链查询要用它，不是侧栏的 activeRootId。
        ownerRootId: detail.rootId,
        loading: false,
        editMode: false,
        dirty: false,
        // MAJOR-1：新文档的锁定状态取用户的「新文档默认锁定」偏好
        // （设置页里改了就立即生效，不再是写死的 false）。
        unlocked: defaultUnlocked(),
        renderToken: get().renderToken + 1,
        // R15-U2：跳转行是「这一次切换」的意图，换了文档必须丢掉，
        // 否则上一篇的遗留行会把新文档滚到莫名其妙的位置。
        editJumpLine: null,
        readJumpLine: null,
        // R16-5：草稿也是「这一篇」的，换文档必须清 —— 否则上一篇的
        // 未保存草稿会被灌进新文档的编辑器里。
        pendingDraft: null,
      });
      // N01：任何打开路径都登记到标签栏（避免只有 Ctrl+O 才有标签）
      void import('@/stores/tabs').then(({ useTabsStore }) => {
        const name = doc.path.split(/[\\/]/).pop() ?? doc.path;
        useTabsStore.getState().openTab(doc.path, rel ?? '', name);
      });
      // 第三轮审计 P0-1：换掉的那一篇如果已经没有标签在读了，收回它的授权。
      // 关标签那条路在 tabs.ts，这里补「同一标签里换成另一篇」的情况 ——
      // 否则一路往下翻文档，每篇的目录都留在白名单里，越积越多。
      if (previous && previous !== doc.path) {
        void import('@/stores/tabs').then(({ useTabsStore }) => {
          const stillOpen = useTabsStore.getState().tabs.some((t) => t.path === previous);
          if (!stillOpen) void backend.fileRevokeStandalone(previous).catch(() => undefined);
        });
      }
      // N07：这个路径没有记录时，看看是不是改名了、旧记录还在。
      // 动态 import 避免 doc ↔ annotations/progress 的循环依赖。
      void import('@/features/relink/relinkOffer').then(({ maybeOfferRelink }) =>
        maybeOfferRelink(doc.path).catch(() => undefined),
      );
      // P1-4：批注加载收敛到统一生命周期（见 features/annotations/bind.ts）。
      // 以前只有 App 的「打开文件」回调会加载批注，切标签/恢复会话/拖放/
      // 第二实例/深链接这些路径全都漏了，表现为批注面板时有时无。
      void import('@/features/annotations/bind').then(({ bindDocAnnotations }) =>
        bindDocAnnotations(doc.path).catch(() => undefined),
      );
      return openOk(doc);
    } catch (e) {
      if (token !== get().openToken) return OPEN_CANCELLED;
      const message = toBackendError(e).message;
      set({ loading: false, error: message });
      return openFailed(message);
    }
  },

  async openByRel(rel, rootId) {
    const files = useWorkspaceStore.getState().files;
    const hit = files.find((f) => f.rel === rel);
    if (hit) return get().open(hit.path);

    // 不在当前根：尝试拼绝对路径
    const roots = useWorkspaceStore.getState().roots;
    const root = roots.find((r) => r.id === rootId) ?? roots[0];
    if (root) {
      // v3.2：分隔符跟根目录形态走（Android 的根是 `/storage/...`）
      return get().open(joinPath(root.path, rel));
    }
    set({ error: `找不到文件：${rel}` });
    return openFailed(`找不到文件：${rel}`);
  },

  close() {
    set({
      doc: null,
      relPath: null,
      ownerRootId: null,
      editMode: false,
      dirty: false,
      error: null,
      openToken: get().openToken + 1,
      editJumpLine: null,
      readJumpLine: null,
      // R16-5：关掉文档时草稿载荷一并丢弃（它属于这篇文档）。
      pendingDraft: null,
    });
    // P1-4：没有文档了就把批注面板清干净。留着上一篇的列表会让
    // `Reader` 拿旧批注去正文里找位置，画出不存在的高亮。
    void import('@/features/annotations/bind').then(({ bindDocAnnotations }) =>
      bindDocAnnotations(null).catch(() => undefined),
    );
  },

  setUnlocked(v) {
    set({ unlocked: v });
    // 刻意**不**在锁定时退出编辑模式。
    //
    // 原来这里有一句 `if (!v) set({ editMode: false })`，而 setEditMode(false)
    // 又会把 dirty 清掉 —— 于是在编辑模式里按一下 Ctrl+L，编辑区消失、
    // 未保存的草稿一起没了，全程一句提示都没有。锁定是「防误触」，
    // 不是「丢弃我正在写的东西」。
    // 现在锁定时编辑器留着但变只读（MarkdownEditor 走 Compartment 真正生效），
    // 要退出编辑模式走 Esc / 编辑按钮，那条路径有 confirmLeave 拦着。
  },

  toggleUnlocked() {
    get().setUnlocked(!get().unlocked);
  },

  setEditMode(v) {
    set({ editMode: v });
    if (!v) set({ dirty: false });
  },

  setEditJumpLine(line) {
    set({ editJumpLine: line });
  },

  setReadJumpLine(line) {
    set({ readJumpLine: line });
  },

  setPendingDraft(v) {
    set({ pendingDraft: v });
  },

  setDirty(v) {
    set({ dirty: v });
  },

  patchContent(content, mtime, hash, tasks, meta) {
    const doc = get().doc;
    if (!doc) return;
    set({
      doc: {
        ...doc,
        content,
        mtime,
        hash,
        size: content.length,
        tasks,
        // P1-5：保存后回传磁盘上的真实编码信息。用户选了"另存为 UTF-8"之后，
        // `.edit-meta` 上的提示和编码对话框里的文案都要跟着变。
        ...(meta?.encoding ? { encoding: meta.encoding } : {}),
        ...(meta?.eol ? { eol: meta.eol as DocRead['eol'] } : {}),
        ...(meta && meta.bom !== undefined ? { bom: meta.bom } : {}),
      },
    });
  },

  /**
   * 整个替换内容，并让编辑器重新载入。
   *
   * P1-5：载入历史版本时路径没变，只换内容 —— 以前用 `setState({doc:{...doc,content}})`
   * 直接改 store，`EditPane` 盯的是 `doc.path`，完全察觉不到，编辑器里还是旧文本。
   * 现在统一走这里：内容换掉 + `contentToken` 递增，`EditPane` 依赖令牌重置编辑器。
   *
   * 刻意**不动** `renderToken` —— 阅读区的正文 DOM 重建会丢滚动位置和批注高亮，
   * 而"载入历史版本"本来就是进编辑器的事，阅读区保持原样即可。
   */
  replaceContent(content) {
    const doc = get().doc;
    if (!doc) return;
    set({
      doc: { ...doc, content, size: content.length },
      dirty: true,
      contentToken: get().contentToken + 1,
    });
  },

  canEdit() {
    return !!get().doc && get().unlocked;
  },

  scrollRatio(path) {
    const pr = useProgressStore.getState().get(path);
    return pr?.ratio ?? 0;
  },
}));
