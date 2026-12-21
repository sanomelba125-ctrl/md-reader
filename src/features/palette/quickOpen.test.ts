/**
 * 快速打开评分测试（N02）。
 */

import { describe, expect, it } from 'vitest';

import type { FileEntry } from '@/backend';
import { fuzzyMatch, quickOpen, scoreMatch, toPinyinInitials } from '@/features/palette/quickOpen';

function entry(rel: string, title = ''): FileEntry {
  const name = rel.split('/').pop() ?? rel;
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  return {
    path: `D:\\ws\\${rel.replace(/\//g, '\\')}`,
    rel,
    name,
    dir,
    size: 100,
    mtime: 1,
    title,
    isMd: true,
    ext: 'md',
  };
}

describe('fuzzyMatch', () => {
  it('子序列匹配', () => {
    expect(fuzzyMatch('abc', 'aabbcc')).toEqual([0, 2, 4]);
  });

  it('不匹配返回 null', () => {
    expect(fuzzyMatch('xyz', 'abc')).toBeNull();
  });

  it('空查询匹配一切', () => {
    expect(fuzzyMatch('', 'abc')).toEqual([]);
  });

  it('大小写不敏感', () => {
    expect(fuzzyMatch('ABC', 'xxabc')).not.toBeNull();
  });

  it('中文匹配', () => {
    expect(fuzzyMatch('笔记', 'Week1_Java笔记')).not.toBeNull();
  });
});

describe('scoreMatch', () => {
  it('开头命中分数更高', () => {
    const a = scoreMatch('ab', 'abc', [0, 1]);
    const b = scoreMatch('ab', 'xxab', [2, 3]);
    expect(a).toBeGreaterThan(b);
  });

  it('连续命中比分散高', () => {
    const cont = scoreMatch('ab', 'abxxxx', [0, 1]);
    const spread = scoreMatch('ab', 'axbxxx', [0, 2]);
    expect(cont).toBeGreaterThan(spread);
  });

  it('短串比长串分高（同命中）', () => {
    const short = scoreMatch('a', 'ab', [0]);
    const long = scoreMatch('a', 'abcdefghij', [0]);
    expect(short).toBeGreaterThan(long);
  });
});

describe('toPinyinInitials', () => {
  it('常见复习材料词', () => {
    expect(toPinyinInitials('复习记录')).toBe('fxjl');
  });

  it('非中文原样保留', () => {
    expect(toPinyinInitials('abc')).toBe('abc');
  });

  it('混合', () => {
    const r = toPinyinInitials('Week笔记');
    expect(r.startsWith('Week')).toBe(true);
  });
});

describe('quickOpen', () => {
  const files = [
    entry('Week1_Java基础与集合_笔记.md', 'Week 1 · Java 基础与集合'),
    entry('Week2_MySQL_笔记.md', 'Week 2 · MySQL'),
    entry('notes/JVM从零开讲.md', 'JVM 从零开讲'),
    entry('从这里开始.md', '从这里开始'),
    entry('复习记录.md', '复习记录'),
  ];

  it('空查询返回全部（限量）', () => {
    expect(quickOpen('', files).length).toBe(5);
  });

  it('文件名子序列匹配', () => {
    const r = quickOpen('jvm', files);
    expect(r[0]?.entry.name).toContain('JVM');
  });

  it('文件名优先于路径', () => {
    const r = quickOpen('mysql', files);
    expect(r[0]?.entry.name).toContain('MySQL');
  });

  it('中文查询', () => {
    const r = quickOpen('复习', files);
    expect(r[0]?.entry.name).toContain('复习');
  });

  it('拼音首字母能命中', () => {
    const r = quickOpen('fxjl', files);
    expect(r[0]?.entry.name).toContain('复习记录');
  });

  it('无匹配返回空', () => {
    expect(quickOpen('zzzzz', files)).toEqual([]);
  });

  it('limit 生效', () => {
    expect(quickOpen('', files, 2).length).toBe(2);
  });

  it('标题也能命中', () => {
    const r = quickOpen('从零开讲', files);
    expect(r[0]?.entry.name).toContain('JVM');
  });
});
