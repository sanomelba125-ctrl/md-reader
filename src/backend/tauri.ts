/**
 * Tauri 实现：把 Backend 接口映射到 `invoke` / 事件监听。
 *
 * 这里**唯一**允许 import @tauri-apps/api 的地方（架构文档 §4.3 硬性规则 1）。
 */

import { convertFileSrc, invoke as tauriInvoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { open as tauriOpen } from '@tauri-apps/plugin-dialog';

import {
  BackendError,
  toBackendError,
  type AnnInput,
  type Annotation,
  type AppInfo,
  type BackupEntry,
  type BacklinkRef,
  type Backend,
  type DocRead,
  type DraftRecord,
  type FsChangeBatch,
  type MigrateProbe,
  type MigrateReport,
  type ProgressRecord,
  type PastedImageResult,
  type RecentRecord,
  type RenameResult,
  type RelinkApplyResult,
  type RelinkCandidate,
  type RelinkOrphans,
  type RelinkCleanResult,
  type FileAssocStatus,
  type ShellExtInfo,
  type ExportSaveResult,
  type BrowseRoot,
  type BrowseDirResult,
  type ShellMenuStatus,
  type RootInfo,
  type WorkspaceInfo,
  type SwitchResult,
  type SaveArgs,
  type SaveResult,
  type ScanMode,
  type SearchResult,
  type TaskToggleResult,
  type TreeResult,
  type WatchStatus,
} from './types';

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args);
  } catch (e) {
    throw toBackendError(e);
  }
}

export function createTauriBackend(): Backend {
  return {
    kind: 'tauri',

    backendReady() {
      return invoke<boolean>('backend_ready');
    },

    appInfo() {
      return invoke<AppInfo>('app_info');
    },

    async dialogOpenFolder() {
      try {
        const r = await tauriOpen({ directory: true, multiple: false, title: '选择文件夹' });
        if (r === null) return null;
        return typeof r === 'string' ? r : null;
      } catch (e) {
        throw toBackendError(e);
      }
    },

    async dialogOpenFiles() {
      try {
        const r = await tauriOpen({
          directory: false,
          multiple: true,
          title: '打开 Markdown 文件',
          filters: [
            { name: 'Markdown', extensions: ['md', 'markdown', 'mdown', 'mkd', 'MD'] },
            { name: '全部文件', extensions: ['*'] },
          ],
        });
        if (r === null) return [];
        if (Array.isArray(r)) return r.filter((x): x is string => typeof x === 'string');
        return typeof r === 'string' ? [r] : [];
      } catch (e) {
        throw toBackendError(e);
      }
    },

    rootAdd(path, confirm) {
      return invoke<RootInfo>('root_add', { path, confirm: confirm ?? false });
    },

    rootRemove(rootId) {
      return invoke<boolean>('root_remove', { rootId });
    },

    rootList() {
      return invoke<RootInfo[]>('root_list');
    },

    workspaceList() {
      return invoke<WorkspaceInfo[]>('workspace_list');
    },

    workspaceSave(name) {
      return invoke<WorkspaceInfo>('workspace_save', { name: name ?? null });
    },

    workspaceCreate(name) {
      return invoke<WorkspaceInfo>('workspace_create', { name });
    },

    workspaceSwitch(workspaceId) {
      return invoke<SwitchResult>('workspace_switch', { workspaceId });
    },

    workspaceDelete(workspaceId) {
      return invoke<boolean>('workspace_delete', { workspaceId });
    },

    treeList(rootId, mode: ScanMode = 'md') {
      return invoke<TreeResult>('tree_list', { rootId, mode });
    },

    treeListPath(path, mode: ScanMode = 'md') {
      return invoke<TreeResult>('tree_list_path', { path, mode });
    },

    treeScan({ rootId, mode, maxDepth, jobId }) {
      // maxDepth / mode 不传时显式给 null：Tauri 的 Option<T> 认 null 为 None，
      // 少传字段会被当成「丢了参数」直接报错。
      return invoke<TreeResult>('tree_scan', {
        rootId,
        mode: mode ?? null,
        maxDepth: maxDepth ?? null,
        jobId,
      });
    },

    scanCancel(jobId) {
      return invoke<boolean>('scan_cancel', { jobId });
    },

    docRead(path) {
      return invoke<DocRead>('doc_read', { path });
    },

    fileAllowStandalone(path) {
      return invoke<string>('file_allow_standalone', { path });
    },

    fileRevokeStandalone(path) {
      return invoke<boolean>('file_revoke_standalone', { path });
    },

    assetUrl(absPath) {
      // convertFileSrc 是同步的：它只做字符串拼接（asset://localhost/<encoded>），
      // 真正的读权限由 Rust 侧的 asset_protocol_scope 决定。
      return convertFileSrc(absPath);
    },

    startupPaths() {
      return invoke<string[]>('startup_paths');
    },

    /* ---- 搜索 ---- */
    searchQuery({ rootId, q, scope, opts, current }) {
      return invoke<SearchResult>('search_query', {
        rootId,
        q,
        scope: scope ?? 'root',
        opts: opts ?? {},
        current: current ?? null,
      });
    },
    backlinksGet(rootId, path) {
      return invoke<BacklinkRef[]>('backlinks_get', { rootId, path });
    },

    /* ---- 进度 ---- */
    progressGet(path) {
      return invoke<ProgressRecord | null>('progress_get', { path });
    },
    progressPatch({ path, ratio, read, readsInc, fingerprint, starred }) {
      return invoke<ProgressRecord>('progress_patch', {
        path,
        ratio: ratio ?? null,
        read: read ?? null,
        readsInc: readsInc ?? false,
        fingerprint: fingerprint ?? null,
        starred: starred ?? null,
      });
    },
    progressAll() {
      return invoke<ProgressRecord[]>('progress_all');
    },

    /* ---- 最近 ---- */
    recentList(limit) {
      return invoke<RecentRecord[]>('recent_list', { limit: limit ?? 20 });
    },
    recentPush(kind, path) {
      return invoke<RecentRecord[]>('recent_push', { kind, path });
    },
    recentRemove(kind, path) {
      return invoke<RecentRecord[]>('recent_remove', { kind, path });
    },
    recentPin(kind, path, pinned) {
      return invoke<RecentRecord[]>('recent_pin', { kind, path, pinned });
    },

    /* ---- 文件监听 ---- */
    watchStart(rootId, standalonePath): Promise<boolean> {
      // R11 P7-BE：`standalonePath` 只在「打开的是工作区外单文件」时才传，
      // 后端会先用 ScopeGuard 校验它确实被授权过（零越权）。
      return invoke<boolean>('watch_start', { rootId, standalonePath: standalonePath ?? null });
    },
    watchStop(): Promise<boolean> {
      return invoke<boolean>('watch_stop');
    },
    watchPoll(): Promise<FsChangeBatch | null> {
      return invoke<FsChangeBatch | null>('watch_poll');
    },
    watchPump(): Promise<number> {
      return invoke<number>('watch_pump');
    },
    watchNoteSelfWrite(path): Promise<boolean> {
      return invoke<boolean>('watch_note_self_write', { path });
    },
    watchStatus(): Promise<WatchStatus> {
      return invoke<WatchStatus>('watch_status');
    },

    /* ---- 旧版迁移（M8 / N08） ---- */
    migrateProbe(): Promise<MigrateProbe> {
      return invoke<MigrateProbe>('migrate_probe');
    },
    migrateRun(): Promise<MigrateReport> {
      return invoke<MigrateReport>('migrate_run');
    },
    migrateRunFrom(root: string): Promise<MigrateReport> {
      return invoke<MigrateReport>('migrate_run_from', { root });
    },

    /* ---- N07 重新关联 ---- */
    relinkCandidates(path: string): Promise<RelinkCandidate[]> {
      return invoke<RelinkCandidate[]>('relink_candidates', { path });
    },
    relinkApply(from: string, to: string): Promise<RelinkApplyResult> {
      return invoke<RelinkApplyResult>('relink_apply', { from, to });
    },
    relinkOrphans(): Promise<RelinkOrphans> {
      return invoke<RelinkOrphans>('relink_orphans');
    },
    relinkOrphanClean(paths: string[]): Promise<RelinkCleanResult> {
      return invoke<RelinkCleanResult>('relink_orphan_clean', { paths });
    },

    /* ---- N09 文件关联 ---- */
    fileAssocStatus(): Promise<FileAssocStatus> {
      return invoke<FileAssocStatus>('file_assoc_status');
    },
    fileAssocRegister(): Promise<FileAssocStatus> {
      return invoke<FileAssocStatus>('file_assoc_register');
    },
    fileAssocUnregister(): Promise<FileAssocStatus> {
      return invoke<FileAssocStatus>('file_assoc_unregister');
    },
    fileAssocSetDefault(ext: string): Promise<FileAssocStatus> {
      return invoke<FileAssocStatus>('file_assoc_set_default', { ext });
    },

    /* ---- N12 资源管理器右键菜单 ---- */
    shellContextMenuGet(): Promise<ShellMenuStatus> {
      return invoke<ShellMenuStatus>('shell_context_menu_get');
    },
    shellContextMenuSet(enabled: boolean): Promise<ShellMenuStatus> {
      return invoke<ShellMenuStatus>('shell_context_menu_set', { enabled });
    },

    /* ---- P0-1 链接分流：系统打开 / 文件夹中显示 ---- */
    shellOpen(target: string, confirmed?: boolean): Promise<string> {
      return invoke<string>('shell_open', { target, confirmed: confirmed ?? false });
    },
    shellReveal(path: string): Promise<string> {
      return invoke<string>('shell_reveal', { path });
    },
    shellExtInfo(path: string): Promise<ShellExtInfo> {
      return invoke<ShellExtInfo>('shell_ext_info', { path });
    },

    /* ---- R7-2：本机文件夹浏览（只读） ---- */
    fsBrowseRoots(): Promise<BrowseRoot[]> {
      return invoke<BrowseRoot[]>('fs_browse_roots');
    },
    fsBrowseDir(args): Promise<BrowseDirResult> {
      return invoke<BrowseDirResult>('fs_browse_dir', {
        path: args.path,
        showAll: args.showAll ?? false,
      });
    },
    async setWindowTheme(theme): Promise<void> {
      // `Theme` 是 'light' | 'dark'，没有 sepia —— 琥珀纸色属于浅色调，
      // 跟着 light 走才不至于在深色标题栏下显得割裂。
      await getCurrentWindow().setTheme(theme === 'dark' ? 'dark' : 'light');
    },
    async setAlwaysOnTop(on: boolean): Promise<void> {
      // R11 S1：权限 `core:window:allow-set-always-on-top` 已在
      // capabilities/default.json 单独授予（`core:window:default` 只含只读项）。
      await getCurrentWindow().setAlwaysOnTop(on);
    },

    /* ---- R11 S6-BE：不削弱 ScopeGuard 的「显示」与「用外部编辑器打开」 ---- */
    browseReveal(path: string): Promise<string> {
      return invoke<string>('browse_reveal', { path });
    },
    shellOpenWith(args): Promise<string> {
      return invoke<string>('shell_open_with', {
        path: args.path,
        editor: args.editor && args.editor.trim() ? args.editor.trim() : null,
      });
    },

    /* ---- R6-1：安全原生导出通道 ---- */
    exportSaveText(args): Promise<ExportSaveResult> {
      return invoke<ExportSaveResult>('export_save_text', {
        title: args.title,
        defaultName: args.defaultName,
        ext: args.ext,
        content: args.content,
      });
    },
    exportSaveBinary(args): Promise<ExportSaveResult> {
      return invoke<ExportSaveResult>('export_save_binary', {
        title: args.title,
        defaultName: args.defaultName,
        ext: args.ext,
        base64Data: args.base64,
      });
    },
    exportCopySource(args): Promise<ExportSaveResult> {
      return invoke<ExportSaveResult>('export_copy_source', {
        title: args.title,
        defaultName: args.defaultName,
        srcPath: args.srcPath,
      });
    },

    /* ---- 保存 / 历史 ---- */
    docSave(args: SaveArgs): Promise<SaveResult> {
      return invoke<SaveResult>('doc_save', {
        args: {
          path: args.path,
          content: args.content,
          baseMtime: args.baseMtime ?? null,
          baseHash: args.baseHash ?? null,
          force: args.force ?? false,
          allowUtf8Fallback: args.allowUtf8Fallback ?? false,
        },
      });
    },
    historyList(path): Promise<BackupEntry[]> {
      return invoke<BackupEntry[]>('history_list', { path });
    },
    historyRead(file): Promise<string> {
      return invoke<string>('history_read', { file });
    },

    /* ---- 待办 ---- */
    taskToggle({ path, line, expectedLineText, checked }): Promise<TaskToggleResult> {
      return invoke<TaskToggleResult>('task_toggle', {
        path,
        line,
        expectedLineText: expectedLineText ?? null,
        checked,
      });
    },

    /* ---- 批注 ---- */
    annList(path): Promise<Annotation[]> {
      return invoke<Annotation[]>('ann_list', { path });
    },
    annAdd(path, ann: AnnInput): Promise<Annotation> {
      return invoke<Annotation>('ann_add', { path, ann });
    },
    annUpdate(id, patch: { note?: string; color?: string }): Promise<Annotation> {
      return invoke<Annotation>('ann_update', {
        id,
        note: patch.note ?? null,
        color: patch.color ?? null,
      });
    },
    annDelete(id): Promise<boolean> {
      return invoke<boolean>('ann_delete', { id });
    },
    annClear(path): Promise<number> {
      return invoke<number>('ann_clear', { path });
    },
    annCounts(): Promise<Record<string, number>> {
      return invoke<Record<string, number>>('ann_counts');
    },
    annExport(path): Promise<string> {
      return invoke<string>('ann_export', { path });
    },

    /* ---- 第十五轮：全库批注 / 文件管理 / 粘贴图片 ---- */
    annListAll(limit): Promise<Annotation[]> {
      return invoke<Annotation[]>('ann_list_all', { limit: limit ?? null });
    },
    fsCreateFile({ dirPath, fileName, initialContent }): Promise<string> {
      return invoke<string>('fs_create_file', {
        dirPath,
        fileName,
        initialContent: initialContent ?? null,
      });
    },
    fsRenameFile({ oldPath, newName }): Promise<RenameResult> {
      return invoke<RenameResult>('fs_rename_file', { oldPath, newName });
    },
    fsTrashFile(path): Promise<string> {
      return invoke<string>('fs_trash_file', { path });
    },
    docSavePastedImage({ docPath, mime, dataBase64 }): Promise<PastedImageResult> {
      return invoke<PastedImageResult>('doc_save_pasted_image', {
        docPath,
        mime,
        dataBase64,
      });
    },

    /* ---- 第十六轮 R16-5：防崩溃草稿 ---- */
    draftSave({ path, content, baseMtime, baseHash }): Promise<void> {
      return invoke<void>('draft_save', { path, content, baseMtime, baseHash });
    },
    draftGet(path): Promise<DraftRecord | null> {
      return invoke<DraftRecord | null>('draft_get', { path });
    },
    draftDelete(path): Promise<boolean> {
      return invoke<boolean>('draft_delete', { path });
    },

    /* ---- 第十六轮 R16-6：新建文件夹 ---- */
    fsCreateDir({ parentDir, name }): Promise<{ path: string }> {
      return invoke<{ path: string }>('fs_create_dir', { parentDir, name });
    },

    /* ---- UI / 会话 ---- */
    uiGetAll() {
      return invoke<Record<string, unknown>>('ui_get_all');
    },
    uiGet(key) {
      return invoke<unknown>('ui_get', { key });
    },
    uiSet(key, value) {
      return invoke<void>('ui_set', { key, value });
    },
    sessionGet() {
      return invoke<Record<string, unknown> | null>('session_get');
    },
    sessionSet(value) {
      return invoke<void>('session_set', { value });
    },

    on(event, handler) {
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void listen<unknown>(event, (e) => {
        try {
          handler(e.payload);
        } catch {
          /* 单个 handler 出错不影响整体 */
        }
      })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {
          /* 监听失败时静默：不影响主流程 */
        });
      return () => {
        cancelled = true;
        if (unlisten) unlisten();
      };
    },

    onDragDrop(handler) {
      // P0-3：必须走 onDragDropEvent 而不是 on('tauri://drag-drop')。
      // Tauri v2 把拖放拆成四个独立事件，裸的 tauri://drag-drop 载荷只有
      // {paths, position}，没有 type 字段——之前用 type 判断 enter/over/
      // leave/drop 四个分支全不成立，所以拖放完全没反应。
      // onDragDropEvent 由 Tauri 侧补齐 type 并统一成一条流。
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void getCurrentWebview()
        .onDragDropEvent((e) => {
          const p = e.payload;
          try {
            if (p.type === 'enter') handler({ type: 'enter', paths: p.paths });
            else if (p.type === 'over') handler({ type: 'over' });
            else if (p.type === 'drop') handler({ type: 'drop', paths: p.paths });
            else handler({ type: 'leave' });
          } catch {
            /* 单个 handler 出错不影响整体 */
          }
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {
          /* 监听失败时静默：不影响主流程 */
        });
      return () => {
        cancelled = true;
        if (unlisten) unlisten();
      };
    },

    onCloseRequested(handler) {
      // P0-5：窗口关闭请求只能从 Rust 侧拦（`beforeunload` 在 Tauri 下
      // 只能弹浏览器原生英文框，没法保存/丢弃）。
      //
      // 关键细节：`onCloseRequested` 在 handler 没调 `preventDefault()`
      // 时会自己 `destroy()` 窗口。所以这里**先无条件 preventDefault**，
      // 等 handler 说「可以关」了再手动 destroy——否则等我们异步问完用户
      // 该不该保存，窗口早已经被销毁了。
      let unlisten: (() => void) | null = null;
      let cancelled = false;
      void getCurrentWindow()
        .onCloseRequested(async (event) => {
          event.preventDefault();
          let allow = false;
          try {
            allow = await handler();
          } catch {
            // handler 出错一律当作「不允许关闭」：宁可多问一次，也不要丢数据
            allow = false;
          }
          if (allow && !cancelled) {
            try {
              await getCurrentWindow().destroy();
            } catch {
              /* 窗口已经没了 */
            }
          }
        })
        .then((fn) => {
          if (cancelled) fn();
          else unlisten = fn;
        })
        .catch(() => {
          /* 监听失败时静默：不影响主流程 */
        });
      return () => {
        cancelled = true;
        if (unlisten) unlisten();
      };
    },

    async toggleFullscreen() {
      // P1-3（F11）：窗口全屏只能走 Rust/wry。`requestFullscreen()` 只铺满
      // WebView 内容、系统标题栏还在，不是用户按下 F11 期待的效果。
      const w = getCurrentWindow();
      const next = !(await w.isFullscreen());
      await w.setFullscreen(next);
      return next;
    },

    async isFullscreen() {
      return getCurrentWindow().isFullscreen();
    },
  };
}

// 供测试引用，避免误用
export { BackendError };
