import { expect, test, type Page } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, waitReady } from './helpers';

/**
 * 06 · 偏好与标签的持久化。
 *
 * ## 这一组为什么不能测「reload 之后还在」
 *
 * mock 后端的 `uiPrefs` / `session` 都是 `createMockBackend()` 闭包里的普通对象
 * （`src/backend/mock.ts:224-225`），`page.reload()` 会重建整个 JS 上下文，
 * 后端实例跟着一起重建 —— 所有偏好、会话、批注、进度统统回到种子状态。
 * 全项目又**完全不用 localStorage / sessionStorage**（`grep` 零命中），
 * 没有别的跨页存储可借。
 *
 * 所以「重启后能恢复」这件事在 mock 上根本没法用 Playwright 验证，
 * 它属于 Rust 侧 `store.rs` 的职责（已有 `cargo test` 覆盖）。
 *
 * 这一组改为验证**前端真正负责的那一半**：
 *   1. 改偏好 → 值真的写进了后端库（`uiGetAll()` 里有、且是对的键值）；
 *   2. 改偏好 → DOM 立刻跟着变（说明 set 与 apply 两条链路都通了）；
 *   3. 开/关标签 → session 里的 `tabs`/`activeIndex` 真的被写对。
 * 这三条任何一条断了，重启后就必然是「设置没保存」「标签没了」。
 */

/** 从 mock 后端读偏好表 */
function readPrefs(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() =>
    (
      window as unknown as { __MD_MOCK__: { uiGetAll(): Promise<Record<string, unknown>> } }
    ).__MD_MOCK__.uiGetAll(),
  ) as Promise<Record<string, unknown>>;
}

/** 从 mock 后端读会话（标签页快照） */
function readSession(
  page: Page,
): Promise<{ tabs?: { path: string; rel: string; name: string }[]; activeIndex?: number } | null> {
  return page.evaluate(() =>
    (
      window as unknown as {
        __MD_MOCK__: { sessionGet(): Promise<Record<string, unknown> | null> };
      }
    ).__MD_MOCK__.sessionGet(),
  ) as Promise<{ tabs?: { path: string; rel: string; name: string }[]; activeIndex?: number } | null>;
}

/** 打开设置面板 */
async function openSettings(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="设置"]').click();
  await expect(page.locator('.modal.settings-modal')).toBeVisible();
}

/**
 * 按行标签定位设置项里的 switch 复选框。
 *
 * 注意 `.switch input` 是 `display:none`（`src/styles/m7.css:415-417`），
 * 真正的视觉是它后面那个 `<span>`。所以：
 *   - 读状态用 input（`toBeChecked` 不需要元素可见）；
 *   - 点切换必须点 `label.switch`（点 label 会转发到 input）。
 */
function switchRow(page: Page, label: string) {
  return page
    .locator('.modal.settings-modal .set-row')
    .filter({ has: page.locator('.set-label', { hasText: label }) });
}

function switchInput(page: Page, label: string) {
  return switchRow(page, label).locator('input[type="checkbox"]');
}

async function toggleSwitch(page: Page, label: string): Promise<void> {
  await switchRow(page, label).locator('label.switch').click();
}

test.describe('06 偏好与标签持久化', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await expect(page.locator('.tree-item')).toHaveCount(3);
  });

  test('改字号/行宽/行高：DOM 立刻变，并且真的写进了库', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');

    await openSettings(page);

    const rows = page.locator('.modal.settings-modal .set-row');
    // 三个 range：字号 / 行宽 / 行高。用 `input[type=range]` 的顺序定位比按
    // 文案找更稳（`set-label` 里有 hint 后缀，文案匹配容易失手）。
    const ranges = page.locator('.modal.settings-modal input[type="range"]');
    await expect(ranges).toHaveCount(3);

    await ranges.nth(0).fill('20');
    await ranges.nth(1).fill('1200');
    await ranges.nth(2).fill('2.0');

    // hint 跟着变（说明受控组件真的更新了）
    // R11-S5：上限从 22 放到 28，hint 里的区间文案跟着改。
    await expect(rows.filter({ hasText: '字号' }).locator('.set-hint')).toHaveText('20px（12–28）');
    await expect(rows.filter({ hasText: '行宽' }).locator('.set-hint')).toHaveText('1200px');

    // DOM 上的 CSS 变量跟着变
    const vars = await page.evaluate(() => {
      const s = getComputedStyle(document.documentElement);
      return {
        fs: s.getPropertyValue('--fs').trim(),
        width: s.getPropertyValue('--content-width').trim(),
        lh: s.getPropertyValue('--content-line-height').trim(),
      };
    });
    expect(vars.fs).toBe('20px');
    expect(vars.width).toBe('1200px');
    expect(vars.lh).toBe('2');

    // 写库是 400ms 防抖，等它落地
    await expect
      .poll(async () => {
        const p = await readPrefs(page);
        return [p.fontSize, p.contentWidth, p.lineHeight];
      }, { timeout: 5000 })
      .toEqual([20, 1200, 2]);

    expectNoErrors(errors);
  });

  test('主题切到护眼：data-theme 变、CSS 变量变、库里也记成 sepia', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');
    await openSettings(page);

    const modal = page.locator('.modal.settings-modal');
    // R11-S3：主题多了第四档「跟随系统」，所以「当前选中的那一颗」不能再靠
    // `.seg button.on` 唯一定位（设置页里还有字体预设那组 `.seg`）。这里用
    // 「主题这一行里的 seg」收窄，再断言选中项文案。
    const themeSeg = modal.locator('.set-row', { hasText: '主题' }).locator('.seg');
    await themeSeg.locator('button', { hasText: '护眼' }).click();

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'sepia');
    await expect(themeSeg.locator('button.on')).toHaveText('护眼');

    // 主题变量真的换了（护眼的 --bg 是米色，不是深色的近黑）
    const bg = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(),
    );
    expect(bg.toLowerCase()).not.toBe('#1e1e1e');

    await expect
      .poll(async () => (await readPrefs(page)).theme, { timeout: 5000 })
      .toBe('sepia');

    expectNoErrors(errors);
  });

  test('开关类偏好（代码换行 / 自动刷新 / 显示侧栏 / 原始 HTML / 默认锁定）全部写库', async ({
    page,
  }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');
    await openSettings(page);

    // 初始值（写在 `src/stores/ui.ts:128-140` 的默认值里）
    await expect(switchInput(page, '代码自动换行')).not.toBeChecked();
    await expect(switchInput(page, '外部修改自动刷新')).toBeChecked();
    await expect(switchInput(page, '显示侧栏')).toBeChecked();
    await expect(switchInput(page, '允许文档内嵌原始 HTML')).toBeChecked();
    await expect(switchInput(page, '新文档默认锁定')).toBeChecked();

    // 逐个翻转（五个全部取反）
    await toggleSwitch(page, '代码自动换行');
    await toggleSwitch(page, '外部修改自动刷新');
    await toggleSwitch(page, '显示侧栏');
    await toggleSwitch(page, '允许文档内嵌原始 HTML');
    await toggleSwitch(page, '新文档默认锁定');

    await expect(switchInput(page, '代码自动换行')).toBeChecked();
    await expect(switchInput(page, '外部修改自动刷新')).not.toBeChecked();
    await expect(switchInput(page, '显示侧栏')).not.toBeChecked();
    await expect(switchInput(page, '允许文档内嵌原始 HTML')).not.toBeChecked();
    await expect(switchInput(page, '新文档默认锁定')).not.toBeChecked();

    // 关掉「显示侧栏」后侧栏真的收起了
    await expect(page.locator('.shell__side')).toHaveClass(/hide/);

    await expect
      .poll(
        async () => {
          const p = await readPrefs(page);
          return {
            codeWrap: p.codeWrap,
            autoRefresh: p.autoRefresh,
            sidebarHidden: p.sidebarHidden,
            allowHtml: p.allowHtml,
            defaultLocked: p.defaultLocked,
          };
        },
        { timeout: 5000 },
      )
      .toEqual({
        codeWrap: true,
        autoRefresh: false,
        sidebarHidden: true,
        allowHtml: false,
        defaultLocked: false,
      });

    // 侧栏关掉后顶栏那个按钮还能把它叫回来
    await page.locator('.modal.settings-modal .m-foot button', { hasText: '完成' }).click();
    await expect(page.locator('.modal.settings-modal')).toHaveCount(0);

    await page.locator('.icon-btn[aria-label="显示或隐藏侧栏"]').click();
    await expect(page.locator('.shell__side')).not.toHaveClass(/hide/);

    expectNoErrors(errors);
  });

  test('字体与忽略规则：写库的是用户敲进去的那一串', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');
    await openSettings(page);

    const modal = page.locator('.modal.settings-modal');
    // R11：第三个 `input.set-text` 是 Phase 3 新增的「外部编辑器」。
    // 按 `set-row` 标签定位而不是按序号，这样以后再加输入框也不会串位。
    const fontText = modal
      .locator('.set-row', { hasText: '正文字体' })
      .locator('input.set-text');
    const codeFontText = modal
      .locator('.set-row', { hasText: '代码字体' })
      .locator('input.set-text');
    await expect(fontText).toHaveCount(1);
    await expect(codeFontText).toHaveCount(1);

    await fontText.fill('LXGW WenKai, 微软雅黑');
    await codeFontText.fill('JetBrains Mono, Consolas');
    await modal.locator('textarea.set-area').fill('**/drafts/**');

    // 正文字体真的作用到 CSS 变量上
    const fonts = await page.evaluate(() => {
      const s = getComputedStyle(document.documentElement);
      return {
        sans: s.getPropertyValue('--font-sans').trim(),
        mono: s.getPropertyValue('--font-mono').trim(),
      };
    });
    expect(fonts.sans).toBe('LXGW WenKai, 微软雅黑');
    expect(fonts.mono).toBe('JetBrains Mono, Consolas');

    await expect
      .poll(
        async () => {
          const p = await readPrefs(page);
          return {
            fontFamily: p.fontFamily,
            codeFontFamily: p.codeFontFamily,
            ignoreRules: p.ignoreRules,
          };
        },
        { timeout: 5000 },
      )
      .toEqual({
        fontFamily: 'LXGW WenKai, 微软雅黑',
        codeFontFamily: 'JetBrains Mono, Consolas',
        ignoreRules: '**/drafts/**',
      });

    // 清空字体后要把**内联变量**移除，而不是设成空串。
    await fontText.fill('');
    // 注意不能断 `getComputedStyle` 的 `--font-sans` 为空：`global.css` 的
    // `:root` 里本来就声明了默认字体栈，内联值一移除就会回落到它（这正是
    // 期望行为）。所以查的是 `style` 上的内联值，并顺带确认回落生效。
    const cleared = await page.evaluate(() => {
      const s = getComputedStyle(document.documentElement);
      return {
        inline: document.documentElement.style.getPropertyValue('--font-sans').trim(),
        effective: s.getPropertyValue('--font-sans').trim(),
      };
    });
    expect(cleared.inline).toBe('');
    expect(cleared.effective).toContain('sans-serif');

    expectNoErrors(errors);
  });

  test('标签：开两个文件后 session 里记下两个标签与当前激活项，切标签会更新 activeIndex', async ({
    page,
  }) => {
    const errors = collectErrors(page);

    await openFileFromTree(page, 'README');
    await openFileFromTree(page, 'a');
    await expect(page.locator('.tab')).toHaveCount(2);

    // 标签写库是 600ms 防抖
    await expect
      .poll(async () => {
        const s = await readSession(page);
        return { n: s?.tabs?.length ?? 0, ai: s?.activeIndex, name: s?.tabs?.[1]?.name };
      }, { timeout: 6000 })
      .toEqual({ n: 2, ai: 1, name: 'a.md' });

    // 存的是相对路径与完整路径，不是只有名字
    const sess = await readSession(page);
    expect(sess?.tabs?.[0]?.rel).toBe('README.md');
    expect(sess?.tabs?.[0]?.path).toContain('README.md');
    expect(sess?.tabs?.[0]?.path).toMatch(/^D:[\\/]mock-root/);

    // 切回第一个标签，activeIndex 跟着变
    await page.locator('.tab', { hasText: 'README' }).click();
    await expect(page.locator('.tab.on .tab-name')).toHaveText('README.md');
    await expect
      .poll(async () => (await readSession(page))?.activeIndex, { timeout: 6000 })
      .toBe(0);

    expectNoErrors(errors);
  });

  test('关掉全部标签后 session 里的 tabs 变成空数组（不会残留幽灵标签）', async ({ page }) => {
    const errors = collectErrors(page);

    await openFileFromTree(page, 'README');
    await openFileFromTree(page, 'b');
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect.poll(async () => (await readSession(page))?.tabs?.length ?? 0, { timeout: 6000 }).toBe(2);

    // 逐个关掉（点标签上的 ×）
    await page.locator('.tab', { hasText: 'README' }).locator('button.tab-x').click();
    await page.locator('.tab.on').locator('button.tab-x').click();
    await expect(page.locator('.tab')).toHaveCount(0);

    await expect
      .poll(async () => (await readSession(page))?.tabs?.length ?? -1, { timeout: 6000 })
      .toBe(0);

    // 关掉最后一个标签时**故意保留阅读区内容**（`src/stores/tabs.ts:105-108`）：
    // 用户按 Ctrl+W 不应该把正在看的文章弄丢，只是回到「无标签」状态。
    // 所以这里不能等欢迎页出现，要断言文档还在。
    await expect(page.locator('.doc-scroll .doc')).toBeVisible();
    await expect(page.locator('.welcome__logo')).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('阅读进度：滚动后写进库，切走再切回能落回原处', async ({ page }) => {
    const errors = collectErrors(page);

    // 造一篇够长的文档，否则 scrollTop 恒为 0 什么也测不到
    const long = Array.from({ length: 60 }, (_, i) => `## 第 ${i + 1} 节\n\n${'正文占位。'.repeat(40)}\n`).join(
      '\n',
    );
    await page.evaluate(
      (text) =>
        (
          window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): void } }
        ).__MD_MOCK__.__setFile('progress.md', text),
      long,
    );
    await expect(page.locator('.tree-item')).toHaveCount(4);

    await openFileFromTree(page, 'progress');
    await expect(page.locator('.doc h1, .doc h2').first()).toBeVisible();

    // 滚到中间（进度保存有 500ms 防抖，并且 `scrollTop < 1` 直接跳过）
    await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      if (!el) return;
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.5);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    await expect
      .poll(async () => {
        const prog = await page.evaluate(() =>
          (
            window as unknown as {
              __MD_MOCK__: { progressGet(p: string): Promise<{ ratio: number } | null> };
            }
          ).__MD_MOCK__.progressGet('D:\\mock-root\\progress.md'),
        );
        return prog?.ratio ?? 0;
      }, { timeout: 6000 })
      .toBeGreaterThan(0.2);

    const saved = await page.evaluate(() =>
      (
        window as unknown as {
          __MD_MOCK__: { progressGet(p: string): Promise<{ ratio: number } | null> };
        }
      ).__MD_MOCK__.progressGet('D:\\mock-root\\progress.md'),
    );
    expect(saved!.ratio).toBeLessThan(0.95);

    // 切到另一个文件再切回来，滚动位置应落在原处附近（±10%）
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toHaveText(/#\s*Mock 文档$/);
    await openFileFromTree(page, 'progress');

    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const el = document.getElementById('doc-scroll');
            if (!el) return 0;
            const max = el.scrollHeight - el.clientHeight;
            return max > 0 ? el.scrollTop / max : 0;
          }),
        { timeout: 8000 },
      )
      .toBeGreaterThan(0.3);

    expectNoErrors(errors);
  });
});
