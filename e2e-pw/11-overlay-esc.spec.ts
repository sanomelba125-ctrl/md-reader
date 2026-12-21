import { expect, test, type Page } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, waitReady } from './helpers';

/**
 * 11 · 覆盖层栈的 Esc 契约（第四轮审计 P1-1）。
 *
 * 背景：`App.tsx` 删掉了 `anyModalOpen` 布尔，改成「浮层自己压栈、栈空才轮到
 * 模式类行为」。但当时只给灯箱 / 命令面板 / 快速打开这几个接上了栈，
 * **设置、导出、快捷键帮助、差异对比四个弹窗压根没接**，于是按 Esc 关不掉
 * 弹窗，而且这个 Esc 会一路冒泡到 `App.tsx` 的 `view.zenExit`，把底层的
 * 专注模式一起退掉 —— 一次按键退两层。
 *
 * 用例的构造顺序很关键：**先开弹窗，再按 Ctrl+Shift+Z 进专注模式**。
 * 反过来不行 —— 专注模式会把 `.topbar` 整个隐藏（`display:none`），
 * 顶栏上的设置/导出/快捷键按钮就点不到了。而「弹窗开着时进专注模式」
 * 恰恰也是真实路径（用户边看设置边切专注），并且它同时提供了
 * 「下层有模式」这个复现缺陷的必要条件。
 */

async function openSettings(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="设置"]').click();
  await expect(page.locator('.modal.settings-modal')).toBeVisible();
}

async function openExport(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="导出"]').click();
  await expect(page.locator('.modal.export-modal')).toBeVisible();
}

async function openHelp(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="快捷键"]').click();
  await expect(page.locator('.modal.shortcuts-modal')).toBeVisible();
}

/** 进专注模式（键位是 Ctrl+Shift+Z，不是 Ctrl+Shift+Enter） */
async function enterZen(page: Page): Promise<void> {
  await page.keyboard.press('Control+Shift+Z');
  await expect(page.locator('.shell')).toHaveClass(/zen/);
  await expect(page.locator('body')).toHaveClass(/zen-mode/);
  // 专注模式确实藏了顶栏 —— 这正是「必须先开弹窗」的原因
  await expect(page.locator('.topbar')).toBeHidden();
}

async function expectZenOn(page: Page): Promise<void> {
  await expect(page.locator('.shell')).toHaveClass(/zen/);
}

async function expectZenOff(page: Page): Promise<void> {
  await expect(page.locator('.shell')).not.toHaveClass(/zen/);
}

/**
 * Tab 若干次，断言焦点始终留在 `scope` 里。
 *
 * 不判「焦点落在哪个具体元素」—— 那取决于 DOM 顺序，改一次布局就会挂。
 * 判的是不变量：**键盘用户在浮层里出不去**。
 */
async function expectFocusTrapped(page: Page, scope: string): Promise<void> {
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate((sel) => {
      const root = document.querySelector(sel);
      const a = document.activeElement;
      return !!root && !!a && root.contains(a);
    }, scope);
    expect(inside, `第 ${i + 1} 次 Tab 之后焦点跑到浮层外了`).toBe(true);
  }
}

test.describe('11 覆盖层 Esc：只关最上面那一层', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await expect(page.locator('.tree-item')).toHaveCount(3);
    await openFileFromTree(page, 'README');
  });

  test('设置页：Esc 关掉设置，专注模式还在；再按一次才退专注', async ({ page }) => {
    const errors = collectErrors(page);

    await openSettings(page);
    await enterZen(page);

    await page.keyboard.press('Escape');

    await expect(page.locator('.modal.settings-modal')).toHaveCount(0);
    // 关键断言：旧代码这里专注模式会一起退掉
    await expectZenOn(page);

    // 栈空了，这一次才轮到模式
    await page.keyboard.press('Escape');
    await expectZenOff(page);

    expectNoErrors(errors);
  });

  test('设置页：Esc 关闭后焦点回到「设置」按钮，Tab 被圈在弹窗内', async ({ page }) => {
    const errors = collectErrors(page);

    await openSettings(page);
    await expectFocusTrapped(page, '.modal.settings-modal');
    // 焦点陷阱把焦点移开了，先手动还到「完成」按钮上再关，
    // 这样「关窗回焦」的断言才不依赖 Tab 停在哪
    await page.locator('.modal.settings-modal .m-foot button', { hasText: '完成' }).focus();

    await page.keyboard.press('Escape');

    await expect(page.locator('.modal.settings-modal')).toHaveCount(0);
    // 还焦点：回到当初触发它的那个按钮，而不是掉回 body
    await expect(page.locator('.icon-btn[aria-label="设置"]')).toBeFocused();

    expectNoErrors(errors);
  });

  test('导出对话框：Esc 关对话框，专注模式还在', async ({ page }) => {
    const errors = collectErrors(page);

    await openExport(page);
    await enterZen(page);

    await page.keyboard.press('Escape');

    await expect(page.locator('.modal.export-modal')).toHaveCount(0);
    await expectZenOn(page);

    expectNoErrors(errors);
  });

  test('快捷键帮助：Esc 关闭，专注模式还在', async ({ page }) => {
    const errors = collectErrors(page);

    await openHelp(page);
    await enterZen(page);

    await page.keyboard.press('Escape');

    await expect(page.locator('.modal.shortcuts-modal')).toHaveCount(0);
    await expectZenOn(page);

    // 该退的是帮助，不是专注模式；再按一次专注模式才退
    await page.keyboard.press('Escape');
    await expectZenOff(page);

    expectNoErrors(errors);
  });

  test('差异对比：Esc 只关差异框，留在编辑模式并回到冲突三选一', async ({ page }) => {
    const errors = collectErrors(page);

    // 解锁 → 进编辑
    await page.locator('.lock-btn[aria-label="解锁"]').click();
    await page.locator('.icon-btn[aria-label="编辑模式"]').click();
    const cm = page.locator('.md-editor .cm-content');
    await expect(cm).toBeVisible();

    // 打字，制造未保存改动
    await cm.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText('\n\nE2E 追加的一行。\n');
    await expect(page.locator('.edit-dirty')).toBeVisible();

    // 模拟「磁盘被别人改了」：mock 的 `__setFile` 会推进 mtime，
    // 而编辑中的 `useLiveSync` 只弹提示、不刷新正文 —— 正是冲突现场。
    await page.evaluate(() => {
      const m = (
        window as unknown as {
          __MD_MOCK__: {
            __getFile(p: string): string | undefined;
            __setFile(p: string, c: string): void;
          };
        }
      ).__MD_MOCK__;
      const cur = m.__getFile('README.md') ?? '';
      m.__setFile('README.md', `${cur}\n<!-- external -->\n`);
    });

    // 保存 → 结构化冲突框
    await page.keyboard.press('Control+S');
    const conflict = page.locator('.modal', { hasText: '文件冲突' });
    await expect(conflict).toBeVisible();
    await expect(conflict.locator('.m-foot button')).toHaveText(['取消', '查看差异', '强制覆盖']);

    // 进差异视图
    await conflict.locator('.m-foot button', { hasText: '查看差异' }).click();
    const diff = page.locator('.modal.diff-modal');
    await expect(diff).toBeVisible();
    await expect(diff.locator('h3')).toHaveText('差异对比');
    // MergeView 真的挂上了两个编辑器（不是 window.open 出来的裸 <pre>）
    await expect(diff.locator('.cm-editor')).toHaveCount(2);

    await page.keyboard.press('Escape');

    // 差异框关掉，但**冲突框回来了**、编辑模式还在 —— 一次 Esc 只退一层
    await expect(diff).toHaveCount(0);
    await expect(conflict).toBeVisible();
    await expect(page.locator('.edit-pane')).toBeVisible();
    await expect(page.locator('.edit-dirty')).toBeVisible();

    // 再按一次才关掉冲突框（等同取消保存），仍留在编辑模式
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal', { hasText: '文件冲突' })).toHaveCount(0);
    await expect(page.locator('.edit-pane')).toBeVisible();

    expectNoErrors(errors);
  });

  test('两层叠加：设置页之上再开快捷键帮助，Esc 先关帮助', async ({ page }) => {
    const errors = collectErrors(page);

    await openSettings(page);
    // `?` 是 help.shortcuts 的键位。设置页开着时这个全局快捷键仍然生效 ——
    // 于是栈里叠了两层，正好验证「栈顶优先」而不是「谁先注册谁赢」。
    await page.keyboard.press('Shift+Slash');
    const help = page.locator('.modal.shortcuts-modal');
    await expect(help).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(help).toHaveCount(0);
    // 设置页还在 —— 一次只退一层
    await expect(page.locator('.modal.settings-modal')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('.modal.settings-modal')).toHaveCount(0);

    expectNoErrors(errors);
  });
});
