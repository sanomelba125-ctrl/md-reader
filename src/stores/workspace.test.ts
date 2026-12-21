/**
 * P1-6：扫描模式与命名工作区的 store 行为。
 *
 * 这两块以前是「后端有、Store 有、界面没有」—— 也就是审计说的
 * 「补全规格缺失的两个前端 UI 入口」。UI 本身的正确性靠 E2E 验，
 * 这里守住 store 层的四件事：
 *   1. `setMode` 真的持久化（下次启动要能读回来）
 *   2. `deleteWorkspace` 不会把当前工作区删掉（后端拒绝，store 不能吞）
 *   3. `workspaceDelete` 之后列表会刷新
 *   4. `mode` 的恢复发生在任何 `refresh()` 之前
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { backend, type FileEntry } from '@/backend';

import { allDirPaths, buildDirTree, useWorkspaceStore } from './workspace';

interface MockHooks {
  __setFile(path: string, content: string): void;
  __list(): string[];
}

const hooks = backend as unknown as MockHooks;

/** 记下所有 `uiSet` 调用（`scanMode` 的持久化就是走这条通道） */
const uiSets: Array<[string, unknown]> = [];

beforeEach(async () => {
  uiSets.length = 0;
  const origSet = backend.uiSet.bind(backend);
  vi.spyOn(backend, 'uiSet').mockImplementation(async (k, v) => {
    uiSets.push([k, v]);
    return origSet(k, v);
  });
  // 每个用例从干净状态起步：批量重置会牵扯到别的测试，这里只重置关心的字段
  useWorkspaceStore.setState({
    mode: 'md',
    roots: [],
    files: [],
    activeRootId: null,
    workspaces: [],
    activeWorkspaceId: null,
    missingRoots: [],
    error: null,
    loading: false,
  });
  hooks.__setFile('p16/笔记.md', '# 笔记\n\n正文\n');
});

describe('扫描模式的持久化（P1-6）', () => {
  it('切到「全部文件」会把选择写进 uiSet', async () => {
    await useWorkspaceStore.getState().setMode('all');
    expect(useWorkspaceStore.getState().mode).toBe('all');
    expect(uiSets.some(([k, v]) => k === 'scanMode' && v === 'all')).toBe(true);
  });

  it('切回「仅 Markdown」同样写库（不能只写一次就以为记住了）', async () => {
    await useWorkspaceStore.getState().setMode('all');
    uiSets.length = 0;
    await useWorkspaceStore.getState().setMode('md');
    expect(uiSets.some(([k, v]) => k === 'scanMode' && v === 'md')).toBe(true);
  });

  it('库里存着 all 时，init() 会在建索引之前把模式恢复成 all', async () => {
    await backend.uiSet('scanMode', 'all');
    // init() 会走完整启动流程；这里只关心 mode 是否被恢复
    await useWorkspaceStore.getState().init();
    expect(useWorkspaceStore.getState().mode).toBe('all');
    // 恢复之后不该被后续任何步骤写回 md
    expect(uiSets.filter(([k]) => k === 'scanMode').every(([, v]) => v === 'all')).toBe(true);
  });

  it('库里存着脏值（比如 true）时当成没有，退回默认的 md', async () => {
    await backend.uiSet('scanMode', true);
    await useWorkspaceStore.getState().init();
    expect(useWorkspaceStore.getState().mode).toBe('md');
  });
});

describe('命名工作区的删除（P1-6）', () => {
  it('另存为能造出第二个工作区（saveWorkspace 只会改名，不能拿来新建）', async () => {
    // 「另存为」是把当前根目录组复制一份出去，没有根就没有可复制的东西，
    // 后端会直接拒掉 —— 所以先加一个根。
    const info = await backend.rootAdd('D:\\mock-root\\p16');
    useWorkspaceStore.setState({ roots: [info], activeRootId: info.id });

    await useWorkspaceStore.getState().saveWorkspace('项目甲');
    const first = useWorkspaceStore.getState().activeWorkspaceId;
    expect(first).toBeTruthy();
    // 另存为**新**工作区：必须多出一条，且当前指针移过去
    await useWorkspaceStore.getState().createWorkspace('项目乙');
    const second = useWorkspaceStore.getState().activeWorkspaceId;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    const ids = useWorkspaceStore.getState().workspaces.map((w) => w.id);
    expect(ids).toContain(first);
    expect(ids).toContain(second);
    expect(ids.length).toBeGreaterThanOrEqual(2);

    // 删掉「项目甲」——它不是当前工作区，应该成功
    const ok = await useWorkspaceStore.getState().deleteWorkspace(first as string);
    expect(ok).toBe(true);
    expect(useWorkspaceStore.getState().workspaces.some((w) => w.id === first)).toBe(false);
  });

  it('删当前正在用的工作区会被拒，错误如实冒上来', async () => {
    await useWorkspaceStore.getState().saveWorkspace('唯一的工作区');
    const cur = useWorkspaceStore.getState().activeWorkspaceId;
    expect(cur).toBeTruthy();
    await expect(
      useWorkspaceStore.getState().deleteWorkspace(cur as string),
    ).rejects.toThrow(/先切换到别的/);
    // 被拒之后它还在，当前工作区指针也没被改
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(cur);
    expect(useWorkspaceStore.getState().workspaces.some((w) => w.id === cur)).toBe(true);
  });

  it('删不存在的工作区返回 false 而不是抛错（重复点击不该炸）', async () => {
    await expect(useWorkspaceStore.getState().deleteWorkspace('no-such-ws')).resolves.toBe(false);
  });
});

describe('命名工作区与根目录组的绑定（P1-6）', () => {
  it('保存工作区会把当前的根一起存进去', async () => {
    const info = await backend.rootAdd('D:\\mock-root\\p16');
    useWorkspaceStore.setState({ roots: [info], activeRootId: info.id });
    const saved = await backend.workspaceSave('带根的工作区');
    expect(saved.roots.length).toBe(1);
    expect(saved.roots[0]?.path).toContain('p16');
  });

  it('切到别的工作区之后，roots 变成目标那组的根', async () => {
    // 关键前提（对应 `commands::persist_workspace`）：**加根/删根都会立刻
    // 同步到当前工作区**。所以「加一个根」不可能只改一个工作区 —— 要让两组
    // 根不同，只能在其中一个工作区里**删**根。
    const a = await backend.rootAdd('D:\\mock-root\\p16');
    useWorkspaceStore.setState({ roots: [a], activeRootId: a.id });
    await backend.workspaceCreate('甲组');

    const b = await backend.rootAdd('D:\\mock-root\\p16b');
    useWorkspaceStore.setState({ roots: [a, b], activeRootId: b.id });
    await backend.workspaceCreate('乙组');

    // 此时甲乙都是 [a, b]。切到甲组并删掉 b —— 甲组落库成 [a]，乙组仍是 [a, b]。
    const jia0 = (await backend.workspaceList()).find((w) => w.name === '甲组');
    expect(jia0).toBeTruthy();
    await useWorkspaceStore.getState().switchWorkspace(jia0!.id);
    await backend.rootRemove(b.id);

    const list = await backend.workspaceList();
    const jia = list.find((w) => w.name === '甲组');
    const yi = list.find((w) => w.name === '乙组');
    expect(jia && yi).toBeTruthy();
    expect(jia!.roots.length).toBe(1);
    expect(yi!.roots.length).toBe(2);

    // 切到甲组：一个根
    const r = await useWorkspaceStore.getState().switchWorkspace(jia!.id);
    expect(r.roots.length).toBe(1);
    expect(useWorkspaceStore.getState().roots.length).toBe(1);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(jia!.id);

    // 切到乙组：两个根（切回来不能丢）
    const r2 = await useWorkspaceStore.getState().switchWorkspace(yi!.id);
    expect(r2.roots.length).toBe(2);
    expect(useWorkspaceStore.getState().roots.length).toBe(2);
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(yi!.id);
  });
});

/**
 * R7-3：多级目录树。
 *
 * 这一段守的是「文件树不再拍平」这件事本身 —— 审计 §1.1 第三个缺口。
 * `groupFiles` 时代 `a/b/c.md` 只产出一行 `dir: 'a/b'`，三层结构在界面上
 * 就是三个互不相干的文件夹；`buildDirTree` 必须真的建出三层节点，
 * 而且折叠父目录时要能连带子目录一起消失（靠 `totalFiles` 与层级关系）。
 */
describe('多级目录树 buildDirTree（R7-3）', () => {
  /** 造一个最小 FileEntry：只有 `rel`/`name`/`dir` 参与建树 */
  const fe = (rel: string, isMd = true): FileEntry => {
    const segs = rel.split('/');
    const name = segs[segs.length - 1] ?? rel;
    return {
      path: `D:/mock-root/r73/${rel}`,
      rel,
      name,
      dir: segs.slice(0, -1).join('/'),
      size: 100,
      mtime: 1_700_000_000,
      title: name,
      isMd,
      ext: isMd ? 'md' : 'png',
    };
  };

  it('三层嵌套会建出三个目录节点，而不是一行 "a/b"', () => {
    const t = buildDirTree([fe('a/b/c.md')]);
    expect(t.dirs.length).toBe(1);
    expect(t.dirs[0]?.name).toBe('a');
    expect(t.dirs[0]?.path).toBe('a');
    expect(t.dirs[0]?.dirs.length).toBe(1);
    expect(t.dirs[0]?.dirs[0]?.name).toBe('b');
    expect(t.dirs[0]?.dirs[0]?.path).toBe('a/b');
    expect(t.dirs[0]?.dirs[0]?.files.length).toBe(1);
    expect(t.dirs[0]?.dirs[0]?.files[0]?.name).toBe('c.md');
  });

  it('每一层的 totalFiles 都是整棵子树的计数（折叠父目录也要显示数）', () => {
    const t = buildDirTree([
      fe('a/b/c.md'),
      fe('a/d.md'),
      fe('a/b/e.md'),
      fe('root.md'),
    ]);
    expect(t.totalFiles).toBe(4);
    expect(t.dirs[0]?.totalFiles).toBe(3);
    expect(t.dirs[0]?.dirs[0]?.totalFiles).toBe(2);
  });

  it('目录与文件分别按名称排序（中文走 zh 排序）', () => {
    const t = buildDirTree([fe('b.md'), fe('a.md'), fe('乙/1.md'), fe('甲/2.md')]);
    expect(t.files.map((f) => f.name)).toEqual(['a.md', 'b.md']);
    expect(t.dirs.map((d) => d.name)).toEqual(['甲', '乙']);
  });

  it('depth 逐层加一，根是 0', () => {
    const t = buildDirTree([fe('a/b/c.md')]);
    expect(t.depth).toBe(0);
    expect(t.dirs[0]?.depth).toBe(1);
    expect(t.dirs[0]?.dirs[0]?.depth).toBe(2);
  });

  it('同一个 files 引用会命中原对象（否则每次渲染都是新树，Zustand 会死循环）', () => {
    const files = [fe('a/b/c.md')];
    const t1 = buildDirTree(files);
    const t2 = buildDirTree(files);
    expect(t2).toBe(t1);
    // 换了引用就必须重建，不能串味
    const files2 = [fe('x/y.md')];
    expect(buildDirTree(files2)).not.toBe(t1);
    expect(buildDirTree(files2).dirs[0]?.name).toBe('x');
  });

  it('空列表给出空根', () => {
    const t = buildDirTree([]);
    expect(t.totalFiles).toBe(0);
    expect(t.dirs.length).toBe(0);
    expect(t.files.length).toBe(0);
  });

  it('allDirPaths 收集所有非根目录路径（供「全部折叠」）', () => {
    const t = buildDirTree([fe('a/b/c.md'), fe('a/d.md'), fe('e/f.md')]);
    expect(allDirPaths(t).sort()).toEqual(['a', 'a/b', 'e']);
  });
});

/**
 * R7-3：`collapseAll` 必须折叠**每一层**目录。
 *
 * 老实现用 `new Set(files.map(f => f.dir))` —— 只拿到「含文件的完整目录名」，
 * 于是 `a/b/c.md` 只折 `a/b`，中间层 `a` 折不着。换成多级树之后，
 * 一个只含子目录、自己不含文件的层（`a` 就是）会永远展着。
 */
describe('全部折叠 collapseAll（R7-3）', () => {
  it('会折叠中间层目录，不只是含文件的那一层', async () => {
    const fe = (rel: string): FileEntry => {
      const segs = rel.split('/');
      return {
        path: `D:/mock-root/r73/${rel}`,
        rel,
        name: segs[segs.length - 1] ?? rel,
        dir: segs.slice(0, -1).join('/'),
        size: 1,
        mtime: 1,
        title: rel,
        isMd: true,
        ext: 'md',
      };
    };
    useWorkspaceStore.setState({ files: [fe('a/b/c.md')], collapsed: {} });
    useWorkspaceStore.getState().collapseAll();
    const c = useWorkspaceStore.getState().collapsed;
    expect(c['a']).toBe(true);
    expect(c['a/b']).toBe(true);
  });
});

/**
 * R15-U3：`expandDirs` 只展开传进来的目录。
 *
 * 它服务两个场景：切文档时自动把那一篇的祖先链展开（文件树「跟着当前
 * 文档走」），以及点侧栏的靶心按钮手动定位。两个场景都**不能顺手展开
 * 用户自己折叠的其他分支** —— 那等于把用户整理好的树结构冲掉。
 */
describe('按需展开 expandDirs（R15-U3）', () => {
  const fe = (rel: string): FileEntry => {
    const segs = rel.split('/');
    return {
      path: `D:/mock-root/r15/${rel}`,
      rel,
      name: segs[segs.length - 1] ?? rel,
      dir: segs.slice(0, -1).join('/'),
      size: 1,
      mtime: 1,
      title: rel,
      isMd: true,
      ext: 'md',
    };
  };

  it('只摘掉指定目录的折叠标记，其他目录原样保留', () => {
    useWorkspaceStore.setState({
      files: [fe('甲/乙/丙.md'), fe('丁/戊.md')],
      collapsed: { 甲: true, '甲/乙': true, 丁: true },
    });
    useWorkspaceStore.getState().expandDirs(['甲', '甲/乙']);
    const c = useWorkspaceStore.getState().collapsed;
    expect(c['甲']).toBeUndefined();
    expect(c['甲/乙']).toBeUndefined();
    // 丁 不在入参里，必须还是折着的
    expect(c['丁']).toBe(true);
  });

  it('本来就展着的目录不产生新状态（不写盘、不触发多余渲染）', () => {
    useWorkspaceStore.setState({ files: [fe('甲/乙.md')], collapsed: { 丁: true } });
    const before = useWorkspaceStore.getState().collapsed;
    useWorkspaceStore.getState().expandDirs(['甲', '甲/乙']);
    // 对象引用没变 = 没有 setState —— 否则每次切文档都会重渲染整棵树
    expect(useWorkspaceStore.getState().collapsed).toBe(before);
  });

  it('传空数组是空操作', () => {
    useWorkspaceStore.setState({ files: [fe('甲/乙.md')], collapsed: { 甲: true } });
    const before = useWorkspaceStore.getState().collapsed;
    useWorkspaceStore.getState().expandDirs([]);
    expect(useWorkspaceStore.getState().collapsed).toBe(before);
    expect(useWorkspaceStore.getState().collapsed['甲']).toBe(true);
  });
});

/**
 * R7 Phase 5 / BUG-05：`rescanRoot` 只能扫一遍。
 *
 * 修之前的实现是「先 `setActiveRoot(id)`（= 不带 maxDepth 的**全量**扫描）
 * 再补一次 `maxDepth: N` 的扫描」，两次都对同一批文件跑完。用户点「只扫
 * 前 3 层」的意思正是「别把整个大目录翻一遍」，而那段代码照样翻了 ——
 * 大目录保护只在扫完之后才生效。
 *
 * 这里的判据是**调用次数**和**参数**，不是耗时：耗时在快机器上必然通过、
 * 在慢机器上必然失败，也证明不了「只扫一次」这件事。
 */
describe('重扫大目录只扫一遍（R7 / BUG-05）', () => {
  it('rescanRoot 只调一次 treeScan，且把 maxDepth 透传下去', async () => {
    useWorkspaceStore.setState({
      roots: [],
      files: [],
      activeRootId: null,
      loading: false,
      error: null,
    });

    const calls: Array<{ rootId: string; maxDepth?: number }> = [];
    const orig = backend.treeScan.bind(backend);
    const spy = vi.spyOn(backend, 'treeScan').mockImplementation(async (args) => {
      calls.push({ rootId: args.rootId, maxDepth: args.maxDepth });
      return orig(args);
    });
    try {
      const info = await useWorkspaceStore
        .getState()
        .rescanRoot('D:\\mock-root\\r7-maxdepth', { maxDepth: 3 });
      expect(info).not.toBeNull();

      expect(calls.length, `应当只扫一次，实际扫了 ${calls.length} 次`).toBe(1);
      expect(calls[0]?.maxDepth).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('不传 maxDepth 时不会凭空造一个深度限制', async () => {
    useWorkspaceStore.setState({
      roots: [],
      files: [],
      activeRootId: null,
      loading: false,
      error: null,
    });

    const calls: Array<{ maxDepth?: number }> = [];
    const orig = backend.treeScan.bind(backend);
    const spy = vi.spyOn(backend, 'treeScan').mockImplementation(async (args) => {
      calls.push({ maxDepth: args.maxDepth });
      return orig(args);
    });
    try {
      await useWorkspaceStore.getState().rescanRoot('D:\\mock-root\\r7-nodepth', {});
      expect(calls.length).toBe(1);
      expect(calls[0]?.maxDepth).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

