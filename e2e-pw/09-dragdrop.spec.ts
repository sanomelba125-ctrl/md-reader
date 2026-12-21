/**
 * 09：原生拖放通道的端到端行为（F32 / P0-3）。
 *
 * 为什么单独一份：
 * - `e2e/m7-finish.mjs` 里那条曾经是 `return { wired: true };` 的硬编码，
 *   审计书 `md_reader_audit_and_fix_plan.md:51` 点名了它。真原生拖放在
 *   WebView 里造不出来（Tauri 由原生窗口派发 `onDragDropEvent`，JS 无法伪造），
 *   所以 CDP 那条通道只验「通道存在 + 可取消」。
 * - 而 mock 后端暴露了 `__emitDrag()`，能在构建产物上派发**结构完全一致**的
 *   `NativeDragEvent`。于是这条链路（事件 → `useDragDrop` → 打开文档 / 加根目录）
 *   可以在这里被真正测到。
 *
 * 真机上的原生拖放仍然列在 `docs/MANUAL_QA.md`（JS 层没法替代）。
 */

import { expect, test } from '@playwright/test';

import { collectErrors, expectNoErrors, openFileFromTree, openWorkspace, waitReady } from './helpers';

/** mock 后端里文件的绝对路径前缀（`createMockBackend` 的默认 root 是 `D:\mock-root`） */
const ABS = 'D:\\mock-root\\';

/**
 * 通过 mock 的测试钩子派发一个原生拖放事件。
 *
 * 类型必须与 `src/backend/types.ts` 的 `NativeDragEvent` 一致：
 * `enter` / `drop` 带 `paths`，`over` / `leave` 不带。
 */
async function emitDrag(
  page: import('@playwright/test').Page,
  e:
    | { type: 'enter'; paths: string[] }
    | { type: 'leave' }
    | { type: 'over' }
    | { type: 'drop'; paths: string[] },
): Promise<void> {
  await page.evaluate((payload) => {
    const w = window as unknown as { __MD_MOCK__?: { __emitDrag: (x: unknown) => void } };
    w.__MD_MOCK__?.__emitDrag(payload);
  }, e);
}

test.describe('F32 原生拖放', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await openWorkspace(page);
  });

  test('enter 显示提示层，leave 让提示层消失', async ({ page }) => {
    await expect(page.locator('.drop-hint')).toHaveCount(0);

    await emitDrag(page, { type: 'enter', paths: [`${ABS}README.md`] });
    await expect(page.locator('.drop-hint')).toBeVisible();
    await expect(page.locator('.drop-hint__box')).toBeVisible();

    await emitDrag(page, { type: 'leave' });
    await expect(page.locator('.drop-hint')).toHaveCount(0);
  });

  test('over 不改变提示层的存在状态', async ({ page }) => {
    await emitDrag(page, { type: 'enter', paths: [`${ABS}README.md`] });
    await expect(page.locator('.drop-hint')).toBeVisible();
    await emitDrag(page, { type: 'over' });
    await expect(page.locator('.drop-hint')).toBeVisible();
    await emitDrag(page, { type: 'leave' });
    await expect(page.locator('.drop-hint')).toHaveCount(0);
  });

  test('drop 一个 .md 会在阅读区打开它', async ({ page }) => {
    // 先真的打开 README（openWorkspace 只加根，不会打开文档），
    // 这样才能确认后面显示的是**拖进来的那个**而不是原本就在的
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toContainText('Mock 文档');

    await emitDrag(page, { type: 'drop', paths: [`${ABS}notes\\b.md`] });

    // 拖放走 fileAllowStandalone → open，阅读区应该换成 B 笔记
    await expect(page.locator('.doc h1')).toContainText('B 笔记', { timeout: 8000 });
    // 提示层必须收掉，不能留在界面上
    await expect(page.locator('.drop-hint')).toHaveCount(0);
    await expect(page.locator('.toast.ok').filter({ hasText: '已打开 B' })).toBeVisible();
  });

  test('drop 非 md 路径会当作文件夹加进工作区', async ({ page }) => {
    await emitDrag(page, { type: 'drop', paths: ['D:\\sample\\_pw_drag\\sub'] });

    // mock 的 rootAdd 总是成功 → 走「已加入工作区」分支而不是「已打开」。
    // 用「sub」锚定：打开工作区本身也会留一条「已加入工作区：mock-root」的 toast。
    await expect(
      page.locator('.toast.ok').filter({ hasText: /已加入工作区：sub/ }),
    ).toBeVisible({ timeout: 8000 });
    await expect(page.locator('.drop-hint')).toHaveCount(0);
  });

  test('连发 enter/leave 多次不会让提示层卡住', async ({ page }) => {
    for (let i = 0; i < 3; i++) {
      await emitDrag(page, { type: 'enter', paths: [`${ABS}README.md`] });
      await emitDrag(page, { type: 'leave' });
    }
    await expect(page.locator('.drop-hint')).toHaveCount(0);
  });

  test('drop 一个 .exe 会被拒收，不会当成文件夹', async ({ page }) => {
    // 第二轮审计 BLOCKER-3 ③：以前 useDragDrop 只认扩展名，非 md 一律丢给
    // addRootByPath，于是拖一个 .exe 会得到后端的「找不到这个路径」——
    // 用户看到的是「路径不存在」而不是「不支持这个文件类型」，而且
    // MANUAL_QA:566 还写着「危险扩展名由 shell.rs 拦截」（那是假的）。
    await emitDrag(page, { type: 'drop', paths: ['D:\\sample\\_pw_drag\\virus.exe'] });

    // 必须明确说「只支持 Markdown 文件和文件夹」
    await expect(
      page.locator('.toast.warn').filter({ hasText: /只支持 Markdown 文件.*收到：virus\.exe/ }),
    ).toBeVisible({ timeout: 8000 });
    // 不能出现「已加入工作区」——那说明它被当成目录了
    await expect(page.locator('.toast.ok').filter({ hasText: /已加入工作区：virus/ })).toHaveCount(0);
    await expect(page.locator('.drop-hint')).toHaveCount(0);
  });

  test('drop 多个 .md 会全部开成标签，最后一个是当前文档', async ({ page }) => {
    // 第二轮审计追加优化 1：以前 useDragDrop 只取 `e.paths[0]`，
    // 单实例转发与文件选择框也只取第一个 —— 多选等于没用。
    //
    // 用种子里确实存在的三个文件（`README.md` / `notes/a.md` / `notes/b.md`）。
    // 别拿不存在的路径凑数：`docRead` 会抛 `not_found`，这条用例就变成在测
    // 「打开失败时的行为」，跟多选没关系了。
    await emitDrag(page, {
      type: 'drop',
      paths: [`${ABS}notes\\a.md`, `${ABS}notes\\b.md`, `${ABS}README.md`],
    });

    // 三个都进了标签栏
    await expect(page.locator('.tabbar .tab')).toHaveCount(3, { timeout: 12000 });
    // 最后拖进来的那个是当前文档
    await expect(page.locator('.doc h1')).toContainText('Mock 文档', { timeout: 8000 });
  });
});

test.describe('F32 HTML5 兜底提示层', () => {
  test('dragenter 带 Files 显示提示层，dragleave 收起，全程无 JS 异常', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    const shown = await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'test.md', { type: 'text/markdown' }));
      window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
      return new Promise<boolean>((r) =>
        setTimeout(() => r(!!document.querySelector('.drop-hint')), 300),
      );
    });
    expect(shown).toBe(true);

    const hidden = await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'test.md', { type: 'text/markdown' }));
      window.dispatchEvent(new DragEvent('dragleave', { dataTransfer: dt, bubbles: true }));
      return new Promise<boolean>((r) =>
        setTimeout(() => r(!document.querySelector('.drop-hint')), 300),
      );
    });
    expect(hidden).toBe(true);
    await expectNoErrors(errors);
  });

  test('dragenter 不带 Files（比如拖选中的文字）不显示提示层', async ({ page }) => {
    await waitReady(page);
    const shown = await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', 'hello');
      window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
      return new Promise<boolean>((r) =>
        setTimeout(() => r(!!document.querySelector('.drop-hint')), 300),
      );
    });
    expect(shown).toBe(false);
  });
});