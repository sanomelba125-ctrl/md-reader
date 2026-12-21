/**
 * R15-F2：副栏 store 的隔离铁律单测。
 *
 * 这一组测的不是「功能能不能用」，而是**它有没有污染主栏**。规格书 5.1
 * 把「副栏是纯阅读瞬态、不碰 `useDocStore` / `useTabsStore`」定成硬约束，
 * 起因是一个很具体的故障：用户并排对两篇笔记，回来发现主栏的当前文档
 * 被副栏换了、标签栏里多出 / 少了一条、阅读进度被覆盖。
 *
 * 所以每个用例都从 `useDocStore` / `useTabsStore` 的**完整快照**开始，
 * 操作完再逐字段比对 —— 只要有一个字段变了就说明越界了。
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { backend } from '@/backend';
import { useDocStore } from '@/stores/doc';
import {
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  __resetSplitForTest,
  mapScrollRatio,
  useSplitStore,
} from '@/stores/split';
import { useTabsStore } from '@/stores/tabs';

const ROOT_REL = 'r15split';

interface MockHooks {
  __setFile: (rel: string, content: string) => Promise<unknown>;
  __list: () => string[];
}
const hooks = backend as unknown as MockHooks;

/** 在 mock 后端造一篇能真读出来的 md，返回绝对路径 */
async function seed(name: string, content: string): Promise<string> {
  await hooks.__setFile(`${ROOT_REL}/${name}`, content);
  const abs = `D:\\mock-root\\${ROOT_REL}\\${name}`;
  // 真读一次确认路径算对了 —— 后面所有断言都建立在这个路径上
  await backend.docRead(abs);
  return abs;
}

/** 主栏 + 标签栏的完整状态快照（用来证明「没被动过」） */
function mainSnapshot(): string {
  const d = useDocStore.getState();
  const t = useTabsStore.getState();
  return JSON.stringify({
    docPath: d.doc?.path ?? null,
    relPath: d.relPath,
    editMode: d.editMode,
    unlocked: d.unlocked,
    tabs: t.tabs.map((x) => `${x.path}|${x.pinned ? 1 : 0}`),
    activeIndex: t.activeIndex,
    closedStack: t.closedStack.map((x) => x.path),
  });
}

beforeEach(() => {
  __resetSplitForTest();
  useDocStore.setState({ doc: null, relPath: null, editMode: false, unlocked: false });
  useTabsStore.setState({ tabs: [], activeIndex: -1, closedStack: [] });
});

describe('副栏打开与关闭（R15-F2）', () => {
  it('openSplit 把文档读进副栏，主栏与标签栏一个字段都不变', async () => {
    const a = await seed('甲.md', '# 甲\n\n甲正文\n');
    const b = await seed('乙.md', '# 乙\n\n乙正文\n');

    // 主栏先正常打开甲，让「主栏已有内容」这个前提成立
    useDocStore.setState({
      doc: { ...(await backend.docRead(a)) },
      relPath: `${ROOT_REL}/甲.md`,
    });
    useTabsStore.setState({
      tabs: [{ path: a, name: '甲.md', rel: `${ROOT_REL}/甲.md`, dirty: false }],
      activeIndex: 0,
    });
    const before = mainSnapshot();

    const ok = await useSplitStore.getState().openSplit(b, `${ROOT_REL}/乙.md`);

    expect(ok).toBe(true);
    const s = useSplitStore.getState();
    expect(s.doc?.path).toBe(b);
    expect(s.doc?.content).toContain('乙正文');
    expect(s.relPath).toBe(`${ROOT_REL}/乙.md`);
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();
    // 核心断言：主栏一个字都没动
    expect(mainSnapshot()).toBe(before);
  });

  it('读不到的文件只写 error，不抛异常、不动主栏', async () => {
    const a = await seed('丙.md', '# 丙\n');
    useDocStore.setState({
      doc: { ...(await backend.docRead(a)) },
      relPath: `${ROOT_REL}/丙.md`,
    });
    const before = mainSnapshot();

    const ok = await useSplitStore
      .getState()
      .openSplit(`D:\\mock-root\\${ROOT_REL}\\根本不存在.md`);

    expect(ok).toBe(false);
    const s = useSplitStore.getState();
    expect(s.doc).toBeNull();
    expect(s.error).toBeTruthy();
    expect(s.loading).toBe(false);
    expect(mainSnapshot()).toBe(before);
  });

  it('closeSplit 清空副栏；连点两篇时最后落地的是最后一次', async () => {
    const a = await seed('丁.md', '# 丁\n');
    const b = await seed('戊.md', '# 戊\n');

    const p1 = useSplitStore.getState().openSplit(a);
    const p2 = useSplitStore.getState().openSplit(b);
    await Promise.all([p1, p2]);
    // 令牌机制：先发的那次即使后落地也会被丢掉
    expect(useSplitStore.getState().doc?.path).toBe(b);

    useSplitStore.getState().closeSplit();
    expect(useSplitStore.getState().doc).toBeNull();
    expect(useSplitStore.getState().relPath).toBeNull();
  });
});

describe('分栏比例（R15-F2）', () => {
  it('比例被钳在 0.3–0.7，非法值被忽略', () => {
    const s = useSplitStore.getState();
    s.setRatio(0.9);
    expect(useSplitStore.getState().ratio).toBe(SPLIT_RATIO_MAX);
    s.setRatio(0.05);
    expect(useSplitStore.getState().ratio).toBe(SPLIT_RATIO_MIN);
    s.setRatio(0.42);
    expect(useSplitStore.getState().ratio).toBeCloseTo(0.42, 5);
    // NaN / Infinity 不该把比例毁掉
    s.setRatio(Number.NaN);
    s.setRatio(Number.POSITIVE_INFINITY);
    expect(useSplitStore.getState().ratio).toBeCloseTo(0.42, 5);
    // 恢复默认走 setRatio(0.5)，与双击中轴的行为一致
    s.setRatio(SPLIT_RATIO_DEFAULT);
    expect(useSplitStore.getState().ratio).toBe(SPLIT_RATIO_DEFAULT);
  });
});

describe('互换与路径同步（R15-F2）', () => {
  it('swapWithMain 把副栏提到主栏，主栏原来那篇落到副栏', async () => {
    const a = await seed('己.md', '# 己\n\n己正文\n');
    const b = await seed('庚.md', '# 庚\n\n庚正文\n');

    useDocStore.setState({
      doc: { ...(await backend.docRead(a)) },
      relPath: `${ROOT_REL}/己.md`,
    });
    useTabsStore.setState({
      tabs: [{ path: a, name: '己.md', rel: `${ROOT_REL}/己.md`, dirty: false }],
      activeIndex: 0,
    });
    await useSplitStore.getState().openSplit(b, `${ROOT_REL}/庚.md`);

    const ok = await useSplitStore.getState().swapWithMain();

    expect(ok).toBe(true);
    // 主栏换成乙（走的是正常的 useDocStore.open）
    expect(useDocStore.getState().doc?.path).toBe(b);
    // 副栏换成原来主栏那篇
    expect(useSplitStore.getState().doc?.path).toBe(a);
    expect(useSplitStore.getState().doc?.content).toContain('己正文');
  });

  it('renameSplitPath 只改路径、不改正文；不同路径调用无效', async () => {
    const a = await seed('辛.md', '# 辛\n\n辛正文\n');
    await useSplitStore.getState().openSplit(a, `${ROOT_REL}/辛.md`);

    const newPath = `D:\\mock-root\\${ROOT_REL}\\辛-改名.md`;
    useSplitStore.getState().renameSplitPath(a, newPath, `${ROOT_REL}/辛-改名.md`);

    const s = useSplitStore.getState();
    expect(s.doc?.path).toBe(newPath);
    expect(s.relPath).toBe(`${ROOT_REL}/辛-改名.md`);
    // 正文是从旧路径读出来的，改名不该重新读盘
    expect(s.doc?.content).toContain('辛正文');

    // 拿一个已经不匹配的旧路径再调一次：什么都不该变
    useSplitStore.getState().renameSplitPath(a, 'D:\\mock-root\\x.md', 'x.md');
    expect(useSplitStore.getState().doc?.path).toBe(newPath);
  });

  it('closeIfPath 只在路径匹配时关副栏（移入回收站用）', async () => {
    const a = await seed('壬.md', '# 壬\n');
    await useSplitStore.getState().openSplit(a, `${ROOT_REL}/壬.md`);

    // 不匹配：副栏必须留着
    useSplitStore.getState().closeIfPath(`D:\\mock-root\\${ROOT_REL}\\别.md`);
    expect(useSplitStore.getState().doc?.path).toBe(a);

    // 匹配：关掉
    useSplitStore.getState().closeIfPath(a);
    expect(useSplitStore.getState().doc).toBeNull();
  });
});

/*
 * R16-2：双栏滚动同步。
 *
 * 只测纯函数 `mapScrollRatio` 与 `syncScroll` 开关本身。真实滚动行为在
 * E2E 里验（jsdom 没有布局，`scrollHeight` 恒为 0，在这里断「滚了 600
 * 之后对方跟到哪」只能断出 0）。
 */
describe('滚动比例映射 mapScrollRatio（R16-2）', () => {
  it('同构文档：比例一一对应', () => {
    // 两栏都是 2000 内容 / 1000 视口 → 可滚 1000
    expect(mapScrollRatio(0, 2000, 1000, 2000, 1000)).toBe(0);
    expect(mapScrollRatio(500, 2000, 1000, 2000, 1000)).toBe(500);
    expect(mapScrollRatio(1000, 2000, 1000, 2000, 1000)).toBe(1000);
  });

  it('目标栏更长：按比例放大', () => {
    // 源可滚 1000，滚到一半 500 → 目标可滚 3000，应该到 1500
    expect(mapScrollRatio(500, 2000, 1000, 4000, 1000)).toBe(1500);
    // 滚到底 → 目标也到底
    expect(mapScrollRatio(1000, 2000, 1000, 4000, 1000)).toBe(3000);
  });

  it('目标栏更短：按比例缩小', () => {
    // 源可滚 3000，滚到 1500（一半）→ 目标可滚 1000，应该到 500
    expect(mapScrollRatio(1500, 4000, 1000, 2000, 1000)).toBe(500);
  });

  it('源栏内容比视口短（没得滚）：返回 0', () => {
    // 语义是「这条事件不该被用来同步」。返回 0 之后调用方自己那栏
    // 也没得滚，两处一致。
    expect(mapScrollRatio(0, 500, 1000, 4000, 1000)).toBe(0);
    expect(mapScrollRatio(123, 500, 1000, 4000, 1000)).toBe(0);
    // 正好相等也不行：max === 0
    expect(mapScrollRatio(0, 1000, 1000, 4000, 1000)).toBe(0);
  });

  it('目标栏内容比视口短：返回 0', () => {
    expect(mapScrollRatio(500, 2000, 1000, 500, 1000)).toBe(0);
    expect(mapScrollRatio(500, 2000, 1000, 1000, 1000)).toBe(0);
  });

  it('滚过头（弹性滚动 / 程序写了越界值）：夹到边界', () => {
    // macOS 的弹性滚动与某些合成事件会给出负数或超过 max 的值
    expect(mapScrollRatio(-50, 2000, 1000, 4000, 1000)).toBe(0);
    expect(mapScrollRatio(9999, 2000, 1000, 4000, 1000)).toBe(3000);
  });

  it('结果是整数（scrollTop 赋小数会被浏览器各自取整，两栏会慢慢走偏）', () => {
    const v = mapScrollRatio(1000, 4000, 1000, 3000, 1000);
    expect(Number.isInteger(v)).toBe(true);
    expect(v).toBe(667);
  });

  it('任一栏尺寸为 0（还没渲染完 / 已卸载）：返回 0，不抛', () => {
    expect(mapScrollRatio(100, 0, 0, 0, 0)).toBe(0);
    expect(mapScrollRatio(100, 2000, 1000, 0, 0)).toBe(0);
    expect(mapScrollRatio(0, 0, 1000, 4000, 1000)).toBe(0);
  });
});

describe('syncScroll 开关（R16-2）', () => {
  it('初值 false —— 开分栏默认不联动', () => {
    expect(useSplitStore.getState().syncScroll).toBe(false);
  });

  it('toggle 一次开、再一次关', () => {
    useSplitStore.getState().toggleSyncScroll();
    expect(useSplitStore.getState().syncScroll).toBe(true);
    useSplitStore.getState().toggleSyncScroll();
    expect(useSplitStore.getState().syncScroll).toBe(false);
  });

  it('关分栏不清 syncScroll —— 下次再开还是上次的选择', () => {
    /*
     * 这条是有意的：`syncScroll` 表示「我读对照文档时的习惯」，不是
     * 「这一对文档的状态」。每次开分栏都重置成 false 会让常用它的人
     * 每次都要重按一遍。
     */
    useSplitStore.getState().toggleSyncScroll();
    useSplitStore.getState().closeSplit();
    expect(useSplitStore.getState().syncScroll).toBe(true);
  });
});
