/**
 * 目录抽屉（v3.2 Android，规格书 §4.2）。
 *
 * 桌面侧栏在手机上完全没有位置 —— 400px 宽的屏幕要是再切 296px 给侧栏，
 * 正文只剩 104px。所以整个「文件树」变成从左侧滑出的抽屉。
 *
 * 三件事和桌面不一样，都是刻意的：
 *  1. **行高 48px 起**（桌面是 24px）：手指点 24px 的行必然点错邻居。
 *  2. **层级缩进上限 14px/层**、超过 4 层不再加深：手机上缩进到第 5 层时
 *     文件名已经被挤成「第…」，那种深度本来也该在桌面整理。
 *  3. **顶部胶囊筛选**（全部/未读/收藏）取代桌面的三档 + 勾选框：
 *     手机上放不下「只看有批注」这种第四档，而批注数在行尾已经有角标。
 *
 * 复用 `workspace.ts::buildDirTree` 与 store 里的 `collapsed` —— 折叠状态
 * 是用户对这份笔记库的空间记忆，桌面上折起来、手机上再打开同一份库时
 * 应该还是折着的。
 */

import { useMemo, useState } from 'react';

import type { FileEntry, ProgressRecord } from '@/backend';
import { Icon } from '@/components/Icon';
import { MobileSheet } from '@/features/mobile/MobileSheet';
import { useProgressStore } from '@/stores/progress';
import { buildDirTree, useWorkspaceStore, type DirTreeNode } from '@/stores/workspace';
import { stripMdExt } from '@/app/paths';

type Filter = 'all' | 'unread' | 'starred';

const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'unread', label: '未读' },
  { key: 'starred', label: '收藏' },
];

/** 手机上最多缩进 4 层，再深就并排（否则文件名被挤没） */
const MAX_INDENT_LEVEL = 4;
const INDENT_PER_LEVEL = 14;
const BASE_INDENT = 10;

function indentOf(depth: number): number {
  return BASE_INDENT + Math.min(depth, MAX_INDENT_LEVEL) * INDENT_PER_LEVEL;
}

/** 只按路径查进度就够：`filter` 判的是「这篇读过没有」，与文件本身无关 */
function matches(filter: Filter, pr: ProgressRecord | undefined): boolean {
  if (filter === 'unread') return pr?.read !== true;
  if (filter === 'starred') return pr?.starred === true;
  return true;
}

/** 子树里还剩不剩文件（筛选后整条空枝要藏掉，否则全是一堆空文件夹） */
function subtreeHas(node: DirTreeNode, filter: Filter, progress: Record<string, ProgressRecord>): boolean {
  for (const f of node.files) {
    if (matches(filter, progress[f.path])) return true;
  }
  for (const d of node.dirs) {
    if (subtreeHas(d, filter, progress)) return true;
  }
  return false;
}

interface RowProps {
  node: DirTreeNode;
  isRoot: boolean;
  filter: Filter;
  progress: Record<string, ProgressRecord>;
  collapsed: Record<string, true>;
  activePath: string | null;
  onToggleDir: (path: string) => void;
  onPickFile: (f: FileEntry) => void;
}

function Rows({
  node,
  isRoot,
  filter,
  progress,
  collapsed,
  activePath,
  onToggleDir,
  onPickFile,
}: RowProps): React.JSX.Element {
  const dirs = node.dirs.filter((d) => filter === 'all' || subtreeHas(d, filter, progress));
  const files = node.files.filter((f) => matches(filter, progress[f.path]));
  return (
    <>
      {dirs.map((d) => {
        const closed = !!collapsed[d.path];
        return (
          <div key={`d:${d.path}`} className="m-tree-group">
            <button
              type="button"
              className="m-tree-row m-tree-dir"
              style={{ paddingLeft: indentOf(isRoot ? 0 : d.depth) }}
              aria-expanded={!closed}
              onClick={() => onToggleDir(d.path)}
            >
              <span className="m-tree-arrow" aria-hidden="true">
                <Icon name={closed ? 'chevronRight' : 'chevronDown'} size={12} />
              </span>
              <span className="m-tree-name">{d.name}</span>
              <span className="m-tree-count">{d.totalFiles}</span>
            </button>
            {!closed && (
              <Rows
                node={d}
                isRoot={false}
                filter={filter}
                progress={progress}
                collapsed={collapsed}
                activePath={activePath}
                onToggleDir={onToggleDir}
                onPickFile={onPickFile}
              />
            )}
          </div>
        );
      })}
      {files.map((f) => {
        const pr = progress[f.path];
        const pct = Math.round(Math.max(0, Math.min(1, pr?.ratio ?? 0)) * 100);
        return (
          <button
            key={`f:${f.path}`}
            type="button"
            className={`m-tree-row m-tree-file${activePath === f.path ? ' on' : ''}`}
            style={{ paddingLeft: indentOf(isRoot ? 0 : node.depth + 1) }}
            aria-current={activePath === f.path ? 'page' : undefined}
            title={f.title ? `${f.title}\n${f.rel}` : f.rel}
            onClick={() => onPickFile(f)}
          >
            {/* 和文件夹行对齐用的占位：文件夹行有 20px 的折叠箭头 + 6px gap，
                文件行没有，于是同级的文件名会比文件夹名靠左 26px —— 实测
                截图里 `mobile-c` 对着 `deeper` 就是明显错位的。这里补一个同宽
                的空白块，两列名字就在同一条竖线上。 */}
            <span className="m-tree-arrow" aria-hidden="true" />
            <span className="m-tree-name">{f.isMd ? stripMdExt(f.name) : f.name}</span>
            {pr?.starred ? (
              <span className="m-tree-badge star" aria-label="已收藏">
                <Icon name="starFilled" size={11} />
              </span>
            ) : null}
            {pr?.read ? (
              <span className="m-tree-badge read" aria-label="已读完">
                ✓
              </span>
            ) : pct > 0 ? (
              <span className="m-tree-pct" aria-label={`已读 ${pct}%`}>
                <span className="m-tree-pct-fill" style={{ width: `${pct}%` }} />
              </span>
            ) : null}
          </button>
        );
      })}
    </>
  );
}

export interface MobileTreeDrawerProps {
  activePath: string | null;
  activeRootName: string;
  onPickFile: (f: FileEntry) => void;
  onClose: () => void;
  /** 底部「切换 / 管理笔记目录」 */
  onManageRoots: () => void;
}

export function MobileTreeDrawer({
  activePath,
  activeRootName,
  onPickFile,
  onClose,
  onManageRoots,
}: MobileTreeDrawerProps): React.JSX.Element {
  const files = useWorkspaceStore((s) => s.files);
  const sortBy = useWorkspaceStore((s) => s.sortBy);
  const collapsed = useWorkspaceStore((s) => s.collapsed);
  const toggleCollapse = useWorkspaceStore((s) => s.toggleCollapsed);
  const progress = useProgressStore((s) => s.map);
  const [filter, setFilter] = useState<Filter>('all');

  // `buildDirTree` 按 `files` 引用记忆化（`_treeCache`），屏内不会反复重建
  const tree = useMemo(() => buildDirTree(files, sortBy), [files, sortBy]);

  const total = files.length;
  const readCount = useMemo(
    () => files.filter((f) => progress[f.path]?.read === true).length,
    [files, progress],
  );

  return (
    <MobileSheet
      title="目录"
      variant="drawer"
      onClose={onClose}
      actions={
        <span className="m-sheet-meta">
          {readCount} / {total}
        </span>
      }
    >
      <div className="m-tree-root" aria-label={`当前笔记库：${activeRootName}`}>
        <Icon name="folderOpen" size={14} />
        <span className="m-tree-root-name">{activeRootName}</span>
      </div>

      <div className="m-chips m-chips--tight" role="group" aria-label="筛选">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            className={`m-chip${filter === f.key ? ' on' : ''}`}
            aria-pressed={filter === f.key}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="m-tree" role="tree" aria-label="笔记列表">
        {total === 0 && <p className="m-sheet-empty">这个笔记库里还没扫到笔记</p>}
        {total > 0 && (
          <Rows
            node={tree}
            isRoot
            filter={filter}
            progress={progress}
            collapsed={collapsed}
            activePath={activePath}
            onToggleDir={toggleCollapse}
            onPickFile={onPickFile}
          />
        )}
      </div>

      <footer className="m-sheet-foot">
        <button type="button" className="m-btn-ghost" onClick={onManageRoots}>
          切换 / 管理笔记目录
        </button>
      </footer>
    </MobileSheet>
  );
}
