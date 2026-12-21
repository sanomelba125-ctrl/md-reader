/**
 * 实时同步（M6，F25；第二轮审计改为**真正的事件驱动**）。
 *
 * 后端用 `notify` 监听全部根目录，`watcher_push` 线程每 400ms 取一批去重后
 * 直接 `emit("fs-changed")`（见 `src-tauri/src/watcher_push.rs`）。前端只订阅，
 * 不再驱动推送。
 *
 * 以前是前端 `setInterval(400ms)` 调 `watch_pump` 让后端把攒下的事件推出来 ——
 * 那本质上还是轮询，前端一忙（大文件渲染、表格滚动、WebView2 自己 GC）
 * 就漏推，表现为「文件改了界面不刷新，切个标签页才突然刷出来」。
 *
 * 保留的兜底**没有定时器**：WebView2 在窗口最小化 / 挂起期间可能丢事件，
 * 所以页面重新变为可见时补拉一次（`watch_pump` + `watch_poll`）。
 * 用户真正在看的时候事件不会积压，不用每 400ms 花一次 IPC。
 *
 * 处理规则：
 *   - 当前文件被修改 → 保持滚动比例重渲染，给提示
 *   - 当前文件被删除 → 提示，保留内容不清空
 *   - 编辑模式下只警告不刷新（避免覆盖用户正在改的内容）
 *   - 列表增删 → 刷新文件树
 *   - 自己保存/勾选待办时先 `watch_note_self_write`，避免自我提示
 */

import { useCallback, useEffect, useRef } from 'react';

import { backend, toBackendError } from '@/backend';
import type { FsChange, FsChangeBatch } from '@/backend';
import { useDocStore } from '@/stores/doc';
import { useUiStore } from '@/stores/ui';
import { useWorkspaceStore } from '@/stores/workspace';
import { toast } from '@/components/toast';

// 旧版这里有个 `const POLL_MS = 400;`，前端每 400ms 调一次 `watch_pump`。
// 第二轮审计改为后端自主推送后已删除 —— 兜底不再是定时器，而是
// 「页面重新可见时补拉一次」（见下面「补拉」effect）。

export interface LiveSyncOptions {
  /** 根目录变化时触发（切换根后要重新 watch） */
  rootId: string | null;
  /**
   * R11-P7-FE：当前文档是**独立文件**（不在任何根下）时的绝对路径。
   *
   * 以前这里只认 `rootId`，于是从「本机浏览」或「打开文件」进来的单篇文档
   * 拿不到任何监听 —— 外部改盘之后界面永远不动，用户只能自己按 F5。而且
   * 这种落空是**静默**的：没有任何报错，看起来就像「实时同步坏了」。
   */
  standalonePath?: string | null;
  /** 是否启用自动刷新（设置项） */
  enabled: boolean;
  /** 当前文件被外部修改后回调（用于恢复滚动） */
  onExternalChange?: () => void;
  /** 刷新文件树 */
  onRefreshTree?: () => void;
  /**
   * R11-P7-FE：自动刷新成功的时间戳。
   *
   * 以前每次刷都弹一条蓝色 toast「文件已在外部更新，已自动刷新」——
   * 边写边存（比如在 VS Code 里改）时它每两秒来一次，把界面刷成一条流水线。
   * 现在改成状态栏闪一下「已同步」，要看见详情可以看这里的时间。
   */
  onSynced?: (at: number) => void;
}

/**
 * 启动实时同步。返回 stop 函数。
 */
export function useLiveSync(opts: LiveSyncOptions): void {
  // 只用「监听目标」作为 effect 依赖；其余选项通过 cbRef 实时读（避免反复重启监听）
  const { rootId, standalonePath } = opts;
  /**
   * 监听目标的身份。
   *
   * 必须把两个都编进来：同一篇独立文件换根（或反过来）时监听对象完全不同，
   * 只盯 `rootId` 会让第二种情况整个 effect 不重启。
   */
  const watchKey = `${rootId ?? ''}|${standalonePath ?? ''}`;
  const hasTarget = !!rootId || !!standalonePath;
  const cbRef = useRef(opts);
  cbRef.current = opts;
  const tokenRef = useRef(0);

  // 启动/切换监听
  useEffect(() => {
    if (!hasTarget) return;
    const myToken = ++tokenRef.current;
    void (async () => {
      try {
        await backend.watchStart(rootId ?? '', standalonePath ?? undefined);
        if (myToken !== tokenRef.current) return;
      } catch (e) {
        // 监听失败不致命（用户仍可手动 F5）
        console.warn('[live-sync] 启动监听失败', toBackendError(e).message);
      }
    })();
    return () => {
      tokenRef.current += 1;
      void backend.watchStop().catch(() => undefined);
    };
    // `watchKey` 已经同时覆盖 rootId 与 standalonePath
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchKey, hasTarget]);

  // 事件订阅（架构 §4.4 的 `fs-changed`）。
  // 事件源是后端常驻线程 `watcher_push`，前端只订阅、不驱动。
  const handleRef = useRef<(b: FsChangeBatch) => Promise<void>>(async () => undefined);
  useEffect(() => {
    if (!hasTarget) return;
    const off = backend.on('fs-changed', (payload) => {
      const batch = payload as FsChangeBatch | null;
      if (batch) void handleRef.current(batch);
    });
    return off;
  }, [hasTarget]);

  // 兜底：页面重新可见时补拉一次。
  //
  // 没有定时器 —— 这是第二轮审计的核心要求。WebView2 在窗口最小化 / 被系统
  // 挂起期间会丢事件，那时用户看不见界面，丢了也不影响；等用户切回来，
  // 补拉一次把这段时间积压的变化一次性取回来就够了。
  //
  // `visibilitychange` 只覆盖标签页级；窗口最小化在某些平台上不改
  // `visibilityState`，所以再加 `focus`。两个事件都触发时靠 `busy` 去重。
  const catchUpRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!hasTarget) return;
    let busy = false;

    const catchUp = async () => {
      if (busy) return;
      busy = true;
      try {
        // 先让后端把攒下的变化推成事件（它们会走 `fs-changed` 订阅）。
        const pushed = await backend.watchPump();
        // 事件通道真的丢了的情况下，`watch_poll` 还能把队列里的批捞出来。
        if (pushed === 0) {
          const batch = await backend.watchPoll();
          if (batch) await handleRef.current(batch);
        }
      } catch {
        /* 服务重启中，忽略 */
      } finally {
        busy = false;
      }
    };
    catchUpRef.current = () => void catchUp();

    const onVisible = () => {
      if (document.visibilityState === 'visible') void catchUp();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      catchUpRef.current = () => undefined;
    };
  }, [hasTarget]);

  // 批次处理逻辑。
  //
  // 单独一个 effect 只是为了能把 `handleBatch` 装到 `handleRef` 上：
  // 事件订阅与补拉都通过 ref 调它，这样它们不必依赖 `handleBatch` 的身份，
  // 也就不会因为监听目标之外的任何变化反复重启监听。
  useEffect(() => {
    if (!hasTarget) return;

    const handleBatch = async (batch: FsChangeBatch) => {
      const doc = useDocStore.getState();
      const cur = doc.doc;
      const editMode = doc.editMode;
      const autoRefresh = useUiStore.getState().autoRefresh && cbRef.current.enabled;

      // 1) 列表变化 → 刷新文件树
      if (batch.created.length || batch.removed.length || batch.renamed.length) {
        cbRef.current.onRefreshTree?.();
      }

      if (!cur) return;

      /**
       * 第三轮深化审计 P1-4：按**规范化绝对路径**比对，不再用 `rel`。
       *
       * 多根工作区里 `rel` 会撞车：RootA 和 RootB 各有一篇 `README.md` 时，
       * 两边的 `rel` 都是 `README.md`。以前拿 `c.rel === curRel` 比对，
       * 改 RootB 的那篇会把 RootA 正在看的正文刷新一遍、甚至报「当前文件
       * 已被删除」—— 用户的感知是「我没动这篇，它自己跳了」。
       *
       * 绝对路径是唯一的，`path_guard::display_path` 保证后端出口统一是
       * 正斜杠 + 大写盘符，这里只要把前端持有的 `doc.path` 也折叠成同样
       * 口径就能直接比。
       */
      const norm = (p: string) => {
        const s = p.replace(/\\/g, '/');
        // 盘符大写：Windows 上 `d:/x` 与 `D:/x` 是同一个文件
        return /^[a-zA-Z]:/.test(s) ? s.charAt(0).toUpperCase() + s.slice(1) : s;
      };
      const curKey = norm(cur.path);
      const isCur = (c: FsChange) => norm(c.path) === curKey;

      // 2) 当前文件被删除
      if (batch.removed.some(isCur)) {
        toast.err('当前文件已被删除（内容仍保留在页面上）');
        return;
      }

      // 3) 当前文件被修改
      if (batch.modified.some(isCur)) {
        if (editMode) {
          toast.warn('磁盘上的文件变了（你在编辑中，暂不刷新）');
          return;
        }
        // R11-P7-FE：关掉自动刷新 ≠ 什么都不做。
        //
        // 设置页那一项写的是「关掉后只提示不刷新」，可以前这里是 `return;`，
        // 磁盘变了连一句提示都没有 —— 用户开着文档读了半小时，其实内容早就
        // 过期了，他无从知道。现在给一条带动作的提示，想刷就点。
        if (!autoRefresh) {
          toast.info('文件已在外部更新', {
            label: '立即刷新',
            run: () => void reloadCurrentDoc(),
          });
          return;
        }

        // 滚动位置统一交给 `useScrollMemory` 处理，这里**不碰** scrollTop。
        //
        // 第四轮审计 P2-2：早期这里自己读一次 `scrollTop / (scrollHeight -
        // clientHeight)` 的比例，再在 rAF 里写回去。但 `renderToken + 1` 会让
        // `useScrollMemory` 的恢复 effect 也启动，它用的是**内容块锚点**比例
        // （`readAnchorRatio`，对异步图片/Mermaid 撑高免疫）配 ResizeObserver
        // 持续校正。两个写入者抢同一个属性，谁后执行谁赢 —— 具体赢家取决于
        // 回调排队顺序，于是同一操作在负载高时会跳到不同位置。
        //
        // 删掉这半条路径是安全的：同篇重渲染时 `decideRestore` 会走
        // `{source:'memory'}` 分支，用的正是一次滚动就记下的 `lastRatioRef`，
        // 本来就比这里现读一遍更准（它记的是锚点比例）。
        try {
          const fresh = await backend.docRead(cur.path);
          const d = useDocStore.getState();
          if (d.doc?.path !== cur.path) return; // 期间切了文件

          // 内容真的变了才刷新（避免无意义的抖动）
          if (fresh.content === d.doc.content) return;

          useDocStore.setState((st) => ({
            doc: st.doc ? { ...st.doc, ...fresh } : st.doc,
            renderToken: st.renderToken + 1,
          }));
          // 重载批注。走 bindDocAnnotations 而不是 annStore.load()：
          // 后者内部无条件 `set({list})`，连着两次外部改动时先发的请求可能后返回，
          // 过期结果会把新列表盖掉（P1-4 修过的同一个坑）。
          void import('@/features/annotations/bind').then(({ bindDocAnnotations }) =>
            bindDocAnnotations(cur.path).catch(() => undefined),
          );

          requestAnimationFrame(() => {
            cbRef.current.onExternalChange?.();
          });
          // R11-P7-FE：不再每次弹 toast（边写边存时它每两秒来一条，
          // 把界面刷成流水线）。改成状态栏闪一下「已同步」。
          cbRef.current.onSynced?.(Date.now());
        } catch (e) {
          toast.err('刷新失败：' + toBackendError(e).message);
        }
      }

      // 4) 有新文件且当前没打开文件 → 刷新树就够了
      if (batch.created.length > 0 && !cur) {
        cbRef.current.onRefreshTree?.();
      }
    };

    // 让事件通道能调到这个处理器（事件与补拉共用同一套处理逻辑）
    handleRef.current = handleBatch;

    return () => {
      handleRef.current = async () => undefined;
    };
  }, [hasTarget]);
}

/**
 * 在"自己写入"之前调用，登记回声抑制。
 *
 * 用法：保存/勾选待办成功后立刻调用（后端会用它抑制自己的 watcher 事件）。
 */
export function noteSelfWrite(path: string): void {
  void backend.watchNoteSelfWrite(path).catch(() => undefined);
}

/** 手动刷新当前文件（F5） */
export function useManualReload(): () => void {
  return useCallback(() => reloadCurrentDoc(), []);
}

/**
 * 重新读一次当前文档（F5 / 外部变更提示里的「立即刷新」共用）。
 *
 * 抽成普通函数而不是只留 hook：`useLiveSync` 在 `autoRefresh` 关闭时会往
 * toast 里塞一个动作按钮，那个按钮活得比 React 渲染周期长，只能拿函数。
 */
export async function reloadCurrentDoc(): Promise<void> {
  const d = useDocStore.getState();
  const p = d.doc?.path;
  if (!p) return;
  try {
    const fresh = await backend.docRead(p);
    useDocStore.setState((st) => ({
      doc: st.doc ? { ...st.doc, ...fresh } : st.doc,
      renderToken: st.renderToken + 1,
    }));
    // 同上：走令牌化的绑定，避免过期响应覆盖新列表
    void import('@/features/annotations/bind').then(({ bindDocAnnotations }) =>
      bindDocAnnotations(p).catch(() => undefined),
    );
    return;
  } catch (e) {
    toast.err('重载失败：' + toBackendError(e).message);
  }
}

/** 刷新文件树 + 搜索索引（供外部调用） */
export function refreshWorkspace(): void {
  void useWorkspaceStore.getState().refresh();
}
