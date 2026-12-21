/**
 * 搜索 store（架构文档 §4.3 stores/search）。
 *
 * 支持范围切换、正则、全词匹配、命中跳转。
 */

import { create } from 'zustand';

import { backend, toBackendError, type SearchOptions, type SearchResult, type SearchScope } from '@/backend';

export interface SearchState {
  q: string;
  scope: SearchScope;
  opts: SearchOptions;
  result: SearchResult | null;
  loading: boolean;
  error: string | null;
  /** 当前跳转到的��中序号（跨文件扁平计数） */
  activeHit: number;

  setQ: (q: string) => void;
  setScope: (s: SearchScope) => void;
  setOpts: (o: Partial<SearchOptions>) => void;
  run: (rootId: string | null, currentRel: string | null) => Promise<void>;
  clear: () => void;
  /** 记录当前跳到的命中（用于 Ctrl+↓ 下一个） */
  setActiveHit: (i: number) => void;
}

export const useSearchStore = create<SearchState>((set, get) => ({
  q: '',
  scope: 'root',
  opts: { regex: false, wholeWord: false },
  result: null,
  loading: false,
  error: null,
  activeHit: 0,

  setQ: (q) => set({ q }),
  setScope: (scope) => set({ scope }),
  setOpts: (o) => set({ opts: { ...get().opts, ...o } }),

  async run(rootId, currentRel) {
    const { q, scope, opts } = get();
    if (!q.trim()) {
      set({ result: null, error: null });
      return;
    }
    if (!rootId && scope !== 'file') {
      set({ error: '还没有打开文件夹', result: null });
      return;
    }
    set({ loading: true, error: null });
    try {
      const r = await backend.searchQuery({
        rootId: rootId ?? '',
        q,
        scope,
        opts,
        current: currentRel ?? undefined,
      });
      set({ result: r, loading: false, activeHit: 0 });
    } catch (e) {
      set({ loading: false, error: toBackendError(e).message });
    }
  },

  clear() {
    set({ q: '', result: null, error: null, activeHit: 0 });
  },

  setActiveHit(i) {
    set({ activeHit: i });
  },
}));
