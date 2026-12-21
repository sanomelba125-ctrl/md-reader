/**
 * 侧栏（F11 / F12 / F13 / F19；R7-3 重做）。
 *
 * 四个标签页：文件 / 本机 / 搜索 / 最近。
 *
 * 第七轮改掉的三件事（对应审计 §1.1 的前三个结构性缺口）：
 *
 *  1. **打开入口不再消失**。以前 `.side-root` 里 `roots.length === 0` 与
 *     `> 0` 是互斥的两套 UI：一旦加了根，「打开文件夹」按钮就被卸载，顶栏
 *     十几颗按钮里也没有第二处入口 —— 用户想再加一个文件夹**无路可走**。
 *     现在标题栏常驻「打开文件」与「命名工作区」，根选择器旁边常驻
 *     `.side-root-add` / `.side-root-rm`。
 *  2. **根有进有出**。`removeRoot` 与 `root_remove` 早就实现了，但界面上
 *     从来没有调用点。现在 `.side-root-rm` 接上了。
 *  3. **目录树不再拍平**。`groupFiles` 把 `a/b/c.md` 的 `dir` 当一整行渲染，
 *     三层结构看起来是三个互不相干的文件夹，折叠父目录也不连带子目录。
 *     现在用 `buildDirTree` 出真树，逐层缩进、逐层折叠。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { FileEntry, ProgressRecord, ScanMode, ScanProgress, WorkspaceInfo } from '@/backend';
import { stripMdExt } from '@/app/paths';
import { Icon } from '@/components/Icon';
import { allDirPaths, buildDirTree, type DirTreeNode, type TreeSortMode } from '@/stores/workspace';
import { LocalBrowser } from '@/features/sidebar/LocalBrowser';
import { SearchPanel } from '@/features/search/SearchPanel';
import { WorkspaceMenu } from '@/features/workspace/WorkspaceMenu';

export type SideTab = 'files' | 'browse' | 'search' | 'recent';

/**
 * R15-F3：文档筛选胶囊的四档。
 *
 * 只有四档是因为侧栏宽度有限（默认 260px），再多就得换下拉框 ——
 * 而筛选频次很高，下拉框要点两下才能看到结果。
 */
export type FileFilter = 'all' | 'unread' | 'annotated' | 'starred';

/** 胶囊的文案与顺序（顺序即渲染顺序，「全部」永远在最左） */
const FILE_FILTERS: Array<{ key: FileFilter; label: string; title: string }> = [
  { key: 'all', label: '全部', title: '显示所有 Markdown 文件' },
  { key: 'unread', label: '未读', title: '只显示还没读完的文件' },
  { key: 'annotated', label: '有批注', title: '只显示带批注的文件' },
  { key: 'starred', label: '收藏', title: '只显示收藏过的文件' },
];

/**
 * R11-S8：排序按钮上的单字标记与悬停说明。
 *
 * 单字是因为侧栏工具栏只有 40px 一点空间，写「名称」会把过滤框挤没；
 * 悬停 title 里给全称，第一次用也能看懂。
 */
const SORT_TAG: Record<TreeSortMode, string> = { name: '名', mtime: '时', size: '大' };
const SORT_TITLE: Record<TreeSortMode, string> = {
  name: '按名称',
  mtime: '按最近修改',
  size: '按文件大小',
};

export interface SidebarProps {
  roots: Array<{ id: string; path: string; name: string }>;
  activeRootId: string | null;
  files: FileEntry[];
  loading: boolean;
  collapsed: Record<string, true>;
  /**
   * R11-S8：文件排序方式（名称 / 最近修改 / 大小）。
   *
   * 由 App 从 `useUiStore.treeSort` 传下来并回写 —— 侧栏不直接连 ui store，
   * 是为了保持「侧栏只通过 props 说话」这个既有约定（它是纯展示组件，
   * 所有副作用都在 App 里，测试才好驱动）。
   */
  sortBy: TreeSortMode;
  onToggleSort: () => void;
  /**
   * R15-U3：批量展开当前文档的祖先链。
   *
   * 只展开传进来的目录，不碰用户手动折叠的其他分支。
   * 侧栏是纯展示组件，所以由 App 提供（它才连得到 workspace store）。
   */
  onExpandDirs: (dirs: string[]) => void;
  activePath: string | null;
  progress: Record<string, ProgressRecord>;
  /** path -> 批注数（F12 角标） */
  annCounts: Record<string, number>;
  recents: Array<{ kind: string; path: string; pinned: boolean; at: number }>;
  /** 当前文档相对路径 */
  currentRel: string | null;
  /**
   * P1-2：最近记录里哪些路径已经不存在了（用于置灰）。
   * 由调用方从 `files` 反查：文件不在当前根的树里、目录不是现存根。
   */
  missingRecent?: Record<string, true>;
  /**
   * P1-6：切换工作区后，库里记着但磁盘上已经找不到的根。
   *
   * 必须如实显示：用户切到「项目 A」却发现少了一个根，不给提示的话
   * 会以为是程序把文件夹弄丢了。这条提示只是「知道了」，不改工作区记录。
   */
  missingRoots?: string[];
  onDismissMissingRoots?: () => void;
  onSelectRoot: (id: string) => void;
  onAddFolder: () => void;
  onOpenFile: (f: FileEntry) => void;
  /**
   * R16-2：Alt+点击树里的 md，直接在右侧分栏打开。
   *
   * 不传则 Alt+点击退化成普通打开（老宿主不受影响）。
   */
  onOpenSplitFile?: (path: string) => void;
  onToggleCollapse: (dir: string) => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  onJumpToHit: (path: string, rel: string, line: number, terms: string[]) => void;
  onOpenRecent: (path: string) => void;
  onRemoveRecent: (kind: 'file' | 'folder', path: string) => void;
  onPinRecent: (kind: 'file' | 'folder', path: string, pinned: boolean) => void;
  tab: SideTab;
  onTabChange: (t: SideTab) => void;
  /**
   * P1-7：侧栏是否收起。
   *
   * 以前是 `App.tsx` 在外面套两层壳来加 `hide` 类（`<div style={{display:'contents'}}>`
   * 里再套 `<div className="shell__side-wrap">`），而 `.shell__side` 其实由本组件
   * 自己渲染 —— 那两层的 `hide` 类落在谁身上都不会影响这一步的布局，
   * 纯属历史残留。现在由本组件直接消费这个 prop。
   */
  hidden?: boolean;
  /** P1-7：大目录扫描进度（null = 没在扫） */
  scanProgress?: ScanProgress | null;
  /** P1-7：取消正在进行的扫描 */
  onCancelScan?: () => void;

  /* ---------------- P1-6：扫描模式 + 命名工作区 ---------------- */
  /**
   * 「仅 Markdown / 全部文件」。以前这个开关只存在于 store 里，
   * 界面上没有任何入口 —— 用户永远只能看到 md。
   */
  mode?: ScanMode;
  onModeChange?: (m: ScanMode) => void;
  /** 已保存的命名工作区（按最近使用倒序） */
  workspaces?: WorkspaceInfo[];
  /** 当前工作区 id（侧栏标「当前」、禁删用） */
  activeWorkspaceId?: string | null;
  /** 保存当前工作区（可选带名字） */
  onSaveWorkspace?: (name?: string) => Promise<void>;
  /**
   * 另存为**新**工作区（P1-6）。和 `onSaveWorkspace` 分开是必要的：
   * 那个是 upsert 只会改名，做不出「多个命名工作区」。
   */
  onCreateWorkspace?: (name: string) => Promise<void>;
  onSwitchWorkspace?: (id: string) => Promise<void>;
  onDeleteWorkspace?: (id: string) => Promise<void>;
  /**
   * P1-6：全部文件模式下点了一个非 md 文件。
   *
   * 图片交给灯箱、其余交回 App 走可控打开流程（危险扩展名要二次确认）。
   * 不传就退化成「点了没反应」，所以 App 里必须传。
   */
  onOpenRawFile?: (f: FileEntry) => void;
  /**
   * P1-6：外部（命令面板）请求展开工作区菜单。
   *
   * 传的是递增计数器不是布尔 —— 布尔在「已经展开时又请求一次」时不变，
   * 菜单如果恰好被关掉了就再也打不开。用计数器 + `useEffect` 消费一次。
   */
  openWorkspaceRequest?: number;

  /* ---------------- R7-3：常驻入口 + 本机浏览 ---------------- */
  /**
   * 打开单篇文件（系统文件选择框）。
   *
   * 侧栏标题栏的「打开文件」按钮走这里。以前顶栏和侧栏都只有「打开文件夹」，
   * 想临时读一篇不在工作区里的笔记必须先加根。
   */
  onOpenFileDialog?: () => void;
  /** 移除当前工作区根（`.side-root-rm`） */
  onRemoveRoot?: (rootId: string) => void;
  /** 本机浏览里点开一篇 md（绝对路径） */
  onBrowseOpenFile?: (absPath: string) => void;
  /** 本机浏览里把某个目录加进工作区 */
  onBrowseAddFolder?: (absPath: string) => void;
  /* ---------------- R11-S6-FE：右键菜单（B 类） ---------------- */
  /**
   * 文件行右键。
   *
   * 侧栏本身不生成菜单项 —— 它拿不到 `externalEditor`、也不该知道
   * `shellReveal`/`browseReveal` 的区别（前者要求路径在 ScopeGuard 白名单里，
   * 后者只要求真实存在）。这里只把「用户在哪一行按了右键」交出去，
   * 具体动作由 App 统一装。
   */
  onContextFile?: (e: React.MouseEvent, f: FileEntry) => void;
  /** 目录行右键（`在资源管理器中显示` / `加入工作区` / `复制绝对路径`） */
  onContextDir?: (e: React.MouseEvent, d: DirTreeNode) => void;
  /** 最近面板一行右键 */
  onContextRecent?: (
    e: React.MouseEvent,
    r: { kind: string; path: string; pinned: boolean; at: number },
  ) => void;
  /**
   * P1-3：「本机」面板里一行右键（文件或目录，路径都是绝对值）。
   *
   * `onOpen` 由 `LocalBrowser` 随行上下文一起传上来 —— 目录是「进入它」，
   * md 是「打开这篇」，非 md 不传（没有这个动作）。App 侧拿不到这个信息，
   * 只能照着传，不能自己拼。
   */
  onContextEntry?: (
    e: React.MouseEvent,
    absPath: string,
    isDir: boolean,
    onOpen?: () => void,
  ) => void;
  /* ---------------- R15-F1：文件管理三件套 ---------------- */
  /**
   * 新建笔记（`null` = 目标目录由 App 决定：优先当前文档所在目录）。
   *
   * 侧栏只负责这个入口按钮 —— 重命名 / 移入回收站都挂在文件行右键菜单上，
   * 而那个菜单是 App 统一装的（`handleContextFile`），侧栏不需要知道。
   */
  onCreateNote?: (dirAbsPath: string | null) => void;
}

/** 文件名后面的角标：已读 ✓ / 复习次数 / 批注数 / 收藏星（F12 + R15-F3） */
function Badge({ pr, annCount }: { pr?: ProgressRecord; annCount?: number }) {
  return (
    <>
      {/* R15-F3：收藏星放最前面 —— 收藏是「我主动标记的」，比自动统计的
          批注数/复习次数更该一眼看到。禁用彩色 Emoji，用 SVG 图标。 */}
      {pr?.starred ? (
        <span className="tree-badge star" title="已收藏">
          <Icon name="starFilled" size={11} />
        </span>
      ) : null}
      {annCount && annCount > 0 ? (
        <span className="tree-badge ann" title={`${annCount} 条批注`}>
          {annCount > 99 ? '99+' : annCount}
        </span>
      ) : null}
      {pr?.read ? (
        <span className="tree-badge read" title={`已读完（复习 ${pr.reads} 次）`}>
          ✓
        </span>
      ) : pr && pr.reads > 1 ? (
        <span className="tree-badge count" title={`打开过 ${pr.reads} 次`}>
          {pr.reads}
        </span>
      ) : null}
    </>
  );
}

/** 筛选状态下强制全展开用的空表（模块级常量，身份稳定，免得每次渲染重传） */
const EMPTY_COLLAPSED: Record<string, true> = {};

interface TreeNodesProps {
  node: DirTreeNode;
  collapsed: Record<string, true>;
  activePath: string | null;
  progress: Record<string, ProgressRecord>;
  annCounts: Record<string, number>;
  onToggleCollapse: (dir: string) => void;
  /**
   * R16-2：第二参是可选的鼠标事件。
   *
   * 树行既可能被鼠标点（要读 `altKey`）也可能被键盘 Enter 触发
   * （没有事件），所以事件必须可选而不是必填。
   */
  onPickFile: (f: FileEntry, e?: React.MouseEvent) => void;
  /** 根节点本身不画目录行（它就是「根目录」，画出来只是多一层缩进） */
  isRoot?: boolean;
  /** 筛选谓词；空筛选时传 `undefined`（省掉每一行的字符串比较） */
  matchFile?: (f: FileEntry) => boolean;
  /** 子树里有没有命中项；`undefined` = 不过滤 */
  subtreeHit?: (n: DirTreeNode) => boolean;
  /** R11-S6-FE：右键交给 App（侧栏不自己造菜单项，理由见 `SidebarProps`） */
  onContextFile?: (e: React.MouseEvent, f: FileEntry) => void;
  onContextDir?: (e: React.MouseEvent, d: DirTreeNode) => void;
}

/**
 * R7-3：多级目录树的一层。
 *
 * 递归渲染 `dirs` 再渲染 `files`，缩进走 CSS 变量 `--depth`
 * （`padding-left: calc(10px + var(--depth, 0) * 14px)`），
 * 这样折叠/展开不改变 DOM 结构以外的任何东西。
 */
function TreeNodes(props: TreeNodesProps) {
  const {
    node,
    collapsed,
    activePath,
    progress,
    annCounts,
    onToggleCollapse,
    onPickFile,
    isRoot,
    matchFile,
    subtreeHit,
    onContextFile,
    onContextDir,
  } = props;

  const files = matchFile ? node.files.filter(matchFile) : node.files;
  const dirs = subtreeHit ? node.dirs.filter(subtreeHit) : node.dirs;

  return (
    <>
      {files.map((f) => (
        <div
          key={f.path}
          className={`tree-item${activePath === f.path ? ' on' : ''}${f.isMd ? '' : ' raw'}`}
          onClick={(e) => onPickFile(f, e)}
          onContextMenu={onContextFile ? (e) => onContextFile(e, f) : undefined}
          title={f.title ? `${f.title}\n${f.rel}` : f.rel}
          role="treeitem"
          aria-selected={activePath === f.path}
          aria-level={(isRoot ? 0 : node.depth + 1) + 1}
          tabIndex={0}
          style={{ '--depth': isRoot ? 0 : node.depth + 1 } as React.CSSProperties}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onPickFile(f);
            }
          }}
        >
          <span className="tree-name">
            {/* P2-1：统一 md 扩展名识别 —— 带标题的用标题，否则用去扩展名的文件名。
                P1-6：非 md 文件（全部文件模式）原样显示带扩展名的名字，
                否则 `图.png` 和 `图.jpg` 会显示成同一个「图」。 */}
            {f.isMd ? stripMdExt(f.name) : f.name}
          </span>
          <Badge pr={progress[f.path]} annCount={annCounts[f.path]} />
        </div>
      ))}
      {dirs.map((d) => {
        const closed = !!collapsed[d.path];
        return (
          <div key={d.path || '\u0000root'}>
            <div
              className={`tree-group${closed ? ' closed' : ''}`}
              onClick={() => onToggleCollapse(d.path)}
              onContextMenu={onContextDir ? (e) => onContextDir(e, d) : undefined}
              role="treeitem"
              aria-expanded={!closed}
              aria-label={d.name}
              aria-level={d.depth + 1}
              tabIndex={0}
              style={{ '--depth': d.depth } as React.CSSProperties}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onToggleCollapse(d.path);
                }
              }}
            >
              <span className="tree-arrow">
                <Icon name={closed ? 'chevronRight' : 'chevronDown'} size={11} />
              </span>
              <span className="tree-gt">{d.name}</span>
              <span className="tree-cnt">{d.totalFiles}</span>
            </div>
            {!closed && (
              <TreeNodes
                node={d}
                collapsed={collapsed}
                activePath={activePath}
                progress={progress}
                annCounts={annCounts}
                onToggleCollapse={onToggleCollapse}
                onPickFile={onPickFile}
                matchFile={matchFile}
                subtreeHit={subtreeHit}
                onContextFile={onContextFile}
                onContextDir={onContextDir}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

export function Sidebar(props: SidebarProps) {
  const {
    roots,
    activeRootId,
    files,
    loading,
    collapsed,
    activePath,
    progress,
    annCounts,
    recents,
    currentRel,
    missingRecent,
    missingRoots,
    onDismissMissingRoots,
    onSelectRoot,
    onAddFolder,
    onOpenFile,
    onOpenSplitFile,
    onToggleCollapse,
    onCollapseAll,
    onExpandAll,
    onJumpToHit,
    onOpenRecent,
    onRemoveRecent,
    onPinRecent,
    tab,
    onTabChange,
    hidden,
    scanProgress,
    onCancelScan,
    mode,
    onModeChange,
    workspaces,
    activeWorkspaceId,
    onSaveWorkspace,
    onCreateWorkspace,
    onSwitchWorkspace,
    onDeleteWorkspace,
    onOpenRawFile,
    openWorkspaceRequest,
    onOpenFileDialog,
    onRemoveRoot,
    onBrowseOpenFile,
    onBrowseAddFolder,
    onContextFile,
    onContextDir,
    onContextRecent,
    onContextEntry,
    onCreateNote,
    sortBy,
    onToggleSort,
    onExpandDirs,
  } = props;

  const [filter, setFilter] = useState('');
  /**
   * R15-F3：文档筛选胶囊。
   *
   * 会话级（不落库）：「我现在想找什么」是随手动作，下次启动想要的是
   * 默认的「全部」；如果落库，用户会以为文件丢了。
   */
  const [fileFilter, setFileFilter] = useState<FileFilter>('all');
  /** P1-6：工作区菜单是否展开 */
  const [wsOpen, setWsOpen] = useState(false);

  /** 命令面板请求展开时打开它。只看计数器变化，不看当前状态 —— 见 props 注释。 */
  useEffect(() => {
    if (!openWorkspaceRequest) return;
    setWsOpen(true);
  }, [openWorkspaceRequest]);

  /*
   * R7-3：真·目录树。`buildDirTree` 按 `files` 引用记忆化，
   * 每次筛选词变化都不会重建（筛选在渲染层做，见下面 `kw`）。
   * R11-S8：排序方式也是记忆化键的一部分。
   */
  const tree = useMemo(() => buildDirTree(files, sortBy), [files, sortBy]);

  const kw = filter.trim().toLowerCase();

  /*
   * 筛选：不重建树，只在渲染时决定「这一行要不要出现」。
   *
   * 为什么不像 `groupFiles` 时代那样先过滤再渲染：树里一个父目录的
   * `totalFiles` 是整棵子树的计数，过滤掉几个文件之后这个数就没意义了；
   * 而按行过滤能保证父子结构不变，只是命中为空的分支不画出来。
   *
   * R15-F3：胶囊筛选（全部 / 未读 / 有批注 / 收藏）与关键词搜索是**逻辑与**：
   * 用户既想「只看收藏」又想「在收藏里找 MySQL」，两条判据都必须满足。
   * 判据数据全从已有的 `progress` / `annCounts` 里取，不额外发 IPC ——
   * 这两个 map 是全局一次加载、随状态更新的，直接读就行。
   */
  const matchFile = (f: FileEntry): boolean => {
    if (kw && !(f.name.toLowerCase().includes(kw) || f.title.toLowerCase().includes(kw) || f.rel.toLowerCase().includes(kw))) {
      return false;
    }
    switch (fileFilter) {
      case 'unread':
        return progress[f.path]?.read !== true;
      case 'annotated':
        return (annCounts[f.path] ?? 0) > 0;
      case 'starred':
        return progress[f.path]?.starred === true;
      default:
        return true;
    }
  };

  /** 这棵子树里有没有命中项（用于决定目录行画不画） */
  const subtreeHit = (n: DirTreeNode): boolean =>
    !filtering || n.files.some(matchFile) || n.dirs.some(subtreeHit);

  /*
   * R8-2：空态判据不能再用 `tree.totalFiles === 0`。
   *
   * `tree` 是按**未过滤**的 `files` 建的，所以只要当前根里有任意一个文件，
   * `totalFiles` 就恒大于 0 —— 过滤框里敲 `zzzz` 时那条「没有匹配的文件」
   * 永远走不到，而 `<TreeNodes>` 把每一行都过滤掉了，侧栏变成一整片死白。
   *
   * 正确判据是「过滤后还剩不剩东西」：有筛选词时问一遍 `subtreeHit`（它本来
   * 就是给目录行用的同一套判断），没筛选词时才退回文件总数。
   */
  const filtering = kw.length > 0 || fileFilter !== 'all';
  const hasMatch = filtering ? subtreeHit(tree) : tree.totalFiles > 0;

  const allCollapsed = useMemo(() => {
    const dirs = allDirPaths(tree);
    return dirs.length > 0 && dirs.every((p) => collapsed[p]);
  }, [tree, collapsed]);

  const currentRoot = roots.find((r) => r.id === activeRootId);

  /**
   * P1-6：点文件树里的一行该做什么。
   *
   * 「仅 Markdown」模式下只有 md，全部走正常打开。
   * 「全部文件」模式下树里混着图片、pdf、.bat —— md 照常打开，
   * 其余交给 `onOpenRawFile`（图片进灯箱，其它走可控打开流程，
   * 危险扩展名会在那一步二次确认）。以前这里无脑 `onOpenFile`，
   * 非 md 文件传进去后 `docRead` 直接报「找不到」。
   */
  const pickFile = (f: FileEntry) => {
    if (f.isMd) {
      onOpenFile(f);
      return;
    }
    if (onOpenRawFile) onOpenRawFile(f);
  };

  /**
   * R16-2：Alt+点击直接送到右侧分栏。
   *
   * 放在 `pickFile` 外面单独一层而不是塞进它内部，是因为 `pickFile` 同时
   * 服务「全部文件」模式下的图片/pdf，而那些没有「对照阅读」的语义。
   * 只有 md 才走这条路。
   *
   * 事件是可选的：键盘 Enter 触发时没有鼠标事件，那时 `altKey` 自然为
   * 假，走普通打开 —— 不需要为键盘另写一条路径。
   *
   * `stopPropagation` 是必须的：树行的 click 会冒泡到容器上的
   * 选中/展开逻辑，不拦的话 Alt+点击会同时把这一行选中并可能触发展开。
   */
  const handleFileClick = (f: FileEntry, e?: React.MouseEvent) => {
    if (e?.altKey && f.isMd && onOpenSplitFile) {
      e.preventDefault();
      e.stopPropagation();
      onOpenSplitFile(f.path);
      return;
    }
    pickFile(f);
  };

  /**
   * R15-U3：在文件树里定位当前文档。
   *
   * 两步走：先把**这条链上**的祖先目录展开（只动它们，用户手动折叠的
   * 其他分支保持原样），下一帧再滚到当前文档那一行。
   *
   * `scrollIntoView` 在 jsdom 里不存在，必须写可选链 —— 否则单测一跑到
   * 这条路径就抛 `not a function`。
   */
  const revealActiveFile = useCallback(() => {
    if (!activePath) return;
    const f = files.find((x) => x.path === activePath);
    if (!f) return;
    const parts = f.rel.split('/');
    const ancestors: string[] = [];
    for (let i = 1; i < parts.length; i += 1) ancestors.push(parts.slice(0, i).join('/'));
    onExpandDirs(ancestors);
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>('.tree .tree-item.on');
      el?.scrollIntoView?.({ block: 'nearest' });
    });
  }, [activePath, files, onExpandDirs]);

  /*
   * R15-U3：切到一篇新文档时自动把它在树里露出来。
   *
   * 只在「文件」页签下做：搜索/最近页签里没有树，展开也看不见，白改状态。
   * 依赖里带 `tab` 是为了「从搜索页签切回文件页签」时也补一次定位 ——
   * 用户在搜索页打开了文件、切回来找不到它在树的哪里，正是这条要解决的。
   */
  const lastRevealedRef = useRef<string | null>(null);
  useEffect(() => {
    if (tab !== 'files' || !activePath) return;
    if (lastRevealedRef.current === activePath) return;
    lastRevealedRef.current = activePath;
    revealActiveFile();
  }, [tab, activePath, revealActiveFile]);

  const modeLabel = mode === 'all' ? '全部文件' : '仅 Markdown';
  return (
    <aside className={`shell__side${hidden ? ' hide' : ''}`}>
      <div className="side-head">
        <span className="side-brand">
          MD<span>阅读器</span>
        </span>
        {/*
          R7-3：常驻的「打开文件」。审计 §1.1 的第一个缺口就是它 ——
          有根之后所有打开入口都消失了，用户想再加点东西无路可走。
        */}
        {onOpenFileDialog && (
          <button
            className="side-head-btn"
            onClick={onOpenFileDialog}
            title="打开文件（Ctrl+O）"
            aria-label="打开文件"
          >
            <Icon name="filePlus" size={14} />
          </button>
        )}
        {onSaveWorkspace && (
          <button
            className={`side-ws-btn${wsOpen ? ' on' : ''}`}
            onClick={() => setWsOpen((v) => !v)}
            title="命名工作区：保存 / 切换 / 删除"
            aria-label="命名工作区"
            aria-expanded={wsOpen}
            aria-haspopup="menu"
          >
            <Icon name="layers" size={14} />
            {/*
              R7 §5.2：原来这里靠字符 `⁺` 表示「还没存成命名工作区」。
              换成图标之后没有字符可拼了，改用一个小圆点 —— 语义一样
              （有未保存的当前组合），但不再是文字噪音。
            */}
            {!activeWorkspaceId && <span className="side-ws-dot" aria-hidden="true" />}
          </button>
        )}
      </div>

      {wsOpen && onSaveWorkspace && onCreateWorkspace && onSwitchWorkspace && onDeleteWorkspace && (
        <WorkspaceMenu
          workspaces={workspaces ?? []}
          activeId={activeWorkspaceId ?? null}
          rootCount={roots.length}
          onSave={onSaveWorkspace}
          onCreate={onCreateWorkspace}
          onSwitch={onSwitchWorkspace}
          onDelete={onDeleteWorkspace}
          onClose={() => setWsOpen(false)}
        />
      )}

      <div className="side-root">
        {roots.length === 0 ? (
          <button className="side-add-btn" onClick={onAddFolder}>
            <Icon name="folderPlus" size={14} /> 打开文件夹
          </button>
        ) : (
          <div className="side-root-bar">
            <select
              className="side-root-select"
              value={activeRootId ?? ''}
              onChange={(e) => onSelectRoot(e.target.value)}
              aria-label="切换根目录"
            >
              {roots.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
            {/*
              R7-3：有根之后仍然要能再加。审计点名「有进无出」时顺带指出：
              原来的实现是两套互斥 UI，加了根就把 `+` 一起卸载了。
            */}
            <button
              className="side-root-add"
              onClick={onAddFolder}
              title="添加文件夹到工作区"
              aria-label="添加文件夹"
            >
              <Icon name="plus" size={12} />
            </button>
            {activeRootId && onRemoveRoot && (
              <button
                className="side-root-rm"
                onClick={() => onRemoveRoot(activeRootId)}
                title="把这个文件夹从工作区移除（不会删磁盘上的文件）"
                aria-label="移除当前文件夹"
              >
                <Icon name="minus" size={12} />
              </button>
            )}
          </div>
        )}
      </div>

      {/* P1-6：切换工作区后磁盘上已经找不到的根。如实列出来，不静默吞掉。 */}
      {missingRoots && missingRoots.length > 0 && (
        <div className="side-missing" role="status" aria-live="polite">
          <span className="side-missing-text">
            {missingRoots.length} 个根目录找不到了：{missingRoots.join('、')}
          </span>
          {onDismissMissingRoots && (
            <button
              className="side-missing-x"
              onClick={onDismissMissingRoots}
              title="知道了，收起这条提示（不会改动工作区记录）"
              aria-label="收起缺失根目录提示"
            >
              ×
            </button>
          )}
        </div>
      )}

      <div className="side-tabs" role="tablist">
        {(
          [
            ['files', '文件'],
            ['browse', '本机'],
            ['search', '搜索'],
            ['recent', '最近'],
          ] as Array<[SideTab, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            className={tab === key ? 'on' : ''}
            aria-selected={tab === key}
            onClick={() => onTabChange(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="side-body">
        {tab === 'files' && (
          <div className="pane">
            <div className="tree-tool">
              <input
                className="tree-filter"
                placeholder="过滤文件名…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                aria-label="过滤文件名"
              />
              {/*
                P1-6：「仅 Markdown / 全部文件」切换。
                用两段式按钮而不是下拉框 —— 只有两个值，多一次点击没有意义。
                放工具栏而不是设置页：切换扫描范围是「我现在想看到什么」，
                属于随手动作，藏在设置里等于没做。
              */}
              {onModeChange && (
                <button
                  className={`tree-mode${mode === 'all' ? ' on' : ''}`}
                  onClick={() => onModeChange(mode === 'all' ? 'md' : 'all')}
                  title={
                    mode === 'all'
                      ? '当前显示全部文件。点击只看 Markdown'
                      : '当前只显示 Markdown。点击显示全部文件'
                  }
                  aria-label={`扫描范围：${modeLabel}（点击切换）`}
                >
                  {mode === 'all' ? '全部' : 'MD'}
                </button>
              )}
              {/*
                R11-S8：排序方式。一个按钮循环三档，按钮右侧带一个字的
                当前值（名/时/大）—— 下拉框要点两下，而这里只有三档。
              */}
              <button
                className="icon-btn tree-sort"
                onClick={onToggleSort}
                title={`排序：${SORT_TITLE[sortBy]}（点击切换）`}
                aria-label="切换文件排序"
              >
                <Icon name="arrowUpDown" size={13} />
                <span className="tree-sort__tag">{SORT_TAG[sortBy]}</span>
              </button>
              <button
                className="icon-btn"
                onClick={allCollapsed ? onExpandAll : onCollapseAll}
                title={allCollapsed ? '全部展开' : '全部折叠'}
                aria-label={allCollapsed ? '全部展开' : '全部折叠'}
              >
                <Icon name="chevronsUpDown" size={13} />
              </button>
              {/*
                R15-U3：在树里定位当前打开的文档。大目录下树很长，
                切完文档想找它落在哪一层只能靠肉眼扫。
              */}
              <button
                className="icon-btn"
                aria-label="定位当前文档"
                title="在文件树中定位当前文档"
                disabled={!activePath}
                onClick={revealActiveFile}
              >
                <Icon name="locate" size={14} />
              </button>
              {/* R15-F1：新建笔记。传 null 表示「目录由上层按当前位置决定」。 */}
              {onCreateNote && (
                <button
                  className="icon-btn"
                  aria-label="新建笔记"
                  title="在当前根目录新建 Markdown 笔记"
                  onClick={() => onCreateNote(null)}
                >
                  <Icon name="filePlus" size={14} />
                </button>
              )}
            </div>

            {/* R15-F3：胶囊筛选。关键词过滤与胶囊是逻辑与，所以两行都留着。 */}
            <div className="side-filter" role="group" aria-label="文档筛选">
              {FILE_FILTERS.map((f) => (
                <button
                  key={f.key}
                  className={`side-filter-pill${fileFilter === f.key ? ' on' : ''}`}
                  aria-pressed={fileFilter === f.key}
                  title={f.title}
                  onClick={() => setFileFilter((v) => (v === f.key ? 'all' : f.key))}
                >
                  {f.label}
                </button>
              ))}
            </div>

            {/* P1-7：后台扫描进度条。大目录（几万个文件）下扫描要十几秒，
                不显示进度的话用户只会看到一个空列表在转圈，以为卡死了。
                不确定态动画（没有 total），只显示已经扫到多少个。 */}
            {scanProgress && !scanProgress.done && (
              <div className="side-scan" role="status" aria-live="polite">
                <div className="side-scan-bar">
                  <span className="side-scan-fill" />
                </div>
                <span className="side-scan-text">
                  正在扫描… 已找到 {scanProgress.scanned} 个文件
                </span>
                <button className="side-scan-cancel" onClick={onCancelScan} title="停止扫描" aria-label="停止扫描">
                  停止
                </button>
              </div>
            )}

            <div className="tree" role="tree" aria-label="文件列表">
              {loading && !scanProgress && <div className="tree-empty">扫描中…</div>}
              {!loading && !hasMatch && (
                <div className="tree-empty">
                  {fileFilter === 'starred'
                    ? '还没有收藏的文件'
                    : fileFilter === 'annotated'
                      ? '还没有带批注的文件'
                      : fileFilter === 'unread'
                        ? '全都读完了'
                        : kw
                          ? '没有匹配的文件'
                          : mode === 'all'
                            ? '这个文件夹里没有可用文件'
                            : '这个文件夹里没有 Markdown 文件'}
                </div>
              )}
              {!loading && hasMatch && (
                <TreeNodes
                  node={tree}
                  /* 有筛选时强制全展开：折叠起来看不到命中 */
                  collapsed={filtering ? EMPTY_COLLAPSED : collapsed}
                  activePath={activePath}
                  progress={progress}
                  annCounts={annCounts}
                  onToggleCollapse={onToggleCollapse}
                  onPickFile={handleFileClick}
                  isRoot
                  matchFile={filtering ? matchFile : undefined}
                  subtreeHit={filtering ? subtreeHit : undefined}
                  onContextFile={onContextFile}
                  onContextDir={onContextDir}
                />
              )}
            </div>
          </div>
        )}

        {tab === 'search' && (
          <div className="pane">
            <SearchPanel
              rootId={activeRootId}
              currentRel={currentRel}
              onJump={onJumpToHit}
              onOpenSplit={onOpenSplitFile}
              hasCurrent={!!currentRel}
            />
          </div>
        )}

        {tab === 'browse' && (
          <div className="pane">
            {/*
              R7-3：本机浏览。只读通道 —— 见 `LocalBrowser` 与
              `src-tauri/src/browse.rs` 的模块注释。
            */}
            {onBrowseOpenFile && onBrowseAddFolder ? (
              <LocalBrowser
                activePath={activePath}
                onOpenMdFile={onBrowseOpenFile}
                onAddAsWorkspace={onBrowseAddFolder}
                onContextEntry={onContextEntry}
              />
            ) : (
              <div className="tree-empty">本机浏览不可用</div>
            )}
          </div>
        )}

        {tab === 'recent' && (
          <div className="pane">
            <div className="tree">
              {recents.length === 0 && (
                <div className="tree-empty">还没有打开记录</div>
              )}
              {recents.map((r) => {
                const name = r.path.split(/[\\/]/).pop() ?? r.path;
                // P1-2：最近面板要能一眼看出「读了多少」和「还在不在」。
                // 进度按数据库键查（path 已统一成正斜杠，见 path_guard::display_path）。
                const pr = progress[r.path];
                const pct = pr ? Math.round(pr.ratio * 100) : 0;
                const gone = missingRecent?.[r.path] === true;
                return (
                  <div
                    key={`${r.kind}:${r.path}`}
                    className={`recent-item${gone ? ' gone' : ''}`}
                    onClick={() => onOpenRecent(r.path)}
                    onContextMenu={onContextRecent ? (e) => onContextRecent(e, r) : undefined}
                    title={gone ? `${r.path}（已经找不到了）` : r.path}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') onOpenRecent(r.path);
                    }}
                  >
                    <span className="recent-icon">
                      <Icon name={r.kind === 'folder' ? 'folder' : 'fileText'} size={12} />
                    </span>
                    <span className="recent-name">{name}</span>
                    {r.kind === 'file' && pr?.read ? (
                      <span className="recent-pct read" title="已经读完">
                        ✓
                      </span>
                    ) : r.kind === 'file' && pct > 0 ? (
                      <span className="recent-pct" title={`读到 ${pct}%`}>
                        {pct}%
                      </span>
                    ) : null}
                    <button
                      className="recent-act"
                      title={r.pinned ? '取消置顶' : '置顶'}
                      aria-label={r.pinned ? '取消置顶' : '置顶'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onPinRecent(r.kind as 'file' | 'folder', r.path, !r.pinned);
                      }}
                    >
                      <Icon name={r.pinned ? 'pinFilled' : 'pin'} size={12} />
                    </button>
                    <button
                      className="recent-act"
                      title="从最近中移除"
                      aria-label="从最近中移除"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveRecent(r.kind as 'file' | 'folder', r.path);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="side-foot">
        {currentRoot
          ? `${files.length} 个文件 · ${currentRoot.name}${mode === 'all' ? ' · 全部' : ''}`
          : '未打开文件夹'}
      </div>
    </aside>
  );
}
