/**
 * 相对路径 → asset 协议 URL（P0-2 + 第二轮审计 MAJOR-2）。
 *
 * 为什么要单独一个 hook：这个换算在**两个**渲染位置都要用 ——
 * 阅读区（`ReaderPane`）和编辑模式的实时预览（`EditPane`）。
 * 以前阅读区里手写了一份，编辑预览压根没传，于是同一篇笔记里的
 * 图片在阅读区正常、在预览区是破的（审计 MAJOR-2）。
 *
 * 换算分两步，每一步都有个坑：
 *   1. **找一个基准目录**（`rootOf`）。不能简单用「第一个根」：
 *      用户拖进来的单文件可能根本不在任何根下，那时要用**文档自己的父目录**。
 *      否则 `下载\笔记.md` 里的 `![](图.png)` 会去 `示例笔记\图.png` 找，
 *      看起来像图片丢了。
 *   2. **拼绝对路径**（`absOf`），再交给 `backend.assetUrl`（它内部是
 *      `convertFileSrc`，会加 `http://asset.localhost/` 前缀并做 percent-encoding）。
 */

import { useCallback, useMemo } from 'react';

import { joinPath } from '@/app/paths';
import { backend } from '@/backend';
import { useDocStore } from '@/stores/doc';
import { useWorkspaceStore } from '@/stores/workspace';

/**
 * 找出「这段相对路径应该相对于哪个目录」—— **纯函数版**。
 *
 * 第八轮 P1：双栏的副栏（`useSplitStore` 里那篇）根本不是当前主文档，
 * 拿 `useRootPath()` 算出来的是主栏的根。跨根对照时主栏在 A 根、副栏在
 * B 根，副栏里的 `![](图.png)` 会按 A 根拼绝对路径 —— 图片直接 404。
 * 所以把「按指定 docPath 算」的核心抽成纯函数，两个 hook 和副栏共用一份逻辑。
 */
export function rootPathFor(
  docPath: string,
  roots: Array<{ path: string; id: string }>,
  activeRootId: string | null,
): string | null {
  const p = docPath.replace(/\\/g, '/');
  // 1) 文档在某个已打开的根里 → 用那个根
  const owner = roots.find((r) => {
    const rp = r.path.replace(/\\/g, '/').replace(/\/+$/, '');
    return p.toLowerCase().startsWith(`${rp.toLowerCase()}/`);
  });
  if (owner) return owner.path;
  // 2) 不在任何根里（单文件模式）→ 用文档自己的父目录
  if (docPath) {
    const i = Math.max(docPath.lastIndexOf('\\'), docPath.lastIndexOf('/'));
    return i > 0 ? docPath.slice(0, i) : null;
  }
  // 3) 完全没有文档 → 退回当前根，再退回第一个根
  const fallback = roots.find((r) => r.id === activeRootId) ?? roots[0];
  return fallback?.path ?? null;
}

/**
 * 相对路径 → 绝对路径（纯函数版，基准目录由调用方给）。
 *
 * **分隔符必须跟着基准目录走，不能写死 `\`**（v3.2 跨平台移植的致命坑）：
 * 桌面端基准是 `D:\notes`，拼出来是 `D:\notes\图.png`；Android 上基准是
 * `/storage/emulated/0/notes`，若照样拼 `\` 会得到
 * `/storage/emulated/0/notes\图.png` —— POSIX 只认 `/`，这个字符串会被
 * 当成**一个**名字叫 `notes\图.png` 的目录项，于是 `ScopeGuard` 与
 * 文件系统都找不到它，所有本地图片 404。
 *
 * 判据与实现都收敛到 [`joinPath`]：Windows 绝对路径形如 `D:\...` 或
 * `D:/...`（盘符打头，不以 `/` 开头）用 `\`；POSIX 绝对路径必然以 `/`
 * 开头，用 `/`。这条判据不依赖 `navigator` 或构建期常量，Windows 桌面的
 * 行为（`base\ + tail`）一个字都没变。
 */
export function absPathIn(rootPath: string | null, rel: string): string {
  return joinPath(rootPath, rel);
}

/** 找出「这段相对路径应该相对于哪个目录」 */
export function useRootPath(): string | null {
  const roots = useWorkspaceStore((s) => s.roots);
  const activeRootId = useWorkspaceStore((s) => s.activeRootId);
  const docPath = useDocStore((s) => s.doc?.path ?? '');

  return useMemo(() => rootPathFor(docPath, roots, activeRootId), [docPath, roots, activeRootId]);
}

/** 相对路径 → 绝对路径 */
export function useAbsPath(): (rel: string) => string {
  const rootPath = useRootPath();
  return useCallback((rel: string) => absPathIn(rootPath, rel), [rootPath]);
}

/**
 * 相对路径 → 可加载的图片 URL。
 *
 * 管线交进来的 `rel` 是「相对文档所在目录」的，所以先转绝对路径，
 * 再过 `backend.assetUrl`。
 */
export function useAssetUrl(): (rel: string) => string {
  const abs = useAbsPath();
  return useCallback((rel: string) => backend.assetUrl(abs(rel)), [abs]);
}
