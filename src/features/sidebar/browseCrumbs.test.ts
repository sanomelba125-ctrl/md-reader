/**
 * 面包屑切分的单元测试（第七轮 Phase 3）。
 *
 * 为什么值得单测：这段逻辑只在「用户点了本机标签」时才跑，人工验证一次就
 * 只知道一个路径切对了没有；而盘符、UNC、尾斜杠、正反斜杠混写这四种输入
 * 各有两个方向（切得对 / 切完能不能真的读回来），手点验不完。
 */

import { describe, expect, it } from 'vitest';

import { crumbsOf } from '@/features/sidebar/browseCrumbs';

describe('crumbsOf', () => {
  it('空路径只给出「此电脑」', () => {
    expect(crumbsOf('')).toEqual([{ name: '此电脑', path: '' }]);
  });

  it('普通绝对路径逐级切开，盘符段带反斜杠', () => {
    expect(crumbsOf('D:\\a\\b')).toEqual([
      { name: '此电脑', path: '' },
      { name: 'D:', path: 'D:\\' },
      { name: 'a', path: 'D:\\a' },
      { name: 'b', path: 'D:\\a\\b' },
    ]);
  });

  it('盘符的 path 必须是 D:\\ 而不是 D:', () => {
    // Windows 上 `fs_browse_dir("D:")` 是「D 盘的当前目录」，会随 cwd 漂移。
    const [, drive] = crumbsOf('D:\\a');
    expect(drive?.path).toBe('D:\\');
    expect(drive?.path).not.toBe('D:');
  });

  it('尾斜杠不会切出空段', () => {
    expect(crumbsOf('D:\\a\\b\\').map((c) => c.name)).toEqual(['此电脑', 'D:', 'a', 'b']);
  });

  it('正斜杠混写也能正确切开', () => {
    expect(crumbsOf('D:/a/b').map((c) => c.path)).toEqual(['', 'D:\\', 'D:\\a', 'D:\\a\\b']);
  });

  it('只有盘符时是两段', () => {
    expect(crumbsOf('D:\\')).toEqual([
      { name: '此电脑', path: '' },
      { name: 'D:', path: 'D:\\' },
    ]);
  });

  it('UNC 路径保留双反斜杠前缀', () => {
    const cs = crumbsOf('\\\\server\\share\\dir');
    expect(cs.map((c) => c.name)).toEqual(['此电脑', 'server', 'share', 'dir']);
    expect(cs[1]?.path).toBe('\\\\server');
    expect(cs[2]?.path).toBe('\\\\server\\share');
    expect(cs[3]?.path).toBe('\\\\server\\share\\dir');
  });

  it('每段的 path 都是下一段 path 的前缀（面包屑可以逐级回退）', () => {
    const cs = crumbsOf('D:\\sample\\notes');
    for (let i = 2; i < cs.length; i += 1) {
      expect(cs[i]?.path.startsWith(cs[i - 1]?.path ?? '')).toBe(true);
    }
  });
});
