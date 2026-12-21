/**
 * `formatGlobalAnnotationsMd` 的单测（第十六轮 R16-1）。
 *
 * 这个函数是「复制」与「导出」的唯一产出点，所以断言要盯死两件事：
 *   1. 内容完整（每条批注、每段备注、每个来源路径都在）
 *   2. 只输出传进来的那批（筛选结果不能被绕过）
 */

import { describe, expect, it } from 'vitest';

import type { Annotation } from '@/backend';
import { formatGlobalAnnotationsMd } from './exportGlobal';

type AnnColor = Annotation['color'];

/** 造一条批注（只关心导出用到的字段） */
function ann(
  id: string,
  path: string,
  exact: string,
  note = '',
  color: AnnColor = 'yellow',
): Annotation {
  return {
    id,
    path,
    exact,
    prefix: '',
    suffix: '',
    start: 0,
    lineHint: 0,
    note,
    color,
    createdAt: '2026-01-01 00:00:00',
    updatedAt: '2026-01-01 00:00:00',
  };
}

describe('formatGlobalAnnotationsMd', () => {
  it('没有批注时返回空串（调用方据此提示，而不是导出空文件）', () => {
    expect(formatGlobalAnnotationsMd([])).toBe('');
    // 分组存在但全空，同样算「没有」
    expect(formatGlobalAnnotationsMd([{ path: 'D:/a/甲.md', anns: [] }])).toBe('');
  });

  it('输出标题、总数、每个文件的来源路径与每条批注', () => {
    const md = formatGlobalAnnotationsMd([
      { path: 'D:/notes/甲.md', anns: [ann('a1', 'D:/notes/甲.md', '第一段', '我的备注', 'pink')] },
      { path: 'D:/notes/乙.md', anns: [ann('b1', 'D:/notes/乙.md', '第二段', '', 'green')] },
    ]);
    expect(md).toContain('# 全库批注汇总');
    expect(md).toContain('共 2 条批注，来自 2 篇文档');
    // 分组头用文件名，来源行用完整路径（两者都要有，缺一个就没法回溯）
    expect(md).toContain('## 甲.md');
    expect(md).toContain('## 乙.md');
    expect(md).toContain('`D:/notes/甲.md`');
    // 颜色用中文名
    expect(md).toContain('**[粉]**');
    expect(md).toContain('**[绿]**');
    // 有备注才写备注行，没备注不能写一个空的
    expect(md).toContain('- 备注：我的备注');
    expect(md.match(/备注：/g)?.length).toBe(1);
  });

  it('只输出传进来的那批：筛选结果不能被绕过', () => {
    // 模拟「面板上只勾了粉色」：黄色那条压根不在参数里
    const md = formatGlobalAnnotationsMd([
      { path: 'D:/n/甲.md', anns: [ann('a1', 'D:/n/甲.md', '粉色的那句', '', 'pink')] },
    ]);
    expect(md).toContain('粉色的那句');
    expect(md).not.toContain('黄色的那句');
    expect(md).toContain('共 1 条批注');
  });

  it('元信息写进引用行（颜色 / 关键词），没筛就不出现空括号', () => {
    const withMeta = formatGlobalAnnotationsMd(
      [{ path: 'D:/n/甲.md', anns: [ann('a1', 'D:/n/甲.md', 'x', '', 'pink')] }],
      { colorLabel: '粉', query: ' 复习 ' },
    );
    expect(withMeta).toContain('（颜色：粉，关键词：复习）');

    const noMeta = formatGlobalAnnotationsMd([
      { path: 'D:/n/甲.md', anns: [ann('a1', 'D:/n/甲.md', 'x')] },
    ]);
    expect(noMeta).not.toContain('（');
  });

  it('多行批注每行都带引用前缀，不会断开成另一条', () => {
    const md = formatGlobalAnnotationsMd([
      { path: 'D:/n/甲.md', anns: [ann('a1', 'D:/n/甲.md', '第一行\n第二行')] },
    ]);
    expect(md).toContain('  > 第一行\n  > 第二行');
    // 只应出现一个列表项（多行属于同一条）
    expect(md.match(/^- \*\*/gm)?.length).toBe(1);
  });
});
