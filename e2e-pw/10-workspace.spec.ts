/**
 * 10 · 扫描模式与多命名工作区的界面入口（第三轮深化审计 P1-6）。
 *
 * 这一组守的是审计原文的验收标准，逐字对照：
 *   「用户可通过 UI 与命令面板在「仅 Markdown / 全部文件」间切换并持久化；
 *     可新建保存多个命名工作区并在侧栏切换恢复各自的根目录组。」
 *
 * 之前的真实状况：`ScanMode` 与 `saveWorkspace` / `switchWorkspace` 在
 * `src-tauri` 和 `src/stores/workspace.ts` 里都写好了，但 `src/` 里
 * **一个调用按钮都没有** —— 功能存在、用户不可达。所以这一组的每一条
 * 都必须从界面操作出发，不许直接用 store action 造状态（那样子恰恰
 * 绕过了「入口存在」这个被审计点名的缺陷）。
 *
 * 两个 DOM 契约说明：
 *   1. `.tree-mode` 是扫描范围切换按钮，文案只有 `MD` / `全部` 两种，
 *      所以断言同时看 `aria-label`（它写全了「扫描范围：…」）。
 *   2. 工作区菜单挂在侧栏里（`.side-ws-btn` 展开），不是顶栏下拉 ——
 *      `<select>` 的 `<option>` 放不下「N 个根 · 当前」和删除按钮。
 */

import { expect, test, type Page } from '@playwright/test';

import { collectErrors, expectNoErrors, openWorkspace, seedMockFile, waitReady } from './helpers';

/** mock 后端种子文件的绝对路径前缀 */
const ABS = 'D:\\mock-root\\';
void ABS;

/** 打开侧栏的工作区菜单（`.side-ws-btn` 在 `.side-head` 里） */
async function openWorkspaceMenu(page: Page): Promise<void> {
  await page.locator('.side-ws-btn').click();
  await expect(page.locator('.ws-menu')).toBeVisible();
}

/**
 * 打开命令面板。
 *
 * 键位是 **Ctrl+Shift+P**（`help.commands`）。Ctrl+K 是 `search.focus` ——
 * 它切到侧栏的搜索页签，根本不是命令面板；第一版这里写错，五个用例
 * 全卡在「等 .cmd-input 出现」超时上。
 */
async function openCommandPalette(page: Page): Promise<void> {
  await page.keyboard.press('Control+Shift+P');
  await expect(page.locator('.cmd-input')).toBeVisible({ timeout: 8000 });
}

/**
 * 保存当前工作区（用菜单底部的「💾 保存当前」）。
 *
 * 注意这里刻意走按钮而不是直接调 store：`onSave()` 是 upsert，
 * 第一次保存才会真的建记录，这正是要验的路径。
 */
async function saveCurrentWorkspace(page: Page): Promise<void> {
  await openWorkspaceMenu(page);
  await page.locator('.ws-act', { hasText: '保存当前' }).click();
  // 保存成功后菜单保持打开（`onSave().then(onClose)` 会关掉，等它关）
  await expect(page.locator('.ws-menu')).toHaveCount(0, { timeout: 8000 });
}

/** 用「另存为…」新建一个命名工作区（R7 §5.2 起按钮文案前不再有 ➕） */
async function createWorkspace(page: Page, name: string): Promise<void> {
  await openWorkspaceMenu(page);
  await page.locator('.ws-act', { hasText: '另存为' }).click();
  const input = page.locator('.ws-input');
  await expect(input).toBeVisible();
  await input.fill(name);
  await page.locator('.ws-naming .mini-btn.primary').click();
  await expect(page.locator('.ws-menu')).toHaveCount(0, { timeout: 8000 });
}

test.describe('P1-6 扫描范围切换', () => {
  test('默认是「仅 Markdown」，按钮文案与 aria-label 都对得上', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    const modeBtn = page.locator('.tree-mode');
    await expect(modeBtn).toBeVisible();
    await expect(modeBtn).toHaveText('MD');
    await expect(modeBtn).toHaveAttribute('aria-label', /扫描范围：仅 Markdown/);
    // 默认不该带 .on（`.on` 表示「全部文件」这个非默认态）
    await expect(modeBtn).not.toHaveClass(/on/);

    // 默认模式下看不到非 md 文件
    await expect(page.locator('.tree-item.raw')).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('点一下切到「全部文件」，图片等非 md 文件出现在树里', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // mock 里没有非 md 文件，先种一个。**必须传相对路径**（`__setFile` 把整条
    // 路径当键用，传 `D:\mock-root\图.png` 会让文件名变成整条路径）。
    await seedMockFile(page, '图.png', 'fake-png-bytes');

    // 切到「全部文件」
    await page.locator('.tree-mode').click();
    await expect(page.locator('.tree-mode')).toHaveText('全部');
    await expect(page.locator('.tree-mode')).toHaveAttribute('aria-label', /扫描范围：全部文件/);
    await expect(page.locator('.tree-mode')).toHaveClass(/on/);

    // 图片出现了，且带 `.raw` 标记（非 Markdown，走另一条打开路径）
    const imgItem = page
      .locator('.tree-item.raw')
      .filter({ has: page.locator('.tree-name', { hasText: /^图\.png$/ }) });
    await expect(imgItem).toBeVisible({ timeout: 8000 });

    // 文件名原样显示：`stripMdExt` 只削 markdown 扩展名，不能把 `图.png` 削成「图」
    await expect(imgItem.locator('.tree-name')).toHaveText('图.png');

    expectNoErrors(errors);
  });

  test('点非 md 图片走灯箱，不会当成 Markdown 去读（不报「找不到」）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await seedMockFile(page, '图.png', 'fake-png-bytes');

    await page.locator('.tree-mode').click();
    const imgItem = page
      .locator('.tree-item.raw')
      .filter({ has: page.locator('.tree-name', { hasText: /^图\.png$/ }) });
    await expect(imgItem).toBeVisible({ timeout: 8000 });
    await imgItem.click();

    // 灯箱打开（`aria-label="图片查看"` 是 P1-5 加的，稳定契约）
    await expect(page.locator('.lb-overlay[aria-label="图片查看"]')).toBeVisible({ timeout: 8000 });
    // 不能出现「找不到这个文件」这类错误 toast —— 那说明它被当成 md 读了
    await expect(page.locator('.toast.err')).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('切到「全部文件」再切回来，树里只剩 Markdown', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await page.evaluate(async (p) => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      await w.__MD_MOCK__?.__setFile(p, 'fake');
    }, `${ABS}附件.pdf`);

    await page.locator('.tree-mode').click();
    await expect(page.locator('.tree-item.raw')).toHaveCount(1, { timeout: 8000 });

    await page.locator('.tree-mode').click();
    await expect(page.locator('.tree-mode')).toHaveText('MD');
    await expect(page.locator('.tree-item.raw')).toHaveCount(0, { timeout: 8000 });

    expectNoErrors(errors);
  });
});

test.describe('P1-6 多命名工作区', () => {
  test('侧栏有工作区入口，第一次保存会建出记录', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 入口存在（这是审计点名的「零入口」缺陷的正面证据）
    const btn = page.locator('.side-ws-btn');
    await expect(btn).toBeVisible();
    await expect(btn).toHaveAttribute('aria-label', '命名工作区');
    // 还没保存过：按钮上有一个「未命名」小圆点
    // （R7 §5.2 之前是字符 `⁺`，换矢量图标后改成了 .side-ws-dot）
    await expect(page.locator('.side-ws-dot')).toHaveCount(1);

    await saveCurrentWorkspace(page);

    // 保存之后小圆点消失（有当前工作区了）
    await expect(page.locator('.side-ws-dot')).toHaveCount(0);

    // 菜单里能看到这一条，并标着「当前」
    await openWorkspaceMenu(page);
    await expect(page.locator('.ws-row')).toHaveCount(1);
    await expect(page.locator('.ws-row.on')).toHaveCount(1);
    await expect(page.locator('.ws-meta', { hasText: '当前' })).toBeVisible();

    expectNoErrors(errors);
  });

  test('另存为能建出第二个工作区（不是把第一个改名）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    await saveCurrentWorkspace(page);
    await createWorkspace(page, '甲项目');

    // 关键断言：两条记录同时在，而不是被 upsert 合成一条。
    // 这正是 `workspace_create` 存在的理由 —— `workspace_save` 只会改名。
    await openWorkspaceMenu(page);
    await expect(page.locator('.ws-row')).toHaveCount(2, { timeout: 8000 });
    const names = await page.locator('.ws-name').allTextContents();
    expect(names).toContain('甲项目');
    // 当前工作区是刚另存出来的那个
    await expect(page.locator('.ws-row.on .ws-name')).toHaveText('甲项目');

    expectNoErrors(errors);
  });

  test('切换工作区会恢复各自的根目录组', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 工作区 A：只有一个根（mock 的 `D:\mock-root`）
    await saveCurrentWorkspace(page);

    // 另存为 B，然后给 B 再加一个根 —— 这样两个工作区的根组不同
    await createWorkspace(page, '两组根');
    // 让下一次原生选择对话框返回第二个目录（mock 里没有真文件系统）
    await page.evaluate(() => {
      const w = window as unknown as { __MD_MOCK__?: { __nextFolder: (p: string) => void } };
      w.__MD_MOCK__?.__nextFolder('D:\\mock-root-two');
    });
    // 走命令面板的「打开文件夹加入工作区」—— 不是直接调 store，
    // 入口存在性本身也是验收点（审计原文说的就是「零入口」）
    await openCommandPalette(page);
    await page.locator('.cmd-input').fill('打开文件夹');
    await page.locator('.cmd-item', { hasText: '打开文件夹加入工作区' }).first().click();
    await expect(page.locator('.side-root-select option')).toHaveCount(2, { timeout: 8000 });

    // 切回第一个工作区（只有 1 个根）
    await openWorkspaceMenu(page);
    await page.locator('.ws-pick').filter({ hasNotText: '两组根' }).first().click();
    await expect(page.locator('.ws-menu')).toHaveCount(0, { timeout: 8000 });
    await expect(page.locator('.side-root-select option')).toHaveCount(1, { timeout: 8000 });

    // 再切回「两组根」，根又变回 2 个
    await openWorkspaceMenu(page);
    await page.locator('.ws-pick', { hasText: '两组根' }).click();
    await expect(page.locator('.side-root-select option')).toHaveCount(2, { timeout: 8000 });

    expectNoErrors(errors);
  });

  test('当前工作区不能删除（按钮禁用，后端也会拒）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await saveCurrentWorkspace(page);

    await openWorkspaceMenu(page);
    const del = page.locator('.ws-row.on .ws-del');
    await expect(del).toBeDisabled();
    await expect(del).toHaveAttribute('aria-label', /不能删除/);

    expectNoErrors(errors);
  });

  test('删除非当前工作区会先要二次确认，确认后从列表消失', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await saveCurrentWorkspace(page);
    await createWorkspace(page, '待删项目');

    // `workspace_create` 会把新工作区设成当前（与后端一致），所以先切回旧的那个 ——
    // 否则「待删项目」是当前工作区，删除按钮本来就是禁用的。
    await openWorkspaceMenu(page);
    await page.locator('.ws-pick').filter({ hasNotText: '待删项目' }).first().click();
    await expect(page.locator('.ws-menu')).toHaveCount(0, { timeout: 8000 });

    await openWorkspaceMenu(page);
    // 「待删项目」不再是当前工作区，删除按钮可用
    const row = page.locator('.ws-row').filter({ hasText: '待删项目' });
    await row.locator('.ws-del').click();
    // 二次确认出现在原地
    await expect(row.locator('.ws-confirm')).toBeVisible();
    await row.locator('.ws-confirm .mini-btn.danger').click();
    // 确认之后这一行消失
    await expect(page.locator('.ws-name', { hasText: '待删项目' })).toHaveCount(0, { timeout: 8000 });
    await expect(page.locator('.ws-row')).toHaveCount(1);

    expectNoErrors(errors);
  });

  test('点外部或按 Esc 关闭工作区菜单', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    await openWorkspaceMenu(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('.ws-menu')).toHaveCount(0);

    // 再开一次，点菜单外面关掉
    await openWorkspaceMenu(page);
    await page.locator('.doc, .welcome').first().click({ position: { x: 5, y: 5 } });
    await expect(page.locator('.ws-menu')).toHaveCount(0);

    expectNoErrors(errors);
  });
});

test.describe('P1-6 命令面板入口', () => {
  test('命令面板里能找到扫描范围与工作区三条命令', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    await openCommandPalette(page);
    const input = page.locator('.cmd-input');

    // 搜「全部」应该命中「显示全部文件（含图片/附件）」
    await input.fill('全部');
    await expect(
      page.locator('.cmd-item', { hasText: '显示全部文件' }).first(),
    ).toBeVisible({ timeout: 8000 });

    await input.fill('工作区');
    await expect(page.locator('.cmd-title', { hasText: '工作区：保存 / 切换 / 删除' })).toBeVisible();
    await expect(page.locator('.cmd-title', { hasText: '保存当前工作区' })).toBeVisible();

    expectNoErrors(errors);
  });

  test('从命令面板执行「显示全部文件」真的会切换模式', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    await openCommandPalette(page);
    await page.locator('.cmd-input').fill('全部文件');
    await page.locator('.cmd-item', { hasText: '显示全部文件' }).first().click();

    // 面板关掉，模式按钮变成「全部」
    await expect(page.locator('.cmd-overlay')).toHaveCount(0);
    await expect(page.locator('.tree-mode')).toHaveText('全部', { timeout: 8000 });

    expectNoErrors(errors);
  });

  test('从命令面板打开工作区菜单（侧栏收起时也能开）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 先收起侧栏。**收起用的是 `.hide` 类 + 负 margin-left，元素仍然有
    // 非零尺寸**，所以 `toBeHidden()` 永远不会成立 —— 只能断言类名
    // （与 `06-persist.spec.ts` 同一套判据）。
    await page.keyboard.press('Control+b');
    await expect(page.locator('.shell__side')).toHaveClass(/hide/);

    await openCommandPalette(page);
    await page.locator('.cmd-input').fill('工作区');
    await page.locator('.cmd-item', { hasText: '工作区：保存 / 切换 / 删除' }).first().click();

    // 侧栏被自动展开，菜单可见 —— 否则「点了没反应」
    await expect(page.locator('.shell__side')).not.toHaveClass(/hide/, { timeout: 8000 });
    await expect(page.locator('.ws-menu')).toBeVisible();

    expectNoErrors(errors);
  });
});
