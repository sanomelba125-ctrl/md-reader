import { expect, test } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, waitReady } from './helpers';

/**
 * 04 · 阅读体验：主题、字号、专注模式、正文查找条、标题目录。
 *
 * 这些是「读起来舒不舒服」的开关，全部走顶栏按钮 / 快捷键，
 * 断言落在 `html[data-theme]`、CSS 变量、DOM 上。
 */
test.describe('04 主题与阅读体验', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await expect(page.locator('.tree-item')).toHaveCount(3);
    await openFileFromTree(page, 'README');
  });

  test('主题循环切换：dark → light → sepia → system → dark，且写在 html 上', async ({ page }) => {
    const errors = collectErrors(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.locator('.icon-btn[aria-label="切换主题"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.locator('.icon-btn[aria-label="切换主题"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia');
    // R11-S3：第四档是「跟随系统」。Playwright 默认模拟浅色（`colorScheme` 未指定
    // 时按 light），所以这一档落地的 `data-theme` 是 `light`，但**偏好**是 system。
    await page.locator('.icon-btn[aria-label="切换主题"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.locator('.icon-btn[aria-label="切换主题"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    expectNoErrors(errors);
  });

  test('换主题不重建正文 DOM（保住滚动位置与批注）', async ({ page }) => {
    const errors = collectErrors(page);
    // 造一段长文，让页面能滚动
    await page.evaluate(() => {
      const m = (window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): void } })
        .__MD_MOCK__;
      const body = '# 长文\n\n' + '用于滚动的一段话。'.repeat(40) + '\n\n';
      m.__setFile('long.md', body.repeat(6));
    });
    // 等新文件真的出现在树里（`fs-changed` → refresh 是异步的）。
    // 不等的话，那次 refresh 会在记下节点引用之后才落地，`knownMd` 一变
    // Reader 就整体重渲染 —— 看着像「换主题把 DOM 重建了」，其实是自己吵醒的。
    await expect(page.locator('.tree-item')).toHaveCount(4);
    await openFileFromTree(page, 'long');
    // 再稳一拍：open 之后还会补一次树刷新
    await expect(page.locator('.tree-item')).toHaveCount(4);
    await page.waitForTimeout(600);

    // 记下正文容器与某个标题节点的身份
    const before = await page.evaluate(() => {
      const doc = document.querySelector('.doc');
      const h1 = document.querySelector('.doc h1');
      (window as unknown as { __docRef: Element | null }).__docRef = doc;
      (window as unknown as { __h1Ref: Element | null }).__h1Ref = h1;
      const sc = document.querySelector('.doc-scroll');
      if (sc) sc.scrollTop = 400;
      return { scrollTop: sc?.scrollTop ?? 0, hasH1: !!h1 };
    });
    expect(before.hasH1).toBe(true);
    expect(before.scrollTop).toBeGreaterThan(0);

    await page.locator('.icon-btn[aria-label="切换主题"]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    const after = await page.evaluate(() => {
      const doc = document.querySelector('.doc');
      const h1 = document.querySelector('.doc h1');
      const w = window as unknown as { __docRef: Element | null; __h1Ref: Element | null };
      const sc = document.querySelector('.doc-scroll');
      return {
        docSame: doc === w.__docRef,
        h1Same: h1 === w.__h1Ref,
        scrollTop: sc?.scrollTop ?? 0,
      };
    });
    // 换主题只该换 CSS 变量，不该重建 DOM
    expect(after.docSame, '换主题把 .doc 重建了').toBe(true);
    expect(after.h1Same, '换主题把正文节点重建了').toBe(true);
    expect(after.scrollTop, '换主题把滚动位置重置了').toBeGreaterThan(0);

    expectNoErrors(errors);
  });

  test('字号增大/减小真的改了 CSS 变量', async ({ page }) => {
    const errors = collectErrors(page);
    const readFont = () =>
      page.evaluate(() => {
        const el = document.querySelector('.doc');
        return el ? getComputedStyle(el).fontSize : '';
      });

    const base = await readFont();
    expect(base).not.toBe('');

    await page.locator('.icon-btn[aria-label="字号增大"]').click();
    await expect.poll(readFont).not.toBe(base);
    const bigger = await readFont();
    await page.locator('.icon-btn[aria-label="字号减小"]').click();
    await expect.poll(readFont).toBe(base);
    expect(bigger).not.toBe(base);

    expectNoErrors(errors);
  });

  test('专注模式隐藏侧栏与顶栏，Esc 退出', async ({ page }) => {
    const errors = collectErrors(page);
    await expect(page.locator('.shell__side')).toBeVisible();
    await expect(page.locator('.topbar')).toBeVisible();

    // view.zen 的键位是 Ctrl+Shift+Z（不是 Ctrl+Shift+Enter）
    await page.keyboard.press('Control+Shift+Z');
    await expect(page.locator('.shell')).toHaveClass(/zen/);
    await expect(page.locator('body')).toHaveClass(/zen-mode/);
    await expect(page.locator('.shell__side')).toBeHidden();
    await expect(page.locator('.topbar')).toBeHidden();
    await expect(page.locator('.zen-hint')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('.shell')).not.toHaveClass(/zen/);
    await expect(page.locator('.shell__side')).toBeVisible();

    expectNoErrors(errors);
  });

  test('Ctrl+F 在正文里查找：命中计数、上下跳、Esc 关闭', async ({ page }) => {
    const errors = collectErrors(page);
    // 造一篇有多个命中词的文档
    await page.evaluate(() => {
      const m = (window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): void } })
        .__MD_MOCK__;
      m.__setFile(
        'find.md',
        '# 查找用\n\n第一处苹果。\n\n第二处苹果。\n\n第三处苹果。\n\n结尾。\n',
      );
    });
    await openFileFromTree(page, 'find');

    await page.keyboard.press('Control+F');
    const bar = page.locator('.find-bar');
    await expect(bar).toBeVisible();
    await expect(bar.locator('.find-bar__input')).toBeFocused();

    await bar.locator('.find-bar__input').fill('苹果');
    await expect(bar.locator('.find-bar__status')).toHaveText('1 / 3');

    // 下一处
    await bar.locator('.find-bar__nav[aria-label="下一处"]').click();
    await expect(bar.locator('.find-bar__status')).toHaveText('2 / 3');
    await bar.locator('.find-bar__nav[aria-label="下一处"]').click();
    await expect(bar.locator('.find-bar__status')).toHaveText('3 / 3');
    // 再下一处回到第一处（环回）
    await bar.locator('.find-bar__nav[aria-label="下一处"]').click();
    await expect(bar.locator('.find-bar__status')).toHaveText('1 / 3');
    // 上一处
    await bar.locator('.find-bar__nav[aria-label="上一处"]').click();
    await expect(bar.locator('.find-bar__status')).toHaveText('3 / 3');

    // 搜不到时给「无结果」
    await bar.locator('.find-bar__input').fill('不存在的东西');
    await expect(bar.locator('.find-bar__status')).toHaveText('无结果');

    // Esc 关闭
    await bar.locator('.find-bar__input').press('Escape');
    await expect(bar).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('Ctrl+F 查找条的正则开关生效，非法正则给出错误提示', async ({ page }) => {
    const errors = collectErrors(page);
    await page.evaluate(() => {
      const m = (window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): void } })
        .__MD_MOCK__;
      m.__setFile('re.md', '# 正则\n\n待办一。\n\n待办二。\n\n待办三。\n');
    });
    await openFileFromTree(page, 're');

    await page.keyboard.press('Control+F');
    const bar = page.locator('.find-bar');
    await expect(bar).toBeVisible();

    // 关着正则时，`待办[一二]` 是字面量，一条也搜不到
    await bar.locator('.find-bar__input').fill('待办[一二]');
    await expect(bar.locator('.find-bar__status')).toHaveText('无结果');

    // 打开正则 → 命中两处。选项按钮没有 aria-label，只有 title 和文案 `.*`
    const regexBtn = bar.locator('.find-bar__opt[title^="把查询词当作正则表达式"]');
    await regexBtn.click();
    await expect(regexBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(bar.locator('.find-bar__status')).toHaveText('1 / 2');

    // 非法正则 → 状态条变错误色并给提示
    await bar.locator('.find-bar__input').fill('待办[');
    await expect(bar.locator('.find-bar__status')).toHaveClass(/is-error/);

    expectNoErrors(errors);
  });
});
