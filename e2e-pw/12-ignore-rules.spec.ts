/**
 * 12 · 自定义忽略规则的端到端闭环（第六轮 R6-4）。
 *
 * 审计原文的验收标准：「设置页填入 `**\/drafts/**` 后落库、侧栏隐藏
 * `drafts/` 下的笔记、全局搜索搜不到；清空后即时恢复。」
 *
 * 这条链路跨了四层，任何一层断掉用户都只会看到「设了没用」：
 *   1. `src/features/settings/SettingsPanel.tsx` 的 textarea → `useUiStore`
 *   2. `src/App.tsx` 的精确同步 effect：600ms 防抖 → `backend.uiSet('ignoreRules')`
 *      → `useWorkspaceStore.refresh()`
 *   3. 后端 `commands.rs::ui_set` 特判 → `AppState::set_ignore_rules` →
 *      `invalidate_all_indexes()`（此刻走到 mock 里就是 `uiPrefs` 更新）
 *   4. `scanner.rs::CustomIgnore`（mock 侧 `mockIgnoreMatcher`）在
 *      `filter_entry` / 搜索索引两处同时生效
 *
 * 所以这一组**必须全部从界面操作出发**：在设置页里真的敲字、真的关掉
 * 设置页、真的去搜。直接 `backend.uiSet` 造状态就把第 1、2 层绕过去了，
 * 那正是被点名的缺陷所在。
 *
 * mock 的种子是 3 个文件（README / notes/a / notes/b），`notes/` 是分组、
 * 不额外贡献 `.tree-item`，所以 `.tree-item` 计数直接等于文件数。
 */

import { expect, test, type Page } from '@playwright/test';

import { collectErrors, expectNoErrors, openWorkspace, seedMockFile, waitReady } from './helpers';

/** 只在 `drafts/wip.md` 里出现的字样，用来验「搜索搜不到」 */
const DRAFT_ONLY = '草稿里的独有句子';

/** 打开设置页（顶栏齿轮按钮） */
async function openSettings(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="设置"]').click();
  await expect(page.locator('.modal.settings-modal')).toBeVisible();
}

/**
 * 在设置页里写忽略规则，然后关掉设置页。
 *
 * 关设置页是必要的：`App.tsx` 的同步 effect 不依赖设置页是否打开，
 * 但「改完不关」会掩盖「关掉之后规则还在不在」这个真实疑问。
 * 关的方式与用户一致 —— 点「完成」按钮。
 */
async function setIgnoreRules(page: Page, rules: string): Promise<void> {
  await openSettings(page);
  const area = page.locator('.modal.settings-modal textarea.set-area');
  await expect(area).toBeVisible();
  await area.fill(rules);
  await page.locator('.modal.settings-modal .m-foot button', { hasText: '完成' }).click();
  await expect(page.locator('.modal.settings-modal')).toHaveCount(0);
}

/**
 * 等侧栏文件树收敛到期望条数。
 *
 * 600ms 防抖 + `refresh()` 是异步的，直接 `toHaveCount` 会偶发超时；
 * 用 Playwright 的自动重试即可，但给足超时（防抖 600ms + 扫描）。
 */
async function expectTreeCount(page: Page, n: number): Promise<void> {
  await expect(page.locator('.tree-item')).toHaveCount(n, { timeout: 15_000 });
}

/**
 * 全库搜索，返回命中的文件条目数与命中行数。
 *
 * 收敛判据用 `.sp-meta` 里的「命中 N 处，分布在 M 个文件」——
 * 那是 `SearchPanel.tsx:170` 在 `result` 落地后唯一会写的文案。
 * 直接轮询 `.sp-hit` 计数会在「0 命中」时永远等不到变化。
 *
 * **搜完必须切回「文件」页签**：`Ctrl+Shift+F` 走的是 `search.workspace`，
 * 它会把侧栏 `tab` 切成 `'search'`，此时文件树整个不在 DOM 里，
 * 后面所有 `.tree-item` 断言都会看到 0（第一版没切回来，四个用例里
 * 唯一的失败就出在这）。
 */
async function searchAndCount(
  page: Page,
  q: string,
): Promise<{ files: number; hits: number }> {
  await page.keyboard.press('Control+Shift+F');
  const sp = page.locator('.search-panel');
  await expect(sp).toBeVisible();
  await sp.locator('.sp-input').fill(q);
  await expect(sp.locator('.sp-meta')).toContainText('命中', { timeout: 10_000 });
  const files = await sp.locator('.sp-file').count();
  const hits = await sp.locator('.sp-hit').count();
  // 清掉搜索词，再切回文件页签（`clear()` 只清文字，不改 tab）
  await page.keyboard.press('Escape');
  await page.locator('.side-tabs button[role="tab"]', { hasText: '文件' }).click();
  await expect(page.locator('.tree')).toBeVisible();
  return { files, hits };
}

test.describe('12 自定义忽略规则端到端（R6-4）', () => {
  test('设置页写 **/drafts/** → 侧栏隐藏、搜索搜不到；清空后即时恢复', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    // 造一篇草稿，内容里的句子只在这里出现
    await seedMockFile(page, 'drafts/wip.md', `# 草稿\n\n${DRAFT_ONLY}。\n`);
    await expectTreeCount(page, 4);

    // 忽略之前：搜得到
    const before = await searchAndCount(page, DRAFT_ONLY);
    expect(before.files).toBe(1);
    expect(before.hits).toBe(1);

    // 写规则
    await setIgnoreRules(page, '**/drafts/**');

    // 侧栏立刻少一条
    await expectTreeCount(page, 3);
    await expect(
      page.locator('.tree-item').filter({ has: page.locator('.tree-name', { hasText: /^wip$/ }) }),
    ).toHaveCount(0);

    // 搜索也搜不到了
    const during = await searchAndCount(page, DRAFT_ONLY);
    expect(during.files).toBe(0);
    expect(during.hits).toBe(0);

    // 清空规则 → 立刻恢复
    await setIgnoreRules(page, '');
    await expectTreeCount(page, 4);
    const after = await searchAndCount(page, DRAFT_ONLY);
    expect(after.files).toBe(1);
    expect(after.hits).toBe(1);

    expectNoErrors(errors);
  });

  test('*.tmp.md 只忽略同后缀文件，正常笔记不受影响', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    await seedMockFile(page, 'notes/临时.tmp.md', '# 临时\n\n临时笔记。\n');
    await expectTreeCount(page, 4);

    await setIgnoreRules(page, '*.tmp.md');

    // 只剩「临时」这一篇被藏起来，种子三篇都还在
    await expectTreeCount(page, 3);
    await expect(
      page
        .locator('.tree-item')
        .filter({ has: page.locator('.tree-name', { hasText: /^临时\.tmp$/ }) }),
    ).toHaveCount(0);
    // 同目录的 a.md 仍然在
    await expect(
      page.locator('.tree-item').filter({ has: page.locator('.tree-name', { hasText: /^a$/ }) }),
    ).toHaveCount(1);

    expectNoErrors(errors);
  });

  test('# 注释行与空行既不算规则也不会崩', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    await seedMockFile(page, 'drafts/wip.md', `# 草稿\n\n${DRAFT_ONLY}。\n`);
    await expectTreeCount(page, 4);

    // 只有注释：不该忽略任何东西
    await setIgnoreRules(page, '# 这里只是备注\n\n   \n');
    // 等一轮防抖 + 刷新，确认树没有变化
    await page.waitForTimeout(1200);
    await expectTreeCount(page, 4);

    // 真正的规则跟在注释后面仍然生效
    await setIgnoreRules(page, `# 忽略草稿目录\n**/drafts/**\n`);
    await expectTreeCount(page, 3);

    expectNoErrors(errors);
  });

  /**
   * 规则真的落库了。
   *
   * **不能用 `page.reload()` 验「重启后还在」**：mock 后端的 `uiPrefs` 是
   * `createMockBackend()` 闭包里的普通对象（`src/backend/mock.ts`），
   * reload 会重建整个 JS 上下文，后端实例跟着重建，所有偏好回到种子状态。
   * 全项目又完全不用 localStorage/sessionStorage，没有别的跨页存储。
   * 「重启后恢复」是 Rust 侧 `store.rs` 的职责，已有 `cargo test` 覆盖。
   *
   * 这里验前端真正负责的那一半：**值真的写进了后端库**（`uiGetAll()` 里
   * 有、且是原样的字符串），并且关闭再打开设置页时 textarea 能回显。
   */
  test('规则真的落库，且设置页能回显', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    await seedMockFile(page, 'drafts/wip.md', `# 草稿\n\n${DRAFT_ONLY}。\n`);
    await expectTreeCount(page, 4);
    await setIgnoreRules(page, '**/drafts/**');
    await expectTreeCount(page, 3);

    // 600ms 防抖 + IPC 之后 `uiPrefs.ignoreRules` 应当就是那个字符串
    await expect
      .poll(
        async () => {
          const prefs = await page.evaluate(() =>
            (
              window as unknown as {
                __MD_MOCK__: { uiGetAll(): Promise<Record<string, unknown>> };
              }
            ).__MD_MOCK__.uiGetAll(),
          );
          return prefs['ignoreRules'];
        },
        { timeout: 10_000 },
      )
      .toBe('**/drafts/**');

    // 再打开设置页，textarea 应回显同一条规则
    await openSettings(page);
    await expect(page.locator('.modal.settings-modal textarea.set-area')).toHaveValue(
      '**/drafts/**',
    );
    await page.locator('.modal.settings-modal .m-foot button', { hasText: '完成' }).click();

    expectNoErrors(errors);
  });
});
