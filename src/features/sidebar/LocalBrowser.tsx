/**
 * 本机文件夹浏览器（第七轮 Phase 3 / §4.1）。
 *
 * 补的是审计 §1.1 的第四个结构性缺口：应用原本只能「加入工作区根」，
 * 想看一眼桌面某个目录里有什么必须先把整个目录加成根 —— 污染持久化的根列表，
 * 而且要求用户事先知道路径。
 *
 * 三条纪律：
 *
 *  1. **只读**。这里除了 `fsBrowseDir` / `fsBrowseRoots` 什么都不调。点开
 *     某个 md 时才走 `onOpenMdFile`（调用方内部走既有的 `file_allow_standalone`），
 *     加工作区才走 `onAddAsWorkspace`（走既有的 `root_add`）。浏览本身不产生
 *     任何权限，见 `src-tauri/src/browse.rs` 模块注释。
 *  2. **只列一层**。逐级进入、面包屑返回，不做递归展开。递归浏览整个磁盘
 *     等于把「扫描整盘」藏进一个看起来无害的标签里，卡死也没法取消。
 *  3. **路径记在 `browseDir`**。用户切去别的标签再切回来，应该回到刚才那个
 *     目录，而不是被打回「此电脑」。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { backend, toBackendError, type BrowseDirResult, type BrowseRoot } from '@/backend';
import { formatBytes } from '@/app/format';
import { stripMdExt } from '@/app/paths';
import { Icon } from '@/components/Icon';
import { crumbsOf } from '@/features/sidebar/browseCrumbs';
import { useWorkspaceStore } from '@/stores/workspace';

export interface LocalBrowserProps {
  /** 当前正在读的文档绝对路径（用于高亮那一行） */
  activePath?: string | null;
  /** 点开一个 Markdown 文件（绝对路径） */
  onOpenMdFile: (absPath: string) => void;
  /** 把某个目录加入工作区 */
  onAddAsWorkspace: (absPath: string) => void;
  /**
   * P1-3：右键菜单。
   *
   * 本面板整轮只在 `formatBytes` 上被改过，两个 `.lb-row` 完全没绑
   * `onContextMenu`；而 `App.tsx` 又全局拦掉了 WebView2 的默认菜单 ——
   * 结果是在「本机」页签里右键任何东西都**彻底没反应**，`browseReveal`、
   * 复制路径、用外部程序打开这些能力一个都用不上。
   *
   * 回调只传「绝对路径 + 是不是目录」+ 一个可选的 `onOpen`，菜单项由 App
   * 统一构造：这里的界面与其他三处右键共用同一套动作，不自己拼一遍。
   *
   * 为什么要把 `onOpen` 传上去而不是让 App 自己猜：目录的「打开」就是
   * `go(path)`（本组件内部的跳转），文件的「打开」是调用方给的
   * `onOpenMdFile`，非 md 文件根本没有「打开」这个动作。这三件事只有
   * 本组件知道，App 那边拿到的只是一个字符串。上一版 App 里写成
   * `setTab('browse')`（当前就在「本机」页签，原地空操作），正是因为这个
   * 信息在 App 侧根本不存在。
   */
  onContextEntry?: (
    e: React.MouseEvent,
    absPath: string,
    isDir: boolean,
    onOpen?: () => void,
  ) => void;
}

/** `ui_get`/`ui_set` 里记住上次浏览位置的键 */
const LAST_DIR_KEY = 'browseDir';

/**
 * 人类可读的体积 —— 唯一真源在 `@/app/format`。
 *
 * 这里原本有一份自己的 `sizeText`（只到 MB，且 `<1024` 时不取整），
 * 底栏又有一份只到 KB 的 —— 同一个文件的体积在侧栏和底栏显示得不一样。
 * R11-P8 把两者合并成一个函数，以后改口径只改一处。
 */
const sizeText = formatBytes;

/** 把 Windows 路径归一成可比较的键（斜杠与大小写都不敏感） */
function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function LocalBrowser(props: LocalBrowserProps): React.JSX.Element {
  const { activePath, onOpenMdFile, onAddAsWorkspace, onContextEntry } = props;

  /** 空串表示根视图（常用位置 + 磁盘列表） */
  const [dir, setDir] = useState('');
  const [roots, setRoots] = useState<BrowseRoot[]>([]);
  const [result, setResult] = useState<BrowseDirResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  /** 手动刷新时递增，作为「同一目录再读一次」的触发器 */
  const [reloadTick, setReloadTick] = useState(0);
  /** 「输入路径」模式：显示一个可粘贴路径的 input */
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState('');
  /** 是否已经跑过首次恢复；避免每次切回标签都重读一遍 `browseDir` */
  const restoredRef = useRef(false);
  /**
   * 请求序号：连续快速点目录时，只认最后一次请求的响应。
   *
   * 不用 `alive` 闭包变量是因为它的粒度是「每个 effect 实例」，而用户点
   * A → B → C 时三个 effect 会依次 cleanup，最终只有 C 的 alive 为真 ——
   * 看起来能用，但 A 的请求如果比 C 后返回，`setResult` 仍会被调用一次
   * （cleanup 只挡得住 A 的 effect 体内那一次，挡不住已经在 await 里的续行
   * 在 cleanup 之后才跑到 setState）。序号是唯一能覆盖「响应乱序」的判据。
   */
  const seqRef = useRef(0);
  const crumbsRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  /**
   * 当前目录结果的镜像。
   *
   * Backspace 的 keydown 监听只挂一次（依赖 `[]`），拿不到最新的 `result`；
   * 用 ref 保存父目录，避免为了读一个 `parent` 而重建监听（重建的窗口期里
   * 按下的 Backspace 会丢）。
   */
  const resultRef = useRef<BrowseDirResult | null>(null);
  /**
   * 「这一轮 dir 变化是首次挂载时恢复上次位置」的标记。
   *
   * R8-4：目录不存在时的静默退回「此电脑」只该服务恢复场景 —— 用户上次停的
   * 目录被删了，把他扔回根视图是对的。但用户**手打**一个拼错的路径进来时，
   * 静默回退等于「点了回车，界面闪一下，什么也没说」—— 用户会以为输入没
   * 生效，反复重试。手动输入必须留在报错态。
   */
  const restoreFallbackRef = useRef(false);
  /** 已打开的工作区根（供根视图第三组展示） */
  const wsRoots = useWorkspaceStore((s) => s.roots);

  /* ---------- 首次挂载：恢复上次位置，并加载根列表 ---------- */
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    let alive = true;
    void (async () => {
      const [rs, saved] = await Promise.all([
        backend.fsBrowseRoots().catch(() => [] as BrowseRoot[]),
        backend.uiGet(LAST_DIR_KEY).catch(() => null),
      ]);
      if (!alive) return;
      setRoots(rs);
      if (typeof saved === 'string' && saved.trim()) {
        // 只有这一处设标记：这里是「恢复」，允许静默回退。
        restoreFallbackRef.current = true;
        setDir(saved.trim());
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  /* ---------- 目录变化：列一层 ---------- */
  useEffect(() => {
    if (!dir) {
      setResult(null);
      // R9-2：`resultRef` 是 Backspace 的唯一数据源。留着上一次的 `parent`，
      // 用户从「回此电脑」退回根视图后按一下 Backspace 就会凭空跳回上上个
      // 目录 —— 界面看着像倒退了两步。两处 `setResult(null)` 必须一起清。
      resultRef.current = null;
      setError(null);
      return;
    }
    /*
     * R9-1：这里**一次性消费**「本轮是恢复上次位置」的标记。
     *
     * 旧实现只在 catch 里清 `restoreFallbackRef.current`，成功分支从不清理 ——
     * 于是「重启后恢复到一个有效目录」之后再手打一个拼错的路径，catch 里
     * 看到的还是 true，静默把用户踢回「此电脑」且零提示。而且这个标记会
     * 一直残留到进程结束，之后每一次手输错路径都被静默吞掉。
     *
     * 现在标记的生命周期严格等于「一次 dir 变化」：进这一轮就取走并清零，
     * 后续任何一轮都拿不到它。
     */
    const allowSilentFallback = restoreFallbackRef.current;
    restoreFallbackRef.current = false;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const r = await backend.fsBrowseDir({ path: dir, showAll });
        // 乱序保护：只有最后一次请求的响应能落到界面上。
        if (seq !== seqRef.current) return;
        setResult(r);
        resultRef.current = r;
        setLoading(false);
        // 记住位置。写库失败不该影响浏览（下次最多是从「此电脑」重来）。
        void backend.uiSet(LAST_DIR_KEY, r.path).catch(() => undefined);
      } catch (e) {
        if (seq !== seqRef.current) return;
        const msg = toBackendError(e).message;
        /*
         * R8-4 / R9-1：静默退回「此电脑」只服务**恢复上次位置**这一轮
         * （用户上次停的目录被删了/改名了，把他扔回根视图是对的）。
         * 手动输入的错误路径必须留在报错态 —— 否则「点了回车、界面闪一下、
         * 什么也没说」，用户会以为输入没生效，反复重试。
         *
         * `allowSilentFallback` 是本轮 effect 开头的快照，不是 ref 现值 ——
         * 用户在这一轮 await 期间又跳了别的目录时，那个新请求会改写 ref，
         * 但改不了这里已经取走的快照。
         */
        const recoverable = msg.includes('目录不存在') || msg.includes('不是一个文件夹');
        if (recoverable && allowSilentFallback) {
          setDir('');
          setLoading(false);
          void backend.uiSet(LAST_DIR_KEY, '').catch(() => undefined);
          return;
        }
        setError(msg);
        setResult(null);
        resultRef.current = null;
        setLoading(false);
      }
    })();
  }, [dir, showAll, reloadTick]);

  /* ---------- 面包屑横向滚动到最右侧（当前目录一定在最右） ---------- */
  useEffect(() => {
    const el = crumbsRef.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
  }, [dir]);

  /* ---------- 「输入路径」模式：自动聚焦 ---------- */
  useEffect(() => {
    if (!typing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [typing]);

  const go = useCallback((p: string) => {
    // R9-1：用户主动跳转，无论恢复请求是否还在飞行，都不能再走静默回退 ——
    // 这时候失败的是「用户刚点的目录」，必须如实报错。
    restoreFallbackRef.current = false;
    setDir(p);
  }, []);

  const refresh = useCallback(() => {
    if (!dir) return;
    setReloadTick((n) => n + 1);
  }, [dir]);

  /**
   * 提交「输入路径」。
   *
   * 只做最朴素的归一化：去掉首尾空白与包裹的引号（从资源管理器复制路径
   * 常带引号），反斜杠统一。路径合法性交给后端 —— 它才是唯一能判断
   * 「这个目录存不存在、有没有权限」的地方，前端猜只会猜错。
   */
  const submitTyped = useCallback(() => {
    const raw = typed.trim().replace(/^["']|["']$/g, '');
    setTyping(false);
    setTyped('');
    if (!raw) return;
    // R9-1：手输路径一律按「用户主动请求」处理。恢复请求可能还挂在 await 里，
    // 不清标记的话那一次恢复失败会把用户从这个新目录踢回「此电脑」。
    restoreFallbackRef.current = false;
    setDir(raw);
  }, [typed]);

  /* ---------- 键盘：Backspace 返回上一级 ---------- */
  //
  // 挂在 `document` 上而不是面板的 `onKeyDown`：面板里的行是 tabIndex=0 的
  // div，点一下进入子目录后那一行就卸载了，焦点回到 body —— 冒泡路径上
  // 根本没有 `.lb` 祖先，面板级监听收不到事件。
  //
  // 两道闸门防误伤：①输入框里按 Backspace 是删字符；②焦点在别的面板
  // （搜索框、编辑器）时不抢。第三个闸门是这个组件只在「本机」页签激活时
  // 才挂载（`Sidebar.tsx` 的 `{tab === 'browse' && ...}`）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Backspace' || e.ctrlKey || e.altKey || e.metaKey) return;
      const ae = document.activeElement;
      if (ae instanceof HTMLInputElement || ae instanceof HTMLTextAreaElement) return;
      if (ae instanceof HTMLElement && ae.isContentEditable) return;
      const box = document.querySelector('.lb');
      if (!box) return;
      // 焦点要么在面板里，要么已经落到 body（点完行之后的常态）。
      if (ae && ae !== document.body && !box.contains(ae)) return;
      e.preventDefault();
      setDir((cur) => (cur ? (resultRef.current?.parent ?? '') : ''));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /*
   * R9-2：界面上展示的目录一律用**后端规范化后**的路径。
   *
   * 用户手输 `D:\a\b\..\b` 时，后端 `browse_dir` 已经 `canonicalize` 过，
   * `result.path` 是干净的 `D:\a\b`；而 `dir` 还是用户敲进去的原始字符串。
   * 拿 `dir` 画面包屑，界面上就会留着 `..`；拿它去加工作区，写进库的也是
   * 那个带 `..` 的路径 —— 两个看着不同的目录其实是同一个，很容易让人以为
   * 自己加了两次。
   *
   * `dir` 仍然是请求参数（决定「要列哪个目录」），两者分工不重叠。
   */
  const shownDir = result?.path ?? dir;
  const crumbs = shownDir ? crumbsOf(shownDir) : [];
  const parent = result?.parent ?? null;

  /**
   * 「输入路径」的输入框与触发按钮。
   *
   * R8-4：根视图和目录视图都要有 —— 以前只有目录视图的 `.lb-bar` 里放了
   * 输入按钮，用户刚点开「本机」想直接粘贴一个路径时，还得先随便点进某个
   * 盘符才能看到它。抽成两个小函数，两处共用同一套键盘处理。
   */
  const pathInput = (
    <input
      ref={inputRef}
      className="lb-path-input"
      value={typed}
      placeholder="粘贴路径后回车"
      aria-label="输入目录路径"
      onChange={(e) => setTyped(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          // 必须 stopPropagation：否则 App 的全局 Esc 会顺手退出禅模式，
          // 用户只是想取消输入。
          e.stopPropagation();
          e.preventDefault();
          setTyping(false);
          setTyped('');
          return;
        }
        if (e.key === 'Enter') {
          e.stopPropagation();
          submitTyped();
        }
      }}
      onBlur={() => setTyping(false)}
    />
  );

  const pathButton = (
    <button
      className="icon-btn lb-path-btn"
      onClick={() => {
        setTyped(dir);
        setTyping(true);
      }}
      title="输入路径"
      aria-label="输入路径"
    >
      <Icon name="pencil" size={12} />
    </button>
  );

  /* ------------------------------ 根视图 ------------------------------ */
  if (!dir) {
    const known = roots.filter((r) => r.kind !== 'drive');
    const drives = roots.filter((r) => r.kind === 'drive');
    const wsSet = new Set(wsRoots.map((r) => pathKey(r.path)));
    // 已在工作区里的目录不再重复列出（「已打开的工作区」那组会显示）。
    const knownOnly = known.filter((r) => !wsSet.has(pathKey(r.path)));

    const renderRow = (name: string, path: string, icon: 'home' | 'hardDrive' | 'folder') => (
      <div
        key={path}
        className="lb-row dir"
        role="treeitem"
        tabIndex={0}
        onClick={() => go(path)}
        onContextMenu={onContextEntry ? (ev) => onContextEntry(ev, path, true, () => go(path)) : undefined}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            go(path);
          }
        }}
        title={path}
      >
        <Icon name={icon} size={13} className="lb-ico" />
        <span className="lb-name">{name}</span>
        <span className="lb-meta">{path}</span>
      </div>
    );

    return (
      <div className="lb">
        <div className="lb-bar">
          {typing ? (
            pathInput
          ) : (
            <>
              <span className="lb-crumb-cur" aria-current="location">
                此电脑
              </span>
              {/* R8-4：根视图也要能直接粘贴路径，不然得先点进某个盘符。 */}
              {pathButton}
            </>
          )}
        </div>
        <div className="lb-body">
          {knownOnly.length > 0 && (
            <>
              <div className="lb-sec">常用位置</div>
              {knownOnly.map((r) => renderRow(r.name, r.path, r.kind === 'home' ? 'home' : 'folder'))}
            </>
          )}
          {drives.length > 0 && (
            <>
              <div className="lb-sec">本地磁盘</div>
              {drives.map((r) => renderRow(r.name, r.path, 'hardDrive'))}
            </>
          )}
          {/*
            「已打开的工作区」：用户从「文件」标签加进来的根。没有这一组时，
            想浏览某个根的**兄弟目录**（例如根的上一级）只能靠输入路径，
            而用户并不知道自己刚才加的是哪个绝对路径。
          */}
          {wsRoots.length > 0 && (
            <>
              <div className="lb-sec">已打开的工作区</div>
              {wsRoots.map((r) => renderRow(r.name, r.path, 'folder'))}
            </>
          )}
          {roots.length === 0 && <div className="lb-empty">没能读到本机磁盘列表</div>}
        </div>
      </div>
    );
  }

  /* ------------------------------ 目录视图 ------------------------------ */
  return (
    <div className="lb">
      <div className="lb-bar">
        <button
          className="icon-btn lb-up"
          onClick={() => go(parent ?? '')}
          disabled={loading}
          title={parent ? '返回上一级' : '回到此电脑'}
          aria-label={parent ? '返回上一级' : '回到此电脑'}
        >
          <Icon name="arrowUp" size={13} />
        </button>
        {typing ? (
          pathInput
        ) : (
          <>
            <nav className="lb-crumbs" aria-label="目录路径" ref={crumbsRef}>
              {crumbs.map((c, i) => {
                const last = i === crumbs.length - 1;
                return (
                  <span key={c.path || '\u0000pc'} className="lb-crumb-wrap">
                    {i > 0 && <span className="lb-sep">›</span>}
                    {last ? (
                      <span className="lb-crumb-cur" aria-current="location">
                        {c.name}
                      </span>
                    ) : (
                      <button className="lb-crumb" onClick={() => go(c.path)} title={c.path || '此电脑'}>
                        {c.name}
                      </button>
                    )}
                  </span>
                );
              })}
            </nav>
            {pathButton}
          </>
        )}
      </div>

      <div className="lb-tool">
        {/*
          「显示全部文件」开关。默认关：列一堆 .exe/.zip 对「找笔记」毫无帮助，
          还会把真正的 md 挤出 2000 项截断窗口。开了之后非 md 置灰、点开由
          调用方拒收（走既有的危险扩展名二次确认）。
        */}
        <button
          className={`lb-showall${showAll ? ' on' : ''}`}
          onClick={() => setShowAll((v) => !v)}
          aria-pressed={showAll}
          title={showAll ? '当前显示全部文件，点击只看 Markdown' : '当前只显示 Markdown，点击显示全部文件'}
        >
          {showAll ? '全部文件' : '仅 Markdown'}
        </button>
        <span className="lb-tool-sp" />
        <button
          className="icon-btn lb-tool-btn"
          onClick={() => onAddAsWorkspace(shownDir)}
          title="将当前文件夹加入工作区"
          aria-label="将当前文件夹加入工作区"
        >
          <Icon name="folderPlus" size={13} />
        </button>
        <button
          className="icon-btn lb-tool-btn"
          onClick={refresh}
          title="刷新当前目录"
          aria-label="刷新当前目录"
          disabled={loading}
        >
          <Icon name="refresh" size={13} />
        </button>
      </div>

      <div className="lb-body">
        {loading && <div className="lb-empty">读取中…</div>}
        {!loading && error && (
          <div className="lb-empty lb-error" role="alert">
            <div>{error}</div>
            <button className="mini-btn" onClick={() => go('')}>
              返回此电脑
            </button>
          </div>
        )}
        {!loading && !error && result && result.entries.length === 0 && (
          <div className="lb-empty">{showAll ? '这个文件夹是空的' : '这个文件夹里没有 Markdown 文件'}</div>
        )}
        {!loading &&
          !error &&
          result?.entries.map((e) => {
            const isCur = !e.isDir && activePath && pathKey(e.path) === pathKey(activePath);
            if (e.isDir) {
              return (
                <div
                  key={e.path}
                  className="lb-row dir"
                  role="treeitem"
                  tabIndex={0}
                  onClick={() => go(e.path)}
                  onContextMenu={
                    onContextEntry
                      ? (ev) => onContextEntry(ev, e.path, true, () => go(e.path))
                      : undefined
                  }
                  onKeyDown={(ev) => {
                    if (ev.key === 'Enter' || ev.key === ' ') {
                      ev.preventDefault();
                      go(e.path);
                    }
                  }}
                  title={e.path}
                >
                  <Icon name="folder" size={13} className="lb-ico" />
                  <span className="lb-name">{e.name}</span>
                  <button
                    className="lb-add"
                    onClick={(ev) => {
                      ev.stopPropagation();
                      onAddAsWorkspace(e.path);
                    }}
                    title="将此文件夹加入工作区"
                    aria-label={`将此文件夹加入工作区：${e.name}`}
                  >
                    +
                  </button>
                  <Icon name="chevronRight" size={11} className="lb-arrow" />
                </div>
              );
            }
            return (
              <div
                key={e.path}
                className={`lb-row file${e.isMd ? '' : ' raw'}${isCur ? ' on' : ''}`}
                role="treeitem"
                tabIndex={0}
                aria-selected={!!isCur}
                onClick={() => {
                  if (e.isMd) onOpenMdFile(e.path);
                }}
                onContextMenu={
                  onContextEntry
                    ? (ev) =>
                        onContextEntry(
                          ev,
                          e.path,
                          false,
                          // 非 md 没有「打开」动作：传 undefined，App 就不渲染那一条
                          e.isMd ? () => onOpenMdFile(e.path) : undefined,
                        )
                    : undefined
                }
                onKeyDown={(ev) => {
                  if ((ev.key === 'Enter' || ev.key === ' ') && e.isMd) {
                    ev.preventDefault();
                    onOpenMdFile(e.path);
                  }
                }}
                title={e.isMd ? e.path : `${e.path}\n不是 Markdown 文件`}
              >
                <Icon name="fileText" size={13} className="lb-ico" />
                <span className="lb-name">{e.isMd ? stripMdExt(e.name) : e.name}</span>
                <span className="lb-meta">{sizeText(e.size)}</span>
              </div>
            );
          })}
        {result?.truncated && (
          <div className="lb-note" role="status">
            当前目录文件过多，仅显示前 2000 项，建议进入子目录或搜索
          </div>
        )}
      </div>
    </div>
  );
}
