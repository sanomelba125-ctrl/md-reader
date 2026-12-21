/**
 * 批注 store（F21–F24）。
 */

import { create } from 'zustand';

import {
  backend,
  toBackendError,
  type AnnInput,
  type Annotation,
} from '@/backend';

export interface AnnState {
  /** 当前文件的批注 */
  list: Annotation[];
  /** path -> 批注数（文件树角标） */
  counts: Record<string, number>;
  loading: boolean;
  error: string | null;
  /** 正在编辑的批注 id */
  editingId: string | null;

  load: (path: string) => Promise<Annotation[]>;
  loadCounts: () => Promise<void>;
  add: (path: string, input: AnnInput) => Promise<Annotation | null>;
  update: (id: string, patch: { note?: string; color?: string }) => Promise<Annotation | null>;
  remove: (id: string) => Promise<boolean>;
  clear: (path: string) => Promise<number>;
  exportMd: (path: string) => Promise<string | null>;
  setEditing: (id: string | null) => void;
  /** 当前文件里孤立（定位失败）的批注 id 集合 */
  orphanIds: Set<string>;
  setOrphan: (ids: string[]) => void;
}

export const useAnnStore = create<AnnState>((set, get) => ({
  list: [],
  counts: {},
  loading: false,
  error: null,
  editingId: null,
  orphanIds: new Set(),

  async load(path) {
    set({ loading: true, error: null });
    try {
      const list = await backend.annList(path);
      set({ list, loading: false });
      return list;
    } catch (e) {
      set({ loading: false, error: toBackendError(e).message });
      return [];
    }
  },

  async loadCounts() {
    try {
      const counts = await backend.annCounts();
      set({ counts });
    } catch {
      /* 静默 */
    }
  },

  async add(path, input) {
    try {
      const ann = await backend.annAdd(path, input);
      if (!ann) return null;
      // 去重后插入
      const list = get().list.filter((a) => a.id !== ann.id);
      list.push(ann);
      list.sort((a, b) => a.start - b.start);
      set({ list });
      void get().loadCounts();
      return ann;
    } catch (e) {
      set({ error: toBackendError(e).message });
      return null;
    }
  },

  async update(id, patch) {
    try {
      const ann = await backend.annUpdate(id, patch);
      const list = get().list.map((a) => (a.id === id ? ann : a));
      list.sort((a, b) => a.start - b.start);
      set({ list });
      return ann;
    } catch (e) {
      set({ error: toBackendError(e).message });
      return null;
    }
  },

  async remove(id) {
    try {
      const ok = await backend.annDelete(id);
      if (ok) {
        set({ list: get().list.filter((a) => a.id !== id) });
        void get().loadCounts();
      }
      return ok;
    } catch (e) {
      set({ error: toBackendError(e).message });
      return false;
    }
  },

  async clear(path) {
    try {
      const n = await backend.annClear(path);
      set({ list: [], orphanIds: new Set() });
      void get().loadCounts();
      return n;
    } catch (e) {
      set({ error: toBackendError(e).message });
      return 0;
    }
  },

  async exportMd(path) {
    try {
      return await backend.annExport(path);
    } catch (e) {
      set({ error: toBackendError(e).message });
      return null;
    }
  },

  setEditing(id) {
    set({ editingId: id });
  },

  setOrphan(ids) {
    set({ orphanIds: new Set(ids) });
  },
}));
