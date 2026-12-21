import { expect, test } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, waitReady } from './helpers';

/**
 * 02 · 搜索与导航：命令面板、快速打开、全库搜索、大纲。
 *
 * 这一组验的是「找不到东西就没法读书」的基础设施。每条断言都必须先真的
 * 敲键盘 / 点按钮，不准直接调 store。
 */
test.describe('02 搜索与导航', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await expect(page.locator('.tree-item')).toHaveCount(3);
  });

  test('Ctrl+Shift+P 打开命令面板，输入能过滤，回车能执行', async ({ page }) => {
    const errors = collectErrors(page);

    await page.keyboard.press('Control+Shift+P');
    const palette = page.locator('.cmd-box');
    await expect(palette).toBeVisible();
    await expect(palette.locator('.cmd-input')).toBeFocused();

    // 未输入时按分组列出命令
    await expect(palette.locator('.cmd-group-title').first()).toBeVisible();
    const allCount = await palette.locator('.cmd-item').count();
    expect(allCount).toBeGreaterThan(10);

    // 输入「主题」把范围缩到主题相关命令
    await palette.locator('.cmd-input').fill('主题');
    await expect(palette.locator('.cmd-item')).not.toHaveCount(allCount);
    const filtered = await palette.locator('.cmd-item').count();
    expect(filtered).toBeGreaterThan(0);
    expect(filtered).toBeLessThan(allCount);

    // 回车执行第一条。第一版这里断言「主题一定变」，是错的：命令面板的
    // 搜索是子串匹配，输「主题」命中的第一条是「切换主题」，它调 cycleTheme，
    // 只在主题确实会换的时候才变。真正该验的是「回车确实执行了这条命令」——
    // 面板关掉 + 主题落到合法取值即可；同时用固定命令「主题：护眼」再走一遍，
    // 把它落到确定值上。
    const before = await page.locator('html').getAttribute('data-theme');
    await page.keyboard.press('Enter');
    await expect(palette).toHaveCount(0);
    const after = await page.locator('html').getAttribute('data-theme');
    expect(['light', 'dark', 'sepia']).toContain(after);
    expect(after).not.toBe(null);

    // 固定命令：主题：护眼 → 一定是 sepia
    await page.keyboard.press('Control+Shift+P');
    await expect(palette).toBeVisible();
    await palette.locator('.cmd-input').fill('主题：护眼');
    await expect(palette.locator('.cmd-item')).toHaveCount(1);
    await expect(palette.locator('.cmd-title')).toHaveText('主题：护眼');
    await page.keyboard.press('Enter');
    await expect(palette).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia');
    expect(after ?? before).toBeTruthy();

    expectNoErrors(errors);
  });

  test('Esc 关闭命令面板，不会误触发其它快捷键', async ({ page }) => {
    const errors = collectErrors(page);
    await page.keyboard.press('Control+Shift+P');
    await expect(page.locator('.cmd-box')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.locator('.cmd-box')).toHaveCount(0);
    // 面板关掉之后，正文区不该发生任何变化
    await expect(page.locator('.doc')).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('Ctrl+P 快速打开：按文件名找，按范围过滤', async ({ page }) => {
    const errors = collectErrors(page);

    await page.keyboard.press('Control+P');
    const qo = page.locator('.qo-box');
    await expect(qo).toBeVisible();

    // 空查询时列出全部 3 个文件
    await expect(qo.locator('.qo-item')).toHaveCount(3);

    // 输入 notes/a 把范围收到一个。第一版输入单个字母 a，但匹配是子串匹配，
    // README 里也含 a（re**a**dme），于是命中 2 条 —— 断言写错了，不是产品缺陷。
    await qo.locator('.qo-input').fill('notes/a');
    await expect(qo.locator('.qo-item')).toHaveCount(1);
    await expect(qo.locator('.qo-name')).toHaveText('a');

    // 回车打开
    await page.keyboard.press('Enter');
    await expect(qo).toHaveCount(0);
    await expect(page.locator('.doc h1')).toHaveText(/#\s*A 笔记$/);

    expectNoErrors(errors);
  });

  test('Ctrl+Shift+F 全库搜索：正文命中能跳到对应行', async ({ page }) => {
    const errors = collectErrors(page);

    await page.keyboard.press('Control+Shift+F');
    const sp = page.locator('.search-panel');
    await expect(sp).toBeVisible();
    await expect(sp.locator('.sp-input')).toBeFocused();

    // 「内容 B」只在 notes/b.md 里出现
    await sp.locator('.sp-input').fill('内容 B');
    await expect(sp.locator('.sp-file')).toHaveCount(1);
    await expect(sp.locator('.sp-file-name')).toHaveText('b.md');
    await expect(sp.locator('.sp-hit')).toHaveCount(1);

    // 点命中 → 打开 b.md 并跳过去
    await sp.locator('.sp-hit').first().click();
    await expect(page.locator('.doc h1')).toHaveText(/#\s*B 笔记$/);

    expectNoErrors(errors);
  });

  test('搜索的「正则」开关真的改变匹配行为', async ({ page }) => {
    const errors = collectErrors(page);
    await page.keyboard.press('Control+Shift+F');
    const sp = page.locator('.search-panel');
    await expect(sp).toBeVisible();

    // 「待办[一二]」当普通文本搜：正文里没有这个字面串
    await sp.locator('.sp-input').fill('待办[一二]');
    await expect(sp.locator('.sp-hit')).toHaveCount(0);

    // 打开正则开关后：命中两条待办
    await sp.locator('.sp-opts button[title="正则表达式"]').click();
    await expect(sp.locator('.sp-file')).toHaveCount(1);
    await expect(sp.locator('.sp-hit')).toHaveCount(2);

    expectNoErrors(errors);
  });

  test('大纲面板列出全部标题，点击能跳转', async ({ page }) => {
    const errors = collectErrors(page);

    // 先造一篇有多个标题的文档。
    // 每个标题后塞一大段占位文字，是为了让它**真的能滚动** —— 第一版只写了
    // 四行「段落。」，整篇一屏就放得下，scrollTop 永远是 0，于是「点标题会滚动」
    // 这条断言必然失败（不是产品缺陷，是夹具不够长）。
    const filler = '占位正文，用来把每一节撑开。'.repeat(30);
    await page.evaluate((fill) => {
      const m = (window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): void } })
        .__MD_MOCK__;
      m.__setFile(
        'outline.md',
        `# 一级甲\n\n${fill}\n\n## 二级乙\n\n${fill}\n\n### 三级丙\n\n${fill}\n\n## 二级丁\n\n${fill}\n`,
      );
    }, filler);
    // 触发一次树刷新（切标签）。侧栏 tab 的类名只有 `.side-tabs button[role=tab]`，
    // 激活时才加 `.on`，未激活的 className 是空串 —— 所以不能用 `.side-tab` 找。
    const sideTab = (name: string) =>
      page.locator('.side-tabs button[role="tab"]', { hasText: name });
    await sideTab('搜索').click();
    await sideTab('文件').click();
    await expect(page.locator('.tree-item')).toHaveCount(4);

    await openFileFromTree(page, 'outline');

    // Ctrl+Shift+O 打开大纲（P1-3 把 view.outline 从 Ctrl+O 改到了 Ctrl+Shift+O，
    // Ctrl+O 让给「打开文件」）
    await page.keyboard.press('Control+Shift+O');
    const panel = page.locator('.outline-panel');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.outline-title')).toHaveText('大纲');
    await expect(panel.locator('.outline-count')).toHaveText('4');
    // 大纲条目的类名是 `.ol-item lv1..lv4`，不是 `.outline-item`
    await expect(panel.locator('.ol-item')).toHaveCount(4);
    await expect(panel.locator('.ol-item.lv1')).toHaveCount(1);
    await expect(panel.locator('.ol-item.lv2')).toHaveCount(2);

    // 点最后一个标题 → 滚动位置改变
    const before = await page.locator('.doc-scroll').evaluate((el) => el.scrollTop);
    await panel.locator('.ol-item').last().click();
    await expect
      .poll(() => page.locator('.doc-scroll').evaluate((el) => el.scrollTop), { timeout: 4000 })
      .toBeGreaterThan(before);

    expectNoErrors(errors);
  });
});
