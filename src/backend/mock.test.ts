/**
 * P2-2：mock 后端补齐的两项模拟（反向链接、大目录阈值）。
 *
 * 这两条以前在 mock 上是死路 —— `backlinksGet` 直接 `return []`，
 * `rootAdd` 无条件成功 —— 于是审计书 P2-2 点名「补齐 mock.ts 的反向链接
 * 与大目录阈值模拟」。这里逐条对齐 Rust 侧语义，避免以后又退化。
 *
 * 对照的 Rust 实现：
 * - `src-tauri/src/search.rs::backlinks` / `wiki_resolves_to`
 * - `src-tauri/src/workspace.rs::prepare_root`（阈值 20_000）
 */

import { describe, expect, it } from 'vitest';

import { createMockBackend, mockIgnoreMatcher } from '@/backend/mock';
import { BackendError } from '@/backend/types';

const ROOT = 'D:\\mock-root';

describe('mock 反向链接（对齐 search.rs::backlinks）', () => {
  it('普通 md 链接能被找到，并带上源码行与来源名', async () => {
    const b = createMockBackend({
      files: {
        'target.md': '# 目标\n',
        'a.md': '# A\n\n看看 [目标](target.md) 这篇。\n',
      },
    });
    const refs = await b.backlinksGet('mock-root', `${ROOT}\\target.md`);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.sourceRel).toBe('a.md');
    expect(refs[0]?.sourceName).toBe('a.md');
    expect(refs[0]?.kind).toBe('md');
    // Rust 侧 line 是 1 基：链接在第三行
    expect(refs[0]?.line).toBe(3);
    expect(refs[0]?.text).toContain('[目标](target.md)');
  });

  it('相对路径的 md 链接按所在目录解析（../ 也能折）', async () => {
    const b = createMockBackend({
      files: {
        'notes/target.md': '# 目标\n',
        'other/a.md': '# A\n\n[去](../notes/target.md)\n',
      },
    });
    const refs = await b.backlinksGet('mock-root', `${ROOT}\\notes\\target.md`);
    expect(refs.map((r) => r.sourceRel)).toEqual(['other/a.md']);
  });

  it('wiki 双链按文件名解析：[[target]] / [[target.md]] 都算', async () => {
    const b = createMockBackend({
      files: {
        'target.md': '# 目标\n',
        'a.md': '[[target]] 和 [[target.md]] 都是它\n',
      },
    });
    const refs = await b.backlinksGet('mock-root', `${ROOT}\\target.md`);
    expect(refs).toHaveLength(2);
    expect(refs.every((r) => r.kind === 'wiki')).toBe(true);
  });

  it('带目录的 wiki 链接只在路径真对上时才算', async () => {
    const b = createMockBackend({
      files: {
        'notes/target.md': '# 目标\n',
        // [[other/target]] 不该指到 notes/target.md
        'a.md': '[[other/target]]\n',
        'b.md': '[[notes/target]]\n',
      },
    });
    const refs = await b.backlinksGet('mock-root', `${ROOT}\\notes\\target.md`);
    expect(refs.map((r) => r.sourceRel)).toEqual(['b.md']);
  });

  it('围栏代码块里的链接不算', async () => {
    const b = createMockBackend({
      files: {
        'target.md': '# 目标\n',
        'a.md': '# A\n\n```md\n[假链接](target.md)\n[[target]]\n```\n',
      },
    });
    const refs = await b.backlinksGet('mock-root', `${ROOT}\\target.md`);
    expect(refs).toEqual([]);
  });

  it('自己链自己不算、非 md 链接不算（http 与纯锚点）', async () => {
    const b = createMockBackend({
      files: {
        'target.md': '# 目标\n\n[self](target.md)\n\n[外链](https://example.com)\n\n[锚点](#x)\n',
      },
    });
    const refs = await b.backlinksGet('mock-root', `${ROOT}\\target.md`);
    expect(refs).toEqual([]);
  });

  it('多条来源按 sourceRel 再按行号排序', async () => {
    const b = createMockBackend({
      files: {
        'target.md': '# 目标\n',
        'b.md': '[一](target.md)\n[二](target.md)\n',
        'a.md': '[三](target.md)\n',
      },
    });
    const refs = await b.backlinksGet('mock-root', `${ROOT}\\target.md`);
    expect(refs.map((r) => `${r.sourceRel}:${r.line}`)).toEqual(['a.md:1', 'b.md:1', 'b.md:2']);
  });

  it('路径用正斜杠传也能认（前端两种形态都有）', async () => {
    const b = createMockBackend({
      files: { 'target.md': '# 目标\n', 'a.md': '[x](target.md)\n' },
    });
    const refs = await b.backlinksGet('mock-root', 'D:/mock-root/target.md');
    expect(refs).toHaveLength(1);
  });

  it('没有反链时返回空数组而不是抛', async () => {
    const b = createMockBackend();
    await expect(b.backlinksGet('mock-root', `${ROOT}\\README.md`)).resolves.toEqual([]);
  });
});

describe('mock 大目录阈值（对齐 workspace.rs::prepare_root）', () => {
  it('普通目录直接加进来', async () => {
    const b = createMockBackend();
    const r = await b.rootAdd('D:\\sample\\notes');
    expect(r.path).toBe('D:\\sample\\notes');
  });

  it('名字里带 huge 的目录首次添加抛 needs_confirm + largeDirectory', async () => {
    const b = createMockBackend();
    const err = await b.rootAdd('D:\\sample\\huge-dir').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendError);
    const be = err as BackendError;
    expect(be.code).toBe('needs_confirm');
    expect(be.kind).toBe('largeDirectory');
    // 前端弹框要显示「大约 N 个文件」，所以 detail.fileCount 必须在
    expect(be.detail?.fileCount).toBeGreaterThan(20_000);
    // 路径统一成正斜杠（与其它 IPC 出口一致）
    expect(be.detail?.path).toBe('D:/sample/huge-dir');
  });

  it('confirm=true 时放行（用户已经在三选一里点过了）', async () => {
    const b = createMockBackend();
    const r = await b.rootAdd('D:\\sample\\huge-dir', true);
    expect(r.path).toBe('D:\\sample\\huge-dir');
  });

  it('中文「大目录」同样触发', async () => {
    const b = createMockBackend();
    const err = (await b
      .rootAdd('D:\\sample\\大目录')
      .catch((e: unknown) => e)) as BackendError;
    expect(err.kind).toBe('largeDirectory');
  });

  it('阈值判据只看目录名，正常名字里的数字不该误伤', async () => {
    const b = createMockBackend();
    const r = await b.rootAdd('D:\\sample\\2024-notes');
    expect(r.path).toBe('D:\\sample\\2024-notes');
  });
});

/**
 * R6-4：自定义忽略规则在 mock 侧的等价实现。
 *
 * 真实语义由 Rust 的 `ignore::gitignore::GitignoreBuilder` 承担
 * （`src-tauri/src/scanner.rs::CustomIgnore`）。Playwright 跑 mock 后端，
 * 拿不到那段代码，所以这里实现同一个子集，并**逐条对齐 gitignore 的
 * 关键行为**——尤其是「不含斜杠的 pattern 匹配任意层级」这条最容易被
 * 写成 shell glob 而错。
 */
describe('mockIgnoreMatcher（对齐 scanner.rs::CustomIgnore）', () => {
  it('空串与纯注释不忽略任何东西', () => {
    expect(mockIgnoreMatcher('')( 'a.md', false)).toBe(false);
    expect(mockIgnoreMatcher('\n\n# 只是注释\n   \n')('a.md', false)).toBe(false);
  });

  it('目录规则连带命中其内部文件（gitignore 语义）', () => {
    const hit = mockIgnoreMatcher('**/drafts/**');
    expect(hit('drafts/a.md', false)).toBe(true);
    expect(hit('notes/drafts/b.md', false)).toBe(true);
    expect(hit('notes/a.md', false)).toBe(false);
  });

  it('不含斜杠的 pattern 匹配任意层级 basename，而不是只在根层', () => {
    const hit = mockIgnoreMatcher('*.tmp.md');
    expect(hit('a.tmp.md', false)).toBe(true);
    expect(hit('notes/deep/b.tmp.md', false)).toBe(true);
    expect(hit('notes/b.md', false)).toBe(false);
  });

  it('尾部斜杠只匹配目录，但目录内的文件仍被忽略', () => {
    const hit = mockIgnoreMatcher('build/');
    expect(hit('build', true)).toBe(true);
    expect(hit('build/out.md', false)).toBe(true);
    // 同名普通文件不该被「目录规则」误伤
    expect(hit('build', false)).toBe(false);
  });

  it('! 取反的规则覆盖前面的忽略（后者胜）', () => {
    const hit = mockIgnoreMatcher('**/drafts/**\n!**/drafts/keep.md');
    expect(hit('drafts/drop.md', false)).toBe(true);
    expect(hit('drafts/keep.md', false)).toBe(false);
  });

  it('反斜杠被规整成正斜杠（Windows 用户手写路径）', () => {
    const hit = mockIgnoreMatcher('notes\\scratch\\');
    expect(hit('notes/scratch/a.md', false)).toBe(true);
  });

  it('? 只吃一个非斜杠字符', () => {
    const hit = mockIgnoreMatcher('v?.md');
    expect(hit('v1.md', false)).toBe(true);
    expect(hit('v12.md', false)).toBe(false);
  });
});

describe('mock 后端按 ignoreRules 过滤（R6-4 端到端）', () => {
  const files = {
    'README.md': '# 根文档\n\n这里有正文。\n',
    'drafts/wip.md': '# 草稿\n\n草稿正文。\n',
    'notes/a.md': '# 笔记 A\n\n正文。\n',
  };

  it('treeList 隐藏被忽略目录下的文件', async () => {
    const b = createMockBackend({ files });
    const before = await b.treeList('mock-root', 'md');
    expect(before.files.map((f) => f.rel).sort()).toEqual([
      'README.md',
      'drafts/wip.md',
      'notes/a.md',
    ]);
    await b.uiSet('ignoreRules', '**/drafts/**');
    const after = await b.treeList('mock-root', 'md');
    expect(after.files.map((f) => f.rel).sort()).toEqual(['README.md', 'notes/a.md']);
  });

  it('searchQuery 搜不到被忽略文件里的内容', async () => {
    const b = createMockBackend({ files });
    const hit1 = await b.searchQuery({
      rootId: 'mock-root',
      q: '草稿正文',
      scope: 'workspace',
      opts: { regex: false, wholeWord: false },
    });
    expect(hit1.files.map((f) => f.rel)).toEqual(['drafts/wip.md']);
    await b.uiSet('ignoreRules', '**/drafts/**');
    const hit2 = await b.searchQuery({
      rootId: 'mock-root',
      q: '草稿正文',
      scope: 'workspace',
      opts: { regex: false, wholeWord: false },
    });
    expect(hit2.files).toEqual([]);
    expect(hit2.total).toBe(0);
  });

  it('清空规则后立刻恢复（不需要重建后端）', async () => {
    const b = createMockBackend({ files });
    await b.uiSet('ignoreRules', '**/drafts/**');
    expect((await b.treeList('mock-root', 'md')).files).toHaveLength(2);
    await b.uiSet('ignoreRules', '');
    expect((await b.treeList('mock-root', 'md')).files).toHaveLength(3);
  });
});

describe('mock 本机浏览的路径规范化（对齐 browse.rs::canonicalize，R9-2）', () => {
  /*
   * 真后端 `browse_dir` 走 `path_guard::canonicalize`，返回的 `result.path`
   * 是干净绝对路径。前端用它画面包屑、用它加工作区；如果 mock 原样回传
   * `args.path`，那「面包屑里不留 `..`」这条行为在测试里根本不存在。
   */
  it('字面量 .. 被折叠，返回的 path 不含 ..', async () => {
    const b = createMockBackend({});
    const r = await b.fsBrowseDir({ path: 'D:\\mock-home\\Documents\\notes\\..\\notes' });
    expect(r.path).not.toContain('..');
    expect(r.path).toBe('D:\\mock-home\\Documents\\notes');
    expect(r.entries.map((e) => e.name).sort()).toEqual(['周记.md', '随笔.mdown']);
  });

  it('. 段与尾随反斜杠都被吃掉', async () => {
    const b = createMockBackend({});
    const r = await b.fsBrowseDir({ path: 'D:\\mock-home\\.\\Desktop\\' });
    expect(r.path).toBe('D:\\mock-home\\Desktop');
  });

  it('正斜杠混写被统一成反斜杠', async () => {
    const b = createMockBackend({});
    const r = await b.fsBrowseDir({ path: 'D:/mock-home/Documents' });
    expect(r.path).toBe('D:\\mock-home\\Documents');
  });

  it('.. 不会越过盘符根', async () => {
    const b = createMockBackend({});
    // `D:\..` 在 Windows 上仍然是 `D:\`，不能折成空串或上层路径。
    const r = await b.fsBrowseDir({ path: 'D:\\..' });
    expect(r.path).toBe('D:\\');
    expect(r.parent).toBeNull();
  });

  it('规范化之后再查表，所以带 .. 的路径也能正常列出内容', async () => {
    const b = createMockBackend({});
    const r = await b.fsBrowseDir({ path: 'D:\\mock-home\\Downloads\\..\\..\\mock-home' });
    expect(r.path).toBe('D:\\mock-home');
    expect(r.entries.map((e) => e.name).sort()).toEqual(['Desktop', 'Documents', 'Downloads']);
  });
});
