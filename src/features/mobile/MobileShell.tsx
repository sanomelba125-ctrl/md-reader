/**
 * 移动端阅读壳（v3.2 Android，规格书 §4.2）。
 *
 * 这是整个移动端唯一的容器组件：`App` 在检测到平台是 Android 时整棵替换
 * 成它，桌面那套 `.shell`（侧栏 / 标签栏 / 顶栏 / 状态栏 / 双栏 / 编辑器）
 * 一个都不挂载。
 *
 * ## 四态状态机
 *
 * ```
 * 没有「所有文件访问权限」  → MobileStorageGate
 * 有权限但还没有笔记库      → MobileFolderPicker
 * 有笔记库但没打开文档      → 空态（引导打开目录）+ 抽屉
 * 正在阅读                  → MobileTopBar + Reader + MobileBottomBar
 * ```
 *
 * 为什么不复用桌面的「欢迎页」：桌面 welcome 里那一堆按钮（新建笔记 / 最近
 * 打开 / 拖入文件 / Ctrl+O）在手机上大半没有入口，留着只会让人以为坏了。
 *
 * ## 三条结构性铁律
 *
 *  1. **不渲染任何桌面容器**：不挂 `Sidebar` / `TabBar` / `.topbar` /
 *     `.statusbar` / `EditPane`。规格书 §4.4 的断言正是「页面上不存在
 *     `.edit-btn` / `.split-btn` / `.tab-bar` / `.cm-editor`」。
 *  2. **主栏必须保留 `#doc-scroll` 这个 id**：`Reader` 在 `isSecondary` 时
 *     才去掉它，主栏永远有 —— 查找条（`useFindSession`）和批注定位都按这个
 *     id 找滚动容器。手机不分栏，所以永远走主栏那条分支。
 *  3. **沉浸模式的隐显只改类名**：顶栏/底栏的 DOM 一直在，靠 `.is-hidden`
 *     平移出去。进度发丝线是顶栏的绝对定位子元素，顶栏藏起来时它必须还在
 *     屏幕上 —— 所以它不能是「底栏的一部分」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { backend } from '@/backend';
import { hasAllFilesAccess, setSystemBarStyle } from '@/app/androidBridge';
import { useAssetUrl } from '@/app/assetUrl';
import { NavHistory } from '@/app/deeplink';
import { baseName } from '@/app/paths';
import { Icon } from '@/components/Icon';
import { ConfirmHost } from '@/components/ConfirmHost';
import { PromptHost } from '@/components/PromptHost';
import { popTopOverlay } from '@/components/overlayStack';
import { Toasts } from '@/components/Toasts';
import { Lightbox } from '@/features/lightbox/Lightbox';
import { useLightbox } from '@/features/lightbox/useLightbox';
import { MobileAppearanceSheet } from '@/features/mobile/MobileAppearanceSheet';
import { MobileBottomBar, type MobileTab } from '@/features/mobile/MobileBottomBar';
import { MobileFindBar } from '@/features/mobile/MobileFindBar';
import { MobileFolderPicker } from '@/features/mobile/MobileFolderPicker';
import { MobileHistorySheet } from '@/features/mobile/MobileHistorySheet';
import { MobileOutlineSheet } from '@/features/mobile/MobileOutlineSheet';
import { MobileSearchSheet } from '@/features/mobile/MobileSearchSheet';
import { MobileSheet } from '@/features/mobile/MobileSheet';
import { MobileStorageGate } from '@/features/mobile/MobileStorageGate';
import { MobileTopBar } from '@/features/mobile/MobileTopBar';
import { docInfoRows } from '@/features/mobile/docInfo';
import { systemBarIsLightContent } from '@/features/mobile/systemBar';
import { MobileTreeDrawer } from '@/features/mobile/MobileTreeDrawer';
import { Reader } from '@/features/reader/Reader';
import { openExternalUrl } from '@/features/links/openLink';
import { getActiveContent } from '@/render/contentBus';
import {
  foldAllSections,
  getFoldedHeadingIds,
  revealSectionFor,
} from '@/render/pipeline';
import { resolveRelPathOf, useDocStore } from '@/stores/doc';
import { useFindStore } from '@/stores/find';
import { useProgressStore } from '@/stores/progress';
import { useUiStore } from '@/stores/ui';
import { useWorkspaceStore } from '@/stores/workspace';
import type { OutlineItem } from '@/render';

/** 下滑超过这个距离就进入沉浸模式（规格书 §4.2：>48px） */
const IMMERSE_DELTA = 48;
/** 回滚超过这个距离就退出沉浸模式（比进入阈值小，避免来回抖） */
const RESTORE_DELTA = 16;
/** 滚到离顶部这么近时无条件显示顶底栏 */
const TOP_NEAR = 24;

/** 点击正文空白处呼出顶底栏时要排除的可交互元素 */
const INTERACTIVE_SEL = [
  'a',
  'button',
  'pre',
  'code',
  'img',
  'input',
  'summary',
  '.h-fold-btn',
  '.anchor-btn',
  '.mermaid-host',
  '.task-item',
  'mark.ann',
].join(', ');

export function MobileShell(): React.JSX.Element {
  const doc = useDocStore((s) => s.doc);
  const docPath = doc?.path ?? null;
  const docRelPath = useDocStore((s) => s.relPath);
  const renderToken = useDocStore((s) => s.renderToken);
  const open = useDocStore((s) => s.open);

  const roots = useWorkspaceStore((s) => s.roots);
  const activeRootId = useWorkspaceStore((s) => s.activeRootId);
  const files = useWorkspaceStore((s) => s.files);
  const addRootByPath = useWorkspaceStore((s) => s.addRootByPath);
  const initWorkspace = useWorkspaceStore((s) => s.init);

  const theme = useUiStore((s) => s.theme);
  const markVisited = useProgressStore((s) => s.markVisited);
  const pushRecent = useProgressStore((s) => s.pushRecent);
  const progressMap = useProgressStore((s) => s.map);
  const toggleStarred = useProgressStore((s) => s.toggleStarred);

  const findOpen = useFindStore((s) => s.open);
  const openFind = useFindStore((s) => s.openFind);

  /** 权限：初值直接读桥，避免闪一下引导页再跳走 */
  const [granted, setGranted] = useState<boolean>(() => hasAllFilesAccess());
  const grantedRef = useRef(granted);
  grantedRef.current = granted;

  const [sheet, setSheet] = useState<MobileTab | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  /** 换 / 加笔记库：应用内目录选择器（覆盖在日常阅读之上，不是一个 tab） */
  const [pickerOpen, setPickerOpen] = useState(false);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [immersed, setImmersed] = useState(false);
  const [pct, setPct] = useState(0);
  const [pad, setPad] = useState(18);

  /** 每篇文档各自的折叠记忆（纯会话内存，与桌面 `App.tsx` 同一套思路） */
  const foldedByPathRef = useRef<Map<string, string[]>>(new Map());
  /*
   * 文档内导航历史（与桌面同一个 `NavHistory`）。
   *
   * 手机上没有 `Alt+←`，正文里点一条内部链接就换了文档 —— 返回键若只会
   * 「关浮层 / 退出」，用户点进第二条链接之后就再也回不到第一篇。
   * `push` 在 `gotoPath` 里，`back` 在返回键里。
   */
  const navRef = useRef<NavHistory>(new NavHistory());
  /**
   * `gotoPath` 的 ref 镜像。
   *
   * 「回到前台重读」那个 effect 必须挂在最前面（它和权限复检同一个事件），
   * 而 `gotoPath` 定义在下面 —— 用 ref 转发才能既保持挂载顺序、又不在
   * 依赖数组里放一个每次渲染都换的新函数。effect 里只会在事件触发时读它，
   * 那时 ref 早已赋值。
   */
  const gotoPathRef = useRef<(path: string, anchor?: string, pushHistory?: boolean) => void>(
    () => undefined,
  );
  const foldedKey = (p: string | undefined | null): string => (p ?? '').replace(/\\/g, '/').toLowerCase();
  const initialFoldedIds = doc ? foldedByPathRef.current.get(foldedKey(doc.path)) : undefined;

  const lightbox = useLightbox(!!doc, renderToken);
  /*
   * 图片地址必须走 `asset:` 协议。
   *
   * 一开始这里图省事写成了 `(rel) => rel`（直接拿相对路径当 `src`），桌面
   * mock 里看着像能跑，真机上 `<img src="图.png">` 会解析成 WebView 的
   * `http://tauri.localhost/图.png` —— 那里没有这个文件，**所有本地图片都
   * 是碎图标**。`useAssetUrl()` 内部就是「根目录 + 相对路径 → `assetUrl`」，
   * 和阅读区桌面版用的是同一条链路，没有理由另写一份。
   */
  const toAssetUrl = useAssetUrl();

  // 权限是「离开应用去设置页开、回来才生效」的，所以要监听回到前台
  useEffect(() => {
    const onResume = (): void => {
      if (!grantedRef.current && hasAllFilesAccess()) setGranted(true);
    };
    window.addEventListener('md-android-resume', onResume);
    return () => window.removeEventListener('md-android-resume', onResume);
  }, []);

  /**
   * 回到前台时，若磁盘上这篇被别的程序改过，就静默重读。
   *
   * 手机上没有 `useLiveSync`（桌面那条 watcher 推送链路依赖
   * `@tauri-apps/plugin-fs` 的 watch，移动壳子没接），所以「切出去用别的
   * 编辑器改一下再切回来」看到的永远是旧内容 —— 而 Android 上这恰恰是
   * **最常见的编辑路径**（Syncthing 同步、别的阅读器写批注、系统分享等）。
   *
   * 判据用 `mtime`：`DocRead.mtime` 是秒级整数（与后端 `ProgressRecord`
   * 同单位），比字符串比 hash 便宜得多；真改了再 `open()` 一次让渲染管线
   * 整条重跑（含批注重定位）。
   *
   * 只在**阅读态**做：编辑模式下重读会顶掉用户正在敲的内容，那是另一条
   * 冲突路径（`doc_save` 的 `Conflict` 已经覆盖）。
   */
  useEffect(() => {
    const onResume = (): void => {
      const cur = useDocStore.getState().doc;
      if (!cur) return;
      if (useDocStore.getState().editMode) return;
      void backend
        .docRead(cur.path)
        .then((fresh) => {
          // 读的过程中用户可能已经切走 / 进了编辑模式，两种情况都放弃
          const now = useDocStore.getState().doc;
          if (!now || now.path !== cur.path) return;
          if (useDocStore.getState().editMode) return;
          if (fresh.mtime <= now.mtime) return;
          gotoPathRef.current(cur.path);
        })
        .catch(() => undefined);
    };
    window.addEventListener('md-android-resume', onResume);
    return () => window.removeEventListener('md-android-resume', onResume);
  }, []);

  // 有权限之后立刻把工作区拉起来（`App` 的启动流程可能早于授权完成）
  useEffect(() => {
    if (!granted) return;
    if (roots.length > 0) return;
    void initWorkspace();
  }, [granted, initWorkspace, roots.length]);

  // 状态栏图标颜色跟随主题。
  //
  // NO-GO 复核抓到的反转：原来写的是
  // `setSystemBarStyle(resolved !== 'light' && resolved !== 'sepia')`，
  // 也就是亮色主题传 `false`。而 `MainActivity.setSystemBarStyle(isLightContent)`
  // 的语义是「背景是浅色 → 图标要变黑」（`isAppearanceLight*Bars = isLightContent`）。
  // 两端一接起来就反了：暗夜 OLED 上是黑底黑字（时间和电量看不见），
  // 暖白纸张上是白底白字。判断本身抽到 `systemBar.ts` 里，有单测钉三套主题。
  useEffect(() => {
    const resolved = theme === 'system' ? 'dark' : theme;
    setSystemBarStyle(systemBarIsLightContent(resolved));
  }, [theme]);

  /**
   * 站内打开：读盘 + 记进度 + 记最近，全部走 store 的唯一入口。
   *
   * `pushHistory` 为 `false` 时只换文档、不压栈 —— 返回键回放历史那一步
   * 必须用它，否则 `back()` 之后又被 `push` 回去，后退键原地打转。
   */
  const gotoPath = useCallback(
    (path: string, anchor?: string, pushHistory = true) => {
      void (async () => {
        const r = await open(path);
        if (r.status !== 'opened' || !r.doc) {
          if (r.status === 'failed') setGranted(grantedRef.current);
          return;
        }
        if (pushHistory) {
          // `NavHistory` 的去重判据是 `absPath + anchor`，所以这里两样都给，
          // 同一个文件的不同锚点算两格历史（和桌面一致）。
          navRef.current.push({
            file: resolveRelPathOf(r.doc.path) ?? baseName(r.doc.path),
            anchor: anchor ?? '',
            absPath: r.doc.path,
          });
        }
        void markVisited(r.doc.path);
        void pushRecent('file', r.doc.path);
        if (anchor) {
          setTimeout(() => {
            revealSectionFor(document.getElementById(anchor));
            document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
          }, 260);
        }
      })();
    },
    [markVisited, open, pushRecent],
  );

  // 让上面那个「回到前台重读」的 effect 能调到它（见 `gotoPathRef` 的注释）
  gotoPathRef.current = gotoPath;

  /**
   * 滚动驱动沉浸模式。
   *
   * 只在**手指真的在滚正文**时生效：`scroll` 事件也会因为恢复阅读位置、
   * 展开折叠章节、异步渲染补插内容而触发，那些情况下藏掉顶底栏是噪音。
   * 判据是「累积位移」而不是「绝对位置」—— 用户慢慢往下滑 200px 应该藏，
   * 但如果每次都只滑 40px，逐帧比较永远攒不到 48px，所以用累加。
   */
  useEffect(() => {
    const scroller = document.getElementById('doc-scroll');
    if (!scroller) return;
    let lastTop = scroller.scrollTop;
    let acc = 0;
    const onScroll = (): void => {
      const top = scroller.scrollTop;
      const max = scroller.scrollHeight - scroller.clientHeight;
      const next = max > 0 ? Math.min(1, Math.max(0, top / max)) : 0;
      setPct(next);

      const d = top - lastTop;
      lastTop = top;
      if (top <= TOP_NEAR) {
        acc = 0;
        setImmersed(false);
        return;
      }
      // 方向变了就把累积清零，避免「下滑 30 + 上滑 30」被算成 0
      if ((acc > 0 && d < 0) || (acc < 0 && d > 0)) acc = 0;
      acc += d;
      if (acc >= IMMERSE_DELTA) {
        acc = 0;
        setImmersed(true);
      } else if (acc <= -RESTORE_DELTA) {
        acc = 0;
        setImmersed(false);
      }
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [doc?.path, renderToken]);

  /**
   * 轻点正文空白处呼出顶底栏。
   *
   * 用 `click` 而不是 `touchstart`：`click` 已经过滤掉了「滚动结束那一下」，
   * 用 `touchstart` 会在每次拖动结束时误触发。
   * 排除可交互元素 —— 点链接要能跳、点图片要能放大、点待办要能勾。
   */
  useEffect(() => {
    // 依赖 `docPath` + `renderToken` 而不是整个 `doc` 对象：`doc` 每次保存都会
    // 换引用（`patchContent` 造新对象），但正文 DOM 只在重渲染时重建 ——
    // 绑定的时机只跟「哪一篇」和「第几次渲染」有关。
    if (!docPath) return;
    const host = document.querySelector<HTMLElement>('#doc-scroll .doc');
    if (!host) return;
    const onClick = (e: MouseEvent): void => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      if (t.closest(INTERACTIVE_SEL)) return;
      setImmersed(false);
    };
    host.addEventListener('click', onClick);
    return () => host.removeEventListener('click', onClick);
  }, [docPath, renderToken]);

  /**
   * 安卓返回键（规格书 §4.2）。
   *
   * 优先级：查找条 → 文档信息 → 本组件开的 Sheet → 覆盖层栈 → 文档内历史
   * → 让原生处理（双击退出）。返回 `true` 表示「这个键我消费了」，原生那边
   * 就不再走 `confirmExit()`。
   *
   * 两处是 NO-GO 复核抓出来重写的：
   *
   *  1. **覆盖层那一层必须真的关掉**。原来写的是
   *     `if (overlayDepth() > 0) return true;` —— 只报告「栈不空」，一个
   *     浮层也不关。用户在确认框 / 图片查看 / 提示框上按返回键，界面纹丝
   *     不动，观感就是「返回键失灵」。改成 `popTopOverlay()`：它出栈并调
   *     栈顶的 `onEscape`，与键盘 `Esc` 完全同一条路径。
   *
   *  2. **站内跳转要能退回去**。手机上没有 `Alt+←`，正文里的内部链接一点就
   *     换文档，按返回键理应回到上一篇 —— 否则「点进链接 = 走丢」。
   *     这里接入与桌面同一套 `NavHistory`（`src/app/deeplink.ts`），
   *     `openPath` 里 `push`、这里 `back`。
   */
  useEffect(() => {
    const handler = (): boolean => {
      if (useFindStore.getState().open) {
        useFindStore.getState().closeFind();
        return true;
      }
      if (infoOpen) {
        setInfoOpen(false);
        return true;
      }
      if (pickerOpen) {
        setPickerOpen(false);
        return true;
      }
      if (sheet !== null) {
        setSheet(null);
        return true;
      }
      if (popTopOverlay()) return true;
      const prev = navRef.current.back();
      if (prev?.absPath) {
        // 回放历史时**不再 push**（否则后退会变成原地打转）
        gotoPath(prev.absPath, prev.anchor || undefined, false);
        return true;
      }
      return false;
    };
    (window as unknown as { __mdHandleBack?: () => boolean }).__mdHandleBack = handler;
    return () => {
      const w = window as unknown as { __mdHandleBack?: () => boolean };
      if (w.__mdHandleBack === handler) delete w.__mdHandleBack;
    };
  }, [gotoPath, infoOpen, pickerOpen, sheet]);

  // 换文档时重置沉浸态与滚动百分比（否则新文档一进来顶栏是藏着的）
  useEffect(() => {
    setImmersed(false);
    setPct(0);
  }, [doc?.path]);

  const root = useMemo(() => roots.find((r) => r.id === activeRootId), [activeRootId, roots]);
  const starred = doc ? progressMap[doc.path]?.starred === true : false;

  const handleFoldChange = useCallback((path: string, ids: string[]) => {
    const key = foldedKey(path);
    if (ids.length === 0) foldedByPathRef.current.delete(key);
    else foldedByPathRef.current.set(key, ids);
  }, []);

  const foldAll = useCallback(
    (folded: boolean) => {
      /*
       * 先把分块渲染排空，再数标题。
       *
       * 大文档（>300KB）是分块插进 DOM 的，此刻靠后的标题还没挂上 ——
       * 直接 `foldAllSections` 只会折到已插入的那几节，用户看到的是
       * 「一键折起只折了一半」。`finishNow()` 是分块调度器提供的同步快进。
       */
      const snap = getActiveContent();
      if (snap && !snap.complete) snap.rendered.finishNow();
      const host = document.querySelector<HTMLElement>('#doc-scroll .doc');
      if (!host) return;
      foldAllSections(host, folded);
      if (doc) handleFoldChange(doc.path, getFoldedHeadingIds(host));
    },
    [doc, handleFoldChange],
  );

  const jumpToHeading = useCallback((id: string) => {
    setSheet(null);
    revealSectionFor(document.getElementById(id));
    document.getElementById(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, []);

  // ---- 四态分流 ----

  if (!granted) {
    return <MobileStorageGate onGranted={() => setGranted(true)} />;
  }

  if (roots.length === 0) {
    return (
      <MobileFolderPicker
        onPick={(path) => {
          void addRootByPath(path);
        }}
      />
    );
  }

  const body = !doc ? (
    <div className="m-welcome">
      <div className="m-welcome-card">
        <span className="m-welcome-ico" aria-hidden="true">
          <Icon name="bookOpen" size={30} />
        </span>
        <h1 className="m-welcome-title">开始阅读</h1>
        <p className="m-welcome-body">
          {root ? `笔记库：${root.name}` : '已选好笔记库'}
          {files.length > 0 ? ` · ${files.length} 篇笔记` : ''}
        </p>
        <button type="button" className="m-btn-primary" onClick={() => setSheet('tree')}>
          打开目录
        </button>
      </div>
    </div>
  ) : (
    <>
      <MobileTopBar
        doc={doc}
        relPath={docRelPath}
        root={root}
        progress={pct}
        hidden={immersed}
        starred={starred}
        onOpenDrawer={() => setSheet('tree')}
        onOpenFind={() => openFind()}
        onToggleStar={() => void toggleStarred(doc.path)}
        onShowInfo={() => setInfoOpen(true)}
      />
      {findOpen && <MobileFindBar />}
      <Reader
        doc={doc}
        docRelPath={docRelPath ?? baseName(doc.path)}
        knownMd={undefined}
        toAssetUrl={toAssetUrl}
        onOpenDoc={(p, anchor) => gotoPath(p, anchor)}
        onHeadingAnchor={jumpToHeading}
        onAnchor={(id) => {
          revealSectionFor(document.getElementById(id));
        }}
        onOpenDir={() => undefined}
        onOpenHtml={() => undefined}
        onExternal={(href) => {
          // 手机上「打开外链」只有系统浏览器一条路，`shellOpen` 已经把
          // http/https 白名单做在 Rust 侧；路径类链接不该在移动端出现。
          void openExternalUrl(href);
        }}
        onOpenFile={() => undefined}
        onImage={() => undefined}
        onOutline={setOutline}
        onFoldChange={handleFoldChange}
        initialFoldedIds={initialFoldedIds}
      />
      <MobileBottomBar
        active={sheet}
        hidden={immersed}
        onToggle={(id) => setSheet((cur) => (cur === id ? null : id))}
      />
    </>
  );

  return (
    <div
      className={`m-shell${immersed ? ' is-immersed' : ''}`}
      style={{ '--m-pad-x': `${pad}px` } as React.CSSProperties}
    >
      <div className="m-main">{body}</div>

      {sheet === 'tree' && (
        <MobileTreeDrawer
          activePath={doc?.path ?? null}
          activeRootName={root?.name ?? '笔记库'}
          onPickFile={(f) => {
            setSheet(null);
            gotoPath(f.path);
          }}
          onClose={() => setSheet(null)}
          onManageRoots={() => {
            /*
             * 切换 / 管理笔记库：打开**应用内**的目录选择器，不再调
             * `backend.dialogOpenFolder()`。
             *
             * 那个方法在 Android 上走 `tauri-plugin-dialog` 的 SAF，返回
             * `content://` URI —— 而后端（ScopeGuard / std::fs / watcher /
             * SQLite）全都按真实路径工作，拿到的路径既不是真路径也授权不了。
             * 桌面能用的这条路在手机上是死路，点下去只会静默失败或抛一个
             * 用户看不懂的错误。
             *
             * 移动端的唯一入路就是 `MobileFolderPicker`（`fs_browse_*` 逐级
             * 浏览真实路径），这里把它当成一个全屏 Sheet 打开。
             */
            setSheet(null);
            setPickerOpen(true);
          }}
        />
      )}

      {sheet === 'outline' && (
        <MobileOutlineSheet
          outline={outline}
          activeId={activeId}
          onJump={jumpToHeading}
          onClose={() => setSheet(null)}
          onFoldAll={() => foldAll(true)}
          onUnfoldAll={() => foldAll(false)}
        />
      )}

      {sheet === 'search' && (
        <MobileSearchSheet
          rootId={activeRootId}
          onJump={(path, _rel, line, _terms) => {
            setSheet(null);
            gotoPath(path);
            // 行号定位要等正文渲染完；`Reader` 的 `nearestBlockAtLine` 需要 DOM
            setTimeout(() => {
              const host = document.querySelector<HTMLElement>('#doc-scroll .doc');
              const el = host?.querySelector<HTMLElement>(`[data-line-start]`);
              if (!el) return;
              const blocks = host!.querySelectorAll<HTMLElement>('[data-line-start]');
              let best: HTMLElement | null = null;
              for (const b of blocks) {
                const n = Number(b.dataset.lineStart);
                if (!Number.isFinite(n)) continue;
                if (n <= line) best = b;
                else break;
              }
              // P1-8 ③：命中点可能落在折叠章节里。桌面的 FindBar 与批注跳转
              // 都先 `revealSectionFor` 把外层章节展开再滚 —— 少了这一步，
              // `scrollIntoView` 滚过去是一片折起来的空壳，用户以为跳错了。
              revealSectionFor(best);
              best?.scrollIntoView({ block: 'start' });
            }, 420);
          }}
          onClose={() => setSheet(null)}
        />
      )}

      {sheet === 'history' && (
        <MobileHistorySheet
          doc={doc}
          files={files}
          onOpenFile={(path) => {
            setSheet(null);
            gotoPath(path);
          }}
          onClose={() => setSheet(null)}
        />
      )}

      {sheet === 'appearance' && (
        <MobileAppearanceSheet
          pad={pad}
          onPadChange={setPad}
          onClose={() => setSheet(null)}
        />
      )}

      {infoOpen && doc && (
        <MobileSheet title="文档信息" variant="sheet" onClose={() => setInfoOpen(false)}>
          <dl className="m-info">
            {docInfoRows(doc, docRelPath, root, files).map((row) => (
              <div key={row.key} className="m-info-row">
                <dt className="m-info-k">{row.key}</dt>
                <dd className="m-info-v">{row.value}</dd>
              </div>
            ))}
          </dl>
        </MobileSheet>
      )}

      {/*
       * 切换 / 管理笔记库：走应用内选择器（`fs_browse_*`），不用 SAF。
       *
       * `onCancel` 必须传 —— 那一路是从抽屉里点进来的，用户随时可能改主意；
       * 有了它，`MobileFolderPicker` 顶部的返回键在根目录也会渲染出来
       * （见那边的注释：返回键的判据是「有上一级 或 有取消出口」）。
       */}
      {pickerOpen && (
        <MobileSheet title="选择笔记库" variant="full" onClose={() => setPickerOpen(false)}>
          <MobileFolderPicker
            onPick={(path) => {
              setPickerOpen(false);
              /*
               * `addRootByPath` 内部会 `rootAdd` → `rootList` → `setActiveRoot`，
               * 并把新根的树拉起来。这里**不再**顺手打开某篇文档：新加的库里
               * 有什么、该读哪一篇，用户自己从抽屉里点更符合预期。
               * 失败也不吞死 —— `addRootByPath` 自己会 throw，交给上层 toast。
               */
              void addRootByPath(path).catch(() => undefined);
            }}
            onCancel={() => setPickerOpen(false)}
          />
        </MobileSheet>
      )}

      {lightbox.state && (
        <Lightbox
          images={lightbox.state.images}
          index={lightbox.state.index}
          onClose={lightbox.close}
        />
      )}

      {/* 覆盖层里也要能定位到当前标题：大纲浮层自己算 activeId 太贵，
          让阅读区在滚动时把它顶上来 —— 这里只在有 outline 时才订阅一次。 */}
      <ActiveHeadingProbe outline={outline} onActive={setActiveId} enabled={sheet === 'outline'} />

      {/* 三个全局挂载点。
       *
       * 它们原来是 `App` 末尾渲染的，移动壳子在 `App` 里提前 return 之后就
       * 全丢了 —— 症状是「点了收藏没提示」「切换笔记库失败没反应」「退出
       * 应用前的确认框不出现」，而这些代码本身都跑得好好的，只是没挂出来。
       * 手机上尤其致命：没有 DevTools、没有控制台，用户只能看到「点了没反应」。
       *
       * 顺序沿用桌面：Toasts 在最上（`z-index: 500`），确认框与输入框盖在
       * 它们上面（各自 `useOverlay` 进栈，Esc/返回键按栈序消费）。 */}
      <Toasts />
      <ConfirmHost />
      <PromptHost />
    </div>
  );
}

/**
 * 滚动时算出「当前读到哪个标题」，只在大纲浮层开着时统计。
 *
 * 为什么不做成常驻：`getBoundingClientRect()` 会强制布局，40 个标题每帧算
 * 一遍在低端机上是肉眼可见的掉帧。浮层没开时这个信息没有任何消费者。
 */
function ActiveHeadingProbe({
  outline,
  onActive,
  enabled,
}: {
  outline: OutlineItem[];
  onActive: (id: string | null) => void;
  enabled: boolean;
}): null {
  useEffect(() => {
    if (!enabled || outline.length === 0) return;
    const scroller = document.getElementById('doc-scroll');
    if (!scroller) return;
    let raf = 0;
    const compute = (): void => {
      let best: string | null = null;
      const boxTop = scroller.getBoundingClientRect().top;
      for (const h of outline) {
        const el = document.getElementById(h.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top - boxTop <= 8) best = h.id;
        else break;
      }
      onActive(best ?? (outline[0]?.id ?? null));
    };
    const onScroll = (): void => {
      if (raf !== 0) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        compute();
      });
    };
    compute();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (raf !== 0) window.cancelAnimationFrame(raf);
    };
  }, [enabled, onActive, outline]);
  return null;
}
