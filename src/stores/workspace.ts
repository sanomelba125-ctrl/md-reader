/**
 * 工作区 store（架构文档 §4.3 stores/workspace）。
 *
 * 管理根目录列表与当前根，以及文件树。
 */

import { create } from 'zustand';

import { backend, toBackendError, type FileEntry, type RootInfo, type ScanMode, type ScanProgress, type SwitchResult, type WorkspaceInfo } from '@/backend';

export interface TreeGroup {
  /** 相对目录（根目录为空串） */
  dir: string;
  files: FileEntry[];
}

/**
 * P1-7：折叠状态的持久化键。
 *
 * 折叠过哪些目录属于「用户的顺手习惯」—— 大项目里每次重启都要重新折一遍
 * 才能看清结构，是实打实的烦。这里存成一个字符串数组，走 `ui_get`/`ui_set`
 * 这条通用键值通道（架构 §4.3 里任何自定义键都走它，不进白名单也能读回来）。
 */
const COLLAPSED_KEY = 'collapsedDirs';

/**
 * P1-6：「仅 Markdown / 全部文件」的扫描模式持久化键。
 *
 * 以前 `mode` 初值写死 `'md'`、`setMode` 只 `set({mode})` —— 用户在「全部文件」
 * 视图下关掉程序，下次启动又变回只看 md，得再切一次。这属于「记住我的选择」，
 * 和折叠状态同一档，走 `ui_get`/`ui_set` 这条通用键值通道。
 */
const SCAN_MODE_KEY = 'scanMode';

/** 把扫描模式写库。和折叠一样不 await、不抛错。 */
function persistScanMode(mode: ScanMode): void {
  void backend.uiSet(SCAN_MODE_KEY, mode).catch(() => undefined);
}

/** 从库里读回扫描模式。只认两个合法值，其余（脏数据）当作没有。 */
async function loadScanMode(): Promise<ScanMode | null> {
  try {
    const raw = await backend.uiGet(SCAN_MODE_KEY);
    return raw === 'md' || raw === 'all' ? raw : null;
  } catch {
    return null;
  }
}

/** 把折叠集合写库。故意不 await、也不抛错：这只是顺手记一下，失败不该影响折叠本身。 */
function persistCollapsed(c: Record<string, true>): void {
  void backend.uiSet(COLLAPSED_KEY, Object.keys(c)).catch(() => undefined);
}

/** 从库里读回折叠集合。读到脏数据（不是字符串数组）就当没有。 */
async function loadCollapsed(): Promise<Record<string, true>> {
  try {
    const raw = await backend.uiGet(COLLAPSED_KEY);
    if (!Array.isArray(raw)) return {};
    const out: Record<string, true> = {};
    for (const v of raw) {
      if (typeof v === 'string' && v) out[v] = true;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 扫描作业 id（P1-7）。
 *
 * 每次扫描都要一个新的 id：`scan-progress` 与 `scanCancel` 全靠它对应。
 * 用递增计数器而不是 `Date.now()`——同一毫秒内连发两次会撞上，
 * 于是两个扫描共用一个取消标志，取消其中一个会把另一个也停掉。
 */
let _jobSeq = 0;
function nextJobId(): string {
  _jobSeq += 1;
  return `scan-${Date.now().toString(36)}-${_jobSeq.toString(36)}`;
}

/** 进度事件只订阅一次（多次 refresh 不该叠加监听）。 */
let _scanListening = false;

/**
 * 当前「有效」的扫描作业 id（BUG-10）。
 *
 * 注释一直声称按 `jobId` 过滤，实际从来没校验过：上一轮被取消的、或者早就
 * 结束的扫描，它迟到的 `scan-progress` 事件会把进度条重新点着，看起来像
 * 「扫完了又自己开始扫一遍」。这里记住最后一次发起的 jobId，别的一律丢掉。
 */
let _activeJobId: string | null = null;

/**
 * 请求序号（BUG-10）。
 *
 * 快速连点根目录选择器时，A 根的慢扫描可能在切到 B 根之后才返回，把 B 根的
 * 文件树覆盖成 A 的 —— 用户看到的是「刚切过去的目录里全是上一个目录的文件」。
 * 每次 `refresh` 自增一次，回来时对不上就整包丢弃。
 */
let _refreshSeq = 0;

function ensureScanListener(): void {
  if (_scanListening) return;
  _scanListening = true;
  backend.on('scan-progress', (payload) => {
    const p = payload as ScanProgress | null;
    if (!p || typeof p.jobId !== 'string') return;
    // 只认当前这次扫描的进度：上一轮（被取消的、或者早就结束的）迟到的
    // 事件会把进度条重新点着，看起来像「扫完了又自己开始扫」。
    if (p.jobId !== _activeJobId) return;
    if (p.done) {
      useWorkspaceStore.setState({ scanProgress: null });
      return;
    }
    useWorkspaceStore.setState({ scanProgress: p });
  });
}

export interface WorkspaceState {
  roots: RootInfo[];
  activeRootId: string | null;
  files: FileEntry[];
  mode: ScanMode;
  loading: boolean;
  error: string | null;
  /** 折叠的目录集合 */
  collapsed: Record<string, true>;
  /** 保存过的命名工作区（P0-3） */
  workspaces: WorkspaceInfo[];
  /**
   * 当前正在用的那个命名工作区的 id（P1-6）。
   *
   * `roots` 永远是这个工作区的根目录组。侧栏要标出「当前」、删除入口要禁掉
   * 它，都靠这个字段 —— 后端也会拒删当前工作区，两边口径一致。
   */
  activeWorkspaceId: string | null;
  /** 上次恢复时磁盘上已找不到的根（U 盘没插、目录被删），供界面如实提示 */
  missingRoots: string[];
  /**
   * 后台扫描进度（P1-7）。为 null 表示当前没在扫。
   *
   * 大目录（几万个文件）下同步扫盘会把界面冻住十几秒，所以 `refresh`
   * 改走 `tree_scan`：后端在 `spawn_blocking` 里扫，每 ≥120ms 推一次
   * `scan-progress`，这里记下来给侧栏画进度条。
   */
  scanProgress: ScanProgress | null;

  init: () => Promise<void>;
  addFolder: () => Promise<RootInfo | null>;
  addRootByPath: (path: string, confirm?: boolean) => Promise<RootInfo | null>;
  /**
   * 换一种扫描方式重新加根（P1-7 大目录三选一用）。
   *
   * 大目录防护的三选一里，「只索引 md」和「限制深度」都要**换个参数再来一次**，
   * 不能沿用上一次失败的那次调用——`root_add` 带 `confirm: true` 就完全不估算
   * 文件数了，等于把防护整个跳过。
   */
  rescanRoot: (path: string, opts: { mode?: ScanMode; maxDepth?: number }) => Promise<RootInfo | null>;
  /** 取消正在进行的后台扫描（P1-7） */
  cancelScan: () => Promise<void>;
  removeRoot: (rootId: string) => Promise<void>;
  /** 切换当前根（可带 `maxDepth`：大目录三选一里「只看前 N 层」就靠它） */
  setActiveRoot: (rootId: string, opts?: { maxDepth?: number }) => Promise<void>;
  setMode: (mode: ScanMode) => Promise<void>;
  /** 重新扫描当前根（可带 `maxDepth` 限制深度） */
  refresh: (opts?: { maxDepth?: number }) => Promise<void>;
  toggleCollapsed: (dir: string) => void;
  collapseAll: () => void;
  expandAll: () => void;
  /**
   * R15-U3：批量展开指定目录，**只动传进来的这几个**。
   *
   * 文件树「定位当前文档」和「自动跟随」都要用到：它必须只展开当前文档的
   * 祖先链，不能顺手把用户手动折叠的其他分支一起展开（那是破坏用户布局）。
   * 已经在展开态的目录不进 `collapsed`，所以这里只需要逐个删键。
   */
  expandDirs: (dirs: string[]) => void;
  /** 保存当前工作区（可选改名），并刷新已保存列表 */
  saveWorkspace: (name?: string) => Promise<void>;
  /**
   * 用当前根目录组另存为**新**工作区（P1-6），并把它变成当前工作区。
   *
   * 和 `saveWorkspace` 是两件事：那个是覆盖同一条记录，这个会多出一行。
   */
  createWorkspace: (name: string) => Promise<void>;
  /** 切换到某个保存的工作区 */
  switchWorkspace: (workspaceId: string) => Promise<SwitchResult>;
  /**
   * 删除一个保存的工作区（P1-6）。
   *
   * 删「当前正在用的那个」会被后端拒掉，这里把错误原样往上抛，
   * 让调用方决定提示文案。
   */
  deleteWorkspace: (workspaceId: string) => Promise<boolean>;
  /**
   * 汇总**所有已打开根目录**的文件（P0-4）。
   *
   * 快速打开、全库搜索的候选必须覆盖所有根，不能只看 activeRootId：
   * 多根工作区下只看当前根，用户会以为「另一个根的文件不见了」。
   * 这里直接问后端要每个根的树，不依赖 refresh 的缓存。
   */
  collectAllFiles: () => Promise<FileEntry[]>;
  /** 按目录分组的树 */
  groups: () => TreeGroup[];
  /** 扁平顺序（上一篇/下一篇用） */
  ordered: () => FileEntry[];
  find: (path: string) => FileEntry | undefined;
  /**
   * R11-S8：侧栏文件的排序方式。
   *
   * 放在 workspace store 而不是 ui store 里（偏好值本身在 ui store 的
   * `treeSort`）：排序是「这棵树怎么长」的属性，把它和 `files` / `collapsed`
   * 放在一起，`buildDirTree` 的记忆化键才只依赖这一个 store 的状态。
   */
  sortBy: TreeSortMode;
  setSortBy: (mode: TreeSortMode) => void;
}

/**
 * 从扁平文件列表算出按目录分组的结果。
 *
 * 关键：**必须缓存**。Zustand 的 selector 如果每次返回新数组/新对象，
 * React 会认为状态一直在变，导致 "Maximum update depth exceeded" 无限重渲染。
 * 所以这里用 files 引用做记忆化，只算一次。
 */
let _groupCache: { files: FileEntry[]; groups: TreeGroup[] } | null = null;

export function groupFiles(files: FileEntry[]): TreeGroup[] {
  if (_groupCache && _groupCache.files === files) return _groupCache.groups;

  const m = new Map<string, FileEntry[]>();
  for (const f of files) {
    const list = m.get(f.dir);
    if (list) list.push(f);
    else m.set(f.dir, [f]);
  }
  const groups = Array.from(m.entries())
    .sort((a, b) => {
      if (a[0] === '') return -1;
      if (b[0] === '') return 1;
      return a[0].localeCompare(b[0], 'zh');
    })
    .map(([dir, fs]) => ({ dir, files: fs }));

  _groupCache = { files, groups };
  return groups;
}

/** 扁平顺序（上一篇/下一篇用），同样做记忆化 */
let _orderCache: { files: FileEntry[]; ordered: FileEntry[] } | null = null;
export function orderedFiles(files: FileEntry[]): FileEntry[] {
  if (_orderCache && _orderCache.files === files) return _orderCache.ordered;
  const out: FileEntry[] = [];
  for (const g of groupFiles(files)) out.push(...g.files);
  _orderCache = { files, ordered: out };
  return out;
}

/* ============================ 多级目录树（R7-3） ============================ */

/**
 * 文件树的一个节点（目录）。
 *
 * 为什么要取代 `groupFiles`：那套逻辑把 `a/b/c.md` 的 `dir` 当成一个字符串
 * 直接渲染成一整行 `a/b`，于是
 *
 *  * 三层以上结构在侧栏里根本看不出来（`a/b`、`a/b/c`、`x` 是三行平铺）；
 *  * 折叠 `a/b` 不会连带折叠 `a/b/c`（它们是两个互不相干的组）；
 *  * 同一个父目录下的两批文件被拆到两行里，读起来像两个不同的文件夹。
 *
 * 这个结构把 `dir` 按 `/` 切开逐层串联，得到真正的树。
 */
export interface DirTreeNode {
  /** 相对路径；根节点为空串。同时当 React key 用，必须唯一 */
  path: string;
  /** 显示名（最后一段）；根节点为空串，由渲染层换成 `根目录` */
  name: string;
  /** 层级：根 0，`a` 是 1，`a/b` 是 2 …… 用来算缩进 */
  depth: number;
  /** 直接子目录（按名字排序） */
  dirs: DirTreeNode[];
  /** 本层的文件 */
  files: FileEntry[];
  /** 整棵子树里的文件总数（含所有子目录）—— 折叠时也要显示这个数 */
  totalFiles: number;
}

let _treeCache: { files: FileEntry[]; sortBy: TreeSortMode; tree: DirTreeNode } | null = null;

/**
 * R11-S8：目录树里文件的排序方式。
 *
 * 目录**永远按名称**排 —— 目录本来就不多，按修改时间排会让「同一个文件夹
 * 每次刷新都换位置」，找东西全靠眼睛重新扫一遍；文件才是「刚改过的那批
 * 想先看到」的对象。
 */
export type TreeSortMode = 'name' | 'mtime' | 'size';

function makeNode(path: string, depth: number): DirTreeNode {
  const i = path.lastIndexOf('/');
  return {
    path,
    name: i < 0 ? path : path.slice(i + 1),
    depth,
    dirs: [],
    files: [],
    totalFiles: 0,
  };
}

/**
 * 把扁平文件列表折成目录树。
 *
 * 与 `groupFiles` 一样必须**按 files 引用记忆化** —— 每次返回新对象会让
 * Zustand selector 认为状态一直在变，触发无限重渲染。
 *
 * 排序规则：目录在前、文件在后；目录恒按名称，文件按 `sortBy`。
 * 名称用 `localeCompare('zh')`（中文按拼音而不是码位，`阿` 排在 `波` 前面
 * 才符合直觉）；`mtime` / `size` 都是**降序**（最近改的、最大的先看到），
 * 同值时回落到名称，保证顺序稳定 —— 否则两个大小相同的文件每次重排都
 * 可能互换位置，看着像列表在抖。
 */
export function buildDirTree(files: FileEntry[], sortBy: TreeSortMode = 'name'): DirTreeNode {
  if (_treeCache && _treeCache.files === files && _treeCache.sortBy === sortBy) {
    return _treeCache.tree;
  }

  const root = makeNode('', 0);
  /** path -> 节点，避免每层都线性 find */
  const byPath = new Map<string, DirTreeNode>([['', root]]);

  const ensureDir = (dirPath: string): DirTreeNode => {
    const hit = byPath.get(dirPath);
    if (hit) return hit;
    const i = dirPath.lastIndexOf('/');
    const parentPath = i < 0 ? '' : dirPath.slice(0, i);
    const parent = ensureDir(parentPath);
    const node = makeNode(dirPath, parent.depth + 1);
    parent.dirs.push(node);
    byPath.set(dirPath, node);
    return node;
  };

  for (const f of files) {
    const node = ensureDir(f.dir);
    node.files.push(f);
    // 沿途每一级祖先的 totalFiles 都要加 —— 折叠 `a` 时要显示整棵树的数量。
    let cur: DirTreeNode | undefined = node;
    while (cur) {
      cur.totalFiles += 1;
      const j = cur.path.lastIndexOf('/');
      cur = cur.path === '' ? undefined : byPath.get(j < 0 ? '' : cur.path.slice(0, j));
    }
  }

  const byName = (a: { name: string }, b: { name: string }) =>
    a.name.localeCompare(b.name, 'zh');
  const byFile =
    sortBy === 'mtime'
      ? (a: FileEntry, b: FileEntry) => b.mtime - a.mtime || byName(a, b)
      : sortBy === 'size'
        ? (a: FileEntry, b: FileEntry) => b.size - a.size || byName(a, b)
        : byName;
  const sortNode = (n: DirTreeNode): void => {
    n.dirs.sort(byName);
    n.files.sort(byFile as (a: FileEntry, b: FileEntry) => number);
    n.dirs.forEach(sortNode);
  };
  sortNode(root);

  _treeCache = { files, sortBy, tree: root };
  return root;
}

/**
 * 收集所有**非根**目录路径，供「全部折叠」使用。
 *
 * 根永远不折叠（否则整个侧栏空掉，用户会以为树没了）。
 */
export function allDirPaths(tree: DirTreeNode): string[] {
  const out: string[] = [];
  const walk = (n: DirTreeNode): void => {
    for (const d of n.dirs) {
      out.push(d.path);
      walk(d);
    }
  };
  walk(tree);
  return out;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  roots: [],
  activeRootId: null,
  files: [],
  mode: 'md',
  loading: false,
  error: null,
  collapsed: {},
  workspaces: [],
  activeWorkspaceId: null,
  missingRoots: [],
  scanProgress: null,
  sortBy: 'name',

  async init() {
    try {
      // P1-7：折叠状态先读回来。放在最前面是因为下面几个分支都会提前 return，
      // 写在末尾就永远执行不到（切换工作区成功后 `return`、根全丢后也 `return`）。
      const collapsedSaved = await loadCollapsed();
      // P1-6：扫描模式也要恢复。必须在下面任何 `refresh()` 之前设好 ——
      // `refresh()` 读的是 `get().mode`，晚了就等于白恢复（第一屏仍按 md 扫）。
      const modeSaved = await loadScanMode();
      if (modeSaved) set({ mode: modeSaved });
      // P0-3：先恢复工作区（根目录 + ScopeGuard + asset 作用域），再去恢复标签页。
      // 顺序不能反：标签恢复会逐个 docRead，如果根目录还没进守卫，会被
      // OutsideWorkspace 全部拒掉——这就是之前「重启后工作区空、标签全清空」的根因。
      let saved: WorkspaceInfo[] = [];
      try {
        saved = await backend.workspaceList();
      } catch {
        /* 数据库还没建好（首次启动），走下面的空工作区分支 */
      }
      const last = saved[0];
      if (last) {
        try {
          const r = await backend.workspaceSwitch(last.id);
          // 必须把 roots 同时写进 store：`setActiveRoot` 只设 activeRootId 和拉文件树，
          // 不写 roots。之前这里漏了，结果**启动后 roots 恒为空**——侧栏没有根、
          // 快速打开拿不到文件、图片相对路径还会被错算到「第一个根」上拼出
          // `_p02check\_p02check\pic1.png` 这种双前缀（单文件模式下退化成用父目录，
          // 但父目录同样是错的）。P0-3 验收「重启后根目录完整保留」正是查这个。
          set({
            workspaces: saved,
            activeWorkspaceId: last.id,
            roots: r.roots,
            missingRoots: r.missing,
            collapsed: collapsedSaved,
          });
          if (r.roots.length > 0) {
            const first = r.roots[0];
            if (first) await get().setActiveRoot(first.id);
            return;
          }
          // 存下来的根一个都不在了（U 盘拔了、目录被删）
          set({ roots: [], activeRootId: null, files: [], collapsed: collapsedSaved });
          return;
        } catch (e) {
          // 切换失败不该让整个启动失败，退回空工作区
          set({ error: toBackendError(e).message, missingRoots: [] });
        }
      }
      set({ workspaces: saved, collapsed: collapsedSaved });

      const roots = await backend.rootList();
      set({ roots });
      const first = roots[0];
      if (first) {
        await get().setActiveRoot(first.id);
      }
    } catch (e) {
      set({ error: toBackendError(e).message });
    }
  },

  async addFolder() {
    try {
      const p = await backend.dialogOpenFolder();
      if (!p) return null;
      return await get().addRootByPath(p);
    } catch (e) {
      // P1-7：**不要**在这里把错误吞掉。大目录确认（`kind === 'largeDirectory'`）
      // 是要交给调用方弹三选一的，吞成 `error` 字符串之后 `detail.fileCount`
      // 就再也拿不到了 —— 审计点名的「LargeDirectory 未传估算文件数」在前端
      // 这一侧就是被这类 catch 吃掉的。这里只记 error，仍然原样往上抛。
      const err = toBackendError(e);
      set({ error: err.message });
      throw err;
    }
  },

  async addRootByPath(path, confirm) {
    set({ loading: true, error: null });
    try {
      const info = await backend.rootAdd(path, confirm);
      const roots = await backend.rootList();
      set({ roots, loading: false });
      await get().setActiveRoot(info.id);
      return info;
    } catch (e) {
      const err = toBackendError(e);
      set({ loading: false, error: err.message });
      throw err;
    }
  },

  async removeRoot(rootId) {
    try {
      await backend.rootRemove(rootId);
      const roots = await backend.rootList();
      const wasActive = get().activeRootId === rootId;
      set({ roots });
      if (wasActive) {
        const next = roots[0];
        if (next) await get().setActiveRoot(next.id);
        else set({ activeRootId: null, files: [] });
      }
    } catch (e) {
      set({ error: toBackendError(e).message });
    }
  },

  async setActiveRoot(rootId, opts) {
    set({ activeRootId: rootId });
    await get().refresh(opts);
  },

  async setMode(mode) {
    set({ mode });
    persistScanMode(mode);
    await get().refresh();
  },

  async refresh(opts) {
    const rootId = get().activeRootId;
    if (!rootId) {
      set({ files: [] });
      return;
    }
    set({ loading: true });
    // P1-7：改走 `tree_scan`（后端 spawn_blocking 扫描 + scan-progress 事件）。
    // 原来的 `treeList` 是同步命令，几万个文件的目录会把整个界面冻住十几秒 ——
    // 用户在等待期间不能滚动、不能切标签，还以为程序挂了。
    const jobId = nextJobId();
    // BUG-10：这两行必须在 `treeScan` 之前就落定，否则回来时的校验基准是
    // 那个更晚的请求（自己把自己判成过期）。
    const seq = ++_refreshSeq;
    const targetRootId = rootId;
    _activeJobId = jobId;
    ensureScanListener();
    try {
      const r = await backend.treeScan({
        rootId: targetRootId,
        mode: get().mode,
        maxDepth: opts?.maxDepth,
        jobId,
      });
      // BUG-10：慢扫描回来时用户可能已经切到别的根、或者又发起了新的扫描。
      // 这时整包丢弃，绝不能用旧结果盖掉新树。
      if (seq !== _refreshSeq || get().activeRootId !== targetRootId) return;
      set({ files: r.files, loading: false, error: null, scanProgress: null });
    } catch (e) {
      if (seq !== _refreshSeq || get().activeRootId !== targetRootId) return;
      set({ loading: false, error: toBackendError(e).message, scanProgress: null });
    } finally {
      // 只有自己还是「最新那一轮」时才清标记，免得把后来者的 jobId 抹掉。
      if (_activeJobId === jobId) _activeJobId = null;
    }
  },

  async rescanRoot(path, opts) {
    set({ loading: true, error: null });
    try {
      // BUG-05：扫描模式必须和「换参数重来」一起同步。以前只 `set` 了 mode 却
      // 没持久化，重启后又变回 md；而真正的病灶是下面那两次扫描。
      if (opts.mode) {
        set({ mode: opts.mode });
        persistScanMode(opts.mode);
      }
      // 深度限制靠 root 的 ignore_extra 表达不了，所以这里照常加根，之后用
      // tree_scan 带 maxDepth 拉一次树当成「只看这几层」的结果。
      const info = await backend.rootAdd(path, true);
      const roots = await backend.rootList();
      set({ roots, loading: false });
      // BUG-05：**只扫这一次**。原实现先 `setActiveRoot(info.id)`（= 无深度
      // 限制的**全量** tree_scan）再补跑一次 `maxDepth: 3` 的扫描 —— 大目录
      // 保护形同虚设：用户点「只扫前 3 层」，程序照样把整个目录扫了一遍，
      // 扫完才缩回去。现在把 maxDepth 透传下去，一次到位。
      await get().setActiveRoot(info.id, { maxDepth: opts.maxDepth });
      return info;
    } catch (e) {
      const err = toBackendError(e);
      set({ loading: false, error: err.message });
      throw err;
    }
  },

  async cancelScan() {
    const p = get().scanProgress;
    if (p) await backend.scanCancel(p.jobId).catch(() => false);
    set({ scanProgress: null, loading: false });
  },

  async saveWorkspace(name) {
    try {
      const saved = await backend.workspaceSave(name);
      const workspaces = await backend.workspaceList();
      // P1-6：保存之后当前工作区就是它了 —— 后端的 `workspace_save` 写的就是
      // 内存里那个 `Workspace`（第一次保存会新建一条记录），不记下来侧栏
      // 就标不出「当前」。
      set({ workspaces, activeWorkspaceId: saved.id, error: null });
    } catch (e) {
      set({ error: toBackendError(e).message });
      throw toBackendError(e);
    }
  },

  async createWorkspace(name) {
    // P1-6：另存为**新**工作区。走 `workspaceCreate` 而不是 `workspaceSave` ——
    // 后者是 upsert，传新名字只会把当前这条改名，库里始终只有一条记录，
    // 做不出审计要求的「多个命名工作区」。
    try {
      const saved = await backend.workspaceCreate(name);
      const workspaces = await backend.workspaceList();
      set({ workspaces, activeWorkspaceId: saved.id, error: null });
    } catch (e) {
      const err = toBackendError(e);
      set({ error: err.message });
      throw err;
    }
  },

  async switchWorkspace(workspaceId) {
    set({ loading: true, error: null });
    try {
      const r = await backend.workspaceSwitch(workspaceId);
      const workspaces = await backend.workspaceList();
      set({
        roots: r.roots,
        files: [],
        workspaces,
        activeWorkspaceId: workspaceId,
        missingRoots: r.missing,
        loading: false,
      });
      const first = r.roots[0];
      if (first) await get().setActiveRoot(first.id);
      else set({ activeRootId: null, files: [] });
      return r;
    } catch (e) {
      const err = toBackendError(e);
      set({ loading: false, error: err.message });
      throw err;
    }
  },

  async deleteWorkspace(workspaceId) {
    try {
      const ok = await backend.workspaceDelete(workspaceId);
      const workspaces = await backend.workspaceList();
      set({ workspaces, error: null });
      return ok;
    } catch (e) {
      const err = toBackendError(e);
      set({ error: err.message });
      throw err;
    }
  },

  async collectAllFiles() {
    const roots = get().roots;
    if (roots.length === 0) return [];
    if (roots.length === 1) {
      const only = roots[0];
      if (!only) return [];
      // 单根走缓存，避免每次 Ctrl+P 都扫盘
      if (get().activeRootId === only.id && get().files.length > 0) return get().files;
      try {
        const r = await backend.treeList(only.id, get().mode);
        return r.files;
      } catch {
        return [];
      }
    }
    const out: FileEntry[] = [];
    for (const root of roots) {
      try {
        const r = await backend.treeList(root.id, get().mode);
        out.push(...r.files);
      } catch {
        /* 某个根读不到（U 盘拔了）不该让整个列表为空 */
      }
    }
    return out;
  },

  toggleCollapsed(dir) {
    const c = { ...get().collapsed };
    if (c[dir]) delete c[dir];
    else c[dir] = true;
    set({ collapsed: c });
    persistCollapsed(c);
  },

  collapseAll() {
    /*
     * R7-3：折叠按「真目录树」里的每一层来算，不再用 `f.dir`。
     *
     * `f.dir` 是 `a/b/c` 这种完整相对目录名，`groupFiles` 时代每层
     * 都能折；换成多级树之后，中间层 `a`、`a/b` 也要能折 —— 只用
     * 文件的完整 dir 会漏掉所有「自己不含文件、只含子目录」的层。
     */
    const c: Record<string, true> = {};
    for (const d of allDirPaths(buildDirTree(get().files, get().sortBy))) c[d] = true;
    set({ collapsed: c });
    persistCollapsed(c);
  },

  expandAll() {
    set({ collapsed: {} });
    persistCollapsed({});
  },

  expandDirs(dirs) {
    if (dirs.length === 0) return;
    const c = { ...get().collapsed };
    let changed = false;
    for (const d of dirs) {
      if (c[d]) {
        delete c[d];
        changed = true;
      }
    }
    if (!changed) return;
    set({ collapsed: c });
    persistCollapsed(c);
  },

  groups() {
    return groupFiles(get().files);
  },

  ordered() {
    return orderedFiles(get().files);
  },

  find(path) {
    return get().files.find((f) => f.path === path);
  },

  setSortBy(mode) {
    set({ sortBy: mode });
  },
}));
