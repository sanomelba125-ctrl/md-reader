import { describe, expect, it } from 'vitest';
import { absPathIn, rootPathFor } from './assetUrl';
import type { RootInfo } from '@/backend';

/**
 * v3.2 跨平台移植（Phase 1 §3.3）。
 *
 * `absPathIn` 是「文档里一条相对路径 → 绝对路径」的唯一入口：
 * 图片 `![](x.png)`、内链 `[a](b.md)`、分栏副栏打开、粘贴图落盘后回填，
 * 全都走它。
 *
 * 旧实现是 `` `${rootPath}\${rel}` `` —— Windows 上没事（`D:/x\a.md`
 * Win32 解析得了），但 Android 根目录是 `/storage/emulated/0/notes`，
 * 拼出 `/storage/emulated/0/notes\x.png` 会被 POSIX 当成**一个**
 * 名字里带反斜杠的目录项，于是 `ScopeGuard` 与文件系统都找不到它，
 * **所有本地图片 404**。
 *
 * 规格书 §5.3 的第 2 条负向变异就是把它改回硬编码 `\` ——
 * 下面这几条必须变红，否则这道网形同虚设。
 */
describe('absPathIn', () => {
  it('POSIX 根拼出正斜杠路径（Android 上的关键路径）', () => {
    expect(absPathIn('/storage/emulated/0/notes', 'assets/图.png')).toBe(
      '/storage/emulated/0/notes/assets/图.png',
    );
    // 这里如果拼成 `/storage/emulated/0/notes\assets/图.png`，真机上永远 404
    expect(absPathIn('/storage/emulated/0/notes', 'assets/图.png')).not.toContain('\\');
  });

  it('POSIX 根 + rel 自带反斜杠也归一成正斜杠', () => {
    expect(absPathIn('/storage/emulated/0', 'notes\\assets\\a.png')).toBe(
      '/storage/emulated/0/notes/assets/a.png',
    );
  });

  it('Windows 根在拼接处用反斜杠（桌面零回归）', () => {
    // 注意：基准目录自身的分隔符保持原样（后端显示路径统一是 `D:/...`），
    // 只有**拼接处**与 `rel` 内的分隔符跟随平台 —— Win32 完全解析得了
    // `D:/notes\assets\图.png`。
    expect(absPathIn('D:/notes', 'assets/图.png')).toBe('D:/notes\\assets\\图.png');
    expect(absPathIn('D:\\notes', 'a/b.md')).toBe('D:\\notes\\a\\b.md');
  });

  it('根为空时直接返回 rel（单文件模式没有根）', () => {
    expect(absPathIn('', 'a.md')).toBe('a.md');
    expect(absPathIn(null, 'a/b.md')).toBe('a/b.md');
  });

  it('吃掉 rel 的前导分隔符，避免拼出双斜杠', () => {
    expect(absPathIn('/root', '/a.md')).toBe('/root/a.md');
    expect(absPathIn('/root/', '/a.md')).toBe('/root/a.md');
    expect(absPathIn('/root', '/a.md')).not.toContain('//');
  });
});

describe('rootPathFor', () => {
  const roots: RootInfo[] = [
    { id: 'r1', path: 'D:/notes', name: 'notes', fileCount: 3 },
    { id: 'r2', path: 'D:/work', name: 'work', fileCount: 1 },
  ];

  it('文档在某个根里时用那个根（不是当前激活根）', () => {
    expect(rootPathFor('D:/work/a.md', roots, 'r1')).toBe('D:/work');
    expect(rootPathFor('D:/notes/sub/b.md', roots, 'r2')).toBe('D:/notes');
  });

  it('文档在根外（单文件）时用文档自己的目录', () => {
    expect(rootPathFor('/tmp/single.md', roots, 'r1')).toBe('/tmp');
    expect(rootPathFor('D:/elsewhere/x/y.md', roots, 'r1')).toBe('D:/elsewhere/x');
  });

  it('没有文档时回落到激活根，再回落到第一个根', () => {
    expect(rootPathFor('', roots, 'r2')).toBe('D:/work');
    expect(rootPathFor('', roots, null)).toBe('D:/notes');
  });

  it('一个根都没有时：有文档就用它的父目录，没文档才返回 null', () => {
    // 单文件模式（拖进来一篇根外的笔记）必然走这条：没有根，但文档有位置，
    // 图片要相对文档自己的目录找，不能返回 null 让所有图片 404。
    expect(rootPathFor('D:/notes/a.md', [], null)).toBe('D:/notes');
    expect(rootPathFor('', [], null)).toBe(null);
  });
});
