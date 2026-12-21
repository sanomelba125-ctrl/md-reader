import { expect, test } from '@playwright/test';
import { collectErrors, expectNoErrors } from './helpers';

/**
 * 01 · 应用能起来，Mock 后端接上了，欢迎页到打开文件的闭环能走通。
 *
 * 这一组是「基础设施冒烟」：后面的组都假设这些都成立。
 *
 * 两个写断言时踩过的坑，后面各组都会遇到，记在这里：
 *   1. `.doc h1` 的文本是 `#标题`，不是 `标题` —— `decorateHeadings`
 *      （`src/render/pipeline.ts:329`）给每个标题插了一个 `.anchor-btn`
 *      悬停锚点，它的文本就是一个 `#`。这是真实 DOM，断言必须带上它。
 *   2. Playwright 的 `hasText` 是**子串**匹配且不区分大小写，
 *      `filter({ hasText: 'a' })` 会同时命中 `README`。要么用锚定正则
 *      `/^a$/`，要么用 `getByText(..., { exact: true })`。
 */
test.describe('01 启动与打开文件', () => {
  test('欢迎页正常渲染，后端是 mock', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/');

    await expect(page.locator('.shell')).toBeVisible();
    await expect(page.locator('.welcome__logo')).toContainText('MD');
    await expect(page.locator('.welcome__logo')).toContainText('阅读器');
    await expect(page.locator('.welcome__sub')).toContainText('离线、本地优先');

    // 后端种类真的印在界面上（不是我们口头声称走 mock）
    await expect(page.locator('.welcome__keys code')).toHaveText('mock');

    // 两个大按钮都在。注意「打开文件夹」包含「打开文件」四个字，
    // 所以按 `.big-btn__title` 的整串精确匹配，不能用子串过滤。
    // R7 §5.2：文案前的 emoji 已换成矢量图标，只按文字匹配。
    await expect(page.locator('.big-btn__title', { hasText: /^打开文件夹$/ })).toBeVisible();
    await expect(page.locator('.big-btn__title', { hasText: /^打开文件$/ })).toBeVisible();
    await expect(page.locator('.big-btn')).toHaveCount(2);

    expectNoErrors(errors);
  });

  test('点「打开文件夹」把目录加进工作区并渲染文件树', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/');

    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();

    // 文件树出现，且 mock 种下的 3 个文件都在（文件名已去掉 .md 扩展名）
    await expect(page.locator('.tree-item')).toHaveCount(3);
    await expect(page.locator('.tree-name', { hasText: /^README$/ })).toBeVisible();
    await expect(page.locator('.tree-name', { hasText: /^a$/ })).toBeVisible();
    await expect(page.locator('.tree-name', { hasText: /^b$/ })).toBeVisible();

    // 注意：加了根但还没打开任何文档，所以欢迎页**仍然在**（右侧还没内容可显示）。
    // 欢迎页只在有文档时才被 ReaderPane 取代，这条边界是产品行为，不是 bug。
    await expect(page.locator('.welcome__logo')).toBeVisible();

    // 侧栏「添加文件夹」按钮在有根之后就不再显示（它只在空态出现）
    await expect(page.locator('.side-add-btn')).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('点文件树里的文件能打开正文，标题与内容都正确', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/');
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();

    await page.locator('.tree-item', { hasText: 'README' }).click();

    const doc = page.locator('.doc');
    await expect(doc).toBeVisible();
    // `#` 是 hover 锚点按钮的文本，见文件头注释
    await expect(doc.locator('h1')).toHaveText(/#\s*Mock 文档$/);
    await expect(doc.locator('p').first()).toContainText('这是一个用于前端开发的假文件');

    /*
     * 状态栏拿到了真实的编码（证明后端读文件那段真的跑了）。
     *
     * R15-U5：编码/换行从 `.statusbar__left` 收进了 `.sb-meta-btn` ——
     * 一行 26px 的状态栏塞不下「行数 · 字数 · 时长 · 体积 · 编码 · 换行」。
     * 断言意图不变（编码确实来自后端），只是换了个落点。
     */
    await expect(page.locator('.sb-meta-btn')).toContainText('UTF-8');

    // 顶栏面包屑显示了文件名
    await expect(page.locator('.topbar__crumbs')).toContainText('README');

    expectNoErrors(errors);
  });

  test('打开多个文件会产生多个标签，切换标签正文跟着换', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/');
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();

    await page.locator('.tree-item', { hasText: 'README' }).click();
    await expect(page.locator('.doc h1')).toHaveText(/#\s*Mock 文档$/);

    await page.locator('.tree-item').filter({ hasText: /^a$/ }).click();
    await expect(page.locator('.doc h1')).toHaveText(/#\s*A 笔记$/);

    // 两个标签。注意标签名保留 `.md`（只有文件树里的 `.tree-name` 去掉了扩展名）
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab.on .tab-name')).toHaveText('a.md');

    // 切回第一个标签，正文换回 README
    await page.locator('.tab', { hasText: 'README' }).click();
    await expect(page.locator('.doc h1')).toHaveText(/#\s*Mock 文档$/);
    await expect(page.locator('.tab.on .tab-name')).toHaveText('README.md');

    expectNoErrors(errors);
  });
});
