/**
 * 移动端元信息卡的内容（规格书 §4.2「点击文档名弹信息卡」）。
 *
 * 单独一个文件而不是塞在 `MobileTopBar.tsx` 里，是因为
 * `react-refresh/only-export-components` 要求「组件文件只导出组件」——
 * 混着导出普通函数会让 Fast Refresh 在开发时整棵重挂。
 */

import type { DocRead, FileEntry, RootInfo } from '@/backend';
import { formatBytes } from '@/app/format';

/** 按中文阅读速度估：400 字/分钟（低于英文的 200 词/分钟换算值，宁可高估） */
const CHARS_PER_MINUTE = 400;

export function readingMinutes(text: string): number {
  const chars = text.replace(/\s+/g, '').length;
  return Math.max(1, Math.round(chars / CHARS_PER_MINUTE));
}

export function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export interface DocInfoRow {
  key: string;
  value: string;
}

export function docInfoRows(
  doc: DocRead,
  relPath: string | null,
  root: RootInfo | undefined,
  files: FileEntry[],
): DocInfoRow[] {
  const rows: DocInfoRow[] = [];
  rows.push({ key: '文件', value: fileNameOf(doc.path) });
  rows.push({
    key: '位置',
    value:
      root && relPath ? `${root.name} / ${relPath}` : root ? root.name : '单文件（工作区外）',
  });
  rows.push({
    key: '字数',
    value: `${doc.content.replace(/\s+/g, '').length.toLocaleString('zh-CN')} 字`,
  });
  rows.push({ key: '预计阅读', value: `${readingMinutes(doc.content)} 分钟` });
  rows.push({ key: '大小', value: formatBytes(doc.size) });
  rows.push({ key: '编码', value: `${doc.encoding.toUpperCase()} · ${doc.eol.toUpperCase()}` });

  // 同库文件数：只在真的有工作区时才算（单文件模式下这个数字没有意义）
  const rootSlash = root ? `${root.path.replace(/\\/g, '/')}/` : '';
  const siblings = root
    ? files.filter((f) => f.path.replace(/\\/g, '/').startsWith(rootSlash)).length
    : 0;
  if (siblings > 0) rows.push({ key: '本库共', value: `${siblings} 篇笔记` });

  return rows;
}
