import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  backend,
  toBackendError,
  type FileEntry,
  type ProgressRecord,
  type ScanMode,
} from '@/backend';
import { Toasts, Progressbar } from '@/components/Toasts';
// R7 Phase 4：全站图标改内联手写 SVG，替换掉之前那套 emoji。
import { Icon } from '@/components/Icon';
import {
  useUiStore,
  THEME_LABEL,
  TREE_SORT_ORDER,
  PANEL_DEFAULT,
  type RightPanelKind,
} from '@/stores/ui';
import { useWorkspaceStore } from '@/stores/workspace';
import { useDocStore, resolveOwnerRoot, resolveRelPathOf } from '@/stores/doc';
import { useProgressStore } from '@/stores/progress';
// R15-F2：双栏并排阅读的会话级状态（纯窗口瞬态，不落库）
import { mapScrollRatio, useSplitStore } from '@/stores/split';
import { useSearchStore } from '@/stores/search';
import { Sidebar, type SideTab } from '@/features/sidebar/Sidebar';
import { QuickOpenDialog } from '@/features/palette/QuickOpenDialog';
import { NavHistory, buildShareUrl, decodeDeepLink, encodeDeepLink } from '@/app/deeplink';
import { Reader } from '@/features/reader/Reader';
// P1-6：阅读区 Ctrl+F 查找条。
import { FindBar } from '@/features/reader/FindBar';
/* R15-U3：正文顶部轻面包屑（只在工作区内文档上出现） */
import { BreadcrumbBar } from '@/features/reader/BreadcrumbBar';
// 第三轮审计 P0-3：解码丢字节的警告条。
import { LossyBar } from '@/features/reader/LossyBar';
// R11-A8：只读态单手翻读（Space / j / k / g g / G）。
import { useReaderKeys } from '@/features/reader/useReaderKeys';
import { AnnPanel } from '@/features/annotations/AnnPanel';
import { formatGlobalAnnotationsMd } from '@/features/annotations/exportGlobal';
// P1-4：孤立批注提示条（架构 F23）。
import { AnnBar } from '@/features/annotations/AnnBar';
import { BacklinksPanel } from '@/features/backlinks/BacklinksPanel';
import { OutlinePanel } from '@/features/outline/OutlinePanel';
import { computeActiveHeading } from '@/features/outline/activeHeading';
import { DraftBar } from '@/features/editor/DraftBar';
import { useLiveSync, useManualReload } from '@/features/sync/useLiveSync';
import { useAnnStore } from '@/stores/annotations';
import { useTabsStore } from '@/stores/tabs';
// P1-6：正文查找条的状态（快捷键、命令面板、ReaderPane 三处共用）。
import { useFindStore } from '@/stores/find';
import { TabBar } from '@/features/tabs/TabBar';
import { CommandPalette } from '@/features/palette/CommandPalette';
import { buildCommands } from '@/features/palette/commands';
import { matchShortcut } from '@/features/help/shortcuts';
import { SettingsPanel } from '@/features/settings/SettingsPanel';
import { ShortcutsHelp } from '@/features/help/ShortcutsHelp';
import { Lightbox } from '@/features/lightbox/Lightbox';
import { useLightbox } from '@/features/lightbox/useLightbox';
import { useDragDrop } from '@/features/dragdrop/useDragDrop';
import { doExport, copyDocHtml, type ExportKind } from '@/features/export/exportDoc';
import { ExportDialog } from '@/features/export/ExportDialog';
import { maybeOfferMigration } from '@/features/migrate/migrateOffer';
import { maybeRegisterFileAssoc } from '@/features/files/assoc';
import { DirListDialog } from '@/features/links/DirListDialog';
import { openExternalUrl, openLocalFile, revealInFolder } from '@/features/links/openLink';
import { isImage } from '@/render/enhancers/link';
import { ConfirmHost } from '@/components/ConfirmHost';
import { PromptHost } from '@/components/PromptHost';
import { ContextMenuHost, openContextMenu, type ContextMenuItem } from '@/components/ContextMenu';
// BUG-08：顶栏「更多」菜单要接进覆盖层栈，Esc 才能只关菜单而不穿透退模式。
import { overlayDepth, pushOverlay } from '@/components/overlayStack';
// P1-7：大目录三选一。不用 window.confirm —— Tauri 的 WebView2 里它会阻塞事件循环。
import { askChoice, confirm } from '@/components/confirm';
// R15-F1：命名输入。同样不用 window.prompt（WebView2 里它直接被拦掉）。
import { promptText } from '@/components/prompt';

import { toast } from '@/components/toast';
// P0-5：未保存修改保护。`hasUnsaved` 要求同步调用（见下方 beforeunload），
// 所以这里静态导入；`confirmLeave` 在别处按需动态导入即可。
import { hasUnsaved } from '@/features/editor/dirtyGuard';
import { applyTheme, applyUiToDom, syncWindowTheme } from '@/app/applyTheme';
// P1-7：面板宽度拖拽。
import { usePanelResize, setPanelWidthVar } from '@/app/usePanelResize';
import { useDocumentTitle } from '@/app/useDocumentTitle';
import { baseName, isMarkdownPath, joinPath, stripMdExt } from '@/app/paths';
import { openExternalPaths, type AddFolderOutcome } from '@/app/openExternal';
import { absPathIn, rootPathFor, useAssetUrl } from '@/app/assetUrl';
// R11-S3：主题偏好可能是 'system'，画界面之前必须先折算成实际色板键。
import { useResolvedTheme } from '@/app/useResolvedTheme';
// v3.2：Android 上整棵换成移动壳子（见下方 `isAndroid()`）。
import { isAndroid } from '@/app/platform';
import { formatBytes } from '@/app/format';
import { nearestBlockAtLine, readLineAnchor, scrollToLine } from '@/render/lineIndex';
import {
  copyToClipboard,
  foldAllSections,
  getFoldedHeadingIds,
  revealSectionFor,
} from '@/render/pipeline';
import { getActiveContent, subscribeContent } from '@/render/contentBus';

// v3.2：`EditPane` 静态 import 了 CodeMirror 6（`MarkdownEditor` + `DiffModal`
// 两棵子树，连同 @codemirror/* 与 @lezer/* 约 600KB），而阅读模式一次都用不上。
// 改成 `React.lazy` 之后，这段代码只在**真的进编辑模式**时才下载 ——
// 桌面端行为不变（点铅笔才请求），移动端则永远不会请求（移动壳子里没有编辑入口）。
const EditPane = lazy(() =>
  import('@/features/editor/EditPane').then((m) => ({ default: m.EditPane })),
);
// 历史版本面板同理：它只从右栏点开，首屏不该为它买单。
const HistoryPanel = lazy(() =>
  import('@/features/editor/HistoryPanel').then((m) => ({ default: m.HistoryPanel })),
);
// 移动壳子本身就是一整棵子树（11 个组件 + 全套移动样式），桌面端永远用不到 ——
// 同样是懒加载，桌面包里 `MobileShell` 只会是一个几百字节的异步壳。
const MobileShell = lazy(() =>
  import('@/features/mobile/MobileShell').then((m) => ({ default: m.MobileShell })),
);

/** 阅读区：把渲染管线接上所有交互 */
function ReaderPane({
  onOutline,
  onShowAnnPanel,
  onAnchorNav,
  onHeadingAnchor,
  onEditAtLine,
  onOpenFile,
  initialFoldedIds,
  onFoldChange,
}: {
  onOutline?: (o: import('@/render').OutlineItem[]) => void;
  /** P1-4：孤立批注提示条点「查看」时，把右侧面板切到批注 */
  onShowAnnPanel?: () => void;
  /** R11-S7：正文内锚点跳转命中，交给 App 记一张历史卡 */
  onAnchorNav?: (id: string) => void;
  /** R11-P4：点了标题左侧的 `#`，把这一节的深链接复制给用户 */
  onHeadingAnchor?: (id: string) => void;
  /** R15-U2：正文右键「从此处编辑」，带上是第几行 */
  onEditAtLine?: (line: number) => void;
  /** R15-U3：面包屑下拉里点了一篇同级笔记 */
  onOpenFile?: (f: FileEntry) => void;
  /** R16-4：这篇文档上次的折叠状态（会话记忆，由 App 按路径取出） */
  initialFoldedIds?: string[];
  /** R16-4：折叠状态变了，交给 App 写回会话记忆 */
  onFoldChange?: (path: string, foldedIds: string[]) => void;
}) {
  const doc = useDocStore((s) => s.doc);
  const loading = useDocStore((s) => s.loading);
  const error = useDocStore((s) => s.error);
  const files = useWorkspaceStore((s) => s.files);
  const roots = useWorkspaceStore((s) => s.roots);
  const activeRootId = useWorkspaceStore((s) => s.activeRootId);
  const openByRel = useDocStore((s) => s.openByRel);
  const openDoc = useDocStore((s) => s.open);

  const docRelPath = useDocStore((s) => s.relPath) ?? '';
  /* R15-U3：专注模式下不画面包屑 —— 那时候用户要的是「满屏只有正文」 */
  const zenMode = useUiStore((s) => s.zenMode);

  /*
   * R15-F3：收藏开关。
   *
   * 订阅整个 `map` 而不是 `map[doc?.path]`：`doc` 可能为 null，而 hook 不能
   * 条件调用；`map` 引用只在真正有进度变化时才换，代价可以接受。
   * `toggleStarred` 是 store 的 action，身份稳定，直接取。
   */
  const progressMap = useProgressStore((s) => s.map);
  const toggleStarred = useProgressStore((s) => s.toggleStarred);

  /*
   * R15-F2：左右双栏并排阅读。
   *
   * **严格限两栏** —— 规格书写明最多并排两篇。第三篇会让人开始记不住哪边
   * 是哪边，而且每栏宽度掉到 <40% 之后 Markdown 的表格和代码块就没法看了
   * （那才是用户开分栏的初衷：对照着读）。
   *
   * 分栏的判定放在 `ReaderPane` 里而不是 `App` 的 `doc && editMode ? ...`
   * 三明治里：左栏就是原来的整套阅读区（面包屑 / 批注提示条 / 查找条
   * 全都属于「当前这篇」，得原样保留在主栏），把它们拆到 App 层去拼接会
   * 让这些按 `useDocStore` 取值的组件跑到分栏容器外面，布局与语义都乱。
   */
  const splitDoc = useSplitStore((s) => s.doc);
  const splitRelPath = useSplitStore((s) => s.relPath);
  /**
   * R16-2：滚动同步 effect 的依赖必须是一个**原始值**。
   *
   * 直接依赖 `splitDoc`（对象）会让 lint 逼着把整个 doc 塞进数组，
   * 而 `doc` 每次读盘都是新对象 —— 光改一下字号、切一下主题就会
   * 重挂滚动监听，正在进行的滚动会被中途打断。路径字符串只在
   * 真正换文档时才变。
   */
  const splitDocPath = splitDoc?.path ?? null;
  const splitRatio = useSplitStore((s) => s.ratio);
  const syncScroll = useSplitStore((s) => s.syncScroll);
  const toggleSyncScroll = useSplitStore((s) => s.toggleSyncScroll);
  const setSplitRatio = useSplitStore((s) => s.setRatio);
  const closeSplit = useSplitStore((s) => s.closeSplit);
  const swapSplitWithMain = useSplitStore((s) => s.swapWithMain);
  const openSplitPane = useSplitStore((s) => s.openSplit);
  const [splitRowRef] = useState(() => ({ current: null as HTMLDivElement | null }));

  /**
   * 中轴拖拽。
   *
   * 和 `EditPane` 里那条 `.edit-resizer` **完全同一套写法** —— `pointerdown`
   * + `setPointerCapture` 而不是 `mousedown` + document 监听：指针飞速划出
   * 窗口时 capture 能保证 `pointerup` 一定回到这个元素，不会留下「鼠标松了
   * 但还在拖」的粘滞状态。
   *
   * 比例由 `useSplitStore.setRatio` 钳在 0.3–0.7：再窄 Markdown 表格和代码
   * 块就没法看了，那种情况下用户真正想要的是关掉分栏。
   */
  const startSplitResize = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const row = splitRowRef.current;
    if (!row) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const box = row.getBoundingClientRect();
    if (box.width <= 0) return;
    const apply = (clientX: number) => setSplitRatio((clientX - box.left) / box.width);
    const onMove = (ev: PointerEvent) => apply(ev.clientX);
    const onUp = () => {
      el.releasePointerCapture(e.pointerId);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('split-resizing');
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    // 拖拽期间全局禁选中：否则会把正文文字一路刷蓝
    document.body.classList.add('split-resizing');
  }, [setSplitRatio, splitRowRef]);

  /**
   * R16-2：两栏滚动同步。
   *
   * 三条硬约束，缺一条就会变成「滚一下两栏抖成一团」：
   *
   *  1. **绝不互相反弹**。A 滚 → 写 B 的 scrollTop → B 抛 scroll → 又想写 A。
   *     所以闭包里持一个 `lockedBy`：写对方之前先占锁，对方那条 scroll
   *     事件看到锁是自己被写出来的，直接返回；`requestAnimationFrame`
   *     里解锁（用 rAF 而不是 setTimeout 0：scroll 事件在下一帧派发，
   *     解锁必须比它晚一点但又不能晚一整个宏任务，否则连续滚动会丢帧）。
   *  2. **只同步 `.doc-scroll`，绝不碰别的可滚容器**。两栏里都可能有
   *     横向滚的表格和 `.cb-body` 代码块；把它们的 scroll 也算进来，
   *     滚一个宽表格就会把正文位置带跑。
   *  3. **比例映射用 `mapScrollRatio`**（纯函数、有 12 条单测），因为两篇
   *     文档长度几乎不可能相同，直接照搬 scrollTop 会导致一篇到底另一篇
   *     还在半腰。
   *
   * 依赖数组只有 `[splitDoc?.path, syncScroll]`：文档换一篇要重新取 DOM
   * 节点（`Reader` 会重建 `.doc-scroll`），但 `splitRatio` 变化不需要重挂
   * —— 拖分栏只改宽度，节点本身还在。
   */
  useEffect(() => {
    if (!syncScroll || !splitDocPath) return;
    const mainEl = document.getElementById('doc-scroll');
    const splitEl = splitRowRef.current?.querySelector<HTMLElement>('.split-pane .doc-scroll');
    if (!mainEl || !splitEl) return;
    /** 谁是「刚由程序写入」的那一边；null 表示两边都没被程序写过 */
    let lockedBy: 'main' | 'split' | null = null;
    let rafId = 0;
    const unlock = () => {
      rafId = 0;
      lockedBy = null;
    };
    const makeHandler = (self: 'main' | 'split') => () => {
      // 自己这条事件是刚才被对方写出来的 → 丢弃，不再往回写
      if (lockedBy === self) return;
      const src = self === 'main' ? mainEl : splitEl;
      const dst = self === 'main' ? splitEl : mainEl;
      const want = mapScrollRatio(
        src.scrollTop,
        src.scrollHeight,
        src.clientHeight,
        dst.scrollHeight,
        dst.clientHeight,
      );
      // 差不到 2px 就别写：写一个几乎相同的值也会触发对方的 scroll 事件，
      // 而那种事件没有信息量，只会白白占一次 rAF 锁
      if (Math.abs(dst.scrollTop - want) < 2) return;
      lockedBy = self === 'main' ? 'split' : 'main';
      dst.scrollTop = want;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(unlock);
    };
    const onMain = makeHandler('main');
    const onSplit = makeHandler('split');
    mainEl.addEventListener('scroll', onMain, { passive: true });
    splitEl.addEventListener('scroll', onSplit, { passive: true });
    return () => {
      mainEl.removeEventListener('scroll', onMain);
      splitEl.removeEventListener('scroll', onSplit);
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [splitDocPath, syncScroll, splitRowRef]);
  const knownMd = useMemo(
    // 单文件模式（没有任何根，或文档不在任何根下）时不能给空集合：
    // `classifyLink` 拿到一个「存在但为空」的 knownMd 会把每个 md 链接都判成
    // `md-missing` 涂成灰的——用户拖进来一篇笔记，里面的相对链接全变死链。
    // 传 undefined 表示「无从判断，按普通 md 链接处理」。
    () => (files.length ? new Set(files.map((f) => f.rel)) : undefined),
    [files],
  );

  // P0-1：链接分派给出的路径是「相对根」的，系统打开需要绝对路径。
  //
  // 三档取值，顺序不能换：
  //   1. 文档在某个根下 → 用那个根（跨根跳转时比 activeRootId 更准）；
  //   2. 文档不在任何根下（拖放单文件、双击 .md 进来的单文件模式）→
  //      **用文档自己的父目录**。这一档必须有，否则相对链接会被错算到
  //      「第一个根」上：用户拖进来 `下载\笔记.md`，里面写着 `![](图.png)`，
  //      实际会去 `示例笔记\图.png` 找，看起来像图片丢了。
  //   3. 完全没有文档 → 退回 activeRootId，再退回第一个根。
  const rootPath = useMemo(() => {
    const raw = doc?.path ?? '';
    const p = raw.replace(/\\/g, '/');
    const owner = roots.find((r) => {
      const rp = r.path.replace(/\\/g, '/').replace(/\/+$/, '');
      return p.toLowerCase().startsWith(`${rp.toLowerCase()}/`);
    });
    if (owner) return owner.path;
    if (raw) {
      const i = Math.max(raw.lastIndexOf('\\'), raw.lastIndexOf('/'));
      return i > 0 ? raw.slice(0, i) : null;
    }
    const fallback = roots.find((r) => r.id === activeRootId) ?? roots[0];
    return fallback?.path ?? null;
  }, [doc?.path, roots, activeRootId]);

  /** 当前文档不在任何根下 = 单文件模式（相对链接必须换算成绝对路径再开） */
  const standalone = useMemo(() => {
    if (!doc?.path) return false;
    const p = doc.path.replace(/\\/g, '/').toLowerCase();
    return !roots.some((r) => {
      const rp = r.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      return p.startsWith(`${rp}/`);
    });
  }, [doc?.path, roots]);

  /**
   * 相对路径 → 绝对路径（链接回调统一从这里转）。
   *
   * v3.2：分隔符跟着基准目录走 —— 写死 `\` 时 Android 上会把
   * `/storage/emulated/0/notes\a.md` 这样一个名字里带反斜杠的目录项
   * 交给文件系统，链接永远打不开。判据与实现收敛到 `paths.joinPath`。
   */
  const abs = useCallback((rel: string) => joinPath(rootPath, rel), [rootPath]);

  // P0-2：相对路径图片 → asset 协议 URL。
  // 管线交进来的 rel 是「相对根目录」的，先转绝对路径再过 convertFileSrc。
  const toAssetUrl = useCallback((rel: string) => backend.assetUrl(abs(rel)), [abs]);

  /*
   * 第八轮 P1：副栏必须**按它自己那篇文档**算绝对路径与 assetUrl。
   *
   * 上面那个 `abs` / `toAssetUrl` 用的是 `rootPath`，而 `rootPath` 是从
   * `useDocStore` 的主文档算出来的。两个栏看的是不同文档时：
   *   - 跨根对照（主栏在 A 根、副栏在 B 根）：副栏里的 `![](图.png)` 会按
   *     A 根拼绝对路径，图片必然 404，而且不报错 —— 用户只看到图裂了；
   *   - 副栏打开的是根外单文件：副栏的 `../图.png` 会被算到主栏的根上。
   * 而且副栏里点内部链接时，pipeline 给的是「相对根」的路径，直接丢给
   * `openSplitPane` 会被当成绝对路径 → 必失败且静默无提示（`openSplit`
   * 的返回值没人看）。
   *
   * 所以这里独立算一份。基准目录用 `rootPathFor(splitDoc.path, ...)`
   * 而不是 `rootPath`，规则与主栏完全同源（同一个纯函数）。
   */
  const splitRootPath = useMemo(
    () => (splitDoc ? rootPathFor(splitDoc.path, roots, activeRootId) : null),
    [splitDoc, roots, activeRootId],
  );
  const splitAbs = useCallback(
    (rel: string) => absPathIn(splitRootPath, rel),
    [splitRootPath],
  );
  const splitToAssetUrl = useCallback(
    (rel: string) => backend.assetUrl(splitAbs(rel)),
    [splitAbs],
  );

  /**
   * 在副栏打开一篇文档，失败时给用户一句人话。
   *
   * `openSplit` 返回 false 有三条来路：路径不存在、工作区外又没授权、
   * 被更晚的一次打开顶掉。前两种必须提示 —— 否则「Alt+点了一下，什么都没
   * 发生」会被当成快捷键没生效。
   *
   * 第八轮补修（P2）：**只有 store 里真的写了 error 才提示**。
   * 被顶掉与「用户刚关了分栏」这两种情况 `openSplit` 也返回 false，但它们
   * 都不是失败：前者的 error 已被更晚那次请求接管（可能是 null），后者的
   * `closeSplit` 把 error 清成了 null。原来的 `else '右侧打开失败'` 会在这些
   * 正常路径上弹红条，看起来像出了故障。
   */
  const openInSplit = useCallback(
    (relPath: string) => {
      void openSplitPane(relPath, resolveRelPathOf(relPath) ?? undefined).then((ok) => {
        if (ok) return;
        const why = useSplitStore.getState().error;
        if (why) toast.err(`右侧打开失败：${why}`);
      });
    },
    [openSplitPane],
  );

  // P0-1：目录链接 → 应用内弹出该目录的 md 列表（不交给资源管理器）
  const [dirPath, setDirPath] = useState<string | null>(null);

  /** 打开一个文档并滚到锚点 */
  const openDocAt = useCallback(
    (target: string, anchor: string, byRel: boolean) => {
      // 调用方有时给的是绝对路径（目录列表弹窗里的条目、反链面板的来源文件）。
      // 绝对路径再走一遍 `abs()` 会被拼成「根\D:\...」这种四不像，
      // 后端按越权拒绝，用户看到的现象是「点了没反应」。
      const isAbs = /^[A-Za-z]:[\\/]/.test(target) || target.startsWith('\\\\');
      // 单文件模式下 `byRel` 是假的：`openByRel` 要在 `files` 里找，而单文件
      // 根本没进过任何根的树，找不到就回落到 `roots[0]` 拼路径——路径是对的
      // 纯属巧合，根一换就指错地方。这里直接按父目录换算成绝对路径。
      const useRel = byRel && !standalone && !isAbs;
      const p = useRel
        ? Promise.resolve().then(() => openByRel(target, activeRootId))
        : openDoc(isAbs ? target : abs(target));
      void p
        .then((r) => {
          // P1-7：`cancelled` 是用户在确认框里点了取消，静默即可；
          // 只有真正失败才提示。
          if (r.status === 'cancelled') return;
          if (r.status === 'failed') {
            toast.err(r.error ?? '打开失败');
            return;
          }
          if (!anchor) return;
          // 等正文挂载后再定位；异步渲染（mermaid/公式）会继续推高布局，
          // 所以再补一次校正。
          const jump = () => {
            const el = document.getElementById(anchor);
            if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
          };
          setTimeout(jump, 260);
          setTimeout(jump, 700);
        })
        .catch((e) => toast.err(toBackendError(e).message));
    },
    [openByRel, openDoc, activeRootId, standalone, abs],
  );

  if (loading) return <div className="welcome">加载中…</div>;
  if (error) {
    return (
      <div className="welcome" style={{ color: 'var(--red)' }}>
        {error}
      </div>
    );
  }
  if (!doc) return null;

  /* R15-U3：面包屑第一段的根名。`docRelPath` 非空就说明这篇在工作区内，
   * 但根可能不是当前激活那个（跨根跳转），所以按文档路径反查归属根。 */
  const crumbRoot = (() => {
    const p = doc.path.replace(/\\/g, '/').toLowerCase();
    return (
      roots.find((r) => {
        const rp = r.path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
        return p.startsWith(`${rp}/`);
      }) ?? roots.find((r) => r.id === activeRootId)
    );
  })();

  /** 主栏这一整套（面包屑 / 提示条 / 正文 / 查找条） */
  const mainColumn = (
    <>
      {/* R15-U3：正文顶部轻面包屑。只在工作区内文档上出现（单文件模式没有
          父根，一条只有文件名的横条纯属浪费高度）；专注模式下也藏起来 ——
          那时候用户要的是「满屏只有正文」。 */}
      {docRelPath && crumbRoot && !zenMode && (
        <BreadcrumbBar
          docRelPath={docRelPath}
          rootName={crumbRoot.name}
          files={files}
          docPath={doc.path}
          onPickFile={(f) => onOpenFile?.(f)}
          starred={progressMap[doc.path]?.starred === true}
          onToggleStar={() => void toggleStarred(doc.path)}
        />
      )}
      {/* P1-4：孤立批注汇总提示条。放在阅读区顶部、`Reader` 之前——
          它是「当前这篇文档」的状况，用户不一定开着右侧批注面板，
          顶部提示条在阅读时一定看得见。没有孤立批注时组件自己返回 null。 */}
      <AnnBar onShowPanel={() => onShowAnnPanel?.()} />
      {/* 第三轮审计 P0-3：解码丢了字节的警告条。这是**数据安全**提示，
          比孤立批注更靠上——它说的是「你现在保存就会永久损坏这个文件」。
          正常文件不占位（组件自己返回 null）。 */}
      <LossyBar />
      {/* R16-5：上次没保存的草稿。位置在 `LossyBar` 之后、`Reader` 之上：
          丢字节是「一保存就永久损坏」，比「有一份草稿可以恢复」严重一级，
          两者同时出现时先读严重那条。没有草稿 / 正在编辑时组件自己返回 null。 */}
      <DraftBar />
      <Reader
        doc={doc}
        docRelPath={docRelPath}
        knownMd={knownMd}
        toAssetUrl={toAssetUrl}
        onOpenDoc={(p, anchor, o) => {
          /*
           * R15-F2：Alt+点击内部链接 = 在右侧对照栏打开。
           *
           * 用 Alt 的理由见 `pipeline.ts` 的 `decorateLinks` 注释（Ctrl 在
           * 浏览器里是「新标签页」、在应用里已被大量快捷键占用，Alt 相对空闲）。
           * 不开分栏时 Alt+点击退化成普通打开 —— 用户不该因为多按了一个键
           * 就什么都打不开。
           *
           * 第八轮 P1：`p` 是 pipeline 算出来的「相对根」路径，`openSplit`
           * 要的是绝对路径。以前这里裸传 `p`，Alt+点击必失败且静默
           * （`openSplit` 的 false 返回值没人看），用户以为快捷键没生效。
           */
          if (o?.altKey) {
            openInSplit(abs(p));
            return;
          }
          openDocAt(p, anchor, true);
        }}
        onHeadingAnchor={(id) => onHeadingAnchor?.(id)}
        onAnchor={(id) => {
          // R11-S7：页内锚点跳转也算一次「位置变化」，要能被 Alt+← 退回来。
          // 它**不走**唯一压栈点（那条只认 `doc?.path` 变了没有），因为这里
          // 路径没变、只是滚动目标变了，所以显式通知 App 手工压一条。
          //
          // R13b-P1：滚动已经由 `Reader` 的 `onAnchor` 做过（它要先展开折叠
          // 章节再滚），这里再滚一次是重复劳动 —— 而且两次 smooth 滚动会互相
          // 打断，视觉上像抖了一下。这一层只负责「记历史卡」。
          onAnchorNav?.(id);
        }}
        onOpenDir={(p) => setDirPath(abs(p))}
        onEditAtLine={(line) => onEditAtLine?.(line)}
        onOpenHtml={(p) => void openExternalUrl(abs(p))}
        onExternal={(href) => void openExternalUrl(href)}
        onOpenFile={(p) => void openLocalFile(abs(p))}
        // F05：点击图片由 useLightbox 的事件委托接管（App 层），
        // 这里不需要再做任何事——留着回调是为了不让 pipeline 报「未处理」。
        onImage={() => undefined}
        onOutline={onOutline}
        initialFoldedIds={initialFoldedIds}
        onFoldChange={onFoldChange}
      />
      {/* P1-6：阅读区查找条（Ctrl+F）。跟 AnnBar 一样是 `.shell__main`
          的 flex 子项：出现时占一行、消失时让位，不会盖住正文，
          也不会让 `.doc-scroll` 的滚动位置跳。关着时组件自己返回 null。

          第三轮审计 P1-1：它必须排在 `<Reader />` **之后**。
          React 按树序跑 effect —— 排在前面时切文档会先跑查找条的 effect，
          去 `.doc` 里建索引拿到的还是上一篇的 DOM。现在索引主要由内容总线
          驱动（时序在结构上就对了），但这个顺序仍然更稳：`Reader` 先
          `setActiveContent`，查找条随后订阅时立刻就能读到正确快照。

          R15-F2：查找条只服务主栏 —— 它按 `#doc-scroll .doc` 建索引，
          副栏没有那个 id（隔离铁律 ①），所以放在左栏里天然不会串台。 */}
      <FindBar />
    </>
  );

  if (splitDoc) {
    return (
      <>
        <div
          className="split-row"
          ref={(el) => {
            splitRowRef.current = el;
          }}
        >
          {/* 左栏：主阅读区。宽度按 ratio 分配，`min-width: 0` 由 CSS 保证，
              否则长表格会把 flex 项撑破、把右栏挤没。 */}
          <div className="split-main" style={{ width: `${splitRatio * 100}%` }}>
            {mainColumn}
          </div>
          {/*
            中轴拖拽条。`role="separator"` + `aria-orientation="vertical"`
            是 ARIA 对分割条的标准写法；双击恢复 1:1 与 EditPane 一致。
          */}
          <div
            className="split-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左右两栏的宽度"
            title="拖动调整宽度，双击恢复 1:1"
            onPointerDown={startSplitResize}
            onDoubleClick={() => setSplitRatio(0.5)}
          />
          <aside
            className="split-pane"
            aria-label="右侧对照栏"
            style={{ width: `${(1 - splitRatio) * 100}%` }}
          >
            <div className="split-head">
              <span className="split-name" title={splitDoc.path}>
                {baseName(splitDoc.path)}
              </span>
              <span className="split-spacer" />
              {/*
                两个按钮用文字而不是图标：规格书 §2 只批准了五个新图标
                （locate / columns / star / starFilled / trash），「互换」
                「关闭」不在其中。硬造图标会让图标集与规格书对不上，
                而这里正好有横向空间放两个字。
              */}
              <button
                className={`mini-btn split-act${syncScroll ? ' on' : ''}`}
                aria-label="同步滚动"
                aria-pressed={syncScroll}
                title={
                  syncScroll
                    ? '同步滚动已开：滚一边另一边会跟着走'
                    : '同步滚动已关：两栏各自独立滚动'
                }
                onClick={toggleSyncScroll}
              >
                同步
              </button>
              <button
                className="mini-btn split-act"
                aria-label="与主栏互换"
                title="与主栏互换（对照栏这篇换到左边细读）"
                onClick={() => void swapSplitWithMain()}
              >
                互换
              </button>
              <button
                className="mini-btn split-act"
                aria-label="关闭右侧分栏"
                title="关闭右侧分栏"
                onClick={closeSplit}
              >
                关闭
              </button>
            </div>
            {/*
              右栏：纯阅读的对照栏，`isSecondary` 让 5 条隔离铁律全部生效
              （无 doc-scroll id / 不挂内容总线 / 不挂翻读键 / 不碰批注 store
              与划词浮条 / 不记阅读进度）。
            */}
            <Reader
              doc={splitDoc}
              docRelPath={splitRelPath ?? ''}
              knownMd={knownMd}
              /*
               * 第八轮 P1：副栏必须用自己的基准目录算图片 URL 与绝对路径。
               * 以前直接复用主栏的 `toAssetUrl` / `abs` —— 跨根对照时副栏的
               * 相对图片会按主栏的根去拼，必然 404 且不报错。
               */
              toAssetUrl={splitToAssetUrl}
              isSecondary
              /* 副栏里点内部链接 → 换算成绝对路径再开，失败要提示 */
              onOpenDoc={(p) => openInSplit(splitAbs(p))}
              onOpenDir={(p) => setDirPath(splitAbs(p))}
              onOpenHtml={(p) => void openExternalUrl(splitAbs(p))}
              onExternal={(href) => void openExternalUrl(href)}
              onOpenFile={(p) => void openLocalFile(splitAbs(p))}
              onImage={() => undefined}
            />
          </aside>
        </div>
        {dirPath && (
          <DirListDialog
            dirPath={dirPath}
            onPick={(p) => openDocAt(p, '', false)}
            onClose={() => setDirPath(null)}
          />
        )}
      </>
    );
  }

  return mainColumn;
}

export function App() {
  const theme = useUiStore((s) => s.theme);
  /**
   * R11-S3：真正画界面的那一套色板。
   *
   * `theme` 是**偏好**（可能是 `'system'`），`resolvedTheme` 是**色板键**
   * （只会是 dark/light/sepia）。下游一切「需要颜色」的地方都只能用后者，
   * 否则 `THEMES['system']` 是 undefined，界面会静默掉成无主题。
   */
  const resolvedTheme = useResolvedTheme();
  const fontSize = useUiStore((s) => s.fontSize);
  const contentWidth = useUiStore((s) => s.contentWidth);
  const lineHeight = useUiStore((s) => s.lineHeight);
  const cycleTheme = useUiStore((s) => s.cycleTheme);
  const adjustFontSize = useUiStore((s) => s.adjustFontSize);
  const sidebarHidden = useUiStore((s) => s.sidebarHidden);
  const zenMode = useUiStore((s) => s.zenMode);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const hydrateUi = useUiStore((s) => s.hydrate);
  const uiSnapshot = useUiStore((s) => s.snapshot);
  const fontFamily = useUiStore((s) => s.fontFamily);
  const codeFontFamily = useUiStore((s) => s.codeFontFamily);
  /* N06/P1-7：这四项不在组件里渲染，但要进偏好持久化的依赖数组，
     否则改了它们不会立刻写库（重启就丢）。订阅它们仅为了驱动保存效果。 */
  const allowHtml = useUiStore((s) => s.allowHtml);
  const defaultLocked = useUiStore((s) => s.defaultLocked);
  const ignoreRules = useUiStore((s) => s.ignoreRules);
  /* P1-7：面板宽度。和上面三项一样，只为了进持久化依赖数组 + 喂给
     applyUiToDom；拖拽过程中的实时宽度由 usePanelResize 直接写 CSS 变量。 */
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const rightWidth = useUiStore((s) => s.rightWidth);
  const setSidebarWidth = useUiStore((s) => s.setSidebarWidth);
  const setRightWidth = useUiStore((s) => s.setRightWidth);
  /* R11 Phase 2：为了让这些偏好**改了就立刻写库**，必须订阅它们 ——
     `snapshot()` 里虽然读的是 `get()`，但 React 得先重渲染才会跑下面的
     持久化 effect。订阅列表漏一项，那一项就得等下次别的偏好变化才顺带存下去。 */
  const treeSort = useUiStore((s) => s.treeSort);
  const setTreeSort = useUiStore((s) => s.setTreeSort);
  /**
   * R11-S8：侧栏文件排序。三档循环，偏好落 `ui.treeSort`。
   *
   * 目录永远按名称排（见 `buildDirTree` 的注释），所以「按时间」不是把整棵
   * 树重排，只是每个目录里的文件按 mtime 降序 —— 看起来就是「刚改过的那批
   * 浮到各自文件夹的顶部」。
   */
  const sortBy = treeSort;
  const handleToggleSort = useCallback(() => {
    const cur = useUiStore.getState().treeSort;
    const i = TREE_SORT_ORDER.indexOf(cur);
    setTreeSort(TREE_SORT_ORDER[(i + 1) % TREE_SORT_ORDER.length] ?? 'name');
  }, [setTreeSort]);
  const externalEditor = useUiStore((s) => s.externalEditor);
  const fmDefaultOpen = useUiStore((s) => s.fmDefaultOpen);
  const resetFontSize = useUiStore((s) => s.resetFontSize);

  const roots = useWorkspaceStore((s) => s.roots);
  const activeRootId = useWorkspaceStore((s) => s.activeRootId);
  /**
   * P1-4：反链面板要用**当前文档真正所属**的根，不是侧栏停着的那个。
   * 侧栏在 RootA、正文里打开的是从搜索结果点进来的 RootB 的笔记时，
   * 拿 activeRootId 去查 acklinks_get(root_id, path) 必然是空的。
   */
  const ownerRootId = useDocStore((s) => s.ownerRootId);
  const files = useWorkspaceStore((s) => s.files);
  const loading = useWorkspaceStore((s) => s.loading);
  const collapsed = useWorkspaceStore((s) => s.collapsed);
  const initWorkspace = useWorkspaceStore((s) => s.init);
  const addFolder = useWorkspaceStore((s) => s.addFolder);
  // 第二轮审计追加优化 1：按绝对路径加根（命令行 / 单实例转发 / 拖放共用）。
  // `confirm=false` 才会估文件数、才可能弹大目录三选一。
  const addRootByPath = useWorkspaceStore((s) => s.addRootByPath);
  // P1-7：大目录防护用 —— 用户在三选一里选了「只索引 md / 限制深度」之后，
  // 要带着新参数重新加一次根。
  const rescanRoot = useWorkspaceStore((s) => s.rescanRoot);
  const scanProgress = useWorkspaceStore((s) => s.scanProgress);
  const cancelScan = useWorkspaceStore((s) => s.cancelScan);
  const setActiveRoot = useWorkspaceStore((s) => s.setActiveRoot);
  const removeRoot = useWorkspaceStore((s) => s.removeRoot);
  const toggleCollapsed = useWorkspaceStore((s) => s.toggleCollapsed);
  const collapseAll = useWorkspaceStore((s) => s.collapseAll);
  const expandAll = useWorkspaceStore((s) => s.expandAll);
  /* R15-U3：只展开指定目录（文件树「定位当前文档」用），不碰用户折叠的其他分支 */
  const expandDirs = useWorkspaceStore((s) => s.expandDirs);
  const orderedFiles = useWorkspaceStore((s) => s.ordered);

  /* ---------------- P1-6：扫描模式 + 命名工作区 ---------------- */
  const scanMode = useWorkspaceStore((s) => s.mode);
  const setScanMode = useWorkspaceStore((s) => s.setMode);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const saveWorkspace = useWorkspaceStore((s) => s.saveWorkspace);
  const createWorkspace = useWorkspaceStore((s) => s.createWorkspace);
  const switchWorkspace = useWorkspaceStore((s) => s.switchWorkspace);
  const deleteWorkspace = useWorkspaceStore((s) => s.deleteWorkspace);
  const missingRoots = useWorkspaceStore((s) => s.missingRoots);
  /**
   * P1-6：缺失根目录提示是「一次性的」——
   * 切换工作区时弹出来，用户点掉之后就不再烦他，直到下次再切。
   * 直接改 store 里的 `missingRoots` 会让它和真实状态脱钩（那是后端给的
   * 事实），所以这里只在本组件里记一个「已经看过了」。
   */
  const [missingDismissed, setMissingDismissed] = useState(false);
  const visibleMissingRoots = missingDismissed ? [] : missingRoots;
  /**
   * 命令面板里点了「工作区：保存 / 切换 / 删除…」时，让侧栏把菜单展开。
   *
   * 用「递增计数器」而不是布尔：命令可能连着按两次，布尔第二次不变、
   * 菜单已经关掉的话就再也不会打开。
   */
  const [workspaceMenuRequest, setWorkspaceMenuRequest] = useState(0);

  const doc = useDocStore((s) => s.doc);
  const openDoc = useDocStore((s) => s.open);
  const unlocked = useDocStore((s) => s.unlocked);
  const editMode = useDocStore((s) => s.editMode);
  const setEditMode = useDocStore((s) => s.setEditMode);
  const setUnlocked = useDocStore((s) => s.setUnlocked);
  const annList = useAnnStore((s) => s.list);
  const annCounts = useAnnStore((s) => s.counts);
  const orphanIds = useAnnStore((s) => s.orphanIds);
  const annSetEditing = useAnnStore((s) => s.setEditing);

  /**
   * BUG-11：锁状态的**唯一**切换入口。
   *
   * 以前三处各写一遍，还都写反了：顶栏按钮 `setUnlocked(!unlocked)` 之后拿
   * 闭包里的旧值去判断该报哪条 toast，于是「解锁」时提示「已锁定为只读」；
   * 命令面板同理；`Ctrl+L` 干脆一条提示都没有 —— 用户按了快捷键看界面没反应，
   * 以为坏了。这里以 store 的**最新**值为准算一次 next，再据此选文案与级别。
   */
  /*
   * R15-U2：两个 ref 让「进/出编辑模式」的两个入口互相调用而不炸依赖数组。
   *
   * `enterEditMode` 在已处于编辑态时要转调 `exitEditMode`，两个 useCallback
   * 互相依赖会形成循环 —— 用 ref 打破：`exitEditModeRef` 在 `exitEditMode`
   * 定义后立刻赋值，调用时永远拿到最新那个函数。
   *
   * `editTopLineRef` 是 `EditPane` 注册进来的「编辑器视口首行」读取器。
   * 编辑器由 EditPane 内部持有（CodeMirror 还是动态 import 的），App 拿不到
   * 它的 handle，所以只能由它反向注册一个读取函数。
   */
  const exitEditModeRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const editTopLineRef = useRef<() => number>(() => 0);
  /*
   * R15-U4：`[` / `]` 切篇的回调。`useReaderKeys` 在 `step` 之前调用（钩子
   * 必须按固定顺序、不能挪到后面），所以用一个 ref 把 `step` 递进去 ——
   * 和上面两个 ref 同一个套路。
   */
  const flipToSiblingRef = useRef<(dir: number) => void>(() => undefined);

  const handleToggleLock = useCallback(() => {
    const next = !useDocStore.getState().unlocked;
    setUnlocked(next);
    toast.push(
      next ? '已解锁：可勾选待办、加批注与编辑' : '已锁定为只读（防误触）',
      next ? 'warn' : 'ok',
    );
  }, [setUnlocked]);

  /**
   * R15-U1/U2：进入编辑模式的**唯一**入口。
   *
   * 以前三处各写一遍「先判 unlocked，没解锁就 toast 拦下来」，于是用户
   * 想改一个字要先按 Ctrl+L 再按 Ctrl+E —— 两道门只为防误触，可编辑本身
   * 是明确意图（点按钮 / 按快捷键 / 点右键菜单都是主动动作）。
   * 现在统一：没解锁就顺手解锁并告知一声，然后直接进。
   *
   * `targetLine` 是「进去之后光标停在第几行」；不传就从阅读区视口顶行推。
   */
  const enterEditMode = useCallback(
    (targetLine?: number) => {
      const st = useDocStore.getState();
      if (!st.doc) return;
      if (st.editMode) {
        void exitEditModeRef.current();
        return;
      }
      if (!st.unlocked) {
        st.setUnlocked(true);
        toast.info('已自动解锁并进入编辑模式');
      }
      // R15-U2：不带 targetLine 时，用「阅读区视口顶部那一行」作为落点，
      // 这样在长文中部按 Ctrl+E，光标落在你正在看的地方而不是文件开头。
      let line = targetLine ?? 0;
      if (!line || line < 1) {
        const scroller = document.getElementById('doc-scroll');
        const host = scroller?.querySelector<HTMLElement>('.doc') ?? null;
        if (scroller && host) {
          const anchor = readLineAnchor(scroller, host);
          line = anchor.line;
        }
      }
      if (line && line > 0) useDocStore.getState().setEditJumpLine(line);
      useDocStore.getState().setEditMode(true);
    },
    [],
  );

  /**
   * R15-U2 / 第八轮 P0：退出编辑模式的**唯一**入口。
   *
   * 三处退出路径（Ctrl+E、顶栏铅笔、命令面板）现在都走这里；以前它们直接
   * 调 `setEditMode(false)`，把 `EditPane` 里那份没保存的 `text` 连同脏标记
   * 一起丢掉，`confirmLeave` 只在 EditPane 自己的「退出」按钮上生效 ——
   * 也就是说快捷键退出等于静默丢稿。
   *
   * 所以先问 `confirmLeave`（它自己判脏、自己弹三选一、保存失败会返回 false），
   * 用户取消就原地不动；确认后才记 `readJumpLine` 并真正退出。
   */
  const exitEditMode = useCallback(async () => {
    // 惰性 import：dirtyGuard 是编辑器那片代码的依赖，App 只在退出时才用得到
    const { confirmLeave } = await import('@/features/editor/dirtyGuard');
    const ok = await confirmLeave({ reason: '退出编辑模式' });
    if (!ok) return;
    const line = editTopLineRef.current();
    if (line && line > 0) useDocStore.getState().setReadJumpLine(line);
    useDocStore.getState().setEditMode(false);
  }, []);
  exitEditModeRef.current = exitEditMode;

  /*
   * P1-7：右栏状态搬进 ui store。
   *
   * 以前是组件里的 useState，于是「右栏开着哪个面板」既存不住、也进不了
   * `ui_set`（持久化 effect 的依赖里挂着 `rightPanel`，但它压根不是 store 字段，
   * 重启就回到 null）。现在真源在 store，这里保留同名局部变量让调用点不用改：
   * 值直接取 store，setter 包一层以兼容既有的函数式写法 `setRightPanel(cur => ...)`。
   */
  const rightPanel = useUiStore((s) => s.rightPanel);
  const storeSetRightPanel = useUiStore((s) => s.setRightPanel);
  const setRightPanel = useCallback(
    (next: RightPanelKind | ((cur: RightPanelKind) => RightPanelKind)) => {
      const cur = useUiStore.getState().rightPanel;
      storeSetRightPanel(typeof next === 'function' ? next(cur) : next);
    },
    [storeSetRightPanel],
  );
  const [outline, setOutline] = useState<import('@/render').OutlineItem[]>([]);
  const [activeHeading, setActiveHeading] = useState<string | null>(null);

  /**
   * R16-4：按文档路径记住「哪些章节是折起的」。
   *
   * **纯会话内存、不落库**（规格书 §3 Phase 2 明确要求，也刻意不进
   * `UI_STATE_KEYS`）：折叠是一个「我现在正看到哪」的临时状态，
   * 下次启动应该回到完整视图，而不是继承上次会话里折起的一堆标题。
   *
   * 键用 `path.replace(/\\/g, '/').toLowerCase()` 而不是原始路径：
   * 同一个文件可能从标签、搜索结果、反链进来，路径大小写与分隔符
   * 都可能不同，不归一化就等于没记住。
   */
  const foldedByPathRef = useRef<Map<string, string[]>>(new Map());
  const foldedKey = (p: string | undefined | null): string =>
    (p ?? '').replace(/\\/g, '/').toLowerCase();
  /**
   * 当前文档要恢复的折叠 id。
   *
   * **不用 useMemo**：`handleFoldChange` 只改 ref、不触发重渲染，memo 会在
   * 「用户手动折了几节之后文件被外部改动触发重渲染」这类场景返回旧数组，
   * 于是刷新一遍又变回只有最早折的那几节。每次渲染做一次 Map 查找更省心，
   * 代价可以忽略（而且 `get` 返回的是同一个数组引用，不会让下层的 prop 抖动）。
   */
  const initialFoldedIds = doc ? foldedByPathRef.current.get(foldedKey(doc.path)) : undefined;
  const handleFoldChange = useCallback(
    (path: string, foldedIds: string[]) => {
      const key = foldedKey(path);
      if (foldedIds.length === 0) foldedByPathRef.current.delete(key);
      else foldedByPathRef.current.set(key, foldedIds);
    },
    [],
  );
  /**
   * R16-4：大纲里的一键折展。
   *
   * 直接操作正文 DOM 而不是改 React 状态：折叠是「给标题加 class +
   * 藏起后继兄弟」，本来就没有中间状态（`pipeline.ts` 的
   * `foldAllSections` 就是同步做完的）。做完把结果回写会话记忆。
   *
   * **`foldAllSections` 的返回值是「这一次真正被改动的 id」，不是「当前全部
   * 折起的 id」** —— 不能直接当折叠集合存。踩过的两种反例：
   * ① 已经全折起时再点「折起」，返回空数组，存下来就等于「这篇没有折叠」；
   * ② 点「展开」时返回的是「被展开的那 60 条」，存下来等于「全都折着」。
   * 症状是「点展开 → 切到别的文档 → 切回来，整篇又全折起来了」。
   * 所以改完必须**重新读一遍当前状态**（`getFoldedHeadingIds`）。
   */
  const foldAll = useCallback(
    (folded: boolean) => {
      // 分块渲染的大文档里，靠后的标题此刻还没插进 DOM，折不到它们 ——
      // 先同步补完剩下的块，否则「一键折起」在长文里只折了前几节。
      const snap = getActiveContent();
      if (snap && !snap.complete) snap.rendered.finishNow();
      // 限定在阅读区里找：双栏时页面上有两个 `.doc`，裸选择器会抓到主栏
      // 之外的那个（副栏折叠状态按文档各记各的，不该被主栏的命令改）。
      const host = document.querySelector<HTMLElement>('#doc-scroll .doc');
      if (!host) return;
      foldAllSections(host, folded);
      if (doc) handleFoldChange(doc.path, getFoldedHeadingIds(host));
    },
    [doc, handleFoldChange],
  );

  // MAJOR-2：编辑预览也要把相对图片换成 asset URL，换算逻辑与阅读区共用
  // （见 `src/app/assetUrl.ts`，以前阅读区里手写了一份、预览区完全没传）。
  const toAssetUrl = useAssetUrl();

  /**
   * R15-F3 / 第八轮补修（P1）：拉全库批注的回调必须**引用稳定**。
   *
   * `AnnPanel` 把它当成自己「要不要重新发 IPC」的依赖之一。以前这里写成内联
   * 箭头函数 `() => backend.annListAll()`，App 每重渲染一次就是新引用 →
   * 面板收到新 prop → 重发一次全库查询，并伴随一次 `globalLoading` 翻转。
   * 依赖数组为空（`backend` 是模块单例，不需要进依赖）。
   */
  const loadAllAnns = useCallback(() => backend.annListAll(), []);

  // P1-7：面板宽度拖拽。拖拽中只写 CSS 变量（不 setState，否则每帧重渲染
  // 整棵 App 树），松手才提交到 store、由持久化 effect 写库。
  const sidebarResize = usePanelResize('sidebar', {
    width: sidebarWidth,
    grow: 'right',
    onLive: (w) => setPanelWidthVar('sidebar', w),
    onCommit: setSidebarWidth,
  });
  const rightResize = usePanelResize('right', {
    width: rightWidth,
    grow: 'left',
    onLive: (w) => setPanelWidthVar('right', w),
    onCommit: setRightWidth,
  });

  // F09：滚动时更新大纲高亮
  useEffect(() => {
    if (rightPanel !== 'outline' || outline.length === 0) return;
    // BUG-06：编辑模式下阅读区整个被 EditPane 取代，`#doc-scroll` 不存在。
    // 以前只判 `!el` 就 return，但依赖数组里没有 `editMode` —— 从编辑模式
    // 退出来时 `#doc-scroll` 是新挂载的 DOM，而这段 effect 从头到尾没重跑过，
    // 于是监听永远绑在已卸载的旧节点上，大纲高亮从此卡死。
    if (editMode) return;
    const el = document.getElementById('doc-scroll');
    if (!el) return;
    let raf: number | null = null;
    const onScroll = () => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        setActiveHeading(computeActiveHeading(outline, el.scrollTop, 80, el));
      });
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [rightPanel, outline, editMode, doc?.path]);

  const progressMap = useProgressStore((s) => s.map);
  const recents = useProgressStore((s) => s.recents);
  const loadProgress = useProgressStore((s) => s.loadAll);
  const loadRecents = useProgressStore((s) => s.loadRecents);
  const markVisited = useProgressStore((s) => s.markVisited);
  const pushRecent = useProgressStore((s) => s.pushRecent);
  const removeRecent = useProgressStore((s) => s.removeRecent);
  const pinRecent = useProgressStore((s) => s.pinRecent);

  /*
   * R15-F2：双栏并排阅读（App 层只需要三项，其余在 `ReaderPane` 里读）。
   *
   * 副栏是纯阅读的瞬态，不走 `useDocStore`/`useTabsStore` —— 这是规格书
   * 「严格限 2 栏 + 不污染主栏状态」的直接落点：右栏看什么与「当前文档」
   * 「有哪些标签」完全是两回事。App 层要这三项是为了标签右键菜单能翻文案。
   */
  const splitDoc = useSplitStore((s) => s.doc);
  const openSplit = useSplitStore((s) => s.openSplit);
  const closeSplit = useSplitStore((s) => s.closeSplit);

  /**
   * R16-2：把某篇送到右侧分栏，失败时统一提示。
   *
   * 这是 App 层的入口（侧栏 Alt+点击 / 搜索 Alt+点击 / 右键菜单都走它），
   * 与 `ReaderPane` 里那个 `openInSplit` 是同一套判据但**不能复用**：
   * 那个在 `ReaderPane` 作用域里，而侧栏与搜索面板的同级兄弟在 App 层。
   *
   * 失败判据沿用第八轮的结论：只有 `useSplitStore.getState().error` 非空
   * 才算真失败 —— `openSplit` 返回 false 也可能是「被更晚的请求顶掉」或
   * 「用户刚关了分栏」，那两种都正常，弹红条反而是误报。
   */
  const openSplitWithToast = useCallback(
    (path: string) => {
      void openSplit(path, resolveRelPathOf(path) ?? undefined).then((ok) => {
        if (ok) return;
        const why = useSplitStore.getState().error;
        if (why) toast.err(`右侧打开失败：${why}`);
      });
    },
    [openSplit],
  );

  /**
   * 大目录三选一（P1-7）。
   *
   * 三个选项对应架构文档 §F14 的原文：「弹窗提示，并允许『只索引 md /
   * 设置深度上限 / 取消』。扫描和索引在后台进行，显示进度，可以取消」。
   * 用户选了之后要**带着新参数重新加根**，不能沿用上一次失败的调用
   * （`root_add` 带 `confirm:true` 就彻底跳过估算，等于防护失效）。
   *
   * 返回值表示「到底加没加进去」，供 `addFolderByPath` 区分成功与取消。
   */
  const handleLargeDirectory = useCallback(
    async (path: string, count: number | undefined): Promise<boolean> => {
      const label = count === undefined ? '非常多' : count.toLocaleString('zh-CN');
      const choice = await askChoice({
        title: '这个文件夹很大',
        body: (
          <>
            里面有大约 <b>{label}</b> 个文件，全部索引会占用较多时间和内存。
            <br />
            可以只索引 Markdown、或者限制扫描层数。
          </>
        ),
        choices: [
          { value: 'md', label: '只索引 md', variant: 'primary' },
          { value: 'depth', label: '只扫前 3 层' },
          { value: 'cancel', label: '取消', variant: 'plain' },
        ],
        cancelValue: 'cancel',
        focusValue: 'md',
      });
      if (choice === 'cancel' || !path) return false;
      try {
        const info = await rescanRoot(path, choice === 'depth' ? { maxDepth: 3 } : { mode: 'md' });
        if (!info) return false;
        toast.ok(
          choice === 'depth'
            ? `已加入工作区：${info.name}（只扫前 3 层）`
            : `已加入工作区：${info.name}（只索引 Markdown）`,
        );
        void pushRecent('folder', info.path);
        return true;
      } catch (e2) {
        toast.err(toBackendError(e2).message);
        return false;
      }
    },
    [rescanRoot, pushRecent],
  );

  /**
   * 按绝对路径加一个目录进工作区（含大目录三选一）。
   *
   * 第二轮审计追加优化 1：命令行、单实例转发、拖放**三条入口**以前都直接
   * `addRootByPath(p, true)` —— 那个 `true` 是 `confirm`，等于「跳过文件数
   * 估算」。于是误拖一个盘符根（几十万文件）进去，`tree_scan` 会把应用
   * 卡住几十秒；而「打开文件夹」按钮走的是 `confirm=false`，是会弹三选一的。
   * 同一个应用里两条入口两套行为，属于纯 bug。
   *
   * 返回值区分四种结果，让调用方能给出对的提示（见 `openExternal.ts`）。
   */
  const addFolderByPath = useCallback(
    async (path: string): Promise<AddFolderOutcome> => {
      try {
        const info = await addRootByPath(path, false);
        if (!info) return 'cancelled';
        toast.ok(`已加入工作区：${info.name}（${info.fileCount} 个文件）`);
        void pushRecent('folder', info.path);
        return 'added';
      } catch (e) {
        const err = toBackendError(e);
        // 大目录：交给三选一，选完由 `handleLargeDirectory` 自己决定成败
        if (err.code === 'needs_confirm' && err.kind === 'largeDirectory') {
          const ok = await handleLargeDirectory(err.detail?.path ?? path, err.detail?.fileCount);
          return ok ? 'added' : 'cancelled';
        }
        // `prepare_root` 对文件返回 NotFound「…（这不是一个文件夹）」。
        // 这不是「加目录失败」，是「拖错了东西」，要单独区分以便给
        // 「不支持这个文件类型」的提示（审计 §四.3 决策）。
        if (/这不是一个文件夹/.test(err.message)) return 'not-a-dir';
        // 已经在工作区里：幂等，算加成功（后端 `prepare_root` 直接返回已有根）
        if (/已经在工作区/.test(err.message)) return 'added';
        toast.err(err.message);
        return 'failed';
      }
    },
    [addRootByPath, pushRecent, handleLargeDirectory],
  );

  /**
   * P1-2：最近记录里哪些条目已经失效（P1-2 指示「失效路径置灰」）。
   *
   * 判断不看磁盘（同步读盘会让渲染变慢），只看现有信息：
   *  - 文件：不在当前根的文件树里 → 可能被删/改名，也可能属于别的根（切根后常见）。
   *    所以只有「当前根的文件树已经加载完（files.length > 0）且确实找不到」才置灰。
   *  - 目录：不在已打开的根列表里 → 置灰（根被移除）。
   * 点一下仍然会尝试打开，真不存在时后端会报错并 toast，不会静默失败。
   */
  const missingRecent = useMemo(() => {
    const out: Record<string, true> = {};
    if (recents.length === 0) return out;
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const fileSet = new Set(files.map((f) => norm(f.path)));
    const rootSet = new Set(roots.map((r) => norm(r.path)));
    const treeReady = files.length > 0;
    for (const r of recents) {
      const k = norm(r.path);
      if (r.kind === 'folder') {
        if (!rootSet.has(k)) out[r.path] = true;
      } else if (treeReady && !fileSet.has(k)) {
        // 单文件模式（roots 为空）时 files 也是空的，treeReady 会挡住误判
        out[r.path] = true;
      }
    }
    return out;
  }, [recents, files, roots]);

  /**
   * P2-1：欢迎页的「继续阅读」卡片。
   *
   * 从进度表里挑一本「读到一半」的文档：比例在 2%~96% 之间、没标已读。
   * 低于 2% 说明只是随手点开扫了一眼，推它没意义；超过 96% 基本读完了，
   * 再推过去只是让人重看结尾（已读标记由后端在 >96% 时自动置位，这里再
   * 兜一层是因为自动置位只在有 `read` 写入时发生）。
   *
   * 只认 `lastAt` 最新的那本 —— 一张卡片，不做列表。用户真想找更多的
   * 会去侧栏「最近打开」。
   */
  const continueReading = useMemo(() => {
    let best: ProgressRecord | null = null;
    for (const p of Object.values(progressMap)) {
      if (!isMarkdownPath(p.path)) continue;
      if (p.read) continue;
      if (!(p.ratio >= 0.02 && p.ratio < 0.96)) continue;
      if (!best || p.lastAt > best.lastAt) best = p;
    }
    return best;
  }, [progressMap]);

  const setSearchScope = useSearchStore((s) => s.setScope);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [tab, setTab] = useState<SideTab>('files');

  // M6：实时同步（替代轮询）
  const autoRefresh = useUiStore((s) => s.autoRefresh);
  const codeWrap = useUiStore((s) => s.codeWrap);
  /**
   * R11-P7-FE：当前文档是工作区外的独立文件吗？
   *
   * `ownerRootId` 为空说明这篇不属于任何根（从「本机浏览」「最近打开」
   * 或者拖进来的）。这类文档以前拿不到监听 —— 外部改盘后界面永远不动，
   * 而且没有任何提示，看起来就像实时同步坏了。
   */
  const standaloneWatchPath = doc && !ownerRootId ? doc.path : null;
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  /**
   * R12-P2-1：追底模式（Follow Tail）。
   *
   * 场景：用阅读器盯一份正在被追加写的文件（跑日志、AI 边生成边写、别的进程
   * 往同一个 md 里落内容）。默认行为是「原地保持滚动位置」，于是新追加的东西
   * 永远在屏幕下方看不到，用户得自己去滚。
   *
   * 三条设计约束：
   *   1. **默认关**。普通阅读时自动滚底是灾难 —— 手一停就被拽走。
   *   2. **会话级，不落库**。它是「我这几分钟在盯日志」的临时姿势，
   *      下次开应用还追底会让人莫名其妙（与 `alwaysOnTop` 同一套理由）。
   *   3. 只在**自动刷新成功**时滚，用户手动按 F5 或切文档都不滚。
   *
   * R13-P2-3：状态搬进 `useUiStore` —— `Reader` 里的 `useScrollMemory` 也要读它
   * （开启时同文档重载不能还原记忆位置，否则两边抢 `scrollTop`，滚动条来回跳），
   * 而局部 state 传不进那个 hook。
   */
  const followTail = useUiStore((s) => s.followTail);
  const setFollowTail = useUiStore((s) => s.setFollowTail);

  /**
   * R13-P2-3：追底滚底动作，抽出来给「外部更新」与「分块渲染落地」共用。
   *
   * 为什么要等渲染/分块真的落地：`onSynced` 触发时 `useLiveSync` 只改完
   * store，正文重建在 Reader 的渲染 effect 里、分块还在陆续插。直接滚会在
   * 内容还没长完时停在半路 —— 而且分块插完还会把 scrollHeight 再撑高。
   * 所以先 `finishNow()` 把剩下的块一次性补完，再等一帧布局，然后滚到底。
   */
  const scrollToTail = useCallback(() => {
    const snap = getActiveContent();
    if (snap && !snap.complete) snap.rendered.finishNow();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = document.getElementById('doc-scroll');
        if (!el) return;
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      });
    });
  }, []);

  useLiveSync({
    rootId: activeRootId,
    standalonePath: standaloneWatchPath,
    enabled: autoRefresh,
    onRefreshTree: () => void useWorkspaceStore.getState().refresh(),
    onSynced: (at) => {
      setSyncedAt(at);
      if (!followTail) return;
      scrollToTail();
    },
  });

  /**
   * R13-P2-3：追底模式下，分块渲染每落地一批就跟到底。
   *
   * 只靠 `onSynced` 会漏掉「内容还在陆续进 DOM」的那段：一次 300KB 的
   * 追加写会分很多批插，第一批插完滚到底，后面几批又把底部顶下去，
   * 用户看到的是「滚动条停在离底几百像素的地方慢慢追」。
   * 订阅 `contentBus` 的 `'more'`/`'done'` 补上这一截。
   */
  useEffect(() => {
    if (!followTail) return;
    return subscribeContent((_snap, phase) => {
      if (phase === 'more' || phase === 'done') scrollToTail();
    });
  }, [followTail, scrollToTail]);

  /**
   * R13-P2-3：自动刷新被关掉时，追底按钮必须说实话。
   *
   * 两个开关是串联的：`useLiveSync(enabled: autoRefresh)` —— 自动刷新关着
   * 就不会有 `onSynced`，追底永远不会触发。用户点了追底却什么也没发生，
   * 只会觉得这个按钮坏了。所以这里把「追底开着但自动刷新关着」这个
   * 空转状态直接说出来，并给一条一键修好的路。
   */
  useEffect(() => {
    if (!followTail || autoRefresh) return;
    toast.warn('追底需要自动刷新：当前自动刷新是关的，文件变了也不会滚到底', {
      label: '打开自动刷新',
      run: () => useUiStore.getState().setAutoRefresh(true),
    });
  }, [followTail, autoRefresh]);
  const manualReload = useManualReload();

  /**
   * R11-A8：只读态单手翻读（Space / Shift+Space / j / k / g g / G）。
   *
   * 必须挂在 App 这一层，而不是 Reader 里：它要读 `editMode` 与浮层深度，
   * 而且阅读区在编辑模式下整个被替换 —— 挂在 Reader 里的话，退出编辑后
   * 那套监听要重新绑一遍才生效，中间有一段时间按键是哑的。
   *
   * `enabled` 只判「有文档且不在编辑模式」，其余闸门（输入法、焦点、
   * 浮层、修饰键）都在 hook 内部，见 `useReaderKeys` 的注释。
   *
   * R15-U4：顺手接上 `[` / `]` 安全切篇。它们和裸 `←`/`→` 走同一个
   * `step()`，但那两个键有 3 道额外守卫（选区、树形控件、横滚容器），
   * 而这两个键含义唯一 —— 想切的时候一定切得到。
   */
  useReaderKeys(!!doc && !editMode, (dir) => flipToSiblingRef.current?.(dir));

  /**
   * R11-P7-FE：「已同步」微标只亮 2.5 秒。
   *
   * 时间戳放 state 而不是 boolean，是因为连着改三次文件时每次都要重新计时 ——
   * 若只存 true，第二次的 `setSyncedAt(true)` 跟旧值相同不触发渲染，微标会
   * 在第一次的定时器到点时提前消失。
   */
  useEffect(() => {
    if (syncedAt === null) return;
    const t = setTimeout(() => setSyncedAt(null), 2500);
    return () => clearTimeout(t);
  }, [syncedAt]);

  // N01：多标签（与 doc store 联动）
  const tabs = useTabsStore((s) => s.tabs);
  const tabIndex = useTabsStore((s) => s.activeIndex);
  const openTab = useTabsStore((s) => s.openTab);
  const closeTab = useTabsStore((s) => s.closeTab);
  const setTabActive = useTabsStore((s) => s.setActive);
  const moveTab = useTabsStore((s) => s.moveTab);
  const cycleTab = useTabsStore((s) => s.cycle);
  const closeOtherTabs = useTabsStore((s) => s.closeOthers);
  const closeAllTabs = useTabsStore((s) => s.closeAll);
  // R11-S4：浏览器级标签 —— 固定 / 关闭右侧 / 恢复已关闭
  const togglePinTab = useTabsStore((s) => s.togglePin);
  const closeTabsToRight = useTabsStore((s) => s.closeToRight);
  const reopenClosedTab = useTabsStore((s) => s.reopenClosedTab);
  const restoreTabs = useTabsStore((s) => s.restore);
  const persistTabs = useTabsStore((s) => s.persist);

  // F05：图片灯箱（事件委托到 .doc）
  const renderToken = useDocStore((s) => s.renderToken);
  const lightbox = useLightbox(!!doc && !editMode, renderToken);

  /**
   * P1-6：「全部文件」模式下从侧栏点开一张图片。
   *
   * 那张图不在正文里，`useLightbox` 的 `openAt` 是从 `.doc` 收集图片列表的，
   * 这里没有 DOM 可点 —— 直接把它换算成 asset URL 交给 `openImages`。
   *
   * 为什么不用 `openLocalFile`（调系统默认看图程序）：看图这种只读动作，
   * 弹一个外部窗口再抢走焦点，比就地放大糟得多，而且外部程序关掉之后
   * 用户还得自己找回来。
   */
  const openImagePreview = useCallback(
    (absPath: string, name: string) => {
      // `assetUrl` 是同步的（只是字符串拼接 + percent-encoding），
      // 包一层 try 是因为路径里可能有非 ASCII 字符。
      try {
        lightbox.openImages([backend.assetUrl(absPath)]);
      } catch {
        toast.err(`打不开图片：${name}`);
      }
    },
    [lightbox],
  );

  // F32：拖放打开 —— 调用点在下面 `addFolderByPath` 定义之后
  // （它有必填的 `onAddFolder`，而那个回调要等 `handleLargeDirectory`
  //  等一堆 useCallback 就位才能建出来；在这里调用会撞 TDZ）。
  const [quickOpen, setQuickOpen] = useState(false);
  // P0-4：快速打开的候选要跨所有根，不能只看当前根
  const [allFiles, setAllFiles] = useState<FileEntry[] | null>(null);
  // P1-7：同一个面板两种用法 —— Ctrl+P 只按文件名找，Ctrl+K 多一段全文搜索。
  const [quickFullText, setQuickFullText] = useState(false);
  const navRef = useRef<NavHistory>(new NavHistory());
  /**
   * R11-S7：`true` 表示「当前这一次文档切换是回放历史造成的」。
   *
   * 历史压栈收敛到唯一一处（监听 `doc?.path` 变化，见下面的 effect），
   * 于是必须有个办法区分「用户主动打开了另一篇」和「用户按了 Alt+←」——
   * 后者如果也压栈，后退一步会立刻把刚才那个位置再推一遍，
   * `canForward()` 永远为真、历史栈里堆满重复项、一直 back 也回不到最早的文件。
   */
  const isReplayingHistoryRef = useRef(false);
  /** 上一次看到的文档路径；用于判断「路径是否真的变了」。 */
  const prevDocPathRef = useRef<string | null>(null);
  /** 顶栏前进/后退按钮的可用态。 */
  const [navCan, setNavCan] = useState({ back: false, forward: false });
  /**
   * 下一次压栈要带的页内锚点。
   *
   * 压栈收敛到「`doc?.path` 变了」这一处之后，就没法在调用点把锚点塞进去了
   * （调用点先改 URL/滚动，文档切换是后到的）。所以用一个小邮箱：需要带锚点
   * 的那一方先写进来，effect 压栈时取走并清空。只消费一次，避免这一跳的
   * 锚点粘到下一次无关的打开上。
   */
  const pendingAnchorRef = useRef('');

  /**
   * 打开快速打开面板（P0-4）。
   *
   * 先把所有根的 md 文件汇总好再开面板——多根工作区下只喂当前根，
   * 用户会以为「另一个根的文件不见了」。汇总有缓存，同一次会话里
   * 只有首次（或根变化后）才真的扫盘。
   */
  const openQuickOpen = useCallback(async () => {
    const list = await useWorkspaceStore.getState().collectAllFiles();
    setAllFiles(list);
    setQuickFullText(false);
    setQuickOpen(true);
  }, []);

  /**
   * 顶栏快速搜索（P1-7，F17）：Ctrl+K。
   *
   * 面板与 Ctrl+P 是同一个，区别是开了第二段：文件名一个都匹配不上时，
   * 按回车再做全文搜索（架构文档第 144 行）。不这么做的话，用户想找
   * 「哪篇笔记里提过 ThreadLocal」就得先记住它在哪个文件里。
   */
  const openQuickSearch = useCallback(async () => {
    const list = await useWorkspaceStore.getState().collectAllFiles();
    setAllFiles(list);
    setQuickFullText(true);
    setQuickOpen(true);
  }, []);

  // M7：命令面板 / 设置 / 快捷键帮助 / 灯箱 / 拖放
  const [cmdOpen, setCmdOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  /*
   * R15-U5：状态栏「编码 · 换行」按钮弹出的元信息气泡。
   *
   * 气泡要能在按 Esc / 点外面时关掉，而且 Esc 不能穿透去退专注模式 ——
   * 所以它进覆盖层栈（`useOverlay` 在下面挂），点外面走捕获阶段
   * `mousedown` 监听。
   */
  const [metaOpen, setMetaOpen] = useState(false);
  const metaPopRef = useRef<HTMLDivElement | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  // P1-3：顶栏「更多」菜单（次要操作收进来，顶栏不再塞十几个图标）
  const [moreOpen, setMoreOpen] = useState(false);
  /**
   * R11-S1：窗口置顶。
   *
   * **故意不落库** —— 这是「做这件事的这几分钟里窗口别被别的窗口盖住」的
   * 一次性动作。存下来后用户下次启动会被一个钉在最上层、挡住所有其它窗口的
   * 阅读器吓一跳，而且极难想到去设置里关。关掉应用即恢复常态。
   */
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const markRead = useProgressStore((s) => s.markRead);

  /**
   * R11-S1 + R12-P2-4：窗口置顶开关。
   *
   * 副作用必须在 updater **外面**做。早期版本为了拿到「翻转后的值」把
   * `backend.setAlwaysOnTop(next)` 塞进了第二个 `setAlwaysOnTop` 的 updater 里，
   * 注释还写着「严格模式会双调用 updater」—— 那句注释写在 updater 的正上方，
   * 却恰恰是它自己违反的规则：StrictMode 会把 updater 跑两遍，于是每次点一下
   * 就发两个 IPC、弹两条 toast（一正一反）。改成一个 ref 同步镜像当前值，
   * 计算与副作用都在 updater 外面完成。
   */
  const alwaysOnTopRef = useRef(false);
  useEffect(() => {
    alwaysOnTopRef.current = alwaysOnTop;
  }, [alwaysOnTop]);
  const toggleAlwaysOnTop = useCallback(() => {
    const next = !alwaysOnTopRef.current;
    alwaysOnTopRef.current = next; // ref 立刻同步，连点两下也不会算错
    setAlwaysOnTop(next);
    void backend
      .setAlwaysOnTop(next)
      .then(() => {
        toast.info(next ? '窗口已置顶（Alt+T 取消）' : '已取消窗口置顶');
      })
      .catch(() => {
        // 失败了就把按钮翻回去，否则界面在撒谎
        alwaysOnTopRef.current = !next;
        setAlwaysOnTop(!next);
        toast.err('切换窗口置顶失败');
      });
  }, []);

  /**
   * BUG-08：顶栏「更多」菜单接入覆盖层栈。
   *
   * 之前它只靠 `.more-backdrop` 的 mousedown 关闭，`Esc` 完全没人管：按下去会
   * 穿透到 App 的全局快捷键，把底层的专注模式或编辑模式退掉，而菜单还在屏幕上。
   * 现在注册进栈，捕获阶段的单例监听会先把它吃掉并且 `stopPropagation`。
   */
  useEffect(() => {
    if (!moreOpen) return;
    return pushOverlay({ id: 'topbar-more', onEscape: () => setMoreOpen(false) });
  }, [moreOpen]);

  /*
   * R15-U5：元信息气泡也进覆盖层栈。
   *
   * 不注册的话，气泡开着按 Esc 会穿透到全局快捷键 —— 用户的预期是「关掉
   * 这个小气泡」，实际却是退出专注模式，气泡还原地杵着。
   */
  useEffect(() => {
    if (!metaOpen) return;
    return pushOverlay({ id: 'sb-meta', onEscape: () => setMetaOpen(false) });
  }, [metaOpen]);

  /*
   * R15-U5：点气泡外面关掉它。
   *
   * 用捕获阶段 `mousedown`：`click` 要等鼠标抬起，用户按住拖动时气泡会挂
   * 在那里看着像没响应。触发点在 `.sb-meta-wrap` 里面（按钮自己会 toggle）
   * 就放行，否则关。
   */
  useEffect(() => {
    if (!metaOpen) return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (metaPopRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest('.sb-meta-wrap')) return;
      setMetaOpen(false);
    };
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [metaOpen]);

  // F10：状态栏要显示滚动百分比。监听阅读区的滚动，
  // 用 rAF 节流——scroll 事件每秒能触发上百次，直接 setState 会卡。
  const [scrollPct, setScrollPct] = useState(0);
  // R11-A1：顶部 2px 细线只在「真的能滚」时出现。
  //
  // 判据是 scrollHeight 比 clientHeight 多出 80px 以上，不是 1px ——
  // 短文档末尾那一两行的余量也会滚，画一条永远 100% 的线纯属噪音。
  const [progressVisible, setProgressVisible] = useState(false);
  // R11-A1：「回到顶部」按钮的可见性。滚过半屏才出现：
  // 刚打开就读到 3% 的时候右上角挂个箭头，除了挡视线没别的用。
  const [showBackTop, setShowBackTop] = useState(false);
  useEffect(() => {
    // BUG-06：编辑模式下阅读区不存在，且退出编辑时 `#doc-scroll` 是新节点。
    // 依赖数组缺 `editMode` 时这段 effect 从不重绑，百分比就永远停在旧值。
    //
    // 这里用 `doc?.path` 而不是整个 `doc` 做判据：`doc` 每次 patchContent 都是
    // 新对象，放进依赖会每敲一个字就解绑重绑一遍监听器。
    const docPath = doc?.path;
    if (editMode || !docPath) {
      setScrollPct(0);
      setProgressVisible(false);
      setShowBackTop(false);
      return;
    }
    const el = document.getElementById('doc-scroll');
    if (!el) return;

    let raf: number | null = null;
    const compute = () => {
      raf = null;
      const max = el.scrollHeight - el.clientHeight;
      // 内容不足一屏时算 100%（用户已经看到全部），而不是 0%
      const pct = max <= 0 ? 100 : Math.round((el.scrollTop / max) * 100);
      setScrollPct(Math.min(100, Math.max(0, pct)));
      setProgressVisible(el.scrollHeight > el.clientHeight + 80);
      setShowBackTop(el.scrollTop > el.clientHeight * 1.5);
    };
    const onScroll = () => {
      if (raf !== null) return;
      raf = requestAnimationFrame(compute);
    };

    compute();
    el.addEventListener('scroll', onScroll, { passive: true });
    // 内容变化（换文件、渲染完）也要重算
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);

    return () => {
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [renderToken, tabs.length, editMode, doc?.path]);

  // R11-S3：跟随系统明暗。
  //
  // 这里只是把「操作系统现在是不是深色」这个事实同步进 store，**不碰用户的
  // 主题偏好**。真正决定画哪套色板的是 `resolveTheme(theme, systemDark)`。
  // 放在 store 而不是本地 state，是因为 `Reader` / `EditPane` 也要读它 ——
  // 否则就得把 resolvedTheme 沿整条组件链往下穿三四层 prop。
  //
  // 初始值在这里补一次：`systemDark` 的 store 初值是 false，若用户偏好正好
  // 是「跟随系统」且系统是深色，不补这一下首帧就会闪一下亮色再跳回来。
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    useUiStore.getState().setSystemDark(mq.matches);

    const onChange = (e: MediaQueryListEvent) => {
      useUiStore.getState().setSystemDark(e.matches);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // F35：窄屏响应式。窗口变窄时侧栏和大纲自动收起，
  // 否则在 900px 以下侧栏会盖住正文（CSS 里它是 position:fixed 的覆盖层）。
  //
  // 只在「跨越断点」时动作一次：用户手动开的侧栏不该被每次 resize 都关掉。
  // 启动时不动手——用户上次的偏好由 hydrate 恢复，此时还没读出来，
  // 贸然收起会把他的设置覆盖掉。
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 900px)');

    const onChange = (e: MediaQueryListEvent) => {
      // 只在「变窄」时收起；变宽时尊重用户原来的选择
      if (!e.matches) return;
      useUiStore.getState().toggleSidebar(true);
      setRightPanel(null);
    };

    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [setRightPanel]);

  // 主题与排版
  useEffect(() => {
    // R11-S3：这里必须用 resolvedTheme。传偏好的话 `'system'` 会查到 undefined
    // 色板，界面直接掉成没有任何变量的裸样式。
    applyTheme(resolvedTheme);
    // R7-2：原生标题栏也要跟着变 —— 深色主题下顶部挂一条白色系统栏、
    // 浅色主题下挂一条黑的，割裂感比正文配色错误还明显。
    syncWindowTheme(resolvedTheme);
  }, [resolvedTheme]);
  useEffect(() => {
    applyUiToDom({
      fontSize,
      contentWidth,
      lineHeight,
      zenMode,
      fontFamily,
      codeFontFamily,
      sidebarWidth,
      rightWidth,
    });
  }, [fontSize, contentWidth, lineHeight, zenMode, fontFamily, codeFontFamily, sidebarWidth, rightWidth]);

  // 启动
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const ready = await backend.backendReady();
        if (!ready) throw new Error('后端未就绪');

        // 恢复 UI 偏好
        try {
          const prefs = await backend.uiGetAll();
          hydrateUi(prefs as never);
        } catch {
          /* 首次启动没有偏好 */
        }

        await initWorkspace();
        await loadProgress();
        await loadRecents();

        // N01：恢复上次的标签（失败不影响启动）
        // 必须 await：否则下面的启动路径会和恢复过程抢着设置当前文档与激活标签
        const tabsBefore = useTabsStore.getState().tabs.length;
        try {
          await restoreTabs();
        } catch {
          /* 首次启动没有 session */
        }
        const restored = useTabsStore.getState().tabs.length > tabsBefore;

        // 1) 命令行 / 双击关联 / 右键菜单传进来的路径（P0-3）
        //
        // **第二轮审计 Blocker-1：这里以前是坏的，而且顺序也是错的。**
        // 原来的写法是「文件走 fileAllowStandalone + openDoc，但只在
        // `!restored && !openedFromCli` 时才真打开」。于是只要上次退出时
        // 留过标签（`restoreTabs()` 恢复了任何一个），`restored` 就是真，
        // 双击 `.md`、双击 `.bat` 传目录、`md-reader.exe 某文件.md` 全都
        // 只做了授权/加根，**目标本身根本不打开** —— 表现成「双击没反应，
        // 要自己再去点一次」。这就是审计说的 P0-3 未闭环。
        //
        // 正确语义是**区分「无参启动」和「带参启动」**：
        //   - 无参：恢复上次会话是唯一目标，标签恢复完就结束；
        //   - 带参：用户明确指定了要看什么，**无条件**打开它，
        //     哪怕因此顶掉恢复出来的那篇（用户刚双击的文件显然优先）。
        //
        // 位置也上移到了深链接之前：带参启动是用户的**即时动作**，
        // 而深链接是「上次复制出去的那个链接」，两者同时存在时前者优先。
        const paths = await backend.startupPaths();
        if (paths.length > 0) {
          const r = await openExternalPaths(paths, {
            addFolder: addFolderByPath,
            openFirstOfFolder: true,
            // Blocker-1 的验收条件原文是「带参启动**无条件**激活并打开」。
            // 恢复出来的那篇文档会让 `!doc` 判据把「传文件夹」这条参数吞掉
            // （实测：传 `_qa4b` 后正文仍是上次的 `_qa4/01-basic.md`），
            // 所以这里显式要求连已有文档也顶掉。
            forceFirstOfFolder: true,
            onOpened: () => {
              // R11-S7：历史压栈收敛到 `doc?.path` 的唯一 effect，这里不再 push。
            },
          });
          // 一个都没能打开（参数全是坏的/被拒收）：落到下面继续走深链接/恢复结果，
          // 至少别让用户对着空窗口。
          //
          // P1-7：用户在多选里点「取消」时同样落到这里 —— 那时 `restored`
          // 的文档还在正文里，不该强行塞深链接进去顶掉它，所以提前 return。
          if (r.opened > 0 || r.cancelled) {
            if (alive) setBooting(false);
            return;
          }
        }

        // 2) 从 URL 深链接恢复（F15）
        // 已从标签恢复过文档时，深链接不再覆盖它
        const deep = restored ? null : readDeepLink();
        if (deep?.file) {
          const hit = useWorkspaceStore.getState().files.find((f) => f.rel === deep.file);
          if (hit) {
            const r = await openDoc(hit.path);
            const d = r.doc;
            if (d) {
              void markVisited(d.path);
              void pushRecent('file', d.path);
              // R11-S7：深链接的锚点通过「一次性邮箱」交给唯一压栈点。
              pendingAnchorRef.current = deep.anchor;
              if (deep.anchor) {
                setTimeout(() => {
                  document.getElementById(deep.anchor)?.scrollIntoView({ block: 'start' });
                }, 400);
              }
              if (alive) setBooting(false);
              return;
            }
          }
        }
      } catch (e) {
        if (alive) setBootError(toBackendError(e).message);
      } finally {
        if (alive) setBooting(false);
        // N08：启动完成后才探测旧版数据，避免和首屏抢时间。
        // 找到时弹一个带「导入」按钮的 toast，不打断阅读。
        void maybeOfferMigration().catch(() => undefined);
        // N09：注册文件关联（只写 HKCU，不抢默认，失败静默）
        void maybeRegisterFileAssoc().catch(() => undefined);
      }
    })();
    return () => {
      alive = false;
    };
    // `addFolderByPath` 只依赖 `[addRootByPath, pushRecent, handleLargeDirectory]`，
    // 而这三个都是 store 上的稳定引用 / 稳定 useCallback，所以它的身份不会变，
    // 把它放进依赖不会让启动 effect 重跑。
  }, [
    initWorkspace,
    openDoc,
    loadProgress,
    loadRecents,
    hydrateUi,
    markVisited,
    pushRecent,
    restoreTabs,
    addFolderByPath,
  ]);

  // N01：标签变化时持久化（节流）。
  //
  // P1-8 修：以前依赖只有 `[booting, tabs, persistTabs]`，而切标签走的
  // `setActive()` 只改 `activeIndex`、**不动 `tabs` 数组引用**（见
  // `src/stores/tabs.ts:142-155`），于是「切了标签」这个动作根本不会让
  // 持久化 effect 重跑 —— 重启后永远回到上次「新增/关闭标签」时的那一个，
  // 用户在两个已有标签之间切来切去等于白切。`activeIndex` 必须进依赖。
  useEffect(() => {
    if (booting) return;
    const t = setTimeout(() => void persistTabs(), 600);
    return () => clearTimeout(t);
  }, [booting, tabs, tabIndex, persistTabs]);

  // P0-5：关窗口前的未保存拦截。
  //
  // WebView 里的 `beforeunload` 在 Tauri 下只能弹浏览器原生的英文框，
  // 既不能保存也不能丢弃，所以真正的拦截必须走 Rust 侧的关闭请求事件。
  // 用户选「取消」时窗口不关；选「保存并继续」则先落盘再关。
  useEffect(() => {
    return backend.onCloseRequested(async () => {
      const { confirmLeave } = await import('@/features/editor/dirtyGuard');
      return confirmLeave({ reason: '关闭窗口' });
    });
  }, []);

  // P0-5 兜底：万一走了浏览器自己的离开路径（devtools 改 location、
  // 或者未来把前端放进普通浏览器里跑），`beforeunload` 至少能让浏览器
  // 弹一次原生「确认离开」。它不是主拦截手段——原生框既不能保存也不能
  // 丢弃，真正的三选一在上面那条 onCloseRequested 里。
  //
  // 注意必须同步判断：`preventDefault()` 在 Promise 回调里调用已经太晚，
  // 浏览器早决定放行了，所以 `hasUnsaved()` 是同步函数。
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!hasUnsaved()) return;
      e.preventDefault();
      // 老浏览器需要 returnValue 才认
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // 偏好变化时持久化
  //
  // P1-7 修复：依赖数组必须列全**所有**会进 snapshot 的字段。
  // 早期只列了 theme/fontSize/contentWidth/lineHeight，导致改
  // 代码换行、自动刷新、侧栏、右栏、字体、忽略规则、原始 HTML 开关
  // 都不会立刻写库（表现：改完重启又变回去了）。
  // 这里用 uiSnapshot 的返回值兜住全部字段，依赖数组按字段逐个列出
  // 才能让 React 在任一字段变化时触发效果。
  useEffect(() => {
    if (booting) return;
    const snap = uiSnapshot();
    const t = setTimeout(() => {
      for (const [k, v] of Object.entries(snap)) {
        void backend.uiSet(k, v).catch(() => undefined);
      }
    }, 400);
    return () => clearTimeout(t);
  }, [
    booting,
    uiSnapshot,
    theme,
    fontSize,
    contentWidth,
    lineHeight,
    codeWrap,
    autoRefresh,
    sidebarHidden,
    rightPanel,
    sidebarWidth,
    rightWidth,
    allowHtml,
    fontFamily,
    codeFontFamily,
    defaultLocked,
    ignoreRules,
    treeSort,
    externalEditor,
    fmDefaultOpen,
  ]);

  // 自定义忽略规则的**精确**同步（R6-4）。
  //
  // 为什么不能只靠上面那个通用 effect：
  //  1. 通用 effect 是 `void` 掉的，没人知道什么时候写完。忽略规则写完
  //     还要让工作区**重新扫一遍**，否则侧栏还是旧的（用户看到「写了没生效」）；
  //  2. 首启时 `hydrateUi` 刚把库里的规则灌进 store，如果这时也当成"用户改了"，
  //     就会白扫一次盘（大目录上是几秒的卡顿）。所以用 ref 记住上次真正
  //     落库的值，只有真的不一样才刷新。
  //
  // 注：通用 effect 也会写 `ignoreRules`（它在 uiSnapshot 里）。两条路径
  // 写同一个值是安全的 —— 后端 `set_ignore_rules` 在原文相同时是空操作
  // （不清索引、不重编规则），所以不会出现"写 16 次清 16 次"。
  const lastPersistedIgnoreRef = useRef<string | null>(null);
  useEffect(() => {
    if (booting) return;
    if (lastPersistedIgnoreRef.current === null) {
      // 第一次跑：把 hydrate 出来的值当成"已同步"，不触发重扫。
      lastPersistedIgnoreRef.current = ignoreRules;
      return;
    }
    if (lastPersistedIgnoreRef.current === ignoreRules) return;
    const t = setTimeout(() => {
      lastPersistedIgnoreRef.current = ignoreRules;
      void (async () => {
        try {
          await backend.uiSet('ignoreRules', ignoreRules);
          // 必须 await refresh：后端此时已经清空了索引并按新规则重扫，
          // 但侧栏的树还是旧的。不刷新的话用户看到「设置写了但没生效」。
          await useWorkspaceStore.getState().refresh();
        } catch {
          // 规则写库失败不该让界面崩：下一次用户再改会重试。
          // 但要把 ref 退回去，否则这次失败会被当成"已同步"永久跳过。
          lastPersistedIgnoreRef.current = null;
        }
      })();
    }, 600);
    return () => clearTimeout(t);
  }, [booting, ignoreRules]);

  // 单实例转发（P0-3）的 effect 定义在下面 `addFolderByPath` 之后 ——
  // 它要用那个回调，而 `const` 在同一作用域里声明前使用会撞 TDZ。


  /**
   * BUG-12：按绝对路径回放一条历史。
   *
   * `Alt+←/→` 以前只拿 `entry.file`（相对路径或文件基名）去当前活动根的
   * `files` 里查，跨根、独立文件、本机浏览里点开的那篇一律查不到 —— 按下去
   * 「什么也没发生」，用户还以为快捷键坏了。有 `absPath` 时直接按路径打开，
   * 并且**不再 push 历史**（否则前进/后退会互相污染）。
   */
  const replayHistoryEntry = useCallback(
    async (absPath: string, anchor: string) => {
      // P1-1：先记下「回放前是哪一篇」。回放到**同一篇文档的另一个锚点**时
      // 文档路径不变，压栈 effect 里的 `prevDocPathRef.current === path` 会
      // 早退，于是它既不会消费掉 `isReplayingHistoryRef`、也不会压栈 ——
      // 标记就永远停在 true。后果是**下一次**真正打开新文档时压栈被静默吞掉
      // （症状：打开新文件后按后退回不到它，前进按钮莫名可用）。
      // 所以这里主动兜底：打开完成后若路径没变，自己把标记清掉。
      const before = useDocStore.getState().doc?.path ?? null;
      const { confirmLeave } = await import('@/features/editor/dirtyGuard');
      if (!(await confirmLeave({ reason: '回放历史位置' }))) {
        // R11-S7：用户放弃这次回放 —— 必须把「正在回放」的标记还回去，
        // 否则它会一直挂着，把**下一次**正常打开的压栈也吞掉（症状是
        // 「打开新文件后前进按钮莫名可用、后退回不到刚刚那篇」）。
        isReplayingHistoryRef.current = false;
        return;
      }
      const r = await openDoc(absPath);
      if (r.status !== 'opened' || !r.doc) {
        if (r.status === 'failed') toast.err(r.error ?? '打开失败');
        isReplayingHistoryRef.current = false;
        return;
      }
      const d = r.doc;
      void markVisited(d.path);
      void pushRecent('file', d.path);
      syncUrl(baseName(d.path), anchor);
      // P1-1：路径没变（同一篇文档回放到另一个锚点）时，压栈 effect 不会
      // 被触发，标记得在这里清掉 —— 见函数开头那段注释。
      if (before !== null && before === d.path) {
        isReplayingHistoryRef.current = false;
      }
      if (anchor) {
        setTimeout(() => {
          document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
        }, 260);
      }
    },
    [openDoc, markVisited, pushRecent],
  );

  // 打开文件：记进度 + 最近 + 导航历史 + 深链接
  //
  // P1-7：加了第二个参数 `opts`。
  // 之前 `Alt+←/→`（以及后来的浏览器式前进后退）是先 `navRef.current.back()`
  // 拿到条目，再调用本函数打开——而本函数内部又无条件 `navRef.current.push(...)`。
  // 这个 push 做的正是「把 cur 之后的分支砍掉再插一条」，于是刚 back 到的位置
  // 被原样再推一遍（anchor 还是空串），结果是：
  //   1. `canForward()` 永远为真，Alt+→ 永远没用完的时候；
  //   2. 历史栈里堆满重复项，一直 back 也回不到最早的文件；
  //   3. 深链接的锚点被 '' 覆盖，前进后退之后位置全丢。
  // 现在历史回放时传 `fromHistory: true`，跳过 push，并恢复条目里记的锚点。
  const handleOpenFile = useCallback(
    (f: FileEntry, opts?: { fromHistory?: boolean; anchor?: string }): Promise<void> => {
      // MINOR-1（第二轮审计）：先问「要不要保存」，再动标签栏。
      //
      // 原来这里先 `openTab` 再 `openDoc`，而拦脏数据的是 `openDoc` 内部的
      // `confirmLeave` —— 用户点了「取消」，文档没换，但标签已经加进去、
      // activeIndex 也挪了，标签栏凭空跳一下且从此指向另一篇。
      // 这里先问一次：脏时弹框，选「保存并继续」或「丢弃」就落盘/还原并
      // 继续；选「取消」直接返回，一个 DOM 都不动。
      // 不脏时 `confirmLeave` 立刻返回 true，没有额外开销；随后 `openDoc`
      // 里那次调用因为已经不脏了，也不会再弹第二次。
      // R15-F1：改成有返回值的 async —— `createNote` 建完文件必须等这一篇
      // 真的读进 store 之后再 `enterEditMode()`，否则编辑器挂载时 store 里
      // 还没有 doc，`enterEditMode` 命中「没有文档」的早退分支，用户看到
      // 的是一篇只读文档而不是编辑器（这条就是 F1 用例抓到的）。
      return (async () => {
        const { confirmLeave } = await import('@/features/editor/dirtyGuard');
        if (!(await confirmLeave({ reason: '打开另一篇文档' }))) {
          // R11-S7：回放被用户取消，把标记还回去（详见 replayHistoryEntry 里
          // 同一处注释：标记漏还会把下一次正常打开的压栈也吞掉）。
          isReplayingHistoryRef.current = false;
          return;
        }
        openTab(f.path, f.rel, f.name);
        const r = await openDoc(f.path);
        // P1-7：这里先问过一次 confirmLeave，所以 openDoc 几乎不会再返回
        // `cancelled`；真返回了就静默退出（标签已经加了，不该再弹红条）。
        if (r.status !== 'opened' || !r.doc) {
          if (r.status === 'failed') toast.err(r.error ?? '打开失败');
          isReplayingHistoryRef.current = false;
          return;
        }
        const d = r.doc;
        void markVisited(d.path);
        void pushRecent('file', d.path);
        // 批注不在这里加载：P1-4 把它收敛进了 `stores/doc.ts::open()`
        // （见 `features/annotations/bind.ts`）。以前只有这一处加载，
        // 切标签、恢复会话、拖放、第二实例、深链接全都漏了。
        // 记历史 + 同步 URL（F15）
        const anchor = opts?.fromHistory ? (opts.anchor ?? '') : '';
        // R11-S7：历史压栈已收敛到 `doc?.path` 的唯一 effect，这里**不再** push。
        //
        // 原来这里有一条 `if (!opts?.fromHistory) navRef.current.push({...})`，
        // 与另外六七处 push 各自为政：谁写了 `absPath`、谁写了 `anchor`、谁在
        // 回放时也写了，全靠每个调用点自己记。少写一处就是「前进按钮永远亮着」
        // 或「后退回不到最早的文件」。
        syncUrl(f.rel, anchor);
        // 历史回放要落回原来的锚点位置；普通打开从顶部开始（阅读区自己会
        // 按 scrollAnchor 处理上次位置）。
        if (opts?.fromHistory && anchor) {
          // 渲染是异步的（Markdown + 语法高亮 + Mermaid），等一拍再滚
          setTimeout(() => {
            document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
          }, 260);
        }
      })();
    },
    [openDoc, markVisited, pushRecent, openTab],
  );

  // R11-S7：浏览历史的**唯一**压栈点。
  //
  // 以前 `navRef.current.push(...)` 散在七处（启动参数、深链接、侧栏点击、
  // 单实例转发、本机浏览、拖放、搜索命中），每一处都得记住「带上锚点」「别在
  // 回放时压栈」。漏一处就是一个 bug，而且症状各不相同（前进按钮永远亮着、
  // 后退回不到最早的文件、锚点丢失…）。现在只认一个事实：**当前文档路径变了**。
  // 只要变了就压一条，除非这次变化本身是回放造成的。
  //
  // 必须放在 `handleOpenFile` / `replayHistoryEntry` 之后：effect 里用到的
  // 都是运行时值，但 lint 与 TDZ 都要求声明顺序靠后（本会话已踩过一次）。
  useEffect(() => {
    const path = doc?.path ?? null;
    if (!path) {
      prevDocPathRef.current = null;
      return;
    }
    if (prevDocPathRef.current === path) return;
    prevDocPathRef.current = path;
    if (isReplayingHistoryRef.current) {
      // 回放已经改过栈指针，这里什么都不做（锚点恢复由调用方负责）。
      isReplayingHistoryRef.current = false;
      return;
    }
    const anchor = pendingAnchorRef.current;
    pendingAnchorRef.current = '';
    navRef.current.push({
      file: useDocStore.getState().relPath ?? baseName(path),
      anchor,
      absPath: path,
    });
    setNavCan({ back: navRef.current.canBack(), forward: navRef.current.canForward() });
  }, [doc?.path]);

  // R11-S7：鼠标侧键后退/前进（浏览器语义）。
  //
  // 判据里必须有 `overlayDepth() === 0`：灯箱里按侧键不该把正文翻走，
  // 用户想要的是「退出图片」而不是「换一篇文档」。
  //
  // P1-1：两个事件都拦、但**只消费一次**。Chromium/WebView2 单击侧键会
  // 先后派发 `mouseup` 与 `auxclick`，而 `navRef.current.back()` 每次都真的
  // 移动栈指针 —— 两边都消费的话按一下后退直接跳退两篇。只用时间戳去重
  // 而不是「只听某一个」：不同 WebView 版本派发哪个并不一致，只听一个
  // 在某些版本上就完全不响应。
  useEffect(() => {
    let lastType = '';
    let lastButton = 0;
    let lastAt = 0;
    const onSide = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      // 侧键在系统里常常绑定给浏览器的前进/后退，不拦的话 WebView 可能
      // 真的去翻历史页（Tauri 里是空白页）—— 那看起来就像应用崩了。
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      // 一次侧键点击会先后派发 mouseup 与 auxclick 两个事件，而
      // navRef.back() 每调一次就移动一格 —— 不去重就一次退两篇。
      //
      // 去重判据必须是「同一个键 + 跨类型 + 极短间隔」三个条件同时成立：
      // * 同类型的两次一定是用户真按了两下（双击后退），不能吞；
      // * 不同键位的两次也一定是两次真操作 —— 「后退」紧接「前进」（间隔
      //   几十毫秒完全可能）不能被当成同一次点击的配对事件；
      // * 跨类型、同键、间隔 < 80ms 才是同一次点击的配对事件。
      // R13-P2-5：旧实现用 400ms 同键冷却，而正常双击的间隔只有
      // 100~300ms，于是「连按两次后退」被误吞成一次。
      if (e.button === lastButton && e.type !== lastType && now - lastAt < 80) return;
      lastType = e.type;
      lastButton = e.button;
      lastAt = now;
      if (overlayDepth() > 0) return;
      const entry =
        e.button === 3 ? navRef.current.back() : navRef.current.forward();
      setNavCan({ back: navRef.current.canBack(), forward: navRef.current.canForward() });
      if (!entry) return;
      isReplayingHistoryRef.current = true;
      if (entry.absPath) {
        void replayHistoryEntry(entry.absPath, entry.anchor);
        return;
      }
      const found = useWorkspaceStore.getState().files.find((f) => f.rel === entry.file);
      if (found) handleOpenFile(found, { fromHistory: true, anchor: entry.anchor });
      else isReplayingHistoryRef.current = false;
    };
    window.addEventListener('mouseup', onSide);
    window.addEventListener('auxclick', onSide);
    return () => {
      window.removeEventListener('mouseup', onSide);
      window.removeEventListener('auxclick', onSide);
    };
  }, [replayHistoryEntry, handleOpenFile]);

  // R11-S6-FE：屏蔽套壳浏览器的默认右键菜单。
  //
  // Tauri 的 WebView2 在没接管 `contextmenu` 时会弹「检查 / 查看源代码 /
  // 重新加载」—— 那是浏览器菜单，出现在桌面应用里等于告诉用户「这是网页」。
  // 但**不能一刀切**：输入框和 CodeMirror 编辑区里用户需要系统的
  // 「剪切 / 复制 / 粘贴」（尤其是右键粘贴，很多人只用鼠标），所以这两类放行。
  //
  // `Shift+右键` 在 dev 态放行、生产态一律拦截：开发时还能用系统菜单排错，
  // 发布包里不该出现任何浏览器入口。
  useEffect(() => {
    const DEV = import.meta.env.DEV;
    const onCtx = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      // 输入类：放行原生菜单（右键粘贴是刚需）
      if (t.closest('input, textarea, [contenteditable="true"], .cm-editor')) return;
      // 开发态的 Shift+右键：留一条排错通道
      if (DEV && e.shiftKey) return;
      e.preventDefault();
    };
    document.addEventListener('contextmenu', onCtx);
    return () => document.removeEventListener('contextmenu', onCtx);
  }, []);

  // R11-S7：正文内锚点跳转也记一张历史卡。
  //
  // 这条**不在**唯一压栈点里：那条只认「文档路径变了」，而这里路径没变、
  // 只是滚动目标变了。所以它是整个应用里唯一允许手工 `push` 的地方，且只
  // 有一个调用方（`ReaderPane` 的 `onAnchor`）。
  const handleAnchorNav = useCallback((id: string) => {
    const cur = useDocStore.getState();
    if (!cur.doc) return;
    navRef.current.push({
      file: cur.relPath ?? baseName(cur.doc.path),
      anchor: id,
      absPath: cur.doc.path,
    });
    setNavCan({ back: navRef.current.canBack(), forward: navRef.current.canForward() });
  }, []);

  // R11-P4：点标题左侧的 `#` 复制这一节的深链接。
  //
  // 必须和上面的 `handleAnchorNav` 分开：那个是「用户点了正文里的
  // `[跳转](#sec)`，滚过去并把这次跳转记进历史」，这个才是「复制链接」。
  // 合在一起会让普通锚点跳转偷偷覆盖剪贴板。
  const handleHeadingAnchor = useCallback((id: string) => {
    const cur = useDocStore.getState();
    if (!cur.doc) return;
    const url = buildShareUrl({
      file: cur.relPath ?? baseName(cur.doc.path),
      anchor: id,
      absPath: cur.doc.path,
    });
    void copyToClipboard(url).then((ok) => {
      if (ok) toast.ok('已复制本节链接');
      else toast.err('复制链接失败');
    });
  }, []);

  const handleAddFolder = useCallback(async () => {
    try {
      const info = await addFolder();
      if (!info) return;
      toast.ok(`已加入工作区：${info.name}（${info.fileCount} 个文件）`);
      void pushRecent('folder', info.path);
    } catch (e) {
      const err = toBackendError(e);
      // P1-7 大目录防护：后端在 `prepare_root` 里估算出文件数超阈值就抛
      // `needs_confirm` + `detail.fileCount`，这里给三选一。
      //
      // 以前完全没有人处理这个错误：`addFolder` 把它吞成 `error` 字符串，
      // 于是加一个几十万文件的目录时只会得到一句「这个文件夹很大」的 toast，
      // 想「只索引 md」或「限制深度」都没有入口 —— 审计原文说的三选一弹窗缺失。
      if (err.code === 'needs_confirm' && err.kind === 'largeDirectory') {
        await handleLargeDirectory(err.detail?.path ?? '', err.detail?.fileCount);
        return;
      }
      toast.err(err.message);
    }
  }, [addFolder, pushRecent, handleLargeDirectory]);

  // 单实例转发（P0-3）
  //
  // 第二实例无论是双击 .md 还是右键文件夹打开，都会把路径转发到这里。
  // 原来只认 `.md/.markdown` 且丢掉目录 —— 双击 .mdown 或右键文件夹打开
  // 时应用会「启动但什么也不做」。
  //
  // 第二轮审计追加优化 1：这里以前是 `for` + `break`，多选十个文件只处理
  // 第一个（而且目录还会抢在文件之前 `break`）。现在全部交给
  // `openExternalPaths`：Markdown 逐个开标签、目录逐个加根（带大目录确认）、
  // 其它扩展名拒收。
  //
  // `openFirstOfFolder: false` —— 用户此刻正在读某篇文档，转发一个目录进来
  // 只是「加进工作区」，不该顶掉正文。
  useEffect(() => {
    return backend.on('open-request', (payload) => {
      const paths = Array.isArray(payload) ? payload.filter((p): p is string => typeof p === 'string') : [];
      if (paths.length === 0) return;
      void openExternalPaths(paths, {
        addFolder: addFolderByPath,
        openFirstOfFolder: false,
        onOpened: () => {
          // R11-S7：历史压栈收敛到 `doc?.path` 的唯一 effect，这里不再 push。
        },
      });
    });
  }, [addFolderByPath]);

  // F32：拖放打开。
  //
  // 第二轮审计追加优化 1：`onAddFolder` 是必填的，且必须与「打开文件夹」
  // 按钮走同一条路（含大目录三选一确认）—— 以前拖放走的是
  // `addRootByPath(p, true)`（confirm=true），阈值检查被跳过，
  // 误拖一个盘符根会直接卡死。
  const { dragging } = useDragDrop({ onAddFolder: addFolderByPath });

  /**
   * 选文件打开（Ctrl+O）。
   *
   * 第二轮审计追加优化 1：原来 `const first = paths[0]` —— 文件框支持多选，
   * 但只开第一个。现在全部**逐个开成标签**，最后一个成为当前文档。
   */
  const handleOpenFileDialog = useCallback(async () => {
    try {
      const paths = await backend.dialogOpenFiles();
      if (paths.length === 0) return;
      const r = await openExternalPaths(paths, { addFolder: addFolderByPath });
      // P1-7：用户点「取消」不是失败，一个红条都不该有
      if (r.cancelled) return;
      if (r.opened === 0 && r.rejected === 0) {
        // 一个都没开成，且不是因为拒收（那种 openExternalPaths 已提示过）
        toast.err('打开失败');
      }
    } catch (e) {
      toast.err(toBackendError(e).message);
    }
  }, [addFolderByPath]);

  /**
   * R7-3：移除工作区根。
   *
   * 后端 `root_remove` 与 store `removeRoot` 早就写好了，但界面上从来没有
   * 调用点（审计 §1.1 第二个缺口：根有进无出）。这里补上二次确认 ——
   * 移除根不会删磁盘文件，但会让当前树和它的读数从眼前消失，值得问一句。
   */
  const handleRemoveRoot = useCallback(
    (rootId: string) => {
      const info = roots.find((r) => r.id === rootId);
      if (!info) return;
      void (async () => {
        const ok = await confirm({
          title: '从工作区移除这个文件夹？',
          body: (
            <>
              将从侧栏移除 <code>{info.path}</code>。
              <br />
              磁盘上的文件不会被删除，阅读进度与批注也都还留着 —— 重新加回来就能看到。
            </>
          ),
          okLabel: '移除',
          danger: true,
        });
        if (!ok) return;
        await removeRoot(rootId);
        toast.ok(`已移除：${info.name}`);
      })();
    },
    [roots, removeRoot],
  );

  /**
   * R7-3：从「本机」面板点开一个 md。
   *
   * 走 `openExternalPaths` 而不是 `openDoc`：后者要一个 `FileEntry`（相对路径
   * + 所属根），而本机浏览拿到的可能是**不在任何根里**的绝对路径。这条统一
   * 通道里已经串好了「`fileAllowStandalone` 放行 → 打开 → 记进度 → 记最近
   * → 记导航历史」整条链路，自己再写一遍只会漏掉其中一环。
   *
   * 为什么单点一个文件还要走批处理入口：`openExternalPaths` 的职责就是
   * 「把外部送进来的路径按类型分派」，一个路径和十个路径是同一条逻辑，
   * 拆成两份实现就会出现「拖进来的能开、点进来的报错」这种不对称 bug
   * （正是第二轮审计 Blocker-1 的形态）。
   */
  const handleBrowseOpenFile = useCallback(
    (absPath: string) => {
      void openExternalPaths([absPath], {
        addFolder: addFolderByPath,
        onOpened: () => {
          // R11-S7：历史压栈收敛到 `doc?.path` 的唯一 effect，这里不再 push。
        },
      });
    },
    [addFolderByPath],
  );

  const handleJumpToHit = useCallback(
    (path: string, _rel: string, line: number, terms: string[]) => {
      void openDoc(path).then((r) => {
        // P1-7：取消 = 用户自己决定不跳，静默；失败才提示
        if (r.status === 'failed') toast.err(r.error ?? '打开失败');
        const d = r.doc;
        if (!d) return;
        void markVisited(d.path);
        void pushRecent('file', d.path);
        // 等一下渲染，再按 line 定位
        setTimeout(() => {
          const scrollEl = document.getElementById('doc-scroll');
          const host = document.querySelector('.doc');
          if (!scrollEl || !host) return;
          // P1-1：按 data-line-start / data-line-end 找块（架构 §8 第 6 条）。
          // 之前用「行数比例」估算——front-matter 卡片、代码块外壳、mermaid
          // 占位都会改变高度，估出来的位置经常差好几屏。
          scrollToLine(host as HTMLElement, line);
          // 正文里高亮关键词
          highlightTerms(host as HTMLElement, terms);
          /*
           * R15-U4：把主关键词同步进查找条的查询词，用户按 `Ctrl+F` 就能
           * 沿同一个词继续逐个跳命中，不用再手打一遍。
           *
           * **不在这里 `openFind()`**：跳进正文的瞬间强行打开查找条会抢走
           * 焦点，而 `02-search-links.spec.ts` 与既有键盘用例都假定跳完
           * 焦点仍在正文上。只填词、不开框，主动权留给用户。
           */
          const main = terms.find((t) => t.trim().length > 0);
          if (main) useFindStore.getState().setQuery(main);
        }, 260);
      });
    },
    [openDoc, markVisited, pushRecent],
  );

  /**
   * 打开最近里的路径（可能是文件夹或文件）
   *
   * P1-7 两项修改：
   *  1. `openDoc` 现在返回明确状态，取消不再当失败弹红条；
   *  2. 文件夹分支**统一复用 `addFolderByPath`**。原来这里是
   *     `addRootByPath(path, true)` —— 那个 `true` 是 `confirm`，等于跳过
   *     文件数估算，于是点一个几十万文件的最近文件夹会把应用冻住几十秒，
   *     而同名的「打开文件夹」按钮走的是带三选一的那条路。同一个动作两套
   *     行为，属于纯 bug。
   */
  const handleOpenRecent = useCallback(
    (path: string) => {
      if (isMarkdownPath(path)) {
        // 最近列表里的文件可能来自别的工作区，先确认还在守卫范围内
        void (async () => {
          try {
            const canon = await backend.fileAllowStandalone(path);
            const r = await openDoc(canon);
            if (r.status === 'cancelled') return;
            if (r.status === 'failed') {
              toast.err(r.error ?? '打开失败');
              return;
            }
            const d = r.doc;
            if (!d) return;
            void markVisited(d.path);
            void pushRecent('file', d.path);
          } catch (e) {
            toast.err(toBackendError(e).message);
          }
        })();
        return;
      }
      // 当作文件夹：与「打开文件夹」按钮、拖放、命令行完全同一条路径
      void addFolderByPath(path);
    },
    [openDoc, markVisited, pushRecent, addFolderByPath],
  );

  /* ==================== R11-S6-FE：文件树 / 最近 / 本机的右键菜单（B 类） ==================== */

  /**
   * 三个入口的动作集合几乎一样，只有「在资源管理器中显示」这一项分两套：
   * 文件树里的一定在工作区内（走 `shellReveal`，它要过 `ScopeGuard`），
   * 最近面板与本机浏览里的可能在根外（走 `browseReveal`，只要求真实存在）。
   *
   * 把这两条路径混成一条的后果第三轮审计已经演过一次 ——「拖进来的能开、
   * 点进来的报错」，用户没法自己判断哪个入口为什么失败。
   */
  const copyText = useCallback((text: string, okMsg: string) => {
    void copyToClipboard(text).then((ok) => {
      if (ok) toast.ok(okMsg);
      else toast.err('复制失败');
    });
  }, []);

  const openWithExternal = useCallback(
    (path: string) => {
      void backend
        .shellOpenWith({ path, editor: externalEditor })
        .then((msg) => toast.ok(msg))
        .catch((e) => toast.err(toBackendError(e).message));
    },
    [externalEditor],
  );

  /** 工作区内的绝对路径：`shellReveal` 走 ScopeGuard，是唯一合法入口 */
  const revealInside = useCallback((path: string) => {
    void backend
      .shellReveal(path)
      .then((msg) => toast.ok(msg))
      .catch((e) => toast.err(toBackendError(e).message));
  }, []);

  /** 工作区外（本机浏览 / 最近里的历史路径）：只要求真实存在 */
  const revealOutside = useCallback((path: string) => {
    void backend
      .browseReveal(path)
      .then((msg) => toast.ok(msg))
      .catch((e) => toast.err(toBackendError(e).message));
  }, []);

  /* ==================== R15-F1：新建 / 重命名 / 移入回收站 ==================== */

  /**
   * F1 ①：新建笔记。
   *
   * `dirAbsPath` 为 `null` 时按「当前上下文」定位目录：
   *  1. 当前打开的文档所在目录（用户多半想在笔记旁边再写一篇）；
   *  2. 兜底当前根的根目录。
   *
   * 建完立刻刷新树；文件落在当前根内才顺手打开（跨根的路径打不开，
   * 硬开会触发 `OutsideWorkspace`）。
   */
  const createNote = useCallback(
    (dirAbsPath: string | null) => {
      const cur = useDocStore.getState().doc;
      const root = roots.find((r) => r.id === activeRootId) ?? roots[0];
      /*
       * 第八轮 P2：没有指定目标目录时，「建在当前文档旁边」只在**这篇文档
       * 属于某个根**时才成立。
       *
       * 单文件模式下 `cur` 是根外的一篇（拖进来的、双击打开的），拿它的
       * 父目录去 `fs_create_file` 会被 `path_guard` 判成越权 ——
       * 用户只是想「新建一篇笔记」，结果报 `OutsideWorkspace`，
       * 而且提示里那句「先打开一个工作区」也不会出现（因为 `dir` 非空）。
       * 所以根外一律回退到工作区根：那是唯一保证有写权限的地方。
       */
      const curUsable = cur !== null && resolveOwnerRoot(cur.path) !== null;
      const dir =
        dirAbsPath ??
        (curUsable ? cur.path.replace(/[\\/][^\\/]+$/, '') : (root?.path ?? ''));
      if (!dir) {
        toast.warn('先打开一个工作区，才能新建笔记');
        return;
      }
      void (async () => {
        const name = await promptText({
          title: '新建笔记',
          hint: `会建在：${dir}`,
          placeholder: '如：学习笔记',
          confirmLabel: '创建',
          validate: (v) => (v.trim().length > 200 ? '文件名太长了（最多 200 字）' : null),
        });
        if (name === null) return;
        try {
          const abs = await backend.fsCreateFile({ dirPath: dir, fileName: name });
          await useWorkspaceStore.getState().refresh();
          // 新建的文件一定在某个根下，直接用它的绝对路径打开。
          // 走 `handleOpenFile` 需要 FileEntry，所以重新在最新的 files 里找一次；
          // 找不到（比如刚加根还没扫到）就退化成按路径打开。
          const list = useWorkspaceStore.getState().files;
          const key = abs.replace(/\\/g, '/').toLowerCase();
          const entry = list.find((f) => f.path.replace(/\\/g, '/').toLowerCase() === key);
          // R15-F1：必须 `await` —— `enterEditMode()` 会先读 `useDocStore.getState().doc`
          // 判断「有没有文档」，没读到就直接 return（见 `enterEditMode` 开头）。
          if (entry) await handleOpenFile(entry);
          else await useDocStore.getState().open(abs);
          toast.ok('已新建笔记');
          // 新建之后直接进编辑：用户点「新建」就是要开始写。
          enterEditMode();
        } catch (e) {
          toast.err(toBackendError(e).message);
        }
      })();
    },
    [roots, activeRootId, handleOpenFile, enterEditMode],
  );

  /**
   * F1 ②：重命名。磁盘改名 + 数据库迁移都由后端一个事务里做完，
   * 前端这边负责**把内存里的四处引用一起换掉**：
   *  1. 标签（`renameTab` 原地改，保留固定态与顺序）；
   *  2. 当前文档（如果改的正是打开着的那一篇）；
   *  3. 文件树（重新扫描）；
   *  4. 进度与批注角标（重载）。
   *
   * 少做第 2 步的话，阅读区会继续指着一个已经不存在的路径 ——
   * 下一次自动保存就直接报 NotFound。
   */
  const renameFileEntry = useCallback(
    (f: FileEntry) => {
      void (async () => {
        const st = useDocStore.getState();
        if (st.doc?.path === f.path && st.dirty) {
          const { confirmLeave } = await import('@/features/editor/dirtyGuard');
          if (!(await confirmLeave({ reason: '重命名文件' }))) return;
        }
        const name = await promptText({
          title: '重命名',
          hint: f.rel || f.name,
          initialValue: f.name,
          selectStemOnly: true,
          confirmLabel: '重命名',
        });
        if (name === null) return;
        try {
          const res = await backend.fsRenameFile({ oldPath: f.path, newName: name });
          const newName = res.newPath.split(/[\\/]/).pop() ?? name;
          const oldKey = res.oldPath.replace(/\\/g, '/').toLowerCase();
          const newKey = res.newPath.replace(/\\/g, '/').toLowerCase();
          const nextRel = (() => {
            const oldRel = f.rel.replace(/\\/g, '/');
            const cut = oldRel.lastIndexOf('/');
            return cut < 0 ? newName : `${oldRel.slice(0, cut)}/${newName}`;
          })();
          useTabsStore.getState().renameTab(res.oldPath, res.newPath, nextRel, newName);
          // R15-F2：副栏跟着改名 —— 它不走 `useDocStore`，自己维护一份路径。
          useSplitStore.getState().renameSplitPath(res.oldPath, res.newPath, nextRel);
          const cur = useDocStore.getState().doc;
          if (cur && cur.path.replace(/\\/g, '/').toLowerCase() === oldKey) {
            // `DocRead` 本身没有 rel 字段（相对路径是 store 的 `relPath`），
            // 所以这里只换 path，relPath 单独 set。
            useDocStore.setState({
              doc: { ...cur, path: res.newPath },
              relPath: nextRel,
              ownerRootId: resolveOwnerRoot(res.newPath),
            });
            /*
             * 第八轮 P1：改名后必须**重新按新路径绑定批注**。
             *
             * 后端 `fs_rename_file` 已经把批注记录的 path 迁到新键上了
             * （`migratedAnns`），但前端 `useAnnStore` 里还是**旧路径**那批：
             *   - `list` 数组里的批注本身内容没变，可 `ann.path` 还是旧的；
             *   - 更要命的是「本文批注」面板的计数/增删都带 path 参数，
             *     拿旧路径去读写，新路径下的批注就再也增删不到。
             * 症状是：改名后批注高亮还在（渲染走的是已经 mount 的 DOM），
             * 但一刷新全没了 —— 而且用户没有任何线索知道发生了什么。
             *
             * 这里 `await` 是为了让 toast 里那句「已迁移 N 条批注」说完之后，
             * 面板里看到的就是迁移后的真实状态。
             */
            const { bindDocAnnotations } = await import('@/features/annotations/bind');
            await bindDocAnnotations(res.newPath);
          }
          await useWorkspaceStore.getState().refresh();
          void loadProgress();
          void useAnnStore.getState().loadCounts();
          toast.ok(
            res.migratedAnns > 0
              ? `已重命名，并同步迁移 ${res.migratedAnns} 条批注`
              : '已重命名',
          );
          void newKey;
        } catch (e) {
          toast.err(toBackendError(e).message);
        }
      })();
    },
    [loadProgress],
  );

  /**
   * F1 ③：移入回收站。
   *
   * **绝不 `remove_file`** —— 后端走 `SHFileOperationW` + `FOF_ALLOWUNDO`，
   * 文件进系统回收站，用户随时能还原。前端这里只做两件事：
   * 二次确认（这是唯一会「让文件从工作区消失」的操作），以及善后。
   */
  const trashFileEntry = useCallback((f: FileEntry) => {
    void (async () => {
      const ok = await confirm({
        title: `将「${f.name}」移入回收站？`,
        body: '文件将被放入系统回收站，必要时可在回收站中还原。',
        okLabel: '移入回收站',
        danger: true,
      });
      if (!ok) return;
      const st = useDocStore.getState();
      if (st.doc?.path === f.path && st.dirty) {
        const { confirmLeave } = await import('@/features/editor/dirtyGuard');
        if (!(await confirmLeave({ reason: '移入回收站' }))) return;
      }
      try {
        await backend.fsTrashFile(f.path);
        // 开着就关掉。`closeTab` 会自己处理「关的是当前文档」的正文切换与授权回收。
        if (useTabsStore.getState().tabs.some((t) => t.path === f.path)) {
          await useTabsStore.getState().closeTab(f.path);
        }
        // R15-F2：副栏正看着这一篇时必须一起关 —— 文件已经进回收站了，
        // 副栏还停在它上面只会显示一段「读不到这个文件」的报错。
        useSplitStore.getState().closeIfPath(f.path);
        await useWorkspaceStore.getState().refresh();
        void loadProgress();
        toast.ok('已移入回收站');
      } catch (e) {
        toast.err(toBackendError(e).message);
      }
    })();
  }, [loadProgress]);

  /**
   * 目录行右键里的「在此新建笔记…」：把目标目录固定成这一层。
   */
  const createNoteInDir = useCallback(
    (absDir: string) => {
      createNote(absDir);
    },
    [createNote],
  );

  /**
   * R16-6：在某个目录下新建子文件夹。
   *
   * 三件事值得写下来：
   *
   * 1. **为什么建完树里可能看不见**。文件树（`buildDirTree`）是拿
   *    `scanner` 扫出来的 **md 文件列表**倒推的，纯空目录根本不在那个
   *    列表里。这不是 bug，是「树 = 文档组织视图」的设计取舍。所以
   *    成功提示里必须明说「往里面新建或放入笔记后会在树中显示」，
   *    否则用户建完看不见就会以为失败了，反复点。
   * 2. **绝不自动补 `.md`**。后端 `create_dir_in` 刻意没调
   *    `ensure_md_extension` —— 文件夹名带 `.md` 是一种误导。
   * 3. 建完**不**刷新工作区：一次刷新会把整棵树重建、折叠状态全丢，
   *    而这里新建的目录按第 1 条本来就不会立刻出现，刷新毫无收益。
   */
  const createSubdir = useCallback((absDir: string, parentLabel: string) => {
    void (async () => {
      const name = await promptText({
        title: '新建子文件夹',
        hint: parentLabel,
        placeholder: '例如：第三章',
        confirmLabel: '创建',
        validate: (v) => {
          const t = v.trim();
          if (t.length === 0) return '名字不能为空';
          if (t.length > 200) return '名字太长了（最多 200 字）';
          if (/[\\/:*?"<>|]/.test(t)) return '名字里不能有 \\ / : * ? " < > |';
          if (t === '.' || t === '..') return '这个名字不能用';
          return null;
        },
      });
      if (name === null) return;
      try {
        await backend.fsCreateDir({ parentDir: absDir, name });
        toast.ok('已创建文件夹（往里面新建或放入笔记后会在树中显示）');
      } catch (e) {
        toast.err(toBackendError(e).message);
      }
    })();
  }, []);

  const handleContextFile = useCallback(
    (e: React.MouseEvent, f: FileEntry) => {
      e.preventDefault();
      const items: ContextMenuItem[] = [
        { label: '打开', onClick: () => handleOpenFile(f) },
        /*
         * R16-2：Alt+点击的菜单版。同一个动作给两种入口 —— 鼠标党用
         * Alt+点击，习惯右键的人在这里找。文案与标签栏那条保持一致。
         *
         * 这篇已经在副栏里时翻成「关闭右侧分栏」：再点一次「在右侧打开」
         * 的结果只是把同一篇重新读一遍，用户真正想要的显然是关掉。
         */
        ...(f.isMd
          ? [
              splitDoc && splitDoc.path === f.path
                ? ({ label: '关闭右侧分栏', onClick: closeSplit } as ContextMenuItem)
                : ({
                    label: '在右侧分栏打开',
                    onClick: () => openSplitWithToast(f.path),
                  } as ContextMenuItem),
            ]
          : []),
        { label: '在资源管理器中显示', onClick: () => revealInside(f.path) },
        { sep: true },
        { label: '复制绝对路径', onClick: () => copyText(f.path, '已复制绝对路径') },
      ];
      // 相对路径只有「这个文件确实在某个根下」时才有意义。单文件模式里
      // `rel` 就是文件名本身，复制出去在别的上下文里指不到任何东西。
      if (f.rel && f.rel !== f.name) {
        items.push({ label: '复制相对路径', onClick: () => copyText(f.rel, '已复制相对路径') });
      }
      items.push({ label: '复制文件名', onClick: () => copyText(f.name, '已复制文件名') });
      // R15-F3：收藏开关也放进右键菜单 —— 侧栏行尾的星星只能看不能点
      // （整行都是打开文件的点击区），右键是最自然的第二个入口。
      const starredNow = useProgressStore.getState().map[f.path]?.starred === true;
      items.push({ sep: true });
      items.push({
        label: starredNow ? '取消收藏' : '收藏这篇',
        onClick: () => {
          void useProgressStore
            .getState()
            .toggleStarred(f.path)
            .then((v) => toast.ok(v ? '已收藏' : '已取消收藏'))
            .catch(() => toast.err('切换收藏失败'));
        },
      });
      // R15-F1：改名与回收站放在最后一组，且「移入回收站」永远带 danger 红字 ——
      // 它是整个右键菜单里唯一会让文件从工作区消失的动作。
      items.push({ sep: true });
      items.push({ label: '重命名…', onClick: () => renameFileEntry(f) });
      items.push({ label: '移入回收站', danger: true, onClick: () => trashFileEntry(f) });
      items.push({ sep: true });
      items.push({ label: '用外部程序打开', onClick: () => openWithExternal(f.path) });
      openContextMenu({ x: e.clientX, y: e.clientY, items });
    },
    [
      handleOpenFile,
      revealInside,
      copyText,
      openWithExternal,
      renameFileEntry,
      trashFileEntry,
      splitDoc,
      closeSplit,
      openSplitWithToast,
    ],
  );

  const handleContextDir = useCallback(
    (e: React.MouseEvent, d: { path: string; name: string }) => {
      e.preventDefault();
      // 目录节点的 `path` 是**相对根目录**的（根节点是空串），得先换算成绝对路径。
      const root = roots.find((r) => r.id === activeRootId) ?? roots[0];
      if (!root) return;
      const base = root.path.replace(/[\\/]+$/, '');
      // v3.2：分隔符跟基准目录走（Android 上根目录是 `/storage/...`，
      // 拼 `\` 会得到一个名字里带反斜杠的目录项）。
      const absDir = d.path ? joinPath(base, d.path) : base;
      const items: ContextMenuItem[] = [
        // R15-F1 ②：目录行右键也能新建 —— 想在某个子目录里建一篇，
        // 不必先打开那边的一篇文档再点标题栏按钮。
        { label: '在此新建笔记…', onClick: () => createNoteInDir(absDir) },
        // R16-6：新建子文件夹。放在「新建笔记」后面而不是隔一段 ——
        // 它们是同一件事的两个粒度（建文件 / 建容器）。
        { label: '新建子文件夹…', onClick: () => createSubdir(absDir, d.name || base) },
        { label: '在资源管理器中显示', onClick: () => revealInside(absDir) },
        { label: '加入工作区', onClick: () => void addFolderByPath(absDir) },
        { sep: true },
        { label: '复制绝对路径', onClick: () => copyText(absDir, '已复制绝对路径') },
      ];
      openContextMenu({ x: e.clientX, y: e.clientY, items });
    },
    [roots, activeRootId, revealInside, addFolderByPath, copyText, createNoteInDir, createSubdir],
  );

  const handleContextRecent = useCallback(
    (e: React.MouseEvent, r: { kind: string; path: string; pinned: boolean; at: number }) => {
      e.preventDefault();
      const isFile = r.kind === 'file';
      const items: ContextMenuItem[] = [
        {
          label: isFile ? '打开' : '加入工作区',
          onClick: () => {
            if (isFile) handleOpenRecent(r.path);
            else void addFolderByPath(r.path);
          },
        },
        {
          label: r.pinned ? '取消置顶' : '置顶',
          onClick: () => void pinRecent(r.kind as 'file' | 'folder', r.path, !r.pinned),
        },
        { sep: true },
        { label: '在资源管理器中显示', onClick: () => revealOutside(r.path) },
        { label: '复制绝对路径', onClick: () => copyText(r.path, '已复制绝对路径') },
      ];
      if (isFile) {
        items.push({ label: '用外部程序打开', onClick: () => openWithExternal(r.path) });
      }
      items.push({ sep: true });
      items.push({
        label: '从最近中移除',
        danger: true,
        onClick: () => void removeRecent(r.kind as 'file' | 'folder', r.path),
      });
      openContextMenu({ x: e.clientX, y: e.clientY, items });
    },
    [handleOpenRecent, addFolderByPath, pinRecent, removeRecent, revealOutside, copyText, openWithExternal],
  );

  /**
   * P1-3：「本机」面板的右键菜单。
   *
   * 这一处以前完全没接 —— 面板里两个 `.lb-row` 一个 `onContextMenu` 都没有，
   * 而 `App.tsx` 又全局拦掉了 WebView2 默认菜单，于是在「本机」里右键
   * **彻底没反应**：browseReveal、复制路径、用外部程序打开一个都用不上。
   *
   * 这里的路径全是绝对路径，且**不保证在工作区内**（用户就是在浏览盘符），
   * 所以「显示」走 `browseReveal` 而不是要求白名单的 `shellReveal`。
   */
  const handleContextEntry = useCallback(
    (e: React.MouseEvent, absPath: string, isDir: boolean, onOpen?: () => void) => {
      e.preventDefault();
      const items: ContextMenuItem[] = [];
      if (isDir) {
        /*
         * R13-P1：「打开」= 进入这个目录。
         *
         * 上一版写成 `setTab('browse')` —— 用户本来就在「本机」页签里右键，
         * 切到 browse 等于原地空操作，点了没有任何反应。真正该做的是让
         * `LocalBrowser` 自己 `go(path)`，所以 `onOpen` 由它随上下文一起传上来。
         * 没有 `onOpen` 就干脆不显示这一条，宁可少一条也不给哑巴按钮。
         */
        if (onOpen) items.push({ label: '打开', onClick: onOpen });
        items.push({ label: '在资源管理器中显示', onClick: () => revealOutside(absPath) });
        items.push({ label: '加入工作区', onClick: () => void addFolderByPath(absPath) });
        items.push({ sep: true });
        items.push({ label: '复制绝对路径', onClick: () => copyText(absPath, '已复制绝对路径') });
      } else {
        if (onOpen) items.push({ label: '打开', onClick: onOpen });
        items.push({ label: '在资源管理器中显示', onClick: () => revealOutside(absPath) });
        items.push({ sep: true });
        items.push({ label: '复制绝对路径', onClick: () => copyText(absPath, '已复制绝对路径') });
        items.push({
          label: '复制文件名',
          onClick: () => copyText(absPath.split(/[\\/]/).pop() ?? absPath, '已复制文件名'),
        });
        items.push({ sep: true });
        items.push({ label: '用外部程序打开', onClick: () => openWithExternal(absPath) });
      }
      openContextMenu({ x: e.clientX, y: e.clientY, items });
    },
    [revealOutside, addFolderByPath, copyText, openWithExternal],
  );

  /* ==================== P1-6：扫描模式 + 命名工作区 ==================== */
  /**
   * 切换「仅 Markdown / 全部文件」。
   *
   * 直接转给 store：它会持久化并重扫当前根。这里不 toast ——
   * 侧栏按钮和底部统计数字会立刻变，用户看得见，再弹一条提示是噪音。
   */
  const handleModeChange = useCallback(
    (m: ScanMode) => {
      void setScanMode(m);
    },
    [setScanMode],
  );

  /** 保存当前工作区（可选带名字；不带名字就是「更新当前这个」） */
  const handleSaveWorkspace = useCallback(
    async (name?: string) => {
      try {
        await saveWorkspace(name);
        const cur = useWorkspaceStore.getState().workspaces.find(
          (w) => w.id === useWorkspaceStore.getState().activeWorkspaceId,
        );
        toast.ok(name ? `已保存工作区「${cur?.name ?? name}」` : '已更新当前工作区');
      } catch (e) {
        toast.err(toBackendError(e).message);
      }
    },
    [saveWorkspace],
  );

  /**
   * 另存为**新**工作区（P1-6）。
   *
   * 和 `handleSaveWorkspace` 是两件事，不能合并：`workspace_save` 是 upsert，
   * 传入名字只把当前这条改名，库里始终只有一条记录。验收标准要的是
   * 「可新建保存多个命名工作区」，所以这里必须走 `createWorkspace`。
   */
  const handleCreateWorkspace = useCallback(
    async (name: string) => {
      try {
        await createWorkspace(name);
        toast.ok(`已另存为工作区「${name}」`);
      } catch (e) {
        toast.err(toBackendError(e).message);
      }
    },
    [createWorkspace],
  );

  /** 切换到另一个命名工作区。磁盘上丢了的根要如实提示。 */
  const handleSwitchWorkspace = useCallback(
    async (id: string) => {
      try {
        // 每次切换都重新给一次机会显示「哪些根没了」——上一次点了「知道了」
        // 不代表这次也不会丢根。
        setMissingDismissed(false);
        const r = await switchWorkspace(id);
        const name =
          useWorkspaceStore.getState().workspaces.find((w) => w.id === id)?.name ?? '工作区';
        if (r.missing.length === 0) {
          toast.ok(`已切换到「${name}」`);
          return;
        }
        // 有根找不到：条数写进提示，具体路径侧栏那条状态栏里列着。
        // 不用 `err`（红）—— 文件被删/U 盘拔了不是程序出错。
        toast.warn(`已切换到「${name}」，但有 ${r.missing.length} 个根目录找不到了`);
      } catch (e) {
        toast.err(toBackendError(e).message);
      }
    },
    [switchWorkspace],
  );

  /** 删除一个命名工作区。后端会拒掉「当前正在用的那个」，错误原样弹出来。 */
  const handleDeleteWorkspace = useCallback(
    async (id: string) => {
      try {
        const ok = await deleteWorkspace(id);
        const name =
          useWorkspaceStore.getState().workspaces.find((w) => w.id === id)?.name ?? '工作区';
        if (ok) toast.ok(`已删除工作区「${name}」`);
        else toast.info('这个工作区已经不存在了');
      } catch (e) {
        toast.err(toBackendError(e).message);
      }
    },
    [deleteWorkspace],
  );

  /**
   * P1-6：「全部文件」模式下点了非 md 文件。
   *
   * 图片 → 灯箱（它本来就能看，而且不需要任何系统调用）；
   * 其余 → `openLocalFile`，危险扩展名（`.bat`/`.exe`…）在那里会先弹确认框。
   * 这两条都不碰正文区，也就不会把当前文档顶掉。
   *
   * 判图片用 `isImage`（`render/enhancers/link.ts`）—— SVG 也算图片，
   * 灯箱能显示；不认识的扩展名一律走系统打开流程。
   */
  const handleOpenRawFile = useCallback(
    (f: FileEntry) => {
      if (isImage(f.name)) {
        // 灯箱的图片集合来自正文里的 `<img>`，这里没有 DOM 可点 ——
        // 直接单独开一次，避免为了看一眼图标去改正文。
        openImagePreview(f.path, f.name);
        return;
      }
      void openLocalFile(f.path).catch(() => toast.err(`打不开：${f.name}`));
    },
    [openImagePreview],
  );

  /** 上一篇 / 下一篇（F14：按文件树顺序） */
  const step = useCallback(
    (delta: number) => {
      const list = orderedFiles();
      if (list.length === 0) return;
      const cur = useDocStore.getState().doc;
      if (!cur) {
        const first = list[0];
        if (first) handleOpenFile(first);
        return;
      }
      const i = list.findIndex((f) => f.path === cur.path);
      if (i < 0) {
        const first = list[0];
        if (first) handleOpenFile(first);
        return;
      }
      const target = list[i + delta];
      if (target) handleOpenFile(target);
      else toast.info(delta > 0 ? '已经是最后一个文件' : '已经是第一个文件');
    },
    [orderedFiles, handleOpenFile],
  );

  /* R15-U4：把 `step` 接到 `[` / `]` 的 ref 上（见上面的声明注释） */
  flipToSiblingRef.current = step;

  /** 面板切换（命令面板与按钮共用） */
  const togglePanel = useCallback(
    (p: 'outline' | 'annotations' | 'history') => {
      setRightPanel((cur) => (cur === p ? null : p));
    },
    [setRightPanel],
  );

  /** N03：命令列表 */
  const commands = useMemo(
    () =>
      buildCommands({
        cycleTheme,
        setTheme: (t) => useUiStore.getState().setTheme(t),
        adjustFontSize,
        toggleSidebar,
        toggleZen: () => useUiStore.getState().toggleZenMode(),
        alwaysOnTop,
        toggleAlwaysOnTop,
        openFileDialog: () => void handleOpenFileDialog(),
        addFolder: () => void handleAddFolder(),
        openQuickOpen: () => void openQuickOpen(),
        openQuickSearch: () => void openQuickSearch(),
        openCommandPalette: () => setCmdOpen(true),
        reload: () => void manualReload(),
        togglePanel,
        openSettings: () => setSettingsOpen(true),
        openHelp: () => setHelpOpen(true),
        openFind: () => useFindStore.getState().openFind(),
        scanAll: scanMode === 'all',
        toggleScanMode: () => handleModeChange(scanMode === 'all' ? 'md' : 'all'),
        openWorkspaceMenu: () => {
          // 菜单挂在侧栏里，侧栏收起时先把它展开，否则点了没反应。
          if (useUiStore.getState().sidebarHidden) toggleSidebar();
          setWorkspaceMenuRequest((n) => n + 1);
        },
        saveWorkspace: () => void handleSaveWorkspace(),
        rootCount: roots.length,
        unlocked,
        toggleLock: () => {
          handleToggleLock();
        },
        editMode,
        toggleEdit: () => {
          enterEditMode();
        },
        hasDoc: !!doc,
        hasAnns: annList.length > 0,
        exportAs: (k) => void doExport(k as ExportKind),
        copyHtml: () => void copyDocHtml(),
        tabCount: tabs.length,
        closeTab: () => {
          const t = useTabsStore.getState().active();
          if (t) void useTabsStore.getState().closeTab(t.path);
        },
        nextTab: () => cycleTab(1),
        prevTab: () => cycleTab(-1),
        closeOtherTabs: () => {
          const t = useTabsStore.getState().active();
          if (t) closeOtherTabs(t.path);
        },
        // R11-S4：固定区不会被一起关掉 —— 用户固定它就是说「这个别动」。
        closeAllTabs: () => closeAllTabs(),
        reopenClosedTab: () => void reopenClosedTab(),
        togglePinTab: () => {
          const t = useTabsStore.getState().active();
          if (t) useTabsStore.getState().togglePin(t.path);
        },
        activePinned: useTabsStore.getState().active()?.pinned === true,
      }),
    [
      cycleTheme, adjustFontSize, toggleSidebar, handleOpenFileDialog, handleAddFolder,
      openQuickOpen, openQuickSearch, manualReload, togglePanel, unlocked, editMode, doc,
      annList.length, cycleTab, closeOtherTabs, closeAllTabs, reopenClosedTab,
      scanMode, handleModeChange, handleSaveWorkspace, roots.length, handleToggleLock,
      alwaysOnTop, toggleAlwaysOnTop, tabs, enterEditMode,
    ],  );

  // 说明：`Esc` 的「关浮层」那一层不再需要在这里维护一个布尔了 ——
  // 第三轮深化审计 P1-5 把这件事交给了 `components/overlayStack`：每个浮层
  // 挂载时把自己压进栈，`Esc` 由栈顶独家消费，栈空了才轮到这里处理模式。
  // 旧实现维护的 `anyModalOpen` 只覆盖四个弹窗，漏了灯箱 / 图表全屏 /
  // 历史预览 / 目录列表 / 快速打开 / 命令面板，且每加一个浮层都要记得改它。

  // 快捷键（P1-3：由 `@/features/help/shortcuts` 的注册中心驱动）
  //
  // 为什么改成 matchShortcut：以前是一长串 if-else，顺序即优先级，
  // 于是「Ctrl+O 大纲」写在「Ctrl+O 打开文件」前面，后者永远执行不到
  // （审计 P1-3 点名的就是这个）。现在按 id 精确分派，同一个键不可能
  // 被两条规则同时消费——注册表里真出现重复，下面的 switch 会漏掉一个，
  // 单测 `shortcuts.test.ts` 会直接报出来。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const hit = matchShortcut(e);
      if (!hit) return;

      const ae = document.activeElement;
      const typing =
        ae instanceof HTMLInputElement ||
        ae instanceof HTMLTextAreaElement ||
        (ae instanceof HTMLElement && ae.isContentEditable);

      // 输入框里只保留「明确要求」的组合键（Ctrl/Alt 系列）、Esc，
      // 以及 F 系列的功 能键——F11 全屏、F5 刷新在任何输入框里都该照常工作，
      // 而且 F 键不会往输入框里插字符，拦下来纯属误伤。
      const isFnKey = /^f\d{1,2}$/i.test(hit.keys.key);
      const hasMod = hit.keys.ctrl === true || hit.keys.alt === true;
      if (typing && !hasMod && !isFnKey && hit.id !== 'view.zenExit') return;

      switch (hit.id) {
        case 'search.find': {
          // 编辑模式下 Ctrl+F 归 CodeMirror 的 searchKeymap（它有自己的查找面板，
          // 能改文本、能替换）；这里抢过来只会让两边各开一个框。
          if (useDocStore.getState().editMode) return;
          if (!useDocStore.getState().doc) return;
          e.preventDefault();
          // R11-P5：有选区就把它填进查找框 —— 「选中一个词 → Ctrl+F → 找它
          // 在别处出现的地方」是查找最常见的用法，让用户再敲一遍是白费动作。
          // 换行/超长都不填：那多半是整段选中，不是要找的词。
          const sel = window.getSelection()?.toString().trim() ?? '';
          if (sel && !sel.includes('\n') && sel.length <= 80) {
            useFindStore.getState().setQuery(sel);
          }
          useFindStore.getState().openFind();
          return;
        }

        case 'search.focus':
          // P1-7：Ctrl+K 改成顶栏快速搜索（F17）。以前它只是「切到侧栏搜索标签
          // 并把光标放进输入框」——那还得再敲一次回车才搜，而且只能搜全库。
          // 现在先按文件名找（大多数时候用户就是想开某个文件），没结果再搜正文。
          e.preventDefault();
          void openQuickSearch();
          return;

        case 'search.workspace':
          e.preventDefault();
          setTab('search');
          setTimeout(() => {
            const input = document.querySelector<HTMLInputElement>('.sp-input');
            input?.focus();
          }, 60);
          return;

        case 'help.commands':
          e.preventDefault();
          setCmdOpen(true);
          return;

        case 'file.quickOpen':
          e.preventDefault();
          void openQuickOpen();
          return;

        case 'view.zen': {
          e.preventDefault();
          const next = !useUiStore.getState().zenMode;
          useUiStore.getState().toggleZenMode();
          if (next) {
            toast.push('已进入专注模式，按 Esc 或 Ctrl+Shift+Z 退出', 'ok');
          }
          return;
        }

        case 'view.fullscreen': {
          e.preventDefault();
          void backend
            .toggleFullscreen()
            .then((on) => {
              if (on) toast.push('已进入全屏，按 F11 退出', 'ok');
            })
            .catch(() => {
              // 全屏失败不该打断阅读，安静地什么都不做
            });
          return;
        }

        case 'view.alwaysOnTop': {
          e.preventDefault();
          toggleAlwaysOnTop();
          return;
        }

        case 'view.zenExit': {
          // Esc 是「往后退一层」。
          //
          // 第三轮深化审计 P1-5：弹层这一层交给 `components/overlayStack` 统一
          // 分派 —— 它在 `window` 的**捕获阶段**监听，比这里（冒泡阶段）先跑，
          // 并且会 `stopPropagation()`。所以只要还有浮层开着，这个 case 根本
          // 不会被执行；走到这里就说明栈空了，该轮到模式类行为。
          //
          // 以前这里维护了一个 `anyModalOpen` 布尔来「猜」有没有浮层，漏了
          // 灯箱 / 图表全屏 / 历史预览 / 目录列表 / 快速打开 / 命令面板，且
          // 每个新浮层都要记得往那个布尔里加一项 —— 现在不需要了。
          //
          // R15-U4：**排在退出专注模式之前**先洗搜索高亮。用户在搜索结果里
          // 跳进正文、满屏黄底，第一下 Esc 的合理预期是「把黄底去掉」，
          // 而不是「退出专注模式」。没有高亮时返回 0，正常往下走。
          const hitHost = document.querySelector<HTMLElement>('#doc-scroll .doc');
          if (hitHost && clearHitHighlights(hitHost) > 0) {
            e.preventDefault();
            return;
          }
          if (useUiStore.getState().zenMode) {
            e.preventDefault();
            useUiStore.getState().setZenMode(false);
            toast.push('已退出专注模式', 'ok');
            return;
          }
          // 编辑模式自己监听 Esc 退出（并走保存确认），这里不抢
          return;
        }

        case 'tab.close': {
          e.preventDefault();
          const t = useTabsStore.getState().active();
          if (t) void useTabsStore.getState().closeTab(t.path);
          return;
        }

        case 'tab.next':
        case 'tab.prev':
          e.preventDefault();
          cycleTab(hit.id === 'tab.next' ? 1 : -1);
          return;

        // R11-S4：恢复刚关掉的标签（浏览器语义 —— 关错了能退回来）。
        case 'tab.reopen':
          e.preventDefault();
          void reopenClosedTab();
          return;

        // R11-S4：`Ctrl+1..9` 直接跳到第 N 个标签。第 9 个键是「最后一个」，
        // 因为标签一般也就三五个，按 9 想要的是最右边那个而不是「第 9 个」。
        case 'tab.goto':
        case 'tab.goto.2':
        case 'tab.goto.3':
        case 'tab.goto.4':
        case 'tab.goto.5':
        case 'tab.goto.6':
        case 'tab.goto.7':
        case 'tab.goto.8':
        case 'tab.goto.9': {
          e.preventDefault();
          const n = Number(hit.keys.key);
          const list = useTabsStore.getState().tabs;
          const want = Number.isFinite(n) && n >= 1 && n <= 9 ? n - 1 : 0;
          const at = n === 9 ? list.length - 1 : want;
          if (at >= 0 && at < list.length) setTabActive(at);
          return;
        }

        // R11-S5：`=` 与 `+` 是同一个物理键的两种 `key` 值（Shift 与否），
        // 注册表为了唯一性拆成两条 id，但分派时等价。
        case 'view.fontUp':
        case 'view.fontUp.plus':
          e.preventDefault();
          adjustFontSize(1);
          return;

        case 'view.fontDown':
          e.preventDefault();
          adjustFontSize(-1);
          return;

        case 'view.fontReset':
          e.preventDefault();
          resetFontSize();
          return;

        case 'help.shortcuts':
          e.preventDefault();
          setHelpOpen(true);
          return;

        case 'edit.lock':
          e.preventDefault();
          // BUG-11：走统一入口，`Ctrl+L` 也要有提示（以前静默切换）。
          handleToggleLock();
          return;

        case 'view.annPanel':
          e.preventDefault();
          setRightPanel((p) => (p === 'annotations' ? null : 'annotations'));
          return;

        case 'view.backlinks':
          e.preventDefault();
          setRightPanel((p) => (p === 'backlinks' ? null : 'backlinks'));
          return;

        case 'view.outline':
          e.preventDefault();
          setRightPanel((p) => (p === 'outline' ? null : 'outline'));
          return;

        case 'edit.toggle':
          e.preventDefault();
          // R15-U1：不再「先解锁才能编辑」两道门 —— 按快捷键就是明确意图。
          enterEditMode();
          return;

        case 'file.reload':
          e.preventDefault();
          void manualReload();
          return;

        case 'view.theme.cycle':
          e.preventDefault();
          cycleTheme();
          return;

        case 'view.sidebar':
          /*
           * R11-P10：编辑模式下 Ctrl+B 归 CodeMirror 的 keymap（加粗），
           * 不能被这里抢去切侧栏。
           *
           * 判据要带 `typing`：焦点在编辑器里时才是「用户在写东西，Ctrl+B
           * 是加粗」；焦点在编辑器外（比如刚切完右上角按钮）时按 Ctrl+B
           * 仍然应该是切侧栏，否则那个键就哑了。
           */
          if (useDocStore.getState().editMode && typing) return;
          e.preventDefault();
          toggleSidebar();
          return;

        case 'file.open':
          e.preventDefault();
          void handleOpenFileDialog();
          return;

        case 'nav.back':
        case 'nav.forward': {
          e.preventDefault();
          const entry =
            hit.id === 'nav.back' ? navRef.current.back() : navRef.current.forward();
          // R11-S7：把「这一次变化是回放」告诉唯一压栈点，否则刚 back 到的
          // 位置会被原样再推一遍（`canForward()` 永远为真）。
          setNavCan({ back: navRef.current.canBack(), forward: navRef.current.canForward() });
          if (entry && (entry.file || entry.absPath)) {
            isReplayingHistoryRef.current = true;
            // BUG-12：优先按绝对路径回放。跨根、独立文件、本机浏览里点开的
            // 那篇都不在当前活动根的 `files` 里，以前查不到就整条静默丢弃 ——
            // 用户按 Alt+← 看到的是「什么也没发生」。
            if (entry.absPath) {
              void replayHistoryEntry(entry.absPath, entry.anchor);
              return;
            }
            const found = useWorkspaceStore.getState().files.find((f) => f.rel === entry.file);
            // P1-7：`fromHistory` 告诉 handleOpenFile 别再往栈里 push
            // （详见它的注释：以前这里会造成栈污染 + 锚点丢失）。
            if (found) handleOpenFile(found, { fromHistory: true, anchor: entry.anchor });
            else isReplayingHistoryRef.current = false;
          }
          return;
        }

        case 'nav.prev':
        case 'nav.next': {
          if (typing) return;
          /*
           * R15-U4：裸方向键切篇的三道防误切守卫。
           *
           * 起因：`←`/`→` 是最容易被顺带按到的键。用户在正文里拖选一段
           * 文字想按方向键微调选区、在代码块里横向滚长行、在侧栏树里用
           * 方向键上下走 —— 每一下都会被当成「切上一篇/下一篇」，一不留神
           * 就读到别的文章去了。命中任意一条就 `return`（不 preventDefault，
           * 把默认行为还给浏览器/控件），绝不切篇。
           */
          // ① 有非空文字选区：方向键是选区微调，不是导航
          const sel = window.getSelection();
          if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;
          // ② 焦点在树/标签栏/侧栏这类本来就是「方向键导航」的控件里
          const focused = document.activeElement as HTMLElement | null;
          if (focused?.closest('[role="tree"], [role="tablist"], .sidebar, .tabbar')) return;
          // ③ 焦点在一个能横滚的容器里（长代码行、宽表格）：方向键要滚它
          const hScroll = focused?.closest<HTMLElement>('.codeblock, .tbl-wrap, pre, table');
          if (hScroll && hScroll.scrollWidth > hScroll.clientWidth + 2) return;
          e.preventDefault();
          step(hit.id === 'nav.next' ? 1 : -1);
          return;
        }

        // edit.save 由 EditPane 自己处理（它才知道当前文本与保存状态）；
        // 这里不 preventDefault，让事件继续冒泡下去。
        default:
          return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    cycleTheme, toggleSidebar, handleOpenFileDialog, step, handleOpenFile,
    setUnlocked, manualReload, cycleTab, adjustFontSize, setEditMode, openQuickOpen,
    openQuickSearch, handleJumpToHit,
    setRightPanel, handleToggleLock, replayHistoryEntry, toggleAlwaysOnTop,
    resetFontSize, reopenClosedTab, setTabActive, enterEditMode,
  ]);

  const currentRoot = roots.find((r) => r.id === activeRootId);
  const fileName = doc ? (doc.path.split(/[\\/]/).pop() ?? '') : null;
  const cur = useDocStore((s) => s.relPath);
  const docContent = doc?.content ?? '';
  // 窗口标题随当前文件走（任务栏 / Alt+Tab 才认得出是哪个笔记）
  useDocumentTitle(fileName);

  // v3.2 Android：手机上整棵换成移动壳子。
  //
  // 放在 `return` 之前而不是 `main.tsx` 里换根组件，是因为启动流程（工作区、
  // 进度、最近、标签恢复、深链接）全在 `App` 的 effect 里；换个根组件等于把
  // 这套全写一遍。这里的好处是「同一份 store、同一套启动、两套界面」。
  //
  // **这个判断必须留在所有 hook 之后**：上面几十个 hook 的顺序必须稳定，
  // 提前 return 会让 hook 数量随平台变化，React 直接报错。
  if (isAndroid()) {
    return (
      <Suspense fallback={<div className="m-boot" aria-label="正在加载" />}>
        <MobileShell />
      </Suspense>
    );
  }

  return (
    <>
      <Progressbar active={booting} />
      {/*
        P1-3：禅模式的退出提示条。
        禅模式把顶栏/侧栏/状态栏全藏了，用户很容易「进去了出不来」——
        这条提示只在 `.shell.zen` 时由 CSS 显示，上面写清退出方式，本身也是个按钮。
      */}
      {zenMode && (
        <button
          type="button"
          className="zen-hint"
          onClick={() => {
            useUiStore.getState().toggleZenMode();
            toast.push('已退出专注模式', 'ok');
          }}
          title="退出专注模式"
        >
          <span>专注模式</span>
          <kbd>Esc</kbd>
          <span>或</span>
          <kbd>Ctrl+Shift+Z</kbd>
          <span>退出</span>
        </button>
      )}
      <div className={`shell${zenMode ? ' zen' : ''}`}>
        {/* P1-7：拖拽手柄。用绝对定位挂在 .shell 上，不改 flex 结构；
            宽度由 CSS 变量 --side-w / --right-w 决定，只在这一条边界上出现。
            BUG-04：禅模式下两侧面板都藏了，手柄也必须一起不渲染 —— CSS 里虽然
            也加了 `.shell.zen .panel-resizer { display: none }`，但这里同步不渲染
            才是从根上保证（顺手也省掉两条空的 `role="separator"` 无障碍节点）。 */}
        {!zenMode && !sidebarHidden && (
          <div
            className="panel-resizer panel-resizer--side"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整侧栏宽度"
            data-panel="sidebar"
            onPointerDown={sidebarResize.onPointerDown}
            onDoubleClick={() => {
              setSidebarWidth(PANEL_DEFAULT.sidebar);
              setPanelWidthVar('sidebar', PANEL_DEFAULT.sidebar);
            }}
            title="拖动调整宽度（双击恢复默认）"
          />
        )}
        {!zenMode && !!rightPanel && !!doc && (
          <div
            className="panel-resizer panel-resizer--right"
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整右栏宽度"
            data-panel="right"
            onPointerDown={rightResize.onPointerDown}
            onDoubleClick={() => {
              setRightWidth(PANEL_DEFAULT.right);
              setPanelWidthVar('right', PANEL_DEFAULT.right);
            }}
            title="拖动调整宽度（双击恢复默认）"
          />
        )}
        <Sidebar
          roots={roots}
          activeRootId={activeRootId}
          files={files}
          loading={loading}
          collapsed={collapsed}
          sortBy={sortBy}
          onToggleSort={handleToggleSort}
          scanProgress={scanProgress}
          onCancelScan={() => void cancelScan()}
          hidden={sidebarHidden}
          mode={scanMode}
          onModeChange={handleModeChange}
          workspaces={workspaces}
          activeWorkspaceId={activeWorkspaceId}
          onSaveWorkspace={handleSaveWorkspace}
          onCreateWorkspace={handleCreateWorkspace}
          onSwitchWorkspace={handleSwitchWorkspace}
          onDeleteWorkspace={handleDeleteWorkspace}
          missingRoots={visibleMissingRoots}
          onDismissMissingRoots={() => setMissingDismissed(true)}
          onOpenRawFile={handleOpenRawFile}
          openWorkspaceRequest={workspaceMenuRequest}
          activePath={doc?.path ?? null}
          progress={progressMap}
          annCounts={annCounts}
          recents={recents}
          missingRecent={missingRecent}
          currentRel={cur}
          onSelectRoot={(id) => void setActiveRoot(id)}
          onAddFolder={() => void handleAddFolder()}
          onOpenFileDialog={() => void handleOpenFileDialog()}
          onRemoveRoot={handleRemoveRoot}
          onBrowseOpenFile={handleBrowseOpenFile}
          onBrowseAddFolder={(p) => {
            // R7-3：加完要**切回「文件」标签**。用户点「+」的意图就是
            // 「把这个文件夹加进工作区」，加完还停在「本机」面板上，
            // 等于说不出「加成功了没有」—— 文件树在另一个标签里。
            void addFolderByPath(p).then((outcome) => {
              if (outcome === 'added') setTab('files');
            });
          }}
          onContextFile={handleContextFile}
          onContextDir={handleContextDir}
          onContextRecent={handleContextRecent}
          onContextEntry={handleContextEntry}
          onCreateNote={createNote}
          onOpenFile={handleOpenFile}
          onOpenSplitFile={openSplitWithToast}
          onToggleCollapse={toggleCollapsed}
          onCollapseAll={collapseAll}
          onExpandAll={expandAll}
          onExpandDirs={expandDirs}
          onJumpToHit={handleJumpToHit}
          onOpenRecent={handleOpenRecent}
          onRemoveRecent={(k, p) => void removeRecent(k, p)}
          onPinRecent={(k, p, pinned) => void pinRecent(k, p, pinned)}
          tab={tab}
          onTabChange={(t) => {
            setTab(t);
            if (t === 'search') setSearchScope('root');
          }}
        />

        <main className="shell__main">
          <header className="topbar">
            <button
              className="icon-btn"
              onClick={() => toggleSidebar()}
              title="侧栏 (Ctrl+B)"
              aria-label="显示或隐藏侧栏"
            >
              <Icon name="sidebar" />
            </button>
            <div className="topbar__nav">
              {/*
                R11-S7：浏览器式后退/前进。位置在面包屑最左，符合「读到哪、
                从哪来」的空间直觉。快捷键 Alt+←/→ 与鼠标侧键都走同一套
                `NavHistory`，所以这里的禁用态就是那两者的可用性。
              */}
              <button
                className="icon-btn topbar__navbtn"
                onClick={() => {
                  const entry = navRef.current.back();
                  setNavCan({
                    back: navRef.current.canBack(),
                    forward: navRef.current.canForward(),
                  });
                  if (!entry) return;
                  isReplayingHistoryRef.current = true;
                  if (entry.absPath) {
                    void replayHistoryEntry(entry.absPath, entry.anchor);
                    return;
                  }
                  const found = useWorkspaceStore
                    .getState()
                    .files.find((f) => f.rel === entry.file);
                  if (found) handleOpenFile(found, { fromHistory: true, anchor: entry.anchor });
                  else isReplayingHistoryRef.current = false;
                }}
                disabled={!navCan.back}
                title="后退 (Alt+←，鼠标侧键)"
                aria-label="后退"
              >
                <Icon name="chevronLeft" size={13} />
              </button>
              <button
                className="icon-btn topbar__navbtn"
                onClick={() => {
                  const entry = navRef.current.forward();
                  setNavCan({
                    back: navRef.current.canBack(),
                    forward: navRef.current.canForward(),
                  });
                  if (!entry) return;
                  isReplayingHistoryRef.current = true;
                  if (entry.absPath) {
                    void replayHistoryEntry(entry.absPath, entry.anchor);
                    return;
                  }
                  const found = useWorkspaceStore
                    .getState()
                    .files.find((f) => f.rel === entry.file);
                  if (found) handleOpenFile(found, { fromHistory: true, anchor: entry.anchor });
                  else isReplayingHistoryRef.current = false;
                }}
                disabled={!navCan.forward}
                title="前进 (Alt+→，鼠标侧键)"
                aria-label="前进"
              >
                <Icon name="chevronRight" size={13} />
              </button>
            </div>
            <div className="topbar__crumbs">
              {bootError ? (
                <span style={{ color: 'var(--red)' }}>后端连接失败：{bootError}</span>
              ) : fileName ? (
                <>
                  {cur && cur.includes('/') && (
                    <>
                      <span>{cur.slice(0, cur.lastIndexOf('/'))}</span>
                      <span className="sep">/</span>
                    </>
                  )}
                  <b>{fileName}</b>
                </>
              ) : (
                <span style={{ color: 'var(--dim2)' }}>从左侧选择一个文件</span>
              )}
            </div>
            <div className="topbar__actions">
              {/*
                R7 §5.2：顶栏原来塞了 15 颗按钮（含 A− / A+ / ⌘ / ? 四颗噪音），
                现在收成 8 颗单色图标 + 一个 ⋯。字号微调和快捷键移进底部状态栏，
                命令面板收进 ⋯ —— 顶栏只留「与当前文档直接相关」的动作。
              */}
              <button
                className="icon-btn"
                onClick={cycleTheme}
                title={
                  theme === 'system'
                    ? `主题：跟随系统（当前${THEME_LABEL[resolvedTheme]}） (Ctrl+J)`
                    : `主题：${THEME_LABEL[theme]} (Ctrl+J)`
                }
                aria-label="切换主题"
              >
                {/* R11-S3：跟随系统时图标显示显示器，而不是猜一个太阳/月亮 */}
                <Icon
                  name={
                    theme === 'system'
                      ? 'monitor'
                      : theme === 'dark'
                        ? 'moon'
                        : theme === 'sepia'
                          ? 'bookOpen'
                          : 'sun'
                  }
                />
              </button>
              {/* R11-S1：窗口置顶。与主题同属「窗口级」动作，放在一起。 */}
              <button
                className={`icon-btn${alwaysOnTop ? ' on' : ''}`}
                onClick={toggleAlwaysOnTop}
                title="窗口置顶 / 取消置顶 (Alt+T)"
                aria-label="窗口置顶"
                aria-pressed={alwaysOnTop}
              >
                <Icon name={alwaysOnTop ? 'pinFilled' : 'pin'} />
              </button>
              <span className="topbar-div" aria-hidden="true" />
              <button
                className={`icon-btn${rightPanel === 'outline' ? ' on' : ''}`}
                onClick={() => setRightPanel((p) => (p === 'outline' ? null : 'outline'))}
                title="大纲 (Ctrl+Shift+O)"
                aria-label="大纲"
                disabled={!doc}
              >
                <Icon name="listTree" />
              </button>
              <button
                className={`icon-btn${rightPanel === 'annotations' ? ' on' : ''}`}
                onClick={() => setRightPanel((p) => (p === 'annotations' ? null : 'annotations'))}
                title="批注面板 (Ctrl+M)"
                aria-label="批注面板"
                disabled={!doc}
              >
                <Icon name="highlighter" />
              </button>
              <button
                className={`icon-btn${rightPanel === 'backlinks' ? ' on' : ''}`}
                onClick={() => setRightPanel((p) => (p === 'backlinks' ? null : 'backlinks'))}
                title="反向链接：谁引用了这篇（Ctrl+Shift+B）"
                aria-label="反向链接"
                disabled={!doc}
              >
                <Icon name="link2" />
              </button>
              <span className="topbar-div" aria-hidden="true" />
              <button
                className={`icon-btn${editMode ? ' on' : ''}`}
                onClick={() => enterEditMode()}
                title="编辑模式 (Ctrl+E)"
                aria-label="编辑模式"
                disabled={!doc}
              >
                <Icon name="pencil" />
              </button>
              <button
                className={`icon-btn${rightPanel === 'history' ? ' on' : ''}`}
                onClick={() => setRightPanel((p) => (p === 'history' ? null : 'history'))}
                title="历史版本"
                aria-label="历史版本"
                disabled={!unlocked || !doc}
              >
                <Icon name="history" />
              </button>
              <button
                className="icon-btn"
                onClick={() => setExportOpen(true)}
                title="导出"
                aria-label="导出"
                disabled={!doc}
              >
                <Icon name="download" />
              </button>
              <span className="topbar-div" aria-hidden="true" />
              <button
                className="icon-btn"
                onClick={() => setSettingsOpen(true)}
                title="设置"
                aria-label="设置"
              >
                <Icon name="settings" />
              </button>
              {/* P1-3：次要操作收进「更多」，顶栏不再塞十几个图标 */}
              <div className="more-wrap">
                <button
                  className={`icon-btn${moreOpen ? ' on' : ''}`}
                  onClick={() => setMoreOpen((v) => !v)}
                  title="更多"
                  aria-label="更多"
                  aria-haspopup="menu"
                  aria-expanded={moreOpen}
                >
                  <Icon name="moreHorizontal" />
                </button>
                {moreOpen && (
                  <>
                    {/* 点空白处关掉：叠一层透明背板比 document 监听更可靠
                        （不会漏掉 focus 变化，也不用管事件冒泡顺序） */}
                    <div
                      className="more-backdrop"
                      onMouseDown={() => setMoreOpen(false)}
                      aria-hidden="true"
                    />
                    <div className="more-menu" role="menu">
                      {/*
                        R7-3：把「打开文件 / 打开文件夹」放进 ⋯。
                        审计 §1.1 第一条：有根之后打开入口全消失了 ——
                        顶栏十几颗按钮里没有它们，侧栏的「打开文件夹」也被卸载。
                      */}
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          void handleOpenFileDialog();
                        }}
                      >
                        <span>打开文件…</span>
                        <kbd className="more-keys">Ctrl O</kbd>
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          void handleAddFolder();
                        }}
                      >
                        <span>打开文件夹…</span>
                      </button>
                      <div className="more-sep" role="separator" />
                      <button
                        role="menuitem"
                        disabled={!doc}
                        onClick={() => {
                          setMoreOpen(false);
                          if (doc) void revealInFolder(doc.path);
                        }}
                      >
                        <span>在文件夹中显示</span>
                      </button>
                      <button
                        role="menuitem"
                        disabled={!doc}
                        onClick={() => {
                          setMoreOpen(false);
                          if (!doc) return;
                          const wasRead = progressMap[doc.path]?.read === true;
                          void markRead(doc.path, !wasRead).then(() => {
                            toast.push(wasRead ? '已标为未读' : '已标为已读', 'ok');
                          });
                        }}
                      >
                        <span>{doc && progressMap[doc.path]?.read ? '标记为未读' : '标记为已读'}</span>
                      </button>
                      <button
                        role="menuitem"
                        disabled={!doc}
                        onClick={() => {
                          setMoreOpen(false);
                          if (doc) void copyDocHtml();
                        }}
                      >
                        <span>复制正文（含格式）</span>
                      </button>
                      {/* P1-7：复制本文链接（F15 深链接的对外出口）。
                          以前 `buildShareUrl` 写好了却没人用 —— 深链接只能靠
                          用户手动从地址栏抄。锚点取当前标题，这样发出去的链接
                          直接落在对方看到的那个小节。 */}
                      <button
                        role="menuitem"
                        disabled={!doc}
                        onClick={() => {
                          setMoreOpen(false);
                          const rel = useDocStore.getState().relPath;
                          if (!rel) return;
                          const url = buildShareUrl({ file: rel, anchor: activeHeading ?? '' });
                          void navigator.clipboard
                            .writeText(url)
                            .then(() => toast.ok('已复制本文链接'))
                            .catch(() => {
                              // 剪贴板可能被系统策略禁用，至少把链接给出来
                              toast.err(`复制失败，链接：${url}`);
                            });
                        }}
                      >
                        <span>复制本文链接</span>
                      </button>
                      <div className="more-sep" />
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          void backend.toggleFullscreen()
                            .then((on) => {
                              if (on) toast.push('已进入全屏，按 F11 退出', 'ok');
                            })
                            .catch(() => undefined);
                        }}
                      >
                        <span>切换全屏</span>
                        <span className="more-keys">F11</span>
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          useUiStore.getState().toggleZenMode();
                        }}
                      >
                        <span>{zenMode ? '退出专注模式' : '专注模式'}</span>
                        <span className="more-keys">Ctrl Shift Z</span>
                      </button>
                      <div className="more-sep" />
                      {/*
                        R7 §5.2：命令面板原来占顶栏一颗 ⌘ 大图标，
                        实际使用频率远低于「打开文件」，收进 ⋯ 更合理。
                      */}
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          setCmdOpen(true);
                        }}
                      >
                        <span>命令面板</span>
                        <span className="more-keys">Ctrl Shift P</span>
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => {
                          setMoreOpen(false);
                          setHelpOpen(true);
                        }}
                      >
                        <span>快捷键速查</span>
                        <span className="more-keys">?</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
              <button
                className={`lock-btn${unlocked ? ' unlocked' : ' locked'}`}
                onClick={handleToggleLock}
                title="解锁后才能改内容 (Ctrl+L)"
                aria-label={unlocked ? '锁定' : '解锁'}
              >
                <span className="lock-ico">
                  <Icon name={unlocked ? 'unlock' : 'lock'} size={13} />
                </span>
                <span className="lock-txt">{unlocked ? '可编辑' : '只读'}</span>
              </button>
            </div>
          </header>

          {/*
            R11-A1：顶部 2px 阅读进度细线。
            `transform: scaleX()` 是合成层属性，滚动时不触发重排/重绘，
            换成 width 会让每帧都走一次 layout。放在顶栏之后、标签栏之前 ——
            「顶栏正下方」，禅模式下顶栏与标签栏都隐藏，它就贴到窗口顶缘。
          */}
          {progressVisible && (
            <div className="read-progress" aria-hidden="true">
              <span
                className="read-progress__fill"
                style={{ transform: `scaleX(${scrollPct / 100})` }}
              />
            </div>
          )}

          <TabBar
            tabs={tabs}
            activeIndex={tabIndex}
            onSelect={(i) => setTabActive(i)}
            onClose={(path) => void closeTab(path)}
            onMove={moveTab}
            onCloseOthers={closeOtherTabs}
            onCloseToRight={closeTabsToRight}
            onTogglePin={togglePinTab}
            onCopyPath={(path) => {
              void navigator.clipboard
                .writeText(path)
                .then(() => toast.ok('已复制文件路径'))
                .catch(() => toast.err('复制失败'));
            }}
            onRevealInFolder={(path) => {
              void backend
                .browseReveal(path)
                .then((msg) => toast.ok(msg))
                .catch(() => toast.err('在文件夹中显示失败'));
            }}
            onOpenWith={(path) => {
              // R11-S6：`externalEditor` 为空时后端弹系统「打开方式」对话框
              // （`rundll32.exe shell32.dll,OpenAs_RunDLL`），填了就按填的程序开。
              void backend
                .shellOpenWith({ path, editor: externalEditor })
                .then((msg) => toast.ok(msg))
                .catch((e) => toast.err(toBackendError(e).message));
            }}
            /* R15-F2：双栏入口。已是副栏那篇时菜单文案翻成「关闭右侧分栏」 */
            /* 第八轮补修（P2）：这里以前完全忽略返回值，副栏打不开时用户看到的
               只是「点了菜单，右边什么都没出现」。与 `ReaderPane::openInSplit`
               对齐：只有 store 里真写了 error 才提示，被顶掉/已关闭不算失败。 */
            onOpenSplit={(path) => {
              void openSplit(path, resolveRelPathOf(path) ?? undefined).then((ok) => {
                if (ok) return;
                const why = useSplitStore.getState().error;
                if (why) toast.err(`右侧打开失败：${why}`);
              });
            }}
            splitPath={splitDoc?.path ?? null}
            onCloseSplit={closeSplit}
          />

          {doc && editMode ? (
            // `EditPane` 是 `React.lazy` 的：首次进编辑模式要先下载 CodeMirror
            // 那一大坨。fallback 不写空 div —— 阅读区刚被替换掉，留一块同色
            // 的占位比闪一下白屏稳当。
            <Suspense fallback={<div className="edit-loading" aria-label="正在加载编辑器" />}>
              <EditPane
                onExit={exitEditMode}
                onTopLineReader={(fn) => {
                  editTopLineRef.current = fn;
                }}
                toAssetUrl={toAssetUrl}
              />
            </Suspense>
          ) : doc ? (
            <ReaderPane
              onOutline={setOutline}
              onShowAnnPanel={() => setRightPanel('annotations')}
              onAnchorNav={handleAnchorNav}
              onHeadingAnchor={handleHeadingAnchor}
              onEditAtLine={(line) => enterEditMode(line)}
              onOpenFile={handleOpenFile}
              initialFoldedIds={initialFoldedIds}
              onFoldChange={handleFoldChange}
            />
          ) : (
            <div className="welcome">
              <div className="welcome__logo">
                MD <span>阅读器</span>
              </div>
              <p className="welcome__sub">
                离线、本地优先的 Markdown 阅读器
                <br />
                打开任意文件夹或单个文件
              </p>

              {continueReading && (
                <button
                  className="welcome__continue"
                  onClick={() => handleOpenRecent(continueReading.path)}
                  title={continueReading.path}
                >
                  <span className="welcome__continue-main">
                    <span className="welcome__continue-label">继续阅读</span>
                    <span className="welcome__continue-name">
                      <Icon name="fileText" size={14} />
                      {/*
                        R9-5：文件名必须单独包一层 `<span>`。

                        `.welcome__continue-name` 是 `display: inline-flex`（为了让
                        图标和文字同一行 —— 图标是 `inline-block`，靠 flex 对齐）。
                        `text-overflow: ellipsis` 只对**块级容器的直接文本**生效，
                        一旦容器是 flex，直接文本会先被包成匿名 flex item，超长时
                        被硬裁切、连 `…` 都不出现。包一层 `<span>` 之后它成为真正的
                        flex item，`min-width: 0` + `overflow: hidden` 才能让
                        `ellipsis` 重新工作。
                      */}
                      <span className="welcome__continue-file">{baseName(continueReading.path)}</span>
                    </span>
                  </span>
                  <span className="welcome__continue-bar" aria-hidden="true">
                    <span
                      className="welcome__continue-fill"
                      style={{ width: `${Math.max(2, Math.round(continueReading.ratio * 100))}%` }}
                    />
                  </span>
                  <span className="welcome__continue-pct">
                    读到 {Math.round(continueReading.ratio * 100)}%
                  </span>
                </button>
              )}

              <div className="welcome__actions">
                <button className="big-btn" onClick={() => void handleAddFolder()}>
                  <span className="big-btn__title">
                    <Icon name="folderOpen" />
                    打开文件夹
                  </span>
                  <span className="big-btn__hint">把整个目录加入工作区</span>
                </button>
                <button className="big-btn" onClick={() => void handleOpenFileDialog()}>
                  <span className="big-btn__title">
                    <Icon name="fileText" />
                    打开文件
                  </span>
                  <span className="big-btn__hint">可多选 .md（Ctrl+O）</span>
                </button>
              </div>

              {recents.length > 0 && (
                <div className="welcome__recent">
                  <div className="welcome__recent-title">最近打开</div>
                  {recents.slice(0, 6).map((r) => {
                    const name = r.path.split(/[\\/]/).pop() ?? r.path;
                    return (
                      <button
                        key={`${r.kind}:${r.path}`}
                        className="recent-row"
                        onClick={() => handleOpenRecent(r.path)}
                      >
                        <span className="recent-row__name">
                          <Icon name={r.kind === 'folder' ? 'folder' : 'fileText'} size={14} />{' '}
                          {name}
                        </span>
                        <span className="recent-row__path">{r.path}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              <p className="welcome__keys">
                <kbd>Ctrl</kbd>+<kbd>O</kbd> 打开文件 · <kbd>Ctrl</kbd>+<kbd>K</kbd> 搜索 ·{' '}
                <kbd>Ctrl</kbd>+<kbd>J</kbd> 主题 · <kbd>←</kbd>/<kbd>→</kbd> 上下篇
                {/* R7 §5.2：`后端：mock` 是开发期的调试信息，生产构建里
                    不该让用户看见 —— 只在 mock 后端下渲染。 */}
                {backend.kind === 'mock' && (
                  <>
                    {' · 后端：'}
                    <code>{backend.kind}</code>
                  </>
                )}
              </p>
            </div>
          )}

           <footer className="statusbar">
            <span className="statusbar__left">
              {doc
                ? (() => {
                    // 中文按 420 字/分钟估算阅读时长（架构文档 F10 的口径）。
                    // 不足 1 分钟也说「不到 1 分钟」，比显示 0 分钟友好。
                    const chars = docContent.replace(/\s/g, '').length;
                    const minutes = chars / 420;
                    const timeText =
                      minutes < 1 ? '不到 1 分钟' : `约 ${Math.round(minutes)} 分钟`;
                    /*
                     * R15-U5：状态栏是**每一秒都在眼前**的一行，越挤越没人看。
                     * 这里只留「字数 · 时长」两个高频读数，行数/字节/编码/换行
                     * 全塞进右侧那颗 `.sb-meta-btn` 的 title 与点击弹出的气泡
                     * （需要时一定找得到，不需要时一个字都不占）。
                     */
                    return `${chars.toLocaleString()} 字 · ${timeText}`;
                  })()
                : booting
                  ? '正在启动…'
                  : currentRoot
                    ? `${files.length} 个文件 · ${currentRoot.name}`
                    : '就绪'}
            </span>
            {/* R15-U5：编码 · 换行 收成一颗按钮，点开是完整元信息气泡 */}
            {doc && (
              <span className="sb-meta-wrap">
                <button
                  className={`sb-meta-btn${metaOpen ? ' on' : ''}`}
                  onClick={() => setMetaOpen((v) => !v)}
                  title={`${docContent.split('\n').length} 行 · ${formatBytes(doc.size)} · ${doc.encoding.toUpperCase()} · ${doc.eol.toUpperCase()} · ${doc.path}`}
                  aria-label="文档元信息"
                  aria-haspopup="dialog"
                  aria-expanded={metaOpen}
                >
                  {doc.encoding.toUpperCase()} · {doc.eol.toUpperCase()}
                </button>
                {metaOpen && (
                  <div className="sb-meta-pop" role="dialog" aria-label="文档元信息" ref={metaPopRef}>
                    <div className="sb-meta-row">
                      <span className="sb-meta-k">行数</span>
                      <span className="sb-meta-v">{docContent.split('\n').length}</span>
                    </div>
                    <div className="sb-meta-row">
                      <span className="sb-meta-k">字数</span>
                      <span className="sb-meta-v">{docContent.replace(/\s/g, '').length.toLocaleString()}</span>
                    </div>
                    <div className="sb-meta-row">
                      <span className="sb-meta-k">文件大小</span>
                      <span className="sb-meta-v">{formatBytes(doc.size)}</span>
                    </div>
                    <div className="sb-meta-row">
                      <span className="sb-meta-k">编码</span>
                      <span className="sb-meta-v">{doc.encoding.toUpperCase()}</span>
                    </div>
                    <div className="sb-meta-row">
                      <span className="sb-meta-k">BOM</span>
                      <span className="sb-meta-v">{doc.bom ? '有' : '无'}</span>
                    </div>
                    <div className="sb-meta-row">
                      <span className="sb-meta-k">换行符</span>
                      <span className="sb-meta-v">{doc.eol.toUpperCase()}</span>
                    </div>
                    <div className="sb-meta-path" title={doc.path}>{doc.path}</div>
                    <button
                      className="mini-btn sb-meta-copy"
                      onClick={() => copyText(doc.path, '已复制文件路径')}
                    >
                      复制路径
                    </button>
                  </div>
                )}
              </span>
            )}
            <span className="statusbar__spacer" />
            {/* R11-P7-FE：外部改动被自动刷新后在这里闪一下，代替原来那条
                每次都弹的蓝色 toast。`aria-live=polite` 让读屏也能知道。 */}
            {syncedAt !== null && (
              <span className="sb-synced" role="status" aria-live="polite">
                已同步
              </span>
            )}
            {/* R12-P2-1：追底模式开关。放状态栏而不是设置页 —— 它是
                「我这几分钟在盯日志」的临时姿势，用完就关，藏在两级菜单里
                既找不到也记不住。 */}
            <button
              className={`icon-btn sb-btn${followTail ? ' on' : ''}`}
              onClick={() => setFollowTail(!followTail)}
              title={
                followTail
                  ? '追底模式：已开启，外部更新后自动滚到底部（点击关闭）'
                  : '追底模式：外部更新后自动滚到底部，适合盯正在写的日志'
              }
              aria-label="追底模式"
              aria-pressed={followTail}
            >
              <Icon name="arrowUpDown" size={13} />
            </button>
            {/* R7 Phase 5：加类名不是为了样式，是为了让「滚动正文时百分比
                真的在更新」这条断言有稳定的定位点 —— 原先只有一个裸
                `<span title="阅读进度">`，Playwright 只能按 title 属性找。 */}
            {doc && (
              <span className="sb-pct" title="阅读进度">
                {scrollPct}%
              </span>
            )}
            {/*
              R7 §5.2：字号微调与快捷键原来占着顶栏两颗大按钮（A− A+ ?），
              但它们跟「当前这篇文档」没关系，属于全局设置 —— 挪到状态栏
              同一行里，顺手把字号的当前值夹在中间，比两个箭头更有信息量。
              类名与 aria-label 按红线表保持原样（.icon-btn + 原 aria-label）。
            */}
            <span className="sb-font" role="group" aria-label="字号">
              <button
                className="icon-btn sb-btn"
                onClick={() => adjustFontSize(-1)}
                title="字号减小 (Ctrl+-)"
                aria-label="字号减小"
              >
                <Icon name="minus" size={13} />
              </button>
              {/* R11-S5：字号值本身也是按钮 —— 调偏了不用按很多次箭头，
                  点一下直接回到 15px（与 Ctrl+0 等价）。 */}
              <button
                className="sb-fs-btn"
                onClick={resetFontSize}
                title="点击重置字号 (Ctrl+0)"
                aria-label="重置字号"
              >
                {fontSize}px
              </button>
              <button
                className="icon-btn sb-btn"
                onClick={() => adjustFontSize(1)}
                title="字号增大 (Ctrl+=)"
                aria-label="字号增大"
              >
                <Icon name="plus" size={13} />
              </button>
            </span>
            <span className="statusbar__sep" aria-hidden="true" />
            <button
              className="icon-btn sb-btn"
              onClick={() => setHelpOpen(true)}
              title="快捷键 (?)"
              aria-label="快捷键"
            >
              <Icon name="keyboard" size={13} />
            </button>
            {/*
              R15-U5：主题名收短。原来「跟随系统（深色）」占掉小半条状态栏，
              而它旁边就是主题切换按钮 —— 状态栏只需要回答「现在是什么主题」，
              不必解释「为什么」。`title` 保留完整说法，hover 仍看得到。
            */}
            <span
              className="sb-theme"
              title={theme === 'system' ? `跟随系统（当前${THEME_LABEL[resolvedTheme]}）` : `主题：${THEME_LABEL[theme]}`}
            >
              {THEME_LABEL[resolvedTheme]}
              {theme === 'system' && <span className="sb-theme-sys">·自动</span>}
            </span>
          </footer>

          {/*
            R11-A1：「回到顶部」。挂在 `.shell__main` 的右下角（父级已有
            `position: relative`），所以它跟着阅读区走而不是跟着窗口走 ——
            禅模式下侧栏/顶栏都消失，按视口定位会飘到奇怪的地方。
          */}
          {showBackTop && (
            <button
              className="back-top-btn"
              onClick={() => {
                const el = document.getElementById('doc-scroll');
                el?.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              title="回到顶部 (g g)"
              aria-label="回到顶部"
            >
              <Icon name="arrowUpToLine" size={14} />
            </button>
          )}
        </main>

        {/* BUG-07：没有文档时右侧面板不能还挂着 `open` —— 那会把 280px
            撑成一片空白（连关闭按钮都没有），看起来像界面坏了。 */}
        <aside
          className={`shell__right${rightPanel && doc ? ' open' : ''}`}
          aria-hidden={!rightPanel || !doc}
        >
          {rightPanel === 'outline' && (
            <OutlinePanel
              outline={outline}
              activeId={activeHeading}
              onJump={(id) => {
                // 第四轮审计 P2-2：>300KB 的文档是逐帧补插的，靠后的标题此刻
                // 还没有对应的 DOM 节点，`getElementById` 拿到 null —— 点了没反应。
                // 先把剩下的分块同步插完再找锚点。非分块路径（绝大多数笔记）
                // 是空操作，不会多付任何代价。
                const snap = getActiveContent();
                if (snap && !snap.complete) {
                  snap.rendered.finishNow();
                }
                // R11-A5：目标可能藏在被折叠的章节里。`display:none` 的节点
                // 滚过去是一片空白，用户只会以为「大纲点了没反应」。必须先
                // 把沿途折叠的父标题全部展开，再滚。
                revealSectionFor(document.getElementById(id));
                const el = document.getElementById(id);
                if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
              }}
              onClose={() => setRightPanel(null)}
              onFoldAll={() => foldAll(true)}
              onUnfoldAll={() => foldAll(false)}
            />
          )}
          {rightPanel === 'backlinks' && doc && (
            <BacklinksPanel
              path={doc.path}
              rootId={ownerRootId ?? activeRootId}
              onClose={() => setRightPanel(null)}
              onJump={(ref) => {
                // 打开来源文件，并尽量滚到引用所在行。
                // 后端同时给了 sourceRel 和 sourcePath，用绝对路径 open 最稳
                // （rel 还要再问一次根目录，多一层可能失败的换算）。
                void (async () => {
                  try {
                    const r = await openDoc(ref.sourcePath);
                    // P1-7：取消/失败都不该继续往下滚（正文没换）
                    if (r.status !== 'opened' || !r.doc) {
                      if (r.status === 'failed') toast.err(r.error ?? '打开失败');
                      return;
                    }
                    // 渲染是异步的，等一帧再滚动
                    await new Promise((r2) => setTimeout(r2, 260));
                    const scope = document.getElementById('doc-scroll');
                    const host = scope?.querySelector<HTMLElement>('.doc');
                    if (!scope || !host) return;
                    // P1-1：ref.line 是 1 基源码行号（search.rs 已经 +1），
                    // 按 data-line-* 找块。以前是拿它直接当 DOM 块序号，
                    // 第 50 行跳到第 50 个块，跳到哪全靠运气。
                    const el = nearestBlockAtLine(host, ref.line);
                    if (!el) return;
                    // R16-1：目标可能在被折叠的章节里 —— 折叠状态下尺寸是 0，
                    // `scrollIntoView` 什么都不会发生，看起来就是「点反链没反应」。
                    // 展开祖先必须**在**滚动之前（与大纲跳转、全库批注跳转同一个函数）。
                    revealSectionFor(el);
                    el.scrollIntoView({ block: 'center' });
                    el.classList.add('flash-ann');
                    setTimeout(() => el.classList.remove('flash-ann'), 1200);
                  } catch (e) {
                    toast.err(toBackendError(e).message);
                  }
                })();
              }}
            />
          )}
          {rightPanel === 'history' && doc && (
            <Suspense fallback={<aside className="panel-loading" aria-label="正在加载历史版本" />}>
              <HistoryPanel
                path={doc.path}
                onLoad={(content) => {
                  if (!unlocked) setUnlocked(true);
                  if (!editMode) setEditMode(true);
                  // P1-5：必须走 `replaceContent` —— 它会递增 contentToken，
                  // 编辑器的换文件 effect 才认得出「同一个路径但内容换了」。
                  // 以前这里是直接 setState 改 doc.content，路径没变、effect 不触发，
                  // 于是编辑器里还是旧文本，用户以为载入失败（审计 P1-5 第 3 项）。
                  useDocStore.getState().replaceContent(content);
                  setRightPanel(null);
                  toast.info('已载入历史版本，记得保存');
                }}
                onClose={() => setRightPanel(null)}
              />
            </Suspense>
          )}
          {rightPanel === 'annotations' && (
            <AnnPanel
              list={annList}
              orphanIds={orphanIds}
              onClose={() => setRightPanel(null)}
              onJump={(a) => {
                const mk = document.querySelector<HTMLElement>(`mark.ann[data-ann-id="${a.id}"]`);
                if (!mk) {
                  toast.warn('这条批注暂时定位不到（原文可能被改过）');
                  return;
                }
                // R16-1：折叠章节里的高亮尺寸是 0，滚过去等于没动 —— 先展开再滚
                // （与大纲跳转、反链跳转、全库批注跳转同一个函数）。
                revealSectionFor(mk);
                mk.scrollIntoView({ block: 'center' });
                mk.classList.add('flash-ann');
                setTimeout(() => mk.classList.remove('flash-ann'), 1400);
              }}
              onEdit={(a) => {
                annSetEditing(a.id);
                const mk = document.querySelector<HTMLElement>(`mark.ann[data-ann-id="${a.id}"]`);
                const rect = mk?.getBoundingClientRect() ?? null;
                // 复用 Reader 里的编辑框逻辑：派发一个自定义事件让 Reader 打开
                window.dispatchEvent(
                  new CustomEvent('mdreader:open-ann-editor', { detail: { ann: a, rect } }),
                );
              }}
              onDelete={(a) => {
                void useAnnStore
                  .getState()
                  .remove(a.id)
                  .then((ok) => {
                    if (ok) toast.ok('已删除这条批注');
                  });
              }}
              onExport={() => {
                const cur = useDocStore.getState().doc;
                if (!cur) return;
                void useAnnStore
                  .getState()
                  .exportMd(cur.path)
                  .then(async (md) => {
                    if (!md) return;
                    // R6-2 ⑦：批注导出也走原生另存为。旧实现用 `<a download>`，
                    // 在 WebView2 里有没有兑现取决于下载策略；同时文件名用
                    // stripMdExt 统一剥离四种扩展名（旧代码只 replace 了 `.md$`，
                    // `笔记.mdown` 会导出成「笔记.mdown_批注.md」）。
                    const base = stripMdExt(cur.path.split(/[\\/]/).pop() ?? 'doc');
                    try {
                      const res = await backend.exportSaveText({
                        title: '导出批注',
                        defaultName: `${base}_批注.md`,
                        ext: 'md',
                        content: md,
                      });
                      if (res.saved) toast.ok('已导出批注');
                    } catch (e) {
                      toast.err(`导出批注失败：${e instanceof Error ? e.message : String(e)}`);
                    }
                  });
              }}
              onCopy={() => {
                // R11-P10：贴到聊天窗口不需要走「另存为」，直接进剪贴板。
                // 内容与「导出」完全相同（同一条 `annExport`），差别只在去向。
                const cur = useDocStore.getState().doc;
                if (!cur) return;
                void useAnnStore
                  .getState()
                  .exportMd(cur.path)
                  .then((md) => {
                    if (!md) return;
                    void copyToClipboard(md).then((ok) => {
                      if (ok) toast.ok('已复制批注摘要');
                      else toast.err('复制批注失败');
                    });
                  });
              }}
              onClearAll={() => {
                const cur = useDocStore.getState().doc;
                if (!cur) return;
                void useAnnStore
                  .getState()
                  .clear(cur.path)
                  .then((n) => toast.ok(`已清空 ${n} 条批注`));
              }}
              /* R15-F3：跨文档批注聚合。数据来源是后端一次性查询，不走
                 `useAnnStore` —— 那是「当前这篇」的单例列表。
                 第八轮 P1：每次切到全库都会重新拉（面板内部按 scope +
                 本文 id 指纹触发），不再用一次性的陈旧缓存。 */
              onLoadAll={loadAllAnns}
              onJumpGlobal={(a) => {
                /*
                 * R15-F3：在全库批注里点一条。
                 *
                 * 同文档直接闪一下就行；跨文档要先切文档再定位 —— 而切文档
                 * 是个异步渲染过程（Markdown 解析 + 增强器 + 批注重新 paint），
                 * 立刻找 `mark.ann` 一定找不到。所以用「轮询 + 超时兜底」：
                 * 每 50ms 找一次，最多 20 次（1s），找到就闪；超时报「可能已失效」。
                 *
                 * 不用 `MutationObserver`：需求只是「最多等 1 秒」，轮询 20 次
                 * 的代码量与心智负担都更低，而且不会漏掉「DOM 没变但 mark 被
                 * 重绘替换」这种情况。
                 *
                 * 第八轮 P1 补两处必失败的场景：
                 *   1. **跨根/单文件**：全库列表里的批注可能属于一个不在任何
                 *      根下的文件（以前拖进来标过、或者根被移除了）。直接
                 *      `open(a.path)` 会被 `path_guard` 判成越权，用户点了
                 *      没反应也不知道为什么。所以先看归属，根外先申请独立授权。
                 *   2. **折叠章节**：`mark.ann` 落在被折叠的章节里时，节点
                 *      存在但 `getBoundingClientRect()` 全是 0，
                 *      `scrollIntoView` 什么也不会发生 —— 看起来就是「点了没跳」。
                 *      滚动前先 `revealSectionFor` 把祖先章节都展开（与大纲、
                 *      FindBar 用的是同一个函数）。
                 */
                const flash = (mk: HTMLElement): void => {
                  // 展开折叠祖先必须**在** scrollIntoView 之前：折叠状态下的
                  // 尺寸是 0，先滚等于滚到 0 位置。
                  revealSectionFor(mk);
                  mk.scrollIntoView({ block: 'center' });
                  mk.classList.add('flash-ann');
                  setTimeout(() => mk.classList.remove('flash-ann'), 1400);
                };
                const cur = useDocStore.getState().doc;
                if (cur && cur.path === a.path) {
                  const mk = document.querySelector<HTMLElement>(`mark.ann[data-ann-id="${a.id}"]`);
                  if (mk) flash(mk);
                  else toast.warn('原文已改动，该批注可能已失效');
                  return;
                }
                void (async () => {
                  // 根外文件要先单独授权，否则 `doc_read` 抛 OutsideWorkspace。
                  // `resolveOwnerRoot` 用路径归一化判归属，不会把
                  // `D:\notes-extra` 误判成在 `D:\notes` 里。
                  if (resolveOwnerRoot(a.path) === null) {
                    try {
                      await backend.fileAllowStandalone(a.path);
                    } catch (e) {
                      toast.err(toBackendError(e).message);
                      return;
                    }
                  }
                  const res = await useDocStore.getState().open(a.path);
                  if (res.status !== 'opened') return;
                  let tries = 0;
                  const tick = (): void => {
                    const mk = document.querySelector<HTMLElement>(
                      `mark.ann[data-ann-id="${a.id}"]`,
                    );
                    if (mk) {
                      flash(mk);
                      return;
                    }
                    tries += 1;
                    if (tries >= 20) {
                      toast.warn('原文已改动，该批注可能已失效');
                      return;
                    }
                    window.setTimeout(tick, 50);
                  };
                  window.setTimeout(tick, 50);
                })().catch((e) => toast.err(toBackendError(e).message));
              }}
              /* R16-1：全库模式的「复制 / 导出」。
                 面板已经把 `groups` 按颜色 + 关键词筛好了，这里只负责
                 「把这段文本放到该去的地方」—— 复制进剪贴板 / 走原生另存为。
                 两处渲染同一份 `formatGlobalAnnotationsMd` 的结果，所以用户
                 复制到的和导出到的逐字节一致。 */
              onCopyGlobal={(groups, meta) => {
                const md = formatGlobalAnnotationsMd(groups, meta);
                if (!md) {
                  toast.warn('没有可复制的批注');
                  return;
                }
                void copyToClipboard(md).then((ok) => {
                  if (ok) toast.ok('已复制全库批注摘要');
                  else toast.err('复制失败');
                });
              }}
              onExportGlobal={(groups, meta) => {
                const md = formatGlobalAnnotationsMd(groups, meta);
                if (!md) {
                  toast.warn('没有可导出的批注');
                  return;
                }
                void (async () => {
                  try {
                    const res = await backend.exportSaveText({
                      title: '导出全库批注',
                      defaultName: '全库批注汇总.md',
                      ext: 'md',
                      content: md,
                    });
                    if (res.saved) toast.ok('已导出全库批注');
                  } catch (e) {
                    toast.err(
                      `导出全库批注失败：${e instanceof Error ? e.message : String(e)}`,
                    );
                  }
                })();
              }}
            />
          )}
        </aside>
      </div>
      <Toasts />
      {quickOpen && (
        <QuickOpenDialog
          files={allFiles ?? files}
          roots={roots}
          searchFullText={
            quickFullText
              ? async (q) => {
                  // F17 第二段：搜整个工作区（不是只搜当前根——用户按 Ctrl+K
                  // 就是想找「哪篇笔记里提过这个词」，限在当前根等于白找）。
                  const r = await backend.searchQuery({
                    rootId: activeRootId ?? '',
                    q,
                    scope: 'workspace',
                  });
                  return r.files;
                }
              : undefined
          }
          onPickHit={(path, line) => {
            setQuickOpen(false);
            handleJumpToHit(path, '', line, []);
          }}
          onPick={(f) => {
            setQuickOpen(false);
            handleOpenFile(f);
          }}
          onClose={() => setQuickOpen(false)}
          outline={doc ? outline : undefined}
          onPickHeading={(id) => {
            /*
             * R16-4：`Ctrl+P` 输入 `@` 跳到当前文档的某个标题。
             *
             * 与大纲面板的 `onJump` 走同一条路（展开折叠 → 滚过去），但
             * 不能直接复用那个内联函数 —— 它绑在 `OutlinePanel` 的 props 里。
             * 这里照抄必要的那两行（`getActiveContent` 快进分块 + `revealSectionFor`），
             * 少一样就会出现「跳过去是一片空白」（折叠章节）或「点了没反应」
             * （>300KB 文档里靠后的标题还没插进 DOM）。
             */
            setQuickOpen(false);
            const snap = getActiveContent();
            if (snap && !snap.complete) snap.rendered.finishNow();
            revealSectionFor(document.getElementById(id));
            const el = document.getElementById(id);
            if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
          }}
        />
      )}

      {/* N03 命令面板 */}
      {cmdOpen && <CommandPalette commands={commands} onClose={() => setCmdOpen(false)} />}

      {/* F30 导出（P2-5：带上图片内嵌开关的选项） */}
      {exportOpen && (
        <ExportDialog
          onPick={(k, opts) => void doExport(k, opts)}
          onClose={() => setExportOpen(false)}
        />
      )}

      {/* N06 设置 */}
      {settingsOpen && <SettingsPanel onClose={() => setSettingsOpen(false)} />}

      {/* F31 快捷键帮助 */}
      {helpOpen && <ShortcutsHelp onClose={() => setHelpOpen(false)} />}

      {/* F05 图片灯箱 */}
      {lightbox.state && (
        <Lightbox
          images={lightbox.state.images}
          index={lightbox.state.index}
          onClose={lightbox.close}
        />
      )}

      {/* P0-1 应用内确认框（危险文件 / 后续冲突处理共用） */}
      <ConfirmHost />
      <PromptHost />

      {/* R11-S6-FE：全站右键菜单的唯一宿主（正文/文件树/本机/最近/标签共用） */}
      <ContextMenuHost />

      {/* F32 拖放提示 */}
      {dragging && (
        <div className="drop-hint">
          <div className="drop-hint__box">
            松开即可打开
            <small>Markdown 文件会直接打开 · 文件夹会加入工作区</small>
          </div>
        </div>
      )}
    </>
  );
}

/**
 * R15-U4：清掉正文里的 `<mark class="hit">` 黄色高亮，返回还原了几处。
 *
 * 抽成独立函数是为了让两条路径共用同一份实现：
 *
 *  * `highlightTerms` 每次刷高亮前先清旧的一批（原来这段逻辑就写死在它里面）；
 *  * `Esc` 处理链要能在「不重新搜索」的前提下把高亮洗掉 —— 用户搜完跳进
 *    正文、满屏黄底，按一下 `Esc` 应当只洗黄底，不该顺带退出专注模式。
 *
 * 数出来多少处是给 `Esc` 用的判据：返回 0 说明这篇根本没有搜索高亮，
 * 那就把 `Esc` 让给下游（退出专注 / 退出编辑）。
 */
function clearHitHighlights(root: HTMLElement): number {
  let n = 0;
  root.querySelectorAll('mark.hit').forEach((m) => {
    if (!m.parentNode) return;
    const t = document.createTextNode(m.textContent ?? '');
    m.parentNode.replaceChild(t, m);
    t.parentNode?.normalize();
    n += 1;
  });
  return n;
}

/** 在正文里高亮关键词（搜索跳转后） */
function highlightTerms(root: HTMLElement, terms: string[]): void {
  // 先清掉旧高亮（R15-U4：这段挪进 `clearHitHighlights` 与 Esc 共用）
  clearHitHighlights(root);
  if (!terms.length) return;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const v = node.nodeValue;
      if (!v || !v.trim()) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.closest('svg,.cb-head,.gut,script,style,mark')) return NodeFilter.FILTER_REJECT;
      re.lastIndex = 0;
      return re.test(v) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const targets: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) targets.push(n as Text);
  for (const node of targets) {
    const frag = document.createDocumentFragment();
    const txt = node.nodeValue ?? '';
    const rx = new RegExp(re.source, 'gi');
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(txt))) {
      if (!m[0].length) {
        rx.lastIndex++;
        continue;
      }
      if (m.index > last) frag.appendChild(document.createTextNode(txt.slice(last, m.index)));
      const mk = document.createElement('mark');
      mk.className = 'hit';
      mk.textContent = m[0];
      frag.appendChild(mk);
      last = m.index + m[0].length;
    }
    if (last < txt.length) frag.appendChild(document.createTextNode(txt.slice(last)));
    node.parentNode?.replaceChild(frag, node);
  }
}

export default App;

/** 把当前文件与锚点同步到 URL hash（F15 深链接） */
function syncUrl(file: string, anchor: string): void {
  try {
    const h = encodeDeepLink({ file, anchor });
    if (h) {
      history.replaceState(null, '', h);
    }
  } catch {
    /* 忽略 */
  }
}

/** 从 URL hash 读回深链接（启动时恢复） */
function readDeepLink(): { file: string; anchor: string } | null {
  try {
    return decodeDeepLink(location.hash);
  } catch {
    return null;
  }
}