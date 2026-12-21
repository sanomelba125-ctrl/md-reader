/**
 * 深链接与历史导航测试（F15）。
 */

import { describe, expect, it } from 'vitest';

import { NavHistory, buildShareUrl, decodeDeepLink, encodeDeepLink } from '@/app/deeplink';

describe('深链接编码', () => {
  it('文件 + 锚点', () => {
    const s = encodeDeepLink({ file: 'notes/a.md', anchor: 'sec1' });
    expect(s).toContain('file=');
    expect(s).toContain('anchor=sec1');
  });

  it('只有文件', () => {
    const s = encodeDeepLink({ file: 'a.md', anchor: '' });
    expect(s).toBe('#file=a.md');
  });

  it('中文路径会被编码', () => {
    const s = encodeDeepLink({ file: '笔记/中文.md', anchor: '' });
    expect(s).not.toContain('中文');
    const d = decodeDeepLink(s);
    expect(d?.file).toBe('笔记/中文.md');
  });

  it('空链接返回空串', () => {
    expect(encodeDeepLink({ file: '', anchor: '' })).toBe('');
  });
});

describe('深链接解码', () => {
  it('往返一致', () => {
    const link = { file: 'a/b.md', anchor: '标题一' };
    expect(decodeDeepLink(encodeDeepLink(link))).toEqual(link);
  });

  it('兼容老格式 #section-id', () => {
    const d = decodeDeepLink('#my-section');
    expect(d?.anchor).toBe('my-section');
    expect(d?.file).toBe('');
  });

  it('空 hash 返回 null', () => {
    expect(decodeDeepLink('')).toBeNull();
    expect(decodeDeepLink('#')).toBeNull();
  });

  it('无参数返回 null', () => {
    expect(decodeDeepLink('#foo=bar')).toBeNull();
  });

  it('带 # 前缀能解析', () => {
    expect(decodeDeepLink('#file=x.md')?.file).toBe('x.md');
  });
});

describe('buildShareUrl', () => {
  it('包含 origin 与 hash', () => {
    const u = buildShareUrl({ file: 'a.md', anchor: 's' });
    expect(u).toContain('file=a.md');
  });
});

describe('NavHistory', () => {
  it('初始不能后退也不能前进', () => {
    const h = new NavHistory();
    expect(h.canBack()).toBe(false);
    expect(h.canForward()).toBe(false);
    expect(h.current()).toBeNull();
  });

  it('push 后能后退', () => {
    const h = new NavHistory();
    h.push({ file: 'a.md', anchor: '' });
    h.push({ file: 'b.md', anchor: '' });
    expect(h.canBack()).toBe(true);
    expect(h.current()?.file).toBe('b.md');
    expect(h.back()?.file).toBe('a.md');
    expect(h.canForward()).toBe(true);
    expect(h.forward()?.file).toBe('b.md');
  });

  it('重复 push 相同位置不产生新记录', () => {
    const h = new NavHistory();
    h.push({ file: 'a.md', anchor: '' });
    h.push({ file: 'a.md', anchor: '' });
    expect(h.size()).toBe(1);
  });

  it('后退后再 push 会丢弃前向分支', () => {
    const h = new NavHistory();
    h.push({ file: 'a.md', anchor: '' });
    h.push({ file: 'b.md', anchor: '' });
    h.back();
    h.push({ file: 'c.md', anchor: '' });
    expect(h.size()).toBe(2);
    expect(h.current()?.file).toBe('c.md');
    expect(h.canForward()).toBe(false);
  });

  it('超出上限时丢弃最老的', () => {
    const h = new NavHistory(3);
    for (let i = 0; i < 6; i++) h.push({ file: `f${i}.md`, anchor: '' });
    expect(h.size()).toBe(3);
    expect(h.current()?.file).toBe('f5.md');
  });

  it('reset 清空', () => {
    const h = new NavHistory();
    h.push({ file: 'a.md', anchor: '' });
    h.reset();
    expect(h.size()).toBe(0);
    expect(h.current()).toBeNull();
  });

  it('锚点不同算不同位置', () => {
    const h = new NavHistory();
    h.push({ file: 'a.md', anchor: 'x' });
    h.push({ file: 'a.md', anchor: 'y' });
    expect(h.size()).toBe(2);
    expect(h.back()?.anchor).toBe('x');
  });
});
