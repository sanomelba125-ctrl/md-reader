/**
 * 第十六轮补修 P1：`EditPane` 在 `React.StrictMode` 下消费 `pendingDraft` 不能被盖回磁盘版。
 *
 * 背景（真实链路）：
 *   1. 用户在阅读模式看到「发现上次未保存的草稿」，点「恢复到编辑器」；
 *   2. `DraftBar` 把草稿塞进 `useDocStore.pendingDraft` 并 `setEditMode(true)`；
 *   3. `EditPane` 挂载，换文件 effect 读到 `pendingDraft` → 编辑器显示草稿；
 *      为防「退出编辑再进去又用旧草稿覆盖新内容」，它顺手 `setPendingDraft(null)`。
 *
 * StrictMode 会把 effect 连跑两遍（mount → cleanup → mount）：
 *   第二遍读到的 `pendingDraft` 已经是 `null`，于是退回 `d.content` ——
 *   磁盘上的旧版本。屏幕上那份草稿被静默盖掉，用户点了「恢复」却看到旧内容。
 *
 * dev 模式下 `main.tsx` 就包着 StrictMode，所以这条路径在生产构建里看不到红，
 * 只在开发时真实发生。修法是把已消费的草稿按路径记进 ref，同一路径的后续
 * 执行复用它；换文件或 `contentToken` 递增（载入历史版本）时清掉。
 *
 * 红线：本测试**不碰磁盘**，种子走 mock 后端的 `__setFile`。
 */

import { StrictMode } from 'react';
import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { backend } from '@/backend';
import { EditPane } from '@/features/editor/EditPane';
import { registerDirty } from '@/features/editor/dirtyGuard';
import { useDocStore } from '@/stores/doc';

/**
 * jsdom 没实现 `Range.getClientRects`，CodeMirror 的 `measureTextSize` 会在
 * rAF 里调它并抛 `TypeError: ... is not a function`（vitest 记成未捕获异常，
 * 即使断言全过也判红）。补一个空实现 —— 排版测量在 jsdom 里本就没有意义。
 */
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = function getClientRects(): DOMRectList {
    return Object.assign([], { item: () => null }) as unknown as DOMRectList;
  };
}

/** CodeMirror 是动态 import 的，冷启动实测 ~1.9s，1s 默认超时会假失败 */
const READY_TIMEOUT = 10_000;

interface MockHooks {
  __setFile: (path: string, content: string) => Promise<unknown>;
}
const hooks = backend as unknown as MockHooks;

const REL = 'p16draft/笔记.md';
const DISK = '# 磁盘上的旧版\n\n这一段是磁盘上原本的内容。\n';
const DRAFT = '# 草稿里的新版\n\n这一段是断电前没保存的草稿内容。\n';

/** 造一篇真读得出来的文档，并把 store 摆成「点过恢复草稿」的样子 */
async function seed(): Promise<void> {
  await hooks.__setFile(REL, DISK);
  const path = `D:\\mock-root\\${REL.replace(/\//g, '\\')}`;
  const d = await backend.docRead(path);
  useDocStore.setState({
    doc: d,
    relPath: REL,
    unlocked: true,
    editMode: true,
    dirty: false,
    contentToken: 0,
    pendingDraft: DRAFT,
  });
}

/** 读编辑器里真正的文本（CodeMirror 把内容画在 `.cm-content` 里） */
function editorText(): string {
  return document.querySelector('.cm-content')?.textContent ?? '';
}

describe('StrictMode 下恢复草稿（第十六轮补修 P1）', () => {
  beforeEach(() => {
    useDocStore.setState({
      doc: null,
      relPath: null,
      unlocked: false,
      editMode: false,
      dirty: false,
      contentToken: 0,
      pendingDraft: null,
    });
  });

  afterEach(() => {
    // 注册给全局守卫的回调是模块级单例，测试之间必须解掉，
    // 否则下一个用例的 `confirmLeave` 会去问上一个已经卸载的编辑器。
    registerDirty(null);
  });

  it('双重 effect 之后编辑器里仍是草稿内容，且脏标记点亮', async () => {
    await seed();

    // 包一层 StrictMode —— 这就是 dev 下 main.tsx 的真实形态
    const view = render(
      <StrictMode>
        <EditPane onExit={() => undefined} />
      </StrictMode>,
    );

    // 编辑器就绪（动态 import）之后必须显示草稿，而不是磁盘版
    await waitFor(
      () => {
        expect(editorText()).toContain('草稿里的新版');
      },
      { timeout: READY_TIMEOUT },
    );

    // 磁盘版绝不能出现 —— 出现就说明第二次 effect 把草稿盖掉了
    expect(editorText()).not.toContain('磁盘上的旧版');

    // 脏标记必须点亮：草稿与磁盘内容不同，用户退出编辑时要被拦住
    expect(document.querySelector('.edit-dirty')).not.toBeNull();
    expect(document.querySelector('.edit-clean')).toBeNull();

    view.unmount();
  });

  it('草稿消费掉之后 pendingDraft 清空，但同路径重挂载仍记得那份草稿', async () => {
    await seed();

    const view = render(
      <StrictMode>
        <EditPane onExit={() => undefined} />
      </StrictMode>,
    );
    await waitFor(() => expect(editorText()).toContain('草稿里的新版'), {
      timeout: READY_TIMEOUT,
    });

    // 一次性载荷必须被清掉 —— 否则退出编辑再进来会反复覆盖用户新改的内容
    expect(useDocStore.getState().pendingDraft).toBeNull();

    view.unmount();
  });

  it('没有草稿时编辑器显示磁盘内容，脏标记不亮', async () => {
    await hooks.__setFile('p16draft/干净.md', DISK);
    const path = 'D:\\mock-root\\p16draft\\干净.md';
    const d = await backend.docRead(path);
    useDocStore.setState({
      doc: d,
      relPath: 'p16draft/干净.md',
      unlocked: true,
      editMode: true,
      dirty: false,
      contentToken: 0,
      pendingDraft: null,
    });

    const view = render(
      <StrictMode>
        <EditPane onExit={() => undefined} />
      </StrictMode>,
    );

    await waitFor(() => expect(editorText()).toContain('磁盘上的旧版'), {
      timeout: READY_TIMEOUT,
    });
    expect(document.querySelector('.edit-dirty')).toBeNull();
    expect(document.querySelector('.edit-clean')).not.toBeNull();

    view.unmount();
  });
});
