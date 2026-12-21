/**
 * 批注绑定到文档生命周期（审计 P1-4）的单测。
 *
 * 这里盯的是「换文档时批注列表有没有跟着换」这件小事——
 * 它以前只在 `App.tsx::handleOpenFile` 一处做了，其它入口全漏，
 * 表现成「批注时有时无」。所以这份测试的重点不是加载本身，
 * 而是**三条容易漏的路径**：
 *   1. 切到另一篇文档，列表必须换成新文档的（不能残留上一篇）
 *   2. 没有文档时（null / 空串），列表必须清空
 *   3. 快速连开两个文件时，先发出的响应晚到**不能**覆盖后发的
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { backend } from '@/backend';
import { bindDocAnnotations, fetchOrphans, resetAnnotationBinding } from '@/features/annotations/bind';
import { useAnnStore } from '@/stores/annotations';

const DOC_A = 'D:/p14/a.md';

/** mock 后端是单例，用同一个 path 反复加会累积，所以每次换新路径 */
let round = 0;
function uniqueDoc(tag: string): string {
  round += 1;
  return `D:/p14/${tag}-${round}.md`;
}

async function seed(path: string, exact: string): Promise<void> {
  await backend.annAdd(path, { exact, note: '' });
}

describe('bindDocAnnotations', () => {
  beforeEach(() => {
    resetAnnotationBinding();
    useAnnStore.setState({ list: [], orphanIds: new Set<string>(), editingId: null, error: null });
  });

  it('把批注列表切到目标文档', async () => {
    await seed(DOC_A, '甲的批注');
    await bindDocAnnotations(DOC_A);
    expect(useAnnStore.getState().list.map((a) => a.exact)).toEqual(['甲的批注']);
  });

  it('切到另一篇文档时替换列表而不是叠加', async () => {
    const a = uniqueDoc('a');
    const b = uniqueDoc('b');
    await seed(a, '甲');
    await seed(b, '乙一');
    await seed(b, '乙二');

    await bindDocAnnotations(a);
    expect(useAnnStore.getState().list.map((x) => x.exact)).toEqual(['甲']);

    await bindDocAnnotations(b);
    expect(useAnnStore.getState().list.map((x) => x.exact)).toEqual(['乙一', '乙二']);
  });

  it('没有文档时清空列表与孤儿集合', async () => {
    await seed(DOC_A, '甲');
    await bindDocAnnotations(DOC_A);
    expect(useAnnStore.getState().list.length).toBeGreaterThan(0);

    // 关掉文档：必须清空，否则 Reader 会拿旧列表去新正文里找位置，
    // 画出根本不存在的高亮。
    await bindDocAnnotations(null);
    expect(useAnnStore.getState().list).toEqual([]);
    expect(useAnnStore.getState().orphanIds.size).toBe(0);
  });

  it('空字符串等同于没有文档', async () => {
    await seed(DOC_A, '甲');
    await bindDocAnnotations(DOC_A);

    await bindDocAnnotations('   ');
    expect(useAnnStore.getState().list).toEqual([]);
  });

  it('先发出的请求晚到时不会覆盖后发的文档', async () => {
    const a = uniqueDoc('slow');
    const b = uniqueDoc('fast');
    await seed(a, '旧的');
    await seed(b, '新的');

    // 让 a 的查询慢下来，模拟「点了 A 立刻又点 B」
    const orig = backend.annList;
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    backend.annList = async (path: string) => {
      if (path === a) await gateA;
      return orig(path);
    };

    try {
      const slow = bindDocAnnotations(a);
      await bindDocAnnotations(b); // B 先落地
      expect(useAnnStore.getState().list.map((x) => x.exact)).toEqual(['新的']);

      releaseA();
      await slow; // A 的响应现在才回来，但 token 已经过期

      expect(useAnnStore.getState().list.map((x) => x.exact)).toEqual(['新的']);
    } finally {
      backend.annList = orig;
    }
  });

  it('加载失败时不把列表搞成半截状态', async () => {
    const orig = backend.annList;
    backend.annList = async () => {
      throw new Error('库挂了');
    };
    try {
      await bindDocAnnotations(uniqueDoc('boom'));
      // catch 里返回 []，列表是空的但不会留异常
      expect(useAnnStore.getState().list).toEqual([]);
    } finally {
      backend.annList = orig;
    }
  });
});

describe('fetchOrphans', () => {
  it('成功时返回计数与条目，error 为 null', async () => {
    const r = await fetchOrphans();
    expect(r.error).toBeNull();
    expect(typeof r.count).toBe('number');
    expect(Array.isArray(r.items)).toBe(true);
  });

  it('失败时给出错误信息，而不是假装没有孤儿', async () => {
    const orig = backend.relinkOrphans;
    backend.relinkOrphans = async () => {
      throw new Error('读库失败');
    };
    try {
      const r = await fetchOrphans();
      // 关键：error 必须有值。设置页靠它决定「不显示这一块」，
      // 而不是显示「0 条孤儿」骗用户已经干净了。
      expect(r.error).toBe('读库失败');
      expect(r.count).toBe(0);
    } finally {
      backend.relinkOrphans = orig;
    }
  });
});
