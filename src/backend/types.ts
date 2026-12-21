/**
 * Backend 适配接口。
 *
 * 硬性规则（架构文档 §4.3）：组件**只能**通过这里访问后端。
 * 这样外壳可以从 Tauri 换成 Electron / 纯浏览器 mock，前端代码不用改。
 *
 * 所有错误统一抛 `BackendError`（含中文 message），由 UI 层 toast 展示。
 */

/**
 * 统一的错误形状
 *
 * `code` 是稳定错误码（`conflict` / `needs_confirm` / `io` …），
 * `kind` 只有 `needs_confirm` 才有值，
 * `conflict` 只有 `conflict` 才有值 —— 里面是保存冲突的完整现场。
 */
export class BackendError extends Error {
  readonly code: string;
  readonly kind?: string;
  /** P1-5：冲突详情。以前它被 stringify 进 message，现在是一等字段。 */
  readonly conflict?: SaveConflict;
  /**
   * P1-7：确认提示的补充信息。
   *
   * 只有 `kind === 'largeDirectory'` 才带（里面有估算文件数和目录路径），
   * 其它确认类错误该字段为 `undefined` —— 所以判断要用
   * `err.detail?.fileCount`，不能假设它一定存在。
   */
  readonly detail?: ConfirmDetail;
  constructor(
    code: string,
    message: string,
    kind?: string,
    conflict?: SaveConflict,
    detail?: ConfirmDetail,
  ) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
    this.kind = kind;
    this.conflict = conflict;
    this.detail = detail;
  }
}

/** 把任意抛出的东西收敛成 BackendError */
export function toBackendError(e: unknown): BackendError {
  if (e instanceof BackendError) return e;
  if (typeof e === 'object' && e !== null) {
    const o = e as Record<string, unknown>;
    const msg = typeof o.message === 'string' ? o.message : undefined;
    const code = typeof o.code === 'string' ? o.code : 'unknown';
    if (msg) {
      return new BackendError(
        code,
        msg,
        typeof o.kind === 'string' ? o.kind : undefined,
        readConflict(o.conflict),
        readDetail(o.detail),
      );
    }
  }
  if (e instanceof Error) return new BackendError('unknown', e.message);
  return new BackendError('unknown', String(e));
}

/**
 * 从 IPC 错误载荷里取出确认提示的补充信息（P1-7）。
 *
 * 后端只给 `largeDirectory` 带 `detail`（`encodingLossy` / `dangerousFile`
 * 没有这个字段），所以这里认不出来就返回 undefined —— 调用方据此显示
 * 「不确定有多少文件」的保守文案，而不是崩在 `undefined.fileCount`。
 * 同样同时认对象和 JSON 字符串两种形态。
 */
function readDetail(raw: unknown): ConfirmDetail | undefined {
  if (!raw) return undefined;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (typeof obj !== 'object' || obj === null) return undefined;
  const d = obj as Record<string, unknown>;
  const fileCount = typeof d.fileCount === 'number' ? d.fileCount : undefined;
  const path = typeof d.path === 'string' ? d.path : undefined;
  if (fileCount === undefined && path === undefined) return undefined;
  return { fileCount, path };
}

/**
 * 从 IPC 错误载荷里取出冲突详情。
 *
 * 后端可能把 `conflict` 直接放进错误对象（Tauri 2 会保留自定义字段），
 * 也可能因为序列化路径不同而变成字符串 —— 两种都认，
 * 认不出来就返回 undefined，让调用方退回到"普通错误"的处理方式，绝不抛异常。
 */
function readConflict(raw: unknown): SaveConflict | undefined {
  if (!raw) return undefined;
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (typeof obj !== 'object' || obj === null) return undefined;
  const c = obj as Record<string, unknown>;
  const hash = typeof c.currentHash === 'string' ? c.currentHash : '';
  if (!hash) return undefined;
  const num = typeof c.currentMtime === 'number' ? c.currentMtime : 0;
  return {
    currentMtime: num,
    currentHash: hash,
    currentContent: typeof c.currentContent === 'string' ? c.currentContent : null,
    encoding: typeof c.encoding === 'string' ? c.encoding : 'utf-8',
    eol: typeof c.eol === 'string' ? c.eol : 'lf',
  };
}

/* ------------------------------------------------------------------ 类型 */

export interface AppInfo {
  name: string;
  version: string;
  dataDir: string;
  portable: boolean;
  schemaVersion: number;
}

/** 根目录信息 */
export interface RootInfo {
  id: string;
  path: string;
  name: string;
  fileCount: number;
}

/** 命名工作区（P0-3） */
export interface WorkspaceInfo {
  id: string;
  name: string;
  roots: RootInfo[];
  lastUsedAt: number;
}

/** 切换工作区的结果；`missing` 是库里记着但磁盘上已找不到的根（U 盘没插、目录被删） */
export interface SwitchResult {
  roots: RootInfo[];
  missing: string[];
}

/** 文件树条目 */
export interface FileEntry {
  path: string;
  rel: string;
  name: string;
  dir: string;
  size: number;
  mtime: number;
  title: string;
  isMd: boolean;
  ext: string;
}

export interface TreeResult {
  rootId: string;
  files: FileEntry[];
  truncated: boolean;
}

/**
 * 后台扫描的进度事件载荷（P1-7，架构文档 §5.2 的 `scan-progress`）。
 *
 * 后端每 ≥120ms 推一次，扫完再推一次 `done: true`。
 * 没有 `total`：大目录下先数一遍文件数再扫等于白扫一遍，
 * 只报「已经扫到多少」就够画进度条了（进度条走不确定态动画）。
 */
export interface ScanProgress {
  rootId: string;
  jobId: string;
  /** 到目前为止扫到的文件数 */
  scanned: number;
  done: boolean;
}

/** 一个待办 */
export interface TaskView {
  line: number;
  checked: boolean;
}

/** 读到的文档 */
export interface DocRead {
  path: string;
  content: string;
  mtime: number;
  mtimeMs: number;
  hash: string;
  size: number;
  encoding: string;
  bom: boolean;
  eol: 'lf' | 'crlf' | 'cr';
  tasks: TaskView[];
  standalone: boolean;
  /**
   * 探测时有字节解不出来（已经用 `U+FFFD` 顶上）。
   *
   * 第三轮审计 P0-3：带 BOM 却含非法字节的文件以前会被 `from_utf8_lossy`
   * 静默塞满替换字符，用户看到「」以为笔记坏了，一保存就永久烧进文件。
   * 界面据此显示警告，保存前二次确认。
   */
  lossy: boolean;
}

export type ScanMode = 'md' | 'all';

/** 后端接口契约：所有 UI 只认这个。 */
export interface Backend {
  /** 后端类型标识，方便调试 */
  readonly kind: string;

  /* ---- 基础 ---- */
  backendReady(): Promise<boolean>;
  appInfo(): Promise<AppInfo>;

  /* ---- 对话框 ---- */
  dialogOpenFolder(): Promise<string | null>;
  dialogOpenFiles(): Promise<string[]>;

  /* ---- 工作区 ---- */
  rootAdd(path: string, confirm?: boolean): Promise<RootInfo>;
  rootRemove(rootId: string): Promise<boolean>;
  rootList(): Promise<RootInfo[]>;

  /* ---- 命名工作区（P0-3） ---- */
  /** 列出所有保存过的工作区（按最近使用排序） */
  workspaceList(): Promise<WorkspaceInfo[]>;
  /** 保存当前工作区（覆盖同一条记录）；传 name 则顺带改名 */
  workspaceSave(name?: string): Promise<WorkspaceInfo>;
  /**
   * 用当前根目录组**另存为新工作区**（P1-6）。
   *
   * 和 `workspaceSave` 的区别是关键：`workspaceSave` 是 upsert，传新名字只会把
   * 当前这条改名，库里始终只有一条记录，做不出「多个命名工作区」。
   * 这里会真的多出一行，并把它变成当前工作区。
   */
  workspaceCreate(name: string): Promise<WorkspaceInfo>;
  /** 切换到某个保存的工作区，返回可用的根与磁盘上已丢失的根 */
  workspaceSwitch(workspaceId: string): Promise<SwitchResult>;
  /**
   * 删除一个保存的工作区（P1-6）。
   *
   * 返回 `false` 表示库里本来就没有这条（重复点击）。
   * 删除「当前正在用的那个」会被后端拒掉 —— 先切走再删。
   */
  workspaceDelete(workspaceId: string): Promise<boolean>;

  /* ---- 文件树 ---- */
  treeList(rootId: string, mode?: ScanMode): Promise<TreeResult>;
  treeListPath(path: string, mode?: ScanMode): Promise<TreeResult>;
  /**
   * 后台异步扫描（P1-7）。
   *
   * 和 `treeList` 的区别：`treeList` 是同步的，二十万文件的目录会让
   * 主线程和 IPC 一起卡住几十秒，用户只看到「未响应」。这里走
   * `spawn_blocking`，扫描过程中用 `scan-progress` 事件上报进度，
   * 调用方随时可以用 `scanCancel(jobId)` 把它停掉。
   *
   * `maxDepth` 是「往下钻几层」：`0` 只列直属文件，`undefined` 不限制。
   * `jobId` 由调用方生成（要能对上 `scan-progress` 与 `scanCancel`）。
   */
  treeScan(args: {
    rootId: string;
    mode?: ScanMode;
    maxDepth?: number;
    jobId: string;
  }): Promise<TreeResult>;
  /** 取消一次后台扫描（P1-7）。返回 true 表示确实找到了这个作业并发了取消信号。 */
  scanCancel(jobId: string): Promise<boolean>;

  /* ---- 文档 ---- */
  docRead(path: string): Promise<DocRead>;
  /** 把某个文件加入 standalone 白名单（单独打开、不在任何根目录下） */
  fileAllowStandalone(path: string): Promise<string>;

  /**
   * 收回一个单独打开文件的授权（第三轮审计 P0-1 的生命周期吊销）。
   *
   * 在**最后一个**引用这篇独立文件的标签关闭时调用。后端会连带收回它的父目录
   * （仅当该目录下再没有别的独立文件在用）与 `asset://` 的额外放行条目。
   * 返回 `true` 表示确实收回了一条授权；文件在某个工作区根下时返回 `false`
   * （那种情况由移除根的流程负责）。
   */
  fileRevokeStandalone(path: string): Promise<boolean>;

  /**
   * 把磁盘绝对路径转换成 WebView 能加载的资源 URL（P0-2）。
   *
   * Tauri 下走 `convertFileSrc`（asset 协议）；mock/浏览器下原样返回，
   * 让 `<img src>` 至少在开发态不报错。调用方必须保证路径已经过
   * `ScopeGuard` 授权，否则 Tauri 会返回 403（这是期望行为）。
   */
  assetUrl(absPath: string): string;

  /* ---- 启动参数 ---- */
  startupPaths(): Promise<string[]>;

  /* ---- 搜索 ---- */
  searchQuery(args: {
    rootId: string;
    q: string;
    scope?: SearchScope;
    opts?: SearchOptions;
    current?: string;
  }): Promise<SearchResult>;
  backlinksGet(rootId: string, path: string): Promise<BacklinkRef[]>;

  /* ---- 进度 ---- */
  progressGet(path: string): Promise<ProgressRecord | null>;
  progressPatch(args: {
    path: string;
    ratio?: number;
    read?: boolean;
    readsInc?: boolean;
    fingerprint?: string;
    /**
     * 第十五轮 F3：收藏。
     *
     * **不传 = 不改**。后端 `patch_progress` 只更新非 `None` 字段，
     * 所以点收藏（只传 `starred`）不会把阅读进度清零 —— 这一点有
     * `starring_does_not_clobber_reading_progress` 单测钉住。
     */
    starred?: boolean;
  }): Promise<ProgressRecord>;
  progressAll(): Promise<ProgressRecord[]>;

  /* ---- 最近 ---- */
  recentList(limit?: number): Promise<RecentRecord[]>;
  recentPush(kind: 'file' | 'folder', path: string): Promise<RecentRecord[]>;
  recentRemove(kind: 'file' | 'folder', path: string): Promise<RecentRecord[]>;
  recentPin(kind: 'file' | 'folder', path: string, pinned: boolean): Promise<RecentRecord[]>;

  /* ---- UI 偏好 / 会话 ---- */
  uiGetAll(): Promise<Record<string, unknown>>;
  /** 读单个偏好键（任意键，不受 uiGetAll 白名单限制） */
  uiGet(key: string): Promise<unknown>;
  uiSet(key: string, value: unknown): Promise<void>;
  sessionGet(): Promise<Record<string, unknown> | null>;
  sessionSet(value: Record<string, unknown>): Promise<void>;

  /* ---- 待办 ---- */
  taskToggle(args: {
    path: string;
    line: number;
    expectedLineText?: string;
    checked: boolean;
  }): Promise<TaskToggleResult>;

  /* ---- 批注 ---- */
  annList(path: string): Promise<Annotation[]>;
  annAdd(path: string, ann: AnnInput): Promise<Annotation>;
  annUpdate(id: string, patch: { note?: string; color?: string }): Promise<Annotation>;
  annDelete(id: string): Promise<boolean>;
  annClear(path: string): Promise<number>;
  annCounts(): Promise<Record<string, number>>;
  annExport(path: string): Promise<string>;

  /* ---- 第十五轮：全库批注 / 文件管理 / 粘贴图片 ---- */
  /**
   * 全库批注（F3「全库」聚合视图）。按 `updatedAt` 倒序，`limit` 默认 200、上限 2000。
   */
  annListAll(limit?: number): Promise<Annotation[]>;
  /**
   * 新建 Markdown 文件（F1）。
   *
   * `fileName` 不带 Markdown 后缀时后端自动补 `.md`；已存在则报错，**绝不覆盖**。
   * 返回规范化后的绝对路径（正斜杠、盘符大写）。
   */
  fsCreateFile(args: {
    dirPath: string;
    fileName: string;
    initialContent?: string;
  }): Promise<string>;
  /**
   * 同目录改名（F1），并把 SQLite 里的进度 / 批注 / 最近记录整体搬到新路径。
   *
   * 只允许改**文件名**，不能借机移动目录（名字里含分隔符会被后端拒绝）。
   */
  fsRenameFile(args: { oldPath: string; newName: string }): Promise<RenameResult>;
  /**
   * 移入系统回收站（F1）。**不是硬删除** —— 后端走 Win32 `SHFileOperationW`。
   *
   * 只支持单个文件；返回被移走的文件原来的绝对路径。
   */
  fsTrashFile(path: string): Promise<string>;
  /**
   * 把编辑态粘贴进来的图片落到文档同级 `assets/`（F4）。
   *
   * 只接受 PNG / JPEG / WebP / GIF（**SVG 一律拒绝**，它能带脚本）；
   * `dataBase64` 可以带 `data:image/...;base64,` 前缀。
   */
  docSavePastedImage(args: {
    docPath: string;
    mime: string;
    dataBase64: string;
  }): Promise<PastedImageResult>;

  /* ---- 第十六轮 R16-5：防崩溃草稿（只进应用私有 SQLite） ---- */
  /**
   * 写一条未保存草稿。
   *
   * 语义是「尽力而为」：正文超过 10 MiB 后端会直接拒绝（`invalid_path`），
   * 调用方**应当** `.catch()` 吞掉 —— 暂存失败绝不能打断用户打字。
   *
   * `baseMtime` / `baseHash` 记的是「这段草稿基于哪个磁盘版本」，恢复时用来
   * 判断磁盘文件是否已被外部改动（不同就提示「磁盘文件此后已被外部改动」）。
   */
  draftSave(input: {
    path: string;
    content: string;
    baseMtime: number;
    baseHash: string;
  }): Promise<void>;
  /** 读一条草稿；没有草稿返回 `null`（正常情况，不是错误）。 */
  draftGet(path: string): Promise<DraftRecord | null>;
  /** 删掉一条草稿，返回是否真的删掉了。保存 / 还原 / 丢弃修改三个出口都会调。 */
  draftDelete(path: string): Promise<boolean>;

  /* ---- 第十六轮 R16-6：新建文件夹 ---- */
  /**
   * 在 `parentDir` 下新建一个空文件夹（**不会补 `.md`**）。
   *
   * 返回新目录的绝对路径。注意它不会立刻出现在侧栏目录树里 —— 树是从
   * Markdown 文件列表反推的，空目录天然不在。
   */
  fsCreateDir(input: { parentDir: string; name: string }): Promise<{ path: string }>;

  /* ---- 保存 / 历史 ---- */
  docSave(args: SaveArgs): Promise<SaveResult>;
  historyList(path: string): Promise<BackupEntry[]>;
  historyRead(file: string): Promise<string>;

  /* ---- 文件监听（M6） ---- */
  /**
   * 开始监听工作区全部根目录。
   *
   * `standalonePath`（R11 P7-BE）：当前打开的那个**不在任何根里的单文件**。
   * 双击桌面 `.md` 打开时它不属于任何工作区，以前外部编辑器一改就没事件，
   * 表现为「单文件打开时实时同步完全无效」。后端会先用 `ScopeGuard`
   * 校验这条路径确实被授权过，再以**非递归**方式挂到它父目录上
   * （绝不递归监听整个桌面/下载目录）。
   */
  watchStart(rootId: string, standalonePath?: string): Promise<boolean>;
  watchStop(): Promise<boolean>;
  watchPoll(): Promise<FsChangeBatch | null>;
  /**
   * P1-2：后端把攒下的一批变化主动推成 `fs-changed` 事件（架构 §4.4）。
   * 返回推出去的条数，0 表示没变化。前端定时调用它代替纯轮询读返回值。
   */
  watchPump(): Promise<number>;
  watchNoteSelfWrite(path: string): Promise<boolean>;
  watchStatus(): Promise<WatchStatus>;

  /* ---- 旧版迁移（M8 / N08） ---- */
  /**
   * 探测旧版 `_tools/state/state.json` 是否存在。
   *
   * 有工作区时只扫工作区根目录；**没有工作区时退回默认位置探测**
   * （程序目录及上一级、当前目录、用户主目录/文档/桌面往下两层）。
   * 全新安装的用户恰恰最可能是从旧 `.bat` 迁过来的（审计 P2-1）。
   */
  migrateProbe(): Promise<MigrateProbe>;
  /** 执行导入；可重复调用，已导入的不会重复写 */
  migrateRun(): Promise<MigrateReport>;
  /**
   * 从用户显式指定的文件夹导入。
   *
   * 自动探测只看「常见位置」，笔记放别处时找不到。设置页的手动导入走这条。
   * 这个目录**只用于读**，不会进工作区、不加 asset 白名单、不写任何文件。
   */
  migrateRunFrom(root: string): Promise<MigrateReport>;

  /* ---- 改名/移动后的重新关联（M8 / N07） ---- */
  /**
   * 查这个路径有没有改名前的旧记录可迁移。
   * 只返回候选，不会自动迁移——改名可能只是巧合，合并错了会毁数据。
   */
  relinkCandidates(path: string): Promise<RelinkCandidate[]>;
  /** 用户确认后执行迁移 */
  relinkApply(from: string, to: string): Promise<RelinkApplyResult>;
  /** 列出孤儿记录（有批注/进度但文件已不在工作区） */
  relinkOrphans(): Promise<RelinkOrphans>;
  /**
   * 清理孤儿记录（P1-4）。
   *
   * `paths` 为空数组 = 清理全部孤儿。后端会**再核一遍**活文件集合，
   * 传进来的活文件路径会被忽略，所以这里不会因为界面列表过期而误删。
   */
  relinkOrphanClean(paths: string[]): Promise<RelinkCleanResult>;

  /* ---- N09 文件关联 ---- */
  /** 查询当前系统里的文件关联状态 */
  fileAssocStatus(): Promise<FileAssocStatus>;
  /** 注册文件关联（只写 HKCU，不需要管理员权限） */
  fileAssocRegister(): Promise<FileAssocStatus>;
  /** 撤销文件关联 */
  fileAssocUnregister(): Promise<FileAssocStatus>;
  /** 把本应用设为某个扩展名的默认打开方式 */
  fileAssocSetDefault(ext: string): Promise<FileAssocStatus>;

  /* ---- N12 资源管理器右键菜单 ---- */
  /** 查询右键菜单注册状态（文件/文件夹/空白处三类） */
  shellContextMenuGet(): Promise<ShellMenuStatus>;
  /** 开关右键菜单 */
  shellContextMenuSet(enabled: boolean): Promise<ShellMenuStatus>;

  /* ---- P0-1 链接分流 ---- */
  /**
   * 用系统默认程序打开外链或本地文件。
   *
   * 本地路径必须已在工作区内（或已 `fileAllowStandalone`），否则后端抛
   * `outside_workspace`。外链只允许 http/https/mailto/tel。
   * 危险扩展名会抛 `needs_confirm`（`kind === 'dangerousFile'`），
   * 用户确认后带 `confirmed: true` 重调。
   */
  shellOpen(target: string, confirmed?: boolean): Promise<string>;
  /** 在资源管理器里选中这个文件/文件夹 */
  shellReveal(path: string): Promise<string>;
  /**
   * 查询扩展名危险性。
   *
   * 前端 `link.ts` 里也有一份 `DANGEROUS_EXTS`，但那份只是**提前提示**用的
   * 提示表，判定以后端为准（后端被改坏才有绕过的可能，而前端被改坏不会）。
   */
  shellExtInfo(path: string): Promise<ShellExtInfo>;

  /* ---- R6-1：安全原生导出通道 ---- */
  /**
   * 导出文本（HTML / Markdown / SVG）到用户**在系统另存为对话框里亲手选的**路径。
   *
   * 为什么不是 `writeFile(path, content)`：前端一旦能指定落盘路径，一次 XSS
   * 就能覆盖任意系统文件。这里的契约是「前端给建议文件名 + 白名单后缀 + 内容，
   * 路径由用户在 OS 原生窗口里决定」，见 `src-tauri/src/export.rs` 模块注释。
   *
   * 用户在对话框里点取消时返回 `{ saved: false, path: null, bytes: 0 }` ——
   * 取消不是错误，调用方据此决定是否提示。
   */
  exportSaveText(args: {
    title: string;
    defaultName: string;
    ext: 'html' | 'md' | 'svg';
    content: string;
  }): Promise<ExportSaveResult>;
  /**
   * 导出二进制（当前仅 PNG）到用户选定的路径。
   *
   * `base64` 是不带 `data:` 前缀的裸 Base64（PNG 内容），后端会校验 PNG 魔数。
   */
  exportSaveBinary(args: {
    title: string;
    defaultName: string;
    ext: 'png';
    base64: string;
  }): Promise<ExportSaveResult>;
  /**
   * 把工作区里某个文件的**原始字节**逐字节另存。
   *
   * 用于「导出 Markdown 原文」：不走 `docRead()` 的解码再编码，否则
   * GB18030 / Shift_JIS / UTF-16 的笔记会被洗成 UTF-8，用户拿到的
   * 已不是原文。路径必须在作用域内（工作区根或独立打开列表）。
   */
  exportCopySource(args: {
    title: string;
    defaultName: string;
    srcPath: string;
  }): Promise<ExportSaveResult>;

  /* ---- R7-2：本机文件夹浏览（纯只读，不产生任何权限） ---- */
  /**
   * 本机浏览的根列表：常用位置（桌面/文档/下载/主目录）+ 各本地磁盘。
   *
   * 这两条命令只「列名字」，绝不调 `add_root` / `file_allow_standalone` /
   * `asset::allow_dir` —— 浏览本身不授予任何访问权（见
   * `src-tauri/src/browse.rs` 模块注释）。真正要打开某篇时仍走
   * `fileAllowStandalone`，加工作区仍走 `rootAdd`。
   */
  fsBrowseRoots(): Promise<BrowseRoot[]>;
  /**
   * 列一层目录。
   *
   * `showAll` 为假（默认）时只列目录与 Markdown 文件、并跳过 `node_modules`
   * 这类重量级目录；为真时列全部文件（前端把非 md 的置灰）。
   * 单层最多 2000 项，超出用 `truncated` 如实告知。
   */
  fsBrowseDir(args: { path: string; showAll?: boolean }): Promise<BrowseDirResult>;
  /**
   * 在资源管理器里选中一个路径（R11 S6-BE）。
   *
   * 与 `shellReveal` 的区别是**不过 `ScopeGuard`**：这条命令的用途就是给
   * 「本机」面板、未进工作区的「最近打开」条目做右键菜单，那些路径本来
   * 就没被授权给 `ScopeGuard`，走 `shellReveal` 只会得到 `OutsideWorkspace`。
   *
   * 代价与边界：它只调 `reveal_item_in_dir`（弹资源管理器并高亮），
   * **不读内容、不执行、不给 `ScopeGuard`/`asset://` 加任何权限**；
   * 后端还会拒空串、UNC 路径与不存在的路径。
   */
  browseReveal(path: string): Promise<string>;
  /**
   * 用指定外部编辑器打开一个文件（R11 S6-BE）。
   *
   * `editor` 为空时走系统原生「打开方式」对话框（`rundll32`），
   * 彻底规避「把本应用设成 `.md` 默认程序 → 外部打开又跳回自己」的自循环。
   *
   * 安全边界在后端：危险扩展名（`.exe`/`.bat`/`.ps1`…）一律拒绝，
   * `editor` 里出现 `\0 & | > < ; \n` 也拒绝，启动方式是
   * `Command::new(prog).arg(path)` **逐参传递**，绝不 `cmd /c` 拼串。
   */
  shellOpenWith(args: { path: string; editor?: string }): Promise<string>;
  /**
   * 让窗口标题栏跟着主题走（§5 三套色板）。
   *
   * `light` / `sepia` 时把原生标题栏切成浅色，否则深色主题下顶部会突兀地
   * 挂一条白色系统栏。要 `core:window:allow-set-theme` 权限。
   */
  setWindowTheme(theme: 'light' | 'dark' | 'sepia'): Promise<void>;
  /**
   * 窗口置顶 / 取消置顶（R11 S1，`Alt+T`）。
   *
   * 要 `core:window:allow-set-always-on-top` 权限。**故意不落库**——
   * 状态只活在 `App.tsx` 的组件 state 里：重启后自动取消置顶，
   * 免得用户上次开着置顶、下次开机发现有个窗口压在所有程序上还找不出原因。
   */
  setAlwaysOnTop(on: boolean): Promise<void>;

  /* ---- 事件 ---- */
  /** 订阅事件，返回取消函数 */
  on(event: string, handler: (payload: unknown) => void): () => void;
  /**
   * 订阅**原生拖放**事件（P0-3），返回取消函数。
   *
   * 不能用 `on('tauri://drag-drop')` 代替：Tauri v2 把拖放的四个阶段拆成
   * 独立事件，裸的 `tauri://drag-drop` 载荷只有 `{paths, position}`，
   * 没有 `type` 字段，靠它判断 enter/over/leave/drop 永远不成立。
   * 这里由 Backend 用 `getCurrentWebview().onDragDropEvent` 补齐 `type`
   * （架构文档 §4.3：`@tauri-apps/api` 只许 `src/backend/` 引）。
   */
  onDragDrop(handler: (e: NativeDragEvent) => void): () => void;
  /**
   * 订阅**窗口关闭请求**（P0-5），返回取消函数。
   *
   * handler 可以返回 Promise；在它 resolve 之前窗口不会关闭。
   * 返回 `false`（或抛错）表示「拦下这次关闭」——用于有未保存修改时
   * 让用户先选择保存/丢弃/取消。
   *
   * 为什么必须有这一层：WebView 里的 `beforeunload` 在 Tauri 下只能弹
   * 浏览器原生的英文确认框，既不能保存也不能丢弃。真正的关闭请求必须
   * 由 Rust 侧的 window event 拦，所以这同样只能走 `src/backend/`
   * （架构文档 §4.3）。
   */
  onCloseRequested(handler: () => Promise<boolean> | boolean): () => void;
  /**
   * 切换窗口全屏（P1-3，F11）。
   *
   * 为什么不用浏览器的 `document.documentElement.requestFullscreen()`：
   * 那只是让 WebView 内容铺满**窗口**，窗口本身的标题栏还在，
   * 用户在 Windows 上按 F11 期待的是整个窗口进入全屏（标题栏消失）。
   * 只有 `getCurrentWindow().setFullscreen()` 能做到，所以这一层必须走
   * `src/backend/`（架构文档 §4.3）。返回切换后的实际状态。
   */
  toggleFullscreen(): Promise<boolean>;
  /** 当前是否全屏（P1-3）。 */
  isFullscreen(): Promise<boolean>;
}

/**
 * 原生拖放的四个阶段（P0-3）。
 *
 * 与 Tauri 的 `DragDropEvent` 一致，但去掉了物理坐标——界面只用它在
 * 窗口上显示一层「松手即可打开」的提示，不需要知道光标位置。
 */
export type NativeDragEvent =
  | { type: 'enter'; paths: string[] }
  | { type: 'over' }
  | { type: 'drop'; paths: string[] }
  | { type: 'leave' };

/** 扩展名信息（P0-1） */
export interface ShellExtInfo {
  /** 小写、不含点；没有扩展名时为空串 */
  ext: string;
  /** 是否属于危险类型（脚本/可执行/安装包/快捷方式） */
  dangerous: boolean;
}

/* ---------------------- R7-2：本机文件夹浏览 ---------------------- */

/** 本机浏览的一个入口（常用位置或磁盘） */
export interface BrowseRoot {
  /** 显示名：`桌面` / `文档` / `下载` / `主目录` / `本地磁盘 (D:)` */
  name: string;
  /** 绝对路径（正斜杠） */
  path: string;
  /** `home` / `known` / `drive`，前端用来分组 */
  kind: 'home' | 'known' | 'drive';
}

/** 目录里的一个条目 */
export interface BrowseEntry {
  name: string;
  /** 绝对路径（正斜杠） */
  path: string;
  isDir: boolean;
  /** 能不能渲染（只有文件有意义；目录恒为假） */
  isMd: boolean;
  /** 字节数；目录为 0（不去 stat 每个子项） */
  size: number;
  /** 修改时间（毫秒时间戳）；取不到为 0 */
  mtime: number;
}

/** 列一层目录的结果 */
export interface BrowseDirResult {
  path: string;
  /** 盘符根时为 null */
  parent: string | null;
  entries: BrowseEntry[];
  /** 是否因为上限（2000 项）被截断 */
  truncated: boolean;
}

/**
 * 原生导出结果（R6-1）。
 *
 * `saved === false` 表示用户在另存为对话框里点了取消 —— 不是错误，
 * 调用方不该弹红色 toast，也不该当成失败重试。
 */
export interface ExportSaveResult {
  saved: boolean;
  /** 落盘路径（正斜杠，与其它 IPC 出口一致）；取消时为 null */
  path: string | null;
  bytes: number;
}

/** 单个扩展名的关联状态 */
export interface FileAssocExt {
  ext: string;
  /** 是不是「双击默认打开」的那个程序 */
  isDefault: boolean;
  /** 在不在「打开方式」列表里 */
  inOpenWith: boolean;
}

/** 右键菜单单项状态（N12） */
export interface ShellMenuTarget {
  /** file | directory | background */
  id: string;
  label: string;
  enabled: boolean;
}

/** 右键菜单总状态（N12） */
export interface ShellMenuStatus {
  /** 只有 Windows 支持 */
  supported: boolean;
  /** 三类是否都已注册 */
  enabled: boolean;
  label: string;
  exe: string;
  targets: ShellMenuTarget[];
}

/** 文件关联总状态（N09） */
export interface FileAssocStatus {
  /** 当前平台是否支持（只有 Windows 支持） */
  supported: boolean;
  /** 是否已经把我们注册进去了 */
  registered: boolean;
  progId: string;
  /** 当前 exe 路径，设置页用来提示用户 */
  exe: string;
  /** 各扩展名的状态 */
  extensions: FileAssocExt[];
  /** 支持的扩展名清单 */
  supportedExts: string[];
}

/* ---------------------------- M3 新增类型 ---------------------------- */

/** 搜索命中 */
export interface SearchHit {
  line: number;
  text: string;
  /** [start, end) 的字节区间，供前端高亮 */
  ranges: Array<[number, number]>;
}

export interface FileHits {
  path: string;
  rel: string;
  name: string;
  title: string;
  nameHit: boolean;
  count: number;
  hits: SearchHit[];
}

export interface SearchResult {
  q: string;
  total: number;
  truncated: boolean;
  files: FileHits[];
  terms: string[];
}

export type SearchScope = 'root' | 'workspace' | 'file';

export interface SearchOptions {
  regex?: boolean;
  wholeWord?: boolean;
  limit?: number;
  perFile?: number;
}

/** 反向链接 */
export interface BacklinkRef {
  sourcePath: string;
  sourceRel: string;
  sourceName: string;
  title: string;
  line: number;
  text: string;
  kind: 'md' | 'wiki';
}

/** 进度记录 */
export interface ProgressRecord {
  path: string;
  ratio: number;
  read: boolean;
  reads: number;
  lastAt: number;
  fingerprint: string;
  /** 第十五轮 F3：收藏。老库里没有这一列，迁移时补 `0`，所以永远有值。 */
  starred: boolean;
}

/** 最近记录 */
export interface RecentRecord {
  kind: 'file' | 'folder';
  path: string;
  pinned: boolean;
  at: number;
}
/* ---------------------------- M4 新增类型 ---------------------------- */

/** 待办切换结果 */
export interface TaskToggleResult {
  mtime: number;
  mtimeMs: number;
  hash: string;
  tasks: TaskView[];
  lineText: string;
  backup: string;
}

/** 一条批注 */
export interface Annotation {
  id: string;
  path: string;
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  lineHint: number;
  note: string;
  color: 'yellow' | 'green' | 'blue' | 'pink' | 'purple';
  createdAt: string;
  updatedAt: string;
}

/** 新增批注的入参 */
export interface AnnInput {
  exact: string;
  prefix?: string;
  suffix?: string;
  start?: number;
  lineHint?: number;
  note?: string;
  color?: string;
}

/** 一条历史备份 */
export interface BackupEntry {
  file: string;
  at: string;
  atMs: number;
  size: number;
}

/* ---------------------- 第十五轮新增类型（F1 / F4） ---------------------- */

/** 重命名结果（F1）。`migratedAnns` 用于提示「并同步迁移 N 条批注」。 */
export interface RenameResult {
  oldPath: string;
  newPath: string;
  migratedAnns: number;
  migratedProgress: boolean;
}

/** 粘贴图片落盘结果（F4）。 */
export interface PastedImageResult {
  /** 图片的绝对路径（用于调试 / `asset://` 授权） */
  absPath: string;
  /** 可直接写进 Markdown 的相对路径，形如 `assets/笔记-20261126-180512.png` */
  relMarkdownPath: string;
}

/**
 * 一条未保存草稿（第十六轮 R16-5）。
 *
 * 只存在于应用私有 SQLite（`drafts` 表），**不落磁盘 `.md`**。
 * `baseHash` 与当前文档的 `hash` 不一致时，说明磁盘文件在草稿产生后被
 * 外部改动过，恢复条要额外提示一句。
 */
export interface DraftRecord {
  /** 归一化路径键（斜杠统一、盘符大写） */
  path: string;
  /** 草稿正文 */
  content: string;
  /** 草稿基线：磁盘文件的修改时间（**秒**，与 `DocRead.mtime` 同单位） */
  baseMtime: number;
  /** 草稿基线：磁盘文件的内容哈希 */
  baseHash: string;
  /** 草稿最后写入时间（Unix 毫秒） */
  updatedAt: number;
}

/* ---------------------------- M5 新增类型 ---------------------------- */

/** 保存结果 */
export interface SaveResult {
  ok: boolean;
  mtime: number;
  mtimeMs: number;
  hash: string;
  bytes: number;
  backup: string;
  unchanged: boolean;
  tasks: TaskView[];
  /** 写盘后磁盘上实际的编码名（P1-5：另存为 UTF-8 之后界面要跟着变） */
  encoding: string;
  /** 写盘后磁盘上实际的换行符 */
  eol: string;
  /** 写盘后磁盘上是否有 BOM */
  bom: boolean;
}

/**
 * 保存冲突信息（P1-5：后端以 `conflict` 错误码 + 结构化载荷返回）。
 *
 * 以前它被 `JSON.stringify` 塞进 `Error.message`，前端正则抠出来 ——
 * 报错文本里出现别的花括号就解析失败。现在是 `BackendError.conflict`。
 */
export interface SaveConflict {
  currentMtime: number;
  currentHash: string;
  currentContent: string | null;
  encoding: string;
  eol: string;
}

/** 保存参数 */
export interface SaveArgs {
  path: string;
  content: string;
  baseMtime?: number;
  baseHash?: string;
  force?: boolean;
  allowUtf8Fallback?: boolean;
}

/**
 * 确认提示的补充信息（P1-7）。
 *
 * 只有一个用途：把「这个目录里有 2 万多个文件」说成具体数字，
 * 而不是让用户面对一句「目录很大」自己猜。两个字段都可能是
 * `undefined`（老后端 / 别的确认类型），判断时要用 `?.`。
 */
export interface ConfirmDetail {
  /** 估算的文件数（只数到阈值 +1 就停，所以是「至少这么多」） */
  fileCount?: number;
  /** 相关目录（正斜杠形式，与其它 IPC 出口一致） */
  path?: string;
}

/** 一条历史备份（M5 复用 M4 的定义，这里补全字段） */
/* ---------------------------- M6 新增类型 ---------------------------- */

/** 一条文件变化 */
export interface FsChange {
  kind: 'created' | 'modified' | 'removed' | 'renamed';
  rel: string;
  path: string;
}

/** 一批文件变化 */
export interface FsChangeBatch {
  created: FsChange[];
  modified: FsChange[];
  removed: FsChange[];
  renamed: FsChange[];
}

export interface WatchStatus {
  watching: boolean;
  /** 首个监听根（兼容旧调用方） */
  root: string | null;
  /** P1-2：全部监听根（多根工作区） */
  roots?: string[];
}

/* ---------------------------- M8 新增类型 ---------------------------- */

/** 旧版数据探测结果（N08 + 审计 P2-1）。 */
export interface MigrateProbe {
  /** 是否找到了旧状态文件 */
  found: boolean;
  /** 旧状态文件路径（展示给用户） */
  source: string | null;
  /** 旧记录里的相对路径该拼到哪个目录下。
   *  没打开工作区时它来自默认探测，前端会把它显示出来。 */
  root: string | null;
  /** 是不是「没有工作区、靠默认探测」找到的。
   *  前端据此把文案从「检测到」换成「在你电脑上找到了」，并在设置页
   *  提示用户可以用「选择旧版笔记文件夹…」手动指定。 */
  fromDefaultProbe: boolean;
}

/** 旧版数据导入结果（N08）。后端只读旧文件，绝不改写。 */
export interface MigrateReport {
  /** 是否找到了旧状态文件 */
  found: boolean;
  /** 旧状态文件路径（展示给用户） */
  source: string;
  progressImported: number;
  recentImported: number;
  annotationsImported: number;
  historyFilesCopied: number;
  /** 文件已不存在等原因跳过 */
  progressSkipped: number;
  annotationsSkipped: number;
  /** 跳过原因摘要，最多几条 */
  notes: string[];
}

/* ---------------------------- N07 重新关联 ---------------------------- */

/** 匹配依据，决定推荐强度 */
export type RelinkReason = 'sameNameAndContent' | 'sameContent' | 'sameName';

/** 一个可能属于当前文件的旧记录 */
export interface RelinkCandidate {
  /** 旧记录里的路径 */
  oldPath: string;
  /** 旧路径的文件名，展示用 */
  oldName: string;
  /** 该路径下有几条批注 */
  annCount: number;
  /** 是否有进度记录 */
  hasProgress: boolean;
  /** 旧进度（无进度时为 0） */
  ratio: number;
  /** 内容指纹是否一致 */
  fingerprintMatch: boolean;
  reason: RelinkReason;
}

export interface RelinkApplyResult {
  annotationsMoved: number;
  progressMoved: boolean;
  to: string;
}

export interface RelinkOrphanItem {
  path: string;
  name: string;
  annCount: number;
  hasProgress: boolean;
}

export interface RelinkOrphans {
  count: number;
  items: RelinkOrphanItem[];
}

/** `relinkOrphanClean` 的返回：两类记录分开计数，提示才说得清删了什么 */
export interface RelinkCleanResult {
  annotations: number;
  progress: number;
  paths: number;
}