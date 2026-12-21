/**
 * 多标签 store 的「死标签」处理（审计 Phase 3 / P2-2 衍生）。
 *
 * 起因是一个真实场景：用户的 session 里留着几个早就删掉的临时文件
 * （各种自建夹具）。启动时如果恢复出来的活动标签正好是死掉的那个，
 * `backend.docRead()` 抛错，旧代码直接 `close()` 掉阅读区 ——
 * 用户重开应用看到一片空白，以为「笔记全没了」，其实一条没少。
 *
 * 这里守三条不变量：
 *   1. `restore()` 遇到死标签要跳过、继续找能读的，不能留空
 *   2. `closeTab()` 关掉当前文档时，邻居死了也要继续找
 *   3. `setActive()` 点到死标签要摘掉它并换到能读的那个
 *
 * 顺带守住「所有标签都死了」时的收尾：标签栏清空、阅读区留空，
 * 但绝不能抛出未捕获异常。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { backend } from '@/backend';
import { useDocStore } from '@/stores/doc';
import { useTabsStore, type Tab } from '@/stores/tabs';
import { useWorkspaceStore } from '@/stores/workspace';

/**
 * mock 后端的测试钩子（`src/backend/mock.ts` 里的 `__setFile`）。
 *
 * 单例 `backend` 的静态类型是 `Backend`，钩子不在接口里，所以这里收窄一次。
 * 用它而不是 `createMockBackend()` 新建实例：本测试盯的是 store，
 * store 只认 `@/backend` 导出的那个单例。
 */
interface MockHooks {
  __setFile: (rel: string, content: string) => Promise<unknown>;
  __list: () => string[];
}
const hooks = backend as unknown as MockHooks;

const ROOT_REL = 'p22';

/** 在 mock 后端的根里造一个真的读得出来的文件，返回它的 Tab */
async function liveTab(name: string): Promise<Tab> {
  const rel = `${ROOT_REL}/${name}`;
  await hooks.__setFile(rel, `# ${name}\n\n正文。\n`);
  const path = `D:\\mock-root\\${rel.replace(/\//g, '\\')}`;
  const d = await backend.docRead(path); // 确认真的读得到
  return { path: d.path, rel, name, dirty: false };
}

/** 一个磁盘上不存在的标签 */
function deadTab(name: string): Tab {
  return { path: `D:\\p22-gone\\${name}`, rel: name, name, dirty: false };
}

describe('死标签不会把阅读区弄空', () => {
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeIndex: -1 });
    useDocStore.setState({ doc: null, relPath: '', dirty: false, editMode: false, unlocked: false });
  });

  it('restore 跳过死标签，读到后面的活标签', async () => {
    const live = await liveTab('alive.md');
    const dead = deadTab('已删除的笔记甲.md');
    // session 里放着 [死, 活]，且 activeIndex 指向死的那一个
    await backend.sessionSet({
      tabs: [
        { path: dead.path, rel: dead.rel, name: dead.name },
        { path: live.path, rel: live.rel, name: live.name },
      ],
      activeIndex: 0,
    });

    await useTabsStore.getState().restore();

    // 阅读区必须有内容，且是那篇能读的
    expect(useDocStore.getState().doc?.path).toBe(live.path);
    // 死标签被摘掉，只剩活的
    expect(useTabsStore.getState().tabs.map((t) => t.path)).toEqual([live.path]);
    expect(useTabsStore.getState().activeIndex).toBe(0);
  });

  it('restore 遇到所有标签都死了：清空标签栏但不抛', async () => {
    const a = deadTab('a.md');
    const b = deadTab('b.md');
    await backend.sessionSet({
      tabs: [
        { path: a.path, rel: a.rel, name: a.name },
        { path: b.path, rel: b.rel, name: b.name },
      ],
      activeIndex: 1,
    });

    await expect(useTabsStore.getState().restore()).resolves.toBeUndefined();

    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(useTabsStore.getState().activeIndex).toBe(-1);
    expect(useDocStore.getState().doc).toBeNull();
  });

  it('restore 时活动标签本身就能读：不为了剪枝去读别的文件', async () => {
    const live = await liveTab('alive2.md');
    const dead = deadTab('a.md');
    await backend.sessionSet({
      tabs: [
        { path: dead.path, rel: dead.rel, name: dead.name },
        { path: live.path, rel: live.rel, name: live.name },
      ],
      activeIndex: 1,
    });

    await useTabsStore.getState().restore();
    expect(useDocStore.getState().doc?.path).toBe(live.path);
    // 惰性剪枝：活动标签一次就读到了，就不再去碰别的文件。
    // 启动时把 20 个标签全读一遍会白等磁盘，而点过去时再摘也不迟
    // （那条路径由下面 `setActive` 的用例守着）。
    expect(useTabsStore.getState().tabs).toHaveLength(2);
  });

  it('closeTab 关掉当前文档时，邻居死了就继续往前找', async () => {
    const keep = await liveTab('keep.md');
    const closing = await liveTab('closing.md');
    useTabsStore.setState({
      tabs: [closing, deadTab('gone.md'), keep],
      activeIndex: 0,
    });
    useDocStore.setState({
      doc: {
        path: closing.path,
        content: '# closing\n',
        mtime: 0,
        mtimeMs: 0,
        hash: '',
        size: 10,
        encoding: 'utf-8',
        eol: 'lf',
        bom: false,
        tasks: [],
        standalone: true,
        lossy: false,
      },
      relPath: closing.rel,
      dirty: false,
      editMode: false,
    });

    await useTabsStore.getState().closeTab(closing.path);

    // 不能因为邻居是死的就清空阅读区
    expect(useDocStore.getState().doc?.path).toBe(keep.path);
    expect(useTabsStore.getState().tabs.map((t) => t.path)).toEqual([keep.path]);
  });

  it('setActive 点到死标签：摘掉它并换到能读的那个', async () => {
    const live = await liveTab('target.md');
    const dead = deadTab('dead.md');
    useTabsStore.setState({
      tabs: [live, dead],
      activeIndex: 0,
    });
    useDocStore.setState({ doc: null });

    useTabsStore.getState().setActive(1);
    // setActive 内部是异步的，等它落定
    await new Promise((r) => setTimeout(r, 400));

    expect(useTabsStore.getState().tabs.map((t) => t.path)).toEqual([live.path]);
    expect(useDocStore.getState().doc?.path).toBe(live.path);
  });

  it('关掉最后一个标签时保留阅读区内容', async () => {
    const only = await liveTab('only.md');
    useTabsStore.setState({ tabs: [only], activeIndex: 0 });
    useDocStore.setState({
      doc: {
        path: only.path,
        content: '# only\n',
        mtime: 0,
        mtimeMs: 0,
        hash: '',
        size: 8,
        encoding: 'utf-8',
        eol: 'lf',
        bom: false,
        tasks: [],
        standalone: true,
        lossy: false,
      },
      relPath: only.rel,
      dirty: false,
      editMode: false,
    });

    await useTabsStore.getState().closeTab(only.path);

    // 标签栏空了，但文章还在读 —— 用户按 Ctrl+W 不该把正在看的弄丢
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(useTabsStore.getState().activeIndex).toBe(-1);
    expect(useDocStore.getState().doc?.path).toBe(only.path);
  });
});

/**
 * 第三轮审计 P0-1：独立文件授权的生命周期吊销。
 *
 * 后端 `file_allow_standalone` 是只增不减的白名单 —— 打开过桌面上的某篇
 * md，那篇 md 所在目录就一直对 `asset://` 开放到进程结束。这些用例守住
 * 「关掉引用它的最后一个标签就收回」这条契约。
 */
describe('关掉标签会收回独立文件授权', () => {
  /** 记录 `fileRevokeStandalone` 的调用，用来断言吊销真的发生了 */
  let revoked: string[] = [];
  const original = backend.fileRevokeStandalone;

  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeIndex: -1 });
    useDocStore.setState({ doc: null, relPath: '', dirty: false, editMode: false, unlocked: false });
    revoked = [];
    backend.fileRevokeStandalone = async (p: string) => {
      revoked.push(p);
      return true;
    };
  });

  // 恢复真实实现，免得污染同进程里其它测试文件（vitest 默认同文件共享模块）
  afterEach(() => {
    backend.fileRevokeStandalone = original;
  });

  it('关掉当前文档的最后一个引用 → 吊销', async () => {
    const t = await liveTab('revoke-a.md');
    useTabsStore.setState({ tabs: [t], activeIndex: 0 });
    useDocStore.setState({ doc: null });

    await useTabsStore.getState().closeTab(t.path);
    // 吊销是 fire-and-forget 的，等一个微任务周期
    await new Promise((r) => setTimeout(r, 50));

    expect(revoked).toContain(t.path);
  });

  it('阅读区还显示着这篇文档 → 先不吊销（图片还得能看）', async () => {
    const t = await liveTab('revoke-b.md');
    useTabsStore.setState({ tabs: [t], activeIndex: 0 });
    // 关掉最后一个标签时阅读区保留正文，所以此刻 doc.path 仍是它
    useDocStore.setState({
      doc: {
        path: t.path,
        content: '# b\n',
        mtime: 0,
        mtimeMs: 0,
        hash: '',
        size: 4,
        encoding: 'utf-8',
        eol: 'lf',
        bom: false,
        tasks: [],
        standalone: true,
        lossy: false,
      },
      relPath: t.rel,
      dirty: false,
      editMode: false,
    });

    await useTabsStore.getState().closeTab(t.path);
    await new Promise((r) => setTimeout(r, 50));

    expect(revoked).not.toContain(t.path);
  });

  it('closeAll 会吊销所有标签的独立文件授权', async () => {
    const a = await liveTab('revoke-c.md');
    const b = await liveTab('revoke-d.md');
    useTabsStore.setState({ tabs: [a, b], activeIndex: 0 });
    useDocStore.setState({ doc: null });

    useTabsStore.getState().closeAll();
    await new Promise((r) => setTimeout(r, 100));

    expect(revoked).toContain(a.path);
    expect(revoked).toContain(b.path);
  });

  it('closeOthers 只吊销被关掉的那些', async () => {
    const keep = await liveTab('revoke-keep.md');
    const gone = await liveTab('revoke-gone.md');
    useTabsStore.setState({ tabs: [keep, gone], activeIndex: 0 });
    useDocStore.setState({ doc: null });

    useTabsStore.getState().closeOthers(keep.path);
    await new Promise((r) => setTimeout(r, 100));

    expect(revoked).toContain(gone.path);
    expect(revoked).not.toContain(keep.path);
  });

  /**
   * R6-6（第六轮）：`closeOthers` 以前只改 `tabs`，**从不切换阅读区正文**。
   *
   * 现场：当前正在看的是 A（独立单文件），用户右键 B 选「关闭其他标签」。
   * 旧代码把 A 的标签删了，但 `doc` 还停在 A 上 ——
   *   1. 界面上出现「标签栏空了/只剩 B，正文却是 A」的错位；
   *   2. 紧接着的 `releaseStandaloneIfUnused(A)` 看到 `doc.path === A`
   *      就当成「还有引用」直接 return，A 的目录授权永远留着。
   *
   * 上面那条用例把 `doc` 设成 `null`，恰好绕过缺陷；这条必须让 `doc`
   * 指向**被关掉的那篇**，并且保留的那个标签是能读出来的活文件。
   */
  it('closeOthers 会把正文切到保留的那个（关掉的正是当前显示的那篇）', async () => {
    const keep = await liveTab('revoke-keep2.md');
    const closing = await liveTab('revoke-gone2.md');
    useTabsStore.setState({ tabs: [closing, keep], activeIndex: 0 });
    useDocStore.setState({
      doc: {
        path: closing.path,
        content: '# closing\n',
        mtime: 0,
        mtimeMs: 0,
        hash: '',
        size: 10,
        encoding: 'utf-8',
        eol: 'lf',
        bom: false,
        tasks: [],
        standalone: true,
        lossy: false,
      },
      relPath: closing.rel,
      dirty: false,
      editMode: false,
    });

    useTabsStore.getState().closeOthers(keep.path);
    await new Promise((r) => setTimeout(r, 200));

    // 1) 正文必须换成保留的那篇（旧代码这里仍是 closing）
    expect(useDocStore.getState().doc?.path).toBe(keep.path);
    // 2) 于是授权才能真正收回（旧代码因 doc 仍指向它而跳过）
    expect(revoked).toContain(closing.path);
    expect(revoked).not.toContain(keep.path);
    expect(useTabsStore.getState().tabs.map((t) => t.path)).toEqual([keep.path]);
  });

  /**
   * 保留的那篇**就是**当前正文时不能重新读盘 —— 那会把编辑器里
   * 未保存的输入和滚动位置一起冲掉。这条钉住 `needSwitch` 的判据。
   */
  it('closeOthers 保留的正是当前文档时不重新读盘', async () => {
    const keep = await liveTab('revoke-keep3.md');
    const gone = await liveTab('revoke-gone3.md');
    useTabsStore.setState({ tabs: [keep, gone], activeIndex: 0 });
    // 手工塞一个带标记的 content：如果被 docRead 覆盖掉，标记就没了
    useDocStore.setState({
      doc: {
        path: keep.path,
        content: '# MARKER 不该被覆盖\n',
        mtime: 0,
        mtimeMs: 0,
        hash: '',
        size: 10,
        encoding: 'utf-8',
        eol: 'lf',
        bom: false,
        tasks: [],
        standalone: true,
        lossy: false,
      },
      relPath: keep.rel,
      dirty: false,
      editMode: false,
    });

    useTabsStore.getState().closeOthers(keep.path);
    await new Promise((r) => setTimeout(r, 200));

    expect(useDocStore.getState().doc?.content).toContain('MARKER');
    expect(revoked).toContain(gone.path);
    expect(revoked).not.toContain(keep.path);
  });

  /**
   * 第四轮审计 P1-2 的现场复现。
   *
   * 上面三条用例全都把 `doc` 设成 `null`，恰好**绕过了**真正的缺陷：
   * 真实场景里用户关的通常正是正在看的那篇，此刻 `doc.path === path`，
   * 旧代码在 `readInto` 之前就调 `releaseStandaloneIfUnused` →
   * 「当前正文仍显示它」算一份引用 → 直接 return，**授权一次都没收回**。
   *
   * 所以这条必须让 `doc` 指向被关掉的标签，并且还有一个活标签可以切过去。
   */
  it('关掉的正是当前显示的那篇 → 切走之后仍然收回授权', async () => {
    const closing = await liveTab('revoke-current.md');
    const next = await liveTab('revoke-next.md');
    useTabsStore.setState({ tabs: [closing, next], activeIndex: 0 });
    useDocStore.setState({
      doc: {
        path: closing.path,
        content: '# current\n',
        mtime: 0,
        mtimeMs: 0,
        hash: '',
        size: 10,
        encoding: 'utf-8',
        eol: 'lf',
        bom: false,
        tasks: [],
        standalone: true,
        lossy: false,
      },
      relPath: closing.rel,
      dirty: false,
      editMode: false,
    });

    await useTabsStore.getState().closeTab(closing.path);
    await new Promise((r) => setTimeout(r, 100));

    // 正文换人了
    expect(useDocStore.getState().doc?.path).toBe(next.path);
    // 于是授权必须收回（旧代码这里一次都不会调）
    expect(revoked).toContain(closing.path);
  });
});

/**
 * 第四轮审计 P1-2 的前端另一半：`readInto` 绕过了 `doc.open()`，
 * `ownerRootId` 曾经只有 `open()` 会写，于是切标签后反链面板拿着
 * 上一个根去查当前文档的反链，永远是空的。
 */
describe('切标签会更新 ownerRootId', () => {
  const ROOT_PATH = 'D:\\mock-root';

  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeIndex: -1 });
    useDocStore.setState({ doc: null, relPath: '', dirty: false, editMode: false, unlocked: false });
    useWorkspaceStore.setState({
      roots: [{ id: 'root-a', path: ROOT_PATH, name: 'root-a', fileCount: 3 }],
      activeRootId: 'root-a',
      files: [],
    });
  });

  afterEach(() => {
    useWorkspaceStore.setState({ roots: [], activeRootId: null, files: [] });
  });

  it('readInto 会把 ownerRootId 算成这份文件真正所属的根', async () => {
    const t = await liveTab('owner-a.md');
    useTabsStore.setState({ tabs: [t], activeIndex: 0 });
    // 故意先塞一个错的，证明是 readInto 改对的
    useDocStore.setState({ ownerRootId: 'root-stale' });

    useTabsStore.getState().setActive(0);
    await new Promise((r) => setTimeout(r, 400));

    expect(useDocStore.getState().doc?.path).toBe(t.path);
    expect(useDocStore.getState().ownerRootId).toBe('root-a');
  });

  it('根对不上（文件不在任何根里）时置 null，而不是留旧值', async () => {
    // 造一个不在 mock-root 下的文件：mock 后端只认 mock-root 前缀，
    // 所以这里直接手工塞 doc，模拟「独立打开的单文件」
    const t = await liveTab('owner-b.md');
    useWorkspaceStore.setState({ roots: [], activeRootId: null, files: [] });
    useTabsStore.setState({ tabs: [t], activeIndex: 0 });
    useDocStore.setState({ ownerRootId: 'root-stale' });

    useTabsStore.getState().setActive(0);
    await new Promise((r) => setTimeout(r, 400));

    expect(useDocStore.getState().ownerRootId).toBeNull();
  });
});

/**
 * 新标签的落位（R11-S4）。
 *
 * 这里守的是一个**真的发生过**的顺序错误：`openTab` 一开始写成「插在最后一个
 * 固定标签之后」，用 `lastPinned + 1` 当下标 —— 一个固定标签都没有时
 * `lastPinned` 是 -1，`at` 就成了 0，于是新标签落到**最前面**。
 * 用户看到的是「开第二篇之后标签栏变成 `a.md README.md`」，且活动标签在左边。
 */
describe('新标签排在哪里', () => {
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeIndex: -1, closedStack: [] });
    useDocStore.setState({ doc: null, relPath: '', dirty: false, editMode: false, unlocked: false });
  });

  it('没有固定标签时追加到末尾（不是插到最前）', () => {
    const s = useTabsStore.getState();
    s.openTab('D:\\mock-root\\p22\\one.md', 'p22/one.md', 'one.md');
    s.openTab('D:\\mock-root\\p22\\two.md', 'p22/two.md', 'two.md');
    s.openTab('D:\\mock-root\\p22\\three.md', 'p22/three.md', 'three.md');

    expect(useTabsStore.getState().tabs.map((t) => t.name)).toEqual([
      'one.md',
      'two.md',
      'three.md',
    ]);
    expect(useTabsStore.getState().activeIndex).toBe(2);
  });

  it('有固定标签时排在固定区之后（固定永远最左）', () => {
    const s = useTabsStore.getState();
    s.openTab('D:\\mock-root\\p22\\pinned.md', 'p22/pinned.md', 'pinned.md');
    s.togglePin('D:\\mock-root\\p22\\pinned.md');
    s.openTab('D:\\mock-root\\p22\\normal.md', 'p22/normal.md', 'normal.md');

    const tabs = useTabsStore.getState().tabs;
    expect(tabs.map((t) => t.name)).toEqual(['pinned.md', 'normal.md']);
    expect(tabs[0]?.pinned).toBe(true);
    expect(useTabsStore.getState().activeIndex).toBe(1);
  });

  it('固定一个靠后的标签后，它被挪到固定区末尾，活动项仍指着它', () => {
    const s = useTabsStore.getState();
    s.openTab('D:\\mock-root\\p22\\a.md', 'p22/a.md', 'a.md');
    s.openTab('D:\\mock-root\\p22\\b.md', 'p22/b.md', 'b.md');
    s.setActive(1);
    s.togglePin('D:\\mock-root\\p22\\b.md');

    const st = useTabsStore.getState();
    // 只剩一个固定标签，它自然是最左
    expect(st.tabs.map((t) => t.name)).toEqual(['b.md', 'a.md']);
    expect(st.activeIndex).toBe(0);
    expect(st.tabs[st.activeIndex]?.name).toBe('b.md');
  });
});

/**
 * 第十五轮 F1：文件在磁盘上改名后，标签也要跟着改。
 *
 * 三个「不能动」的东西：
 *  1. `pinned` —— 用户钉住的是「这一篇」，不是那个文件名；
 *  2. `dirty` —— 改名期间可能有未保存修改，抹掉会出现「界面说已保存、
 *     编辑器里还有草稿」的双重事实；
 *  3. 顺序与 `activeIndex` —— 改名不该让标签在栏里跳来跳去。
 *
 * 另外 `closedStack` 里那条旧路径也要改，否则 `Ctrl+Shift+T` 恢复出来的是
 * 一个已经不存在的文件。
 */
describe('重命名文件时同步标签（R15-F1）', () => {
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeIndex: -1, closedStack: [] });
    useDocStore.setState({ doc: null, relPath: '', dirty: false, editMode: false, unlocked: false });
  });

  it('原地改 path/rel/name，固定态与顺序都不动', () => {
    const s = useTabsStore.getState();
    s.openTab('D:\\mock-root\\p22\\pinned.md', 'p22/pinned.md', 'pinned.md');
    s.togglePin('D:\\mock-root\\p22\\pinned.md');
    s.openTab('D:\\mock-root\\p22\\a.md', 'p22/a.md', 'a.md');
    s.openTab('D:\\mock-root\\p22\\b.md', 'p22/b.md', 'b.md');
    // b 是当前标签（openTab 之后 activeIndex 指到新开的那条）
    const ok = useTabsStore
      .getState()
      .renameTab('D:\\mock-root\\p22\\b.md', 'D:\\mock-root\\p22\\B2.md', 'p22/B2.md', 'B2.md');

    expect(ok).toBe(true);
    const st = useTabsStore.getState();
    expect(st.tabs.map((t) => t.name)).toEqual(['pinned.md', 'a.md', 'B2.md']);
    expect(st.tabs.map((t) => t.pinned)).toEqual([true, undefined, undefined]);
    expect(st.tabs[2]?.path).toBe('D:\\mock-root\\p22\\B2.md');
    expect(st.tabs[2]?.rel).toBe('p22/B2.md');
    expect(st.activeIndex).toBe(2);
  });

  it('脏标记跟着走（不能因为改名就把未保存改没了）', () => {
    const s = useTabsStore.getState();
    s.openTab('D:\\mock-root\\p22\\d.md', 'p22/d.md', 'd.md');
    s.setDirty('D:\\mock-root\\p22\\d.md', true);
    useTabsStore
      .getState()
      .renameTab('D:\\mock-root\\p22\\d.md', 'D:\\mock-root\\p22\\d2.md', 'p22/d2.md', 'd2.md');

    expect(useTabsStore.getState().tabs[0]?.dirty).toBe(true);
  });

  it('标签栏里没有这条路径时返回 false，且什么都不改', () => {
    useTabsStore.getState().openTab('D:\\mock-root\\p22\\x.md', 'p22/x.md', 'x.md');
    const before = JSON.stringify(useTabsStore.getState().tabs);
    const ok = useTabsStore
      .getState()
      .renameTab('D:\\mock-root\\p22\\nope.md', 'D:\\mock-root\\p22\\n2.md', 'p22/n2.md', 'n2.md');
    expect(ok).toBe(false);
    expect(JSON.stringify(useTabsStore.getState().tabs)).toBe(before);
  });

  it('最近关掉的栈里那条旧路径也一起改（Ctrl+Shift+T 不能恢复出不存在的文件）', () => {
    const s = useTabsStore.getState();
    s.openTab('D:\\mock-root\\p22\\r.md', 'p22/r.md', 'r.md');
    // 造一条 closedStack：直接 setState 比真去关一遍（关标签要读盘）更直接
    useTabsStore.setState({
      closedStack: [{ path: 'D:\\mock-root\\p22\\r.md', rel: 'p22/r.md', name: 'r.md' }],
    });
    useTabsStore
      .getState()
      .renameTab('D:\\mock-root\\p22\\r.md', 'D:\\mock-root\\p22\\r2.md', 'p22/r2.md', 'r2.md');

    expect(useTabsStore.getState().closedStack[0]?.path).toBe('D:\\mock-root\\p22\\r2.md');
    expect(useTabsStore.getState().closedStack[0]?.name).toBe('r2.md');
  });
});

/**
 * 第十二轮审计 P1-2：`closeToRight` / `closeAll` 漏了「切换正文」。
 *
 * 两个方法是 R11-S4 加进来的，当时照抄了 `closeTab` 的「改 tabs / 改
 * activeIndex」那两行，**漏掉了它最重要的后半段**：如果被关掉的正好是当前
 * 显示的那篇，必须把正文切到留下的某个标签上。漏掉之后有两个可见后果：
 *
 *   1. 标签栏里已经没有那篇了，正文却还停在它上面；
 *   2. `releaseStandaloneIfUnused` 看到 `doc.path === 它`，判定「还有引用」
 *      于是放弃吊销 `asset://` 授权 —— 独立单文件的目录永久挂在白名单里
 *      （Round 6 R6-6 是同一个漏洞的第一次现场）。
 *
 * 另外 `closeToRight` 当时连 `confirmLeave` 都没调，编辑中的未保存内容会被
 * 直接关掉。这里一并守住。
 */
describe('关闭右侧 / 关闭全部也要切正文并收回授权（R12-P1-2）', () => {
  let revoked: string[] = [];
  const originalRevoke = backend.fileRevokeStandalone;

  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeIndex: -1, closedStack: [] });
    useDocStore.setState({ doc: null, relPath: '', dirty: false, editMode: false, unlocked: false });
    revoked = [];
    backend.fileRevokeStandalone = async (p: string) => {
      revoked.push(p);
      return true;
    };
  });

  afterEach(() => {
    backend.fileRevokeStandalone = originalRevoke;
  });

  /** 造一份「正文正显示着 t」的 doc，模拟用户真的在读它 */
  function shown(t: Tab): void {
    useDocStore.setState({
      doc: {
        path: t.path,
        content: `# ${t.name}\n`,
        mtime: 0,
        mtimeMs: 0,
        hash: '',
        size: 10,
        encoding: 'utf-8',
        eol: 'lf',
        bom: false,
        tasks: [],
        standalone: true,
        lossy: false,
      },
      relPath: t.rel,
      dirty: false,
      editMode: false,
    });
  }

  it('closeToRight：被关掉的正是当前文档时，正文切到左侧保留的标签', async () => {
    const a = await liveTab('right-a.md');
    const b = await liveTab('right-b.md');
    const c = await liveTab('right-c.md');
    const d = await liveTab('right-d.md');
    /*
     * 四标签 [a, b, c, d]，当前正看着 c，右键 b 选「关闭右侧」：
     *   - 被关掉的是 c、d（都在 b 右边）
     *   - 留下 a、b，活动下标从 2 钳到 1 → b
     *
     * 为什么不用三标签：那时 `keep` 只剩 `[a]`，切过去是「唯一选项」，
     * 即使实现把下标写死成 0 也能碰巧通过。四标签才真的在考「钳位后的
     * 那个下标指向谁」。
     */
    useTabsStore.setState({ tabs: [a, b, c, d], activeIndex: 2 });
    shown(c);

    useTabsStore.getState().closeToRight(b.path);
    await new Promise((r) => setTimeout(r, 200));

    // 1) 标签只剩 a、b
    expect(useTabsStore.getState().tabs.map((t) => t.path)).toEqual([a.path, b.path]);
    // 2) 正文必须换到保留的标签上（旧代码这里还停在已关掉的 c）
    expect(useDocStore.getState().doc?.path).toBe(b.path);
    // 3) 于是授权才收得回来
    expect(revoked).toContain(c.path);
    expect(revoked).toContain(d.path);
    expect(revoked).not.toContain(b.path);
  });

  it('closeToRight：当前文档没被关掉时绝不重新读盘', async () => {
    const a = await liveTab('right2-a.md');
    const b = await liveTab('right2-b.md');
    useTabsStore.setState({ tabs: [a, b], activeIndex: 0 });
    shown(a);
    // 打标记：如果被 docRead 覆盖，标记就没了
    useDocStore.setState((st) => (st.doc ? { doc: { ...st.doc, content: '# MARKER\n' } } : {}));

    useTabsStore.getState().closeToRight(a.path);
    await new Promise((r) => setTimeout(r, 200));

    expect(useDocStore.getState().doc?.content).toContain('MARKER');
    expect(revoked).toContain(b.path);
  });

  it('closeAll：还剩固定标签且当前文档被关掉时，正文切到固定标签', async () => {
    const pin = await liveTab('all-pin.md');
    const normal = await liveTab('all-normal.md');
    useTabsStore.setState({
      tabs: [{ ...pin, pinned: true }, normal],
      activeIndex: 1,
    });
    shown(normal);

    useTabsStore.getState().closeAll();
    await new Promise((r) => setTimeout(r, 250));

    expect(useTabsStore.getState().tabs.map((t) => t.path)).toEqual([pin.path]);
    // 旧代码在这里只 `if (pinnedLeft.length === 0) close()`，正文停在已关掉的
    expect(useDocStore.getState().doc?.path).toBe(pin.path);
    expect(revoked).toContain(normal.path);
    expect(revoked).not.toContain(pin.path);
  });

  it('closeAll：一条不剩时清空阅读区（固定标签也没有）', async () => {
    const only = await liveTab('all-only.md');
    useTabsStore.setState({ tabs: [only], activeIndex: 0 });
    shown(only);

    useTabsStore.getState().closeAll();
    await new Promise((r) => setTimeout(r, 200));

    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(useDocStore.getState().doc).toBeNull();
    expect(revoked).toContain(only.path);
  });
});

/**
 * 第十二轮审计 P1-2 的第三处：`reopenClosedTab` 用 `startsWith` 判「在不在根里」。
 *
 * 判错的代价很具体：`D:\notes-extra\a.md` 会被 `D:\notes` 前缀命中，
 * 于是跳过 `fileAllowStandalone`，恢复时 `docRead` 抛 OutsideWorkspace，
 * 用户按 `Ctrl+Shift+T` 得到的是「文件不存在」。
 *
 * 这里不直接断言 `resolveOwnerRoot`（那是 `doc.ts` 的内部实现），而是钉住
 * **可观测的副作用**：`backend.fileAllowStandalone` 有没有被调。
 */
describe('恢复关闭的标签：按真实归属判断要不要重新授权（R12-P1-2）', () => {
  const ROOT_PATH = 'D:\\mock-root';
  let allowed: string[] = [];
  const originalAllow = backend.fileAllowStandalone;

  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeIndex: -1, closedStack: [] });
    useDocStore.setState({ doc: null, relPath: '', dirty: false, editMode: false, unlocked: false });
    useWorkspaceStore.setState({
      roots: [{ id: 'root-a', path: ROOT_PATH, name: 'root-a', fileCount: 3 }],
      activeRootId: 'root-a',
      files: [],
    });
    allowed = [];
    backend.fileAllowStandalone = async (p: string) => {
      allowed.push(p);
      return p;
    };
  });

  afterEach(() => {
    backend.fileAllowStandalone = originalAllow;
    useWorkspaceStore.setState({ roots: [], activeRootId: null, files: [] });
  });

  it('根内文件：不重复授权', async () => {
    const live = await liveTab('reopen-in-root.md');
    useTabsStore.setState({ closedStack: [{ path: live.path, rel: live.rel, name: live.name }] });

    const ok = await useTabsStore.getState().reopenClosedTab();

    expect(ok).toBe(true);
    expect(allowed).toEqual([]);
  });

  it('兄弟目录文件（`D:\\mock-root-extra` 与根 `D:\\mock-root` 同前缀）：必须重新授权', async () => {
    /*
     * 造一个「路径以根名开头、但并不在根里」的文件。
     * mock 后端只认 `mock-root` 前缀下的文件，所以这里必须造在
     * `mock-root\p22` 之外 —— 用根路径的**兄弟**目录名。
     */
    const siblingDir = `${ROOT_PATH}-extra`;
    const rel = 'p22/reopen-sibling.md';
    await hooks.__setFile(rel, '# sibling\n\n正文。\n');
    const inside = `${ROOT_PATH}\\${rel.replace(/\//g, '\\')}`;
    // 把同一份文件「假装」放在兄弟目录里：mock 的 docRead 只按 mock-root 解析，
    // 所以真正读得到的是 inside，这里改的是**用来判归属的路径**。
    const ghost = `${siblingDir}\\reopen-sibling.md`;
    useTabsStore.setState({
      closedStack: [{ path: inside, rel, name: 'reopen-sibling.md' }],
    });

    // 先确认这条路径确实不属于根（不是靠字符串前缀判出来的）
    expect(inside.toLowerCase().startsWith(ROOT_PATH.toLowerCase())).toBe(true);
    expect(ghost.toLowerCase().startsWith(ROOT_PATH.toLowerCase())).toBe(true);

    // 真正在根内 → 不该授权
    await useTabsStore.getState().reopenClosedTab();
    expect(allowed).toEqual([]);

    /*
     * 反证：把根改成 `D:\mock-root\p22\reopen` 这种更长的前缀，
     * 让 inside 真的落在根外 —— 这时必须授权。
     * （比构造一个 mock 里不存在的兄弟目录更可靠：mock 只认 mock-root。）
     */
    allowed = [];
    useTabsStore.setState({ tabs: [], activeIndex: -1, closedStack: [] });
    useWorkspaceStore.setState({
      roots: [{ id: 'root-b', path: `${ROOT_PATH}\\p22\\reopen`, name: 'root-b', fileCount: 1 }],
      activeRootId: 'root-b',
      files: [],
    });
    useTabsStore.setState({ closedStack: [{ path: inside, rel, name: 'reopen-sibling.md' }] });

    const ok = await useTabsStore.getState().reopenClosedTab();
    expect(ok).toBe(true);
    expect(allowed).toEqual([inside]);
  });
});
