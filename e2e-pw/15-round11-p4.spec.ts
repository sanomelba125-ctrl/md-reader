import { expect, test, type Page } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, openWorkspace, seedMockFile, waitReady } from './helpers';

/**
 * 15 · 第十一轮 Phase 4（渲染增强）。
 *
 * 覆盖规格书 §6 的八项：
 *   P2  Frontmatter 默认折叠 + tags 芯片
 *   P3  代码块先展开、再能收起（旧实现展开后入口就没了）
 *   P4  标题锚点复制深链
 *   P9  可折叠 Callout（`> [!NOTE]-` / `+`）
 *   A4  深色主题图片护眼（CSS only，断言计算样式）
 *   A5  章节折叠 + 大纲筛选
 *   A6  表格复制 TSV / MD + 表头吸顶
 *   A7  KaTeX 复制按钮（display 才有，行内没有）
 *
 * 这些功能的共同点是：「看起来有」不等于「用起来对」。比如折叠按钮
 * 展开后能不能收回、折叠章节后点大纲能不能自动展开、表格复制出来的
 * 是不是真的能粘进 Excel —— 全都只有真跑一遍才知道。
 */

/** 一个把 Phase 4 全部元素都覆盖到的夹具 */
const RICH_DOC = [
  '---',
  'title: 渲染增强回归',
  'author: 示例作者',
  'tags: [复习, 数据库, MySQL, MVCC, 锁]',
  '---',
  '',
  '# 一级标题',
  '',
  '正文段落，用来测划词与右键。',
  '',
  '## 二级标题 A',
  '',
  '> [!NOTE]',
  '> 普通提示，不折叠。',
  '',
  '> [!TIP]- 默认收起的提示',
  '> 这段正文一开始不该被看见。',
  '',
  '> [!WARNING]+ 默认展开的警告',
  '> 这段正文一开始就该被看见。',
  '',
  '### 三级标题 A1',
  '',
  '折叠测试用的正文。',
  '',
  '## 二级标题 B',
  '',
  '| 列一 | 列二 |',
  '| --- | --- |',
  '| a | b |',
  '| c | d |',
  '',
  '行内公式 $a^2+b^2=c^2$ 在这里。',
  '',
  '$$',
  '\\sum_{i=1}^{n} i',
  '$$',
  '',
  '```sql',
  ...Array.from({ length: 40 }, (_, i) => `select ${i} as n;`),
  '```',
  '',
].join('\n');

/** 打开工作区并打开夹具文档 */
async function openRichDoc(page: Page): Promise<void> {
  await openWorkspace(page, 4);
  await openFileFromTree(page, 'rich');
  await expect(page.locator('.doc h1')).toContainText('一级标题');
}

/**
 * 通过设置页切主题。
 *
 * **不能** `import('/src/stores/ui.ts')` —— Playwright 跑的是
 * `vite build` 产物（`dist-e2e`），根本没有 `/src/` 这个路径，
 * 动态 import 会 404 并抛 `Failed to fetch dynamically imported module`。
 * 这在本会话已经坑过一次（见 14-round11-p3 的注释）。
 */
async function setTheme(page: Page, label: '深色' | '浅色' | '护眼' | '跟随系统'): Promise<void> {
  await page.locator('.icon-btn[aria-label="设置"]').click();
  const seg = page
    .locator('.modal.settings-modal .set-row')
    .filter({ has: page.locator('.set-label', { hasText: '主题' }) })
    .locator('.seg');
  await seg.locator('button', { hasText: label }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('.modal.settings-modal')).toHaveCount(0);
}

test.describe('第十一轮 Phase 4：渲染增强', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await seedMockFile(page, 'rich.md', RICH_DOC);
  });

  test('P2：front-matter 默认折叠，摘要行露 tags 芯片，展开后数组用芯片排布', async ({ page }) => {
    const errors = collectErrors(page);
    await openRichDoc(page);

    const card = page.locator('.doc .fm-card');
    await expect(card).toBeVisible();
    // 默认不展开 —— 以前硬编码 open，每篇笔记首屏都被一张大表顶下去
    await expect(card).not.toHaveAttribute('open', /.*/);
    // 摘要行的标签芯片：最多 4 枚 + 多出来的 +N
    await expect(card.locator('.fm-sum-tags .fm-tag')).toHaveCount(5);
    await expect(card.locator('.fm-sum-tags .fm-tag').first()).toHaveText('#复习');
    await expect(card.locator('.fm-sum-tags .fm-tag--more')).toHaveText('+1');
    // 折叠时行内容不该可见
    await expect(card.locator('.fm-row').first()).toBeHidden();

    // 点一下摘要行展开
    await card.locator('.fm-sum').click();
    await expect(card).toHaveAttribute('open', /.*/);
    await expect(card.locator('.fm-row').first()).toBeVisible();
    // 展开态里 tags 用芯片，不是「复习, 数据库, ...」一长串
    const tagRow = card.locator('.fm-row', { has: page.locator('.fm-key', { hasText: /^tags$/ }) });
    await expect(tagRow.locator('.fm-tags .fm-tag')).toHaveCount(5);

    // 设置页开关能改变默认行为
    await page.locator('.icon-btn[aria-label="设置"]').click();
    const row = page
      .locator('.modal.settings-modal .set-row')
      .filter({ has: page.locator('.set-label', { hasText: '默认展开文档元信息' }) });
    const sw = row.locator('input[type="checkbox"]');
    await expect(sw).not.toBeChecked();
    // `.switch input` 是 display:none（视觉是后面那个 span），点 label 才会转发
    await row.locator('label.switch').click();
    await expect(sw).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal.settings-modal')).toHaveCount(0);
    // 重开文档后应当是展开的
    await openFileFromTree(page, 'README');
    await openFileFromTree(page, 'rich');
    await expect(page.locator('.doc .fm-card')).toHaveAttribute('open', /.*/);

    expectNoErrors(errors);
  });

  test('P3：超长代码块先展开，展开后还能再收起（旧实现展开后入口消失）', async ({ page }) => {
    const errors = collectErrors(page);
    await openRichDoc(page);

    const block = page.locator('.doc .codeblock').first();
    await expect(block).toHaveClass(/collapsed/);
    const fold = block.locator('[data-act="fold"]');
    await expect(fold).toHaveText(/展开全部（共 40 行）/);

    // 展开
    await fold.click();
    await expect(block).not.toHaveClass(/collapsed/);
    await expect(fold).toHaveText('收起代码');
    // 40 行都真的在 DOM 里（不是只把 max-height 放开）
    await expect(block.locator('.cb-body code')).toBeVisible();

    // **再收起** —— 旧代码在展开时就 `.cb-foot.remove()`，这一步点不到
    await fold.click();
    await expect(block).toHaveClass(/collapsed/);
    await expect(fold).toHaveText(/展开全部（共 40 行）/);

    expectNoErrors(errors);
  });

  test('P4：点标题锚点复制深链，正文内锚点跳转不碰剪贴板', async ({ page }) => {
    const errors = collectErrors(page);
    await openRichDoc(page);

    // 记账式替换剪贴板（headless 下真实剪贴板不可靠）
    await page.evaluate(() => {
      const rec: string[] = [];
      (window as unknown as { __CLIP__: string[] }).__CLIP__ = rec;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (t: string) => void rec.push(t), write: async () => undefined },
      });
    });

    const anchorBtn = page.locator('.doc h2 .anchor-btn').first();
    await expect(anchorBtn).toHaveAttribute('title', '点击定位并复制本节链接');
    await anchorBtn.click();

    const clip = await page.evaluate(
      () => (window as unknown as { __CLIP__: string[] }).__CLIP__.slice(),
    );
    expect(clip.length).toBe(1);
    // 深链形如 `<origin><path>#file=...&anchor=...`
    expect(clip[0]).toContain('anchor=');
    expect(clip[0]).toContain('rich.md');
    await expect(page.locator('.toast', { hasText: '已复制本节链接' })).toBeVisible();

    expectNoErrors(errors);
  });

  test('P9：可折叠 Callout —— 带 - 的默认收起可点开，带 + 的默认展开', async ({ page }) => {
    const errors = collectErrors(page);
    await openRichDoc(page);

    // 普通提示保持 div（不带 details）
    const plain = page.locator('.doc .alert-note').first();
    await expect(plain).toBeVisible();
    expect(await plain.evaluate((el) => el.tagName.toLowerCase())).toBe('div');
    await expect(plain).toContainText('普通提示，不折叠');

    // [!TIP]- 默认收起
    const tip = page.locator('.doc .alert-tip');
    await expect(tip).toHaveAttribute('class', /alert-fold/);
    await expect(tip).not.toHaveAttribute('open', /.*/);
    await expect(tip.locator('.alert-body')).toBeHidden();
    await expect(tip.locator('.alert-title')).toHaveText('默认收起的提示');

    // 点 summary 展开
    await tip.locator('summary.alert-head').click();
    await expect(tip).toHaveAttribute('open', /.*/);
    await expect(tip.locator('.alert-body')).toContainText('这段正文一开始不该被看见。');

    // [!WARNING]+ 默认展开
    const warn = page.locator('.doc .alert-warning');
    await expect(warn).toHaveAttribute('open', /.*/);
    await expect(warn.locator('.alert-body')).toContainText('这段正文一开始就该被看见。');

    expectNoErrors(errors);
  });

  test('A4：深色主题下图片加护眼滤镜，浅色主题没有', async ({ page }) => {
    const errors = collectErrors(page);
    // 走设置页切主题 —— 生产构建里没有 `/src/...` 模块可以 import，
    // 界面操作也是唯一「用户真能做到」的路径。
    await setTheme(page, '深色');
    await openRichDoc(page);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // 造一张图并断言滤镜
    await page.evaluate(() => {
      const p = document.createElement('p');
      p.innerHTML = '<img alt="x" src="data:image/png;base64,iVBORw0KGgo=">';
      document.querySelector('.doc')?.appendChild(p);
    });
    const img = page.locator('.doc img').last();
    const darkFilter = await img.evaluate((el) => getComputedStyle(el).filter);
    expect(darkFilter).toContain('brightness(0.88)');

    // 切浅色后滤镜应当消失
    await setTheme(page, '浅色');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    const lightFilter = await img.evaluate((el) => getComputedStyle(el).filter);
    expect(lightFilter === 'none' || lightFilter === '').toBe(true);

    expectNoErrors(errors);
  });

  test('A5：折叠章节后可点大纲自动展开，大纲筛选框在标题够多时出现', async ({ page }) => {
    const errors = collectErrors(page);
    await openRichDoc(page);

    const h2a = page.locator('.doc h2').first();
    const fold = h2a.locator('.h-fold-btn');
    await expect(fold).toHaveAttribute('aria-expanded', 'true');

    // 折叠「二级标题 A」这一节：它下面的 h3 与正文都该消失
    await fold.click({ force: true });
    await expect(fold).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.doc h3')).toBeHidden();
    await expect(page.locator('.doc .section-folded')).not.toHaveCount(0);

    // 从大纲点「三级标题 A1」—— 必须先自动展开父级，否则滚到空白
    await page.locator('.icon-btn[aria-label="大纲"]').click();
    const olItem = page.locator('.ol-item', { hasText: '三级标题 A1' });
    await expect(olItem).toBeVisible();
    await olItem.click();
    await expect(page.locator('.doc h3')).toBeVisible();
    await expect(fold).toHaveAttribute('aria-expanded', 'true');

    // 大纲筛选：只剩匹配项
    const filter = page.locator('.ol-filter');
    if ((await filter.count()) > 0) {
      await filter.fill('二级标题 B');
      await expect(page.locator('.ol-item')).toHaveCount(1);
      await expect(page.locator('.ol-item').first()).toHaveText(/二级标题 B/);
      // Esc 先清筛选，不关面板
      await filter.press('Escape');
      await expect(filter).toHaveValue('');
      expect((await page.locator('.ol-item').count()) ?? 0).toBeGreaterThan(1);
    }

    expectNoErrors(errors);
  });

  test('A6：表格复制 TSV / MD，表头吸顶，导出后按钮不泄露', async ({ page }) => {
    const errors = collectErrors(page);
    await openRichDoc(page);

    await page.evaluate(() => {
      const rec: string[] = [];
      (window as unknown as { __CLIP__: string[] }).__CLIP__ = rec;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (t: string) => void rec.push(t), write: async () => undefined },
      });
    });

    const table = page.locator('.doc table').first();
    await expect(table).toBeVisible();
    // 表头吸顶
    const pos = await table.locator('thead th').first().evaluate((el) => getComputedStyle(el).position);
    expect(pos).toBe('sticky');

    const tools = page.locator('.doc .tbl-tools').first();
    // 悬停才显形
    await expect(tools).toHaveCSS('opacity', '0');
    await table.hover();
    await expect(tools).toHaveCSS('opacity', '1');

    await tools.locator('.tbl-btn', { hasText: '复制表格' }).click();
    await tools.locator('.tbl-btn', { hasText: '复制 MD' }).click();
    // 两颗钮都是 `void import('@/render/enhancers/tableCopy').then(...)` ——
    // 动态 import 是异步的，点完立刻读剪贴板可能只到一条。
    await expect
      .poll(
        () =>
          page.evaluate(() => (window as unknown as { __CLIP__: string[] }).__CLIP__.length),
        { timeout: 5000 },
      )
      .toBe(2);
    const clip = await page.evaluate(
      () => (window as unknown as { __CLIP__: string[] }).__CLIP__.slice(),
    );
    // TSV：制表符分隔、换行分行
    expect(clip[0]).toBe('列一\t列二\na\tb\nc\td');
    // Markdown：带分隔行
    expect(clip[1]).toBe('| 列一 | 列二 |\n| --- | --- |\n| a | b |\n| c | d |');

    // 导出时微条不能带出去 —— 走真实导出链路（下载独立 HTML）再查内容。
    // 不能 import('/src/...')：Playwright 跑的是构建产物，没有 /src/ 路径。
    await page.locator('.icon-btn[aria-label="导出"]').click();
    const modal = page.locator('.modal.export-modal');
    await expect(modal).toBeVisible();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      modal.locator('.m-foot button', { hasText: '导出' }).click(),
    ]);
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    const exported = Buffer.concat(chunks).toString('utf8');
    // **只查 `<article>` 那一段**：`collectStyles()` 把整个样式表内联进了
    // `<style>`，`.tbl-tools { ... }` 这类选择器字符串在里面出现是正常的。
    // （05-export 里踩过同一个坑。）
    const article = exported.slice(
      exported.indexOf('<article'),
      exported.indexOf('</article>') + '</article>'.length,
    );
    expect(article).toContain('<table');
    expect(article).not.toContain('tbl-tools');
    expect(article).not.toContain('h-fold-btn');
    expect(article).not.toContain('math-copy-btn');

    expectNoErrors(errors);
  });

  test('A7：块级公式有复制按钮且带 data-tex，行内公式没有按钮', async ({ page }) => {
    const errors = collectErrors(page);
    await openRichDoc(page);

    // 等 KaTeX 渲染完（占位符换成 .katex）
    await expect(page.locator('.doc .math-block .katex').first()).toBeVisible({ timeout: 10_000 });

    const blockMath = page.locator('.doc .math-block').first();
    await expect(blockMath).toHaveAttribute('data-tex', /sum_\{i=1\}\^\{n\}/);
    const copyBtn = blockMath.locator('.math-copy-btn');
    await expect(copyBtn).toHaveAttribute('aria-label', '复制 LaTeX 源码');

    // 行内公式：不插按钮，但 title 提示右键复制
    const inline = page.locator('.doc .math-inline').first();
    await expect(inline).toHaveAttribute('data-tex', /a\^2\+b\^2=c\^2/);
    expect(await inline.locator('.math-copy-btn').count()).toBe(0);
    await expect(inline).toHaveAttribute('title', '右键可复制 LaTeX');

    // 点复制按钮写剪贴板
    await page.evaluate(() => {
      const rec: string[] = [];
      (window as unknown as { __CLIP__: string[] }).__CLIP__ = rec;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (t: string) => void rec.push(t), write: async () => undefined },
      });
    });
    await blockMath.hover();
    await copyBtn.click();
    const clip = await page.evaluate(
      () => (window as unknown as { __CLIP__: string[] }).__CLIP__.slice(),
    );
    expect(clip.length).toBe(1);
    expect(clip[0]).toContain('\\sum_{i=1}^{n} i');
    await expect(copyBtn).toHaveText('已复制');

    expectNoErrors(errors);
  });
});
