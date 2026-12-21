/**
 * 全库批注的 Markdown 摘要（第十六轮 R16-1）。
 *
 * 「复制」与「导出」共用这一个函数：两处必须产出**逐字节相同**的文本，
 * 否则用户复制到的和导出到的不是同一份东西，对不上账时没人能判断谁错了。
 *
 * ## 为什么过滤后的分组由调用方传
 *
 * 面板上的「颜色筛选 + 关键词」把 `globalList` 筛成了 `groups`。这个函数
 * 只接收筛好的结果 —— 如果它自己再筛一遍，两处筛选逻辑迟早会分叉
 * （面板说 3 条、导出说 5 条，就是这么来的）。
 */

import type { Annotation } from '@/backend';
import { ANN_COLOR_NAME, type AnnColor } from './annotations';

/** 一个文件的批注分组（`AnnPanel` 里 `groups` 的形态） */
export interface GlobalAnnGroup {
  /** 文档绝对路径 */
  path: string;
  /** 该文档下要导出的批注（已按面板筛选条件过滤） */
  anns: Annotation[];
}

/** 导出时的元信息（写进标题下方，让「这份摘要是在什么条件下生成的」可追溯） */
export interface GlobalExportMeta {
  /** 当前颜色筛选的名字，如「粉」。`undefined` 表示没筛 */
  colorLabel?: string;
  /** 当前关键词 */
  query?: string;
}

/** 从绝对路径取文件名（不引入 node:path —— 浏览器里也没有） */
function fileNameOf(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/** 颜色键 → 中文名；未知颜色（老数据/手改库）原样显示，不丢信息 */
function colorLabelOf(color: string | undefined): string {
  const name = ANN_COLOR_NAME[color as AnnColor];
  return name ?? color ?? '未标记';
}

/**
 * 把批注正文按行拆开，每行加 `  > ` 前缀。
 *
 * 批注常常跨行（选中的是一整段）。如果直接把原文塞进列表项，第二行就会
 * 顶到最左边、渲染成一个独立段落，看起来像「另一条批注」。加上引用前缀后
 * 多行仍然属于同一条，且 Markdown 渲染出来是连续的引用块。
 */
function quoteLines(exact: string): string {
  const lines = exact.split(/\r?\n/);
  return lines.map((l) => `  > ${l}`).join('\n');
}

/**
 * 生成全库批注的 Markdown 摘要。
 *
 * 没有可导出的批注时返回空串 —— 调用方据此提示「没有可导出的批注」，
 * 而不是导出一个只有标题的空文件。
 */
export function formatGlobalAnnotationsMd(
  groups: GlobalAnnGroup[],
  meta: GlobalExportMeta = {},
): string {
  const usable = groups.filter((g) => g.anns.length > 0);
  if (usable.length === 0) return '';

  const total = usable.reduce((n, g) => n + g.anns.length, 0);
  const out: string[] = ['# 全库批注汇总', ''];

  // 元信息行：这份文件是在什么筛选条件下生成的
  const cond: string[] = [];
  if (meta.colorLabel) cond.push(`颜色：${meta.colorLabel}`);
  if (meta.query && meta.query.trim()) cond.push(`关键词：${meta.query.trim()}`);
  const condText = cond.length > 0 ? `（${cond.join('，')}）` : '';
  out.push(`> 共 ${total} 条批注，来自 ${usable.length} 篇文档${condText}`);
  out.push('');

  for (const g of usable) {
    out.push(`## ${fileNameOf(g.path)}`);
    out.push(`> 来源：\`${g.path}\``);
    out.push('');
    for (const a of g.anns) {
      out.push(`- **[${colorLabelOf(a.color)}]**`);
      out.push(quoteLines(a.exact));
      const note = a.note.trim();
      if (note) out.push(`  - 备注：${note}`);
      out.push('');
    }
  }

  // 去掉最后多出来的空行，但保留结尾换行（POSIX 文本文件习惯）
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return `${out.join('\n')}\n`;
}
