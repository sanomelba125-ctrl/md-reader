/**
 * 进度 / 最近 store（架构文档 §4.3 stores/progress）。
 *
 * F18 每文件记住滚动位置；F19 已读、复习次数、最近 20 条。
 */

import { create } from 'zustand';

import { backend, toBackendError, type ProgressRecord, type RecentRecord } from '@/backend';

export interface ProgressState {
  /** path -> 进度 */
  map: Record<string, ProgressRecord>;
  recents: RecentRecord[];
  loading: boolean;

  loadAll: () => Promise<void>;
  loadRecents: () => Promise<void>;
  /** 保存滚动比例（节流由调用方处理） */
  saveRatio: (path: string, ratio: number) => Promise<void>;
  /** 打开文件时：reads + 1 */
  markVisited: (path: string) => Promise<void>;
  markRead: (path: string, read: boolean) => Promise<void>;
  /**
   * 收藏 / 取消收藏（R15-F3）。
   *
   * 先乐观更新本地 map 再落盘：星标是个「点了就该立刻变」的开关，
   * 等一次 IPC 往返再翻转会让用户以为没点上又点第二下。
   * 落盘失败时回滚成原来那个值，并把错误抛给调用方决定怎么提示。
   */
  toggleStarred: (path: string) => Promise<boolean>;
  pushRecent: (kind: 'file' | 'folder', path: string) => Promise<void>;
  removeRecent: (kind: 'file' | 'folder', path: string) => Promise<void>;
  pinRecent: (kind: 'file' | 'folder', path: string, pinned: boolean) => Promise<void>;
  get: (path: string) => ProgressRecord | undefined;
}

export const useProgressStore = create<ProgressState>((set, get) => ({
  map: {},
  recents: [],
  loading: false,

  async loadAll() {
    try {
      const list = await backend.progressAll();
      const map: Record<string, ProgressRecord> = {};
      for (const p of list) map[p.path] = p;
      set({ map });
    } catch (e) {
      // 读不到进度不算致命错误，静默
      void toBackendError(e);
    }
  },

  async loadRecents() {
    try {
      const recents = await backend.recentList(20);
      set({ recents });
    } catch {
      /* 静默 */
    }
  },

  async saveRatio(path, ratio) {
    try {
      const rec = await backend.progressPatch({ path, ratio });
      set({ map: { ...get().map, [path]: rec } });
    } catch {
      /* 静默：进度存不上不该打断阅读 */
    }
  },

  async markVisited(path) {
    try {
      const rec = await backend.progressPatch({ path, readsInc: true });
      set({ map: { ...get().map, [path]: rec } });
    } catch {
      /* 静默 */
    }
  },

  async markRead(path, read) {
    try {
      const rec = await backend.progressPatch({ path, read });
      set({ map: { ...get().map, [path]: rec } });
    } catch {
      /* 静默 */
    }
  },

  async toggleStarred(path) {
    const before = get().map[path];
    const next = !(before?.starred ?? false);
    // 乐观更新：先在内存里翻面，UI 立刻有反馈
    if (before) set({ map: { ...get().map, [path]: { ...before, starred: next } } });
    try {
      const rec = await backend.progressPatch({ path, starred: next });
      set({ map: { ...get().map, [path]: rec } });
      return rec.starred;
    } catch (e) {
      // 回滚：失败还显示成已收藏，用户下次打开会发现不一致
      if (before) set({ map: { ...get().map, [path]: before } });
      throw e;
    }
  },

  async pushRecent(kind, path) {
    try {
      const recents = await backend.recentPush(kind, path);
      set({ recents });
    } catch {
      /* 静默 */
    }
  },

  async removeRecent(kind, path) {
    try {
      const recents = await backend.recentRemove(kind, path);
      set({ recents });
    } catch {
      /* 静默 */
    }
  },

  async pinRecent(kind, path, pinned) {
    try {
      const recents = await backend.recentPin(kind, path, pinned);
      set({ recents });
    } catch {
      /* 静默 */
    }
  },

  get(path) {
    return get().map[path];
  },
}));
