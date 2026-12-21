/**
 * R7 Phase 5 / §6.1：本机浏览器 + 多级目录树 + 界面收口的端到端回归。
 *
 * 七个断言组，对应审计书 §6.1 的七条要求：
 *   1. 「本机」页签能逐级进入目录、点 md 在阅读区打开、返回上一级与面包屑可点
 *   （组内还验证 showAll 开关与空目录提示）
 *   2. 从本机面板把一个目录加入工作区后，自动切回「文件」页签，那里是真正的
 *      多级树（`.tree-group` + `.tree-cnt`），根目录的添加/移除按钮齐备且可用
 *   3. 深色/浅色/护眼三套主题下，`⋯` 菜单背景必须跟着 `--bg3` 走（旧代码里
 *      `var(--panel, #24262b)` 是幽灵变量，三个主题都渲染成同一个死色），
 *      且设置页 `.seg` 的选中态要有可见高亮
 *   4. `⋯` 菜单打开时按 Esc 只关菜单，不会连带退出专注模式
 *      （`overlayStack` 在 window 捕获阶段消费 Esc 的直接证据）
 *   5. 专注模式里没有任何 `.panel-resizer`（那 6px 宽的拖拽条不可见却吃鼠标事件）
 *   6. 进出编辑模式之后，状态栏滚动百分比继续跟着滚动更新（BUG-06 回归）
 *   7. 全页没有「哑巴按钮」—— 每个 `<button>` 都有可见文字、`aria-label` 或 `title`
 *
 * 约定：只从界面操作，不直接改 store；坐标类断言一律走 DOM 定位点。
 */
import { expect, test, type Page } from '@playwright/test';

import {
  collectErrors,
  expectNoErrors,
  openFileFromTree,
  openWorkspace,
  seedMockFile,
  waitReady,
} from './helpers';

/* ------------------------------- 工具 ------------------------------- */

/** 三套主题的 `--bg3`（`src/styles/themes.ts` 的定稿色板）。 */
const BG3 = {
  深色: 'rgb(28, 30, 34)', // #1c1e22
  浅色: 'rgb(255, 255, 255)', // #ffffff
  护眼: 'rgb(250, 246, 238)', // #faf6ee
} as const;
type ThemeLabel = keyof typeof BG3;

const THEME_LABELS = Object.keys(BG3) as ThemeLabel[];

/** 旧代码里 `var(--panel, #24262b)` 的兜底色，任何主题都不该出现它。 */
const GHOST_BG = 'rgb(36, 38, 43)';

async function openSettings(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="设置"]').click();
  await expect(page.locator('.modal.settings-modal')).toBeVisible();
}

/**
 * 主题那一组 `.seg`。
 *
 * R11-S3 之后设置页有**两组** `.seg`（主题四档、正文字体三档预设），而且两组
 * 各有一个 `.on`。裸 `.seg button.on` 会命中两个元素直接违反 strict mode，
 * 所以这里收窄到「主题这一行」。同样的收窄在 `06-persist.spec.ts` 里也要做。
 */
function themeSeg(page: Page) {
  return page.locator('.modal.settings-modal .set-row', { hasText: '主题' }).locator('.seg');
}

/** 点设置页的多段式按钮切主题，并顺带验证选中态的视觉差异确实生效。 */
async function setTheme(page: Page, label: ThemeLabel): Promise<void> {
  await openSettings(page);
  const seg = themeSeg(page);
  await seg.locator('button', { hasText: label }).click();
  const on = seg.locator('button.on');
  await expect(on).toHaveText(label);
  // `.seg button.on` 的底色是 `--bg3`、字重 600。改之前 `.seg` 一条样式都没有，
  // 三个按钮是浏览器默认长相，点谁都是同一副样子。
  //
  // 必须用会重试的 `toHaveCSS` 而不是 `evaluate` + `toBe`：`.seg button` 上有
  // `transition: background 0.12s`，点完立刻读计算值拿到的是过渡起点（透明），
  // 深色那轮因为一开始就是选中态、没有过渡，所以侥幸通过 —— 这种断言会随
  // 主题切换顺序时好时坏。
  await expect(on, `.seg 选中态（${label}）要有 --bg3 的底色`).toHaveCSS('background-color', BG3[label]);
  await expect(on, '选中态要用字重区分').toHaveCSS('font-weight', '600');
  await page.keyboard.press('Escape');
  await expect(page.locator('.modal.settings-modal')).toHaveCount(0);
}

/** 打开顶栏 `⋯` 菜单、读它的背景色、按 Esc 关掉。 */
async function menuBackground(page: Page): Promise<string> {
  await page.locator('.icon-btn[aria-label="更多"]').click();
  const menu = page.locator('.more-menu');
  await expect(menu).toBeVisible();
  const bg = await menu.evaluate((el) => getComputedStyle(el).backgroundColor);
  await expect(menu).not.toHaveCSS('background-color', GHOST_BG);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  return bg;
}

async function sideTab(page: Page, label: string) {
  return page.locator('.side-tabs button[role="tab"]', { hasText: label });
}

/** 遍历所有 button，返回既无 aria-label、又无 title、又无文字的（= 哑巴按钮）。 */
async function unnamedButtons(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const bad: string[] = [];
    for (const el of Array.from(document.querySelectorAll('button'))) {
      const label = (el.getAttribute('aria-label') ?? '').trim();
      const title = (el.getAttribute('title') ?? '').trim();
      const text = (el.textContent ?? '').trim();
      if (!label && !title && !text) bad.push(el.className || '(无类名)');
    }
    return bad;
  });
}

/* --------------------------- 一、本机浏览器 --------------------------- */

test.describe('R7 本机浏览器（LocalBrowser）', () => {
  test('逐级进入目录 → 点 md 打开 → 返回上一级与面包屑', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    // 刚启动没有工作区根，落的是欢迎页；「本机」页签任何时候都在。
    await (await sideTab(page, '本机')).click();
    const lb = page.locator('.lb');
    await expect(lb).toBeVisible();

    // ---- 根视图：此电脑 + 两组常用位置 ----
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('此电脑');
    await expect(lb.locator('.lb-sec')).toHaveText(['常用位置', '本地磁盘']);
    await expect(lb.locator('.lb-row.dir')).toHaveCount(5); // 桌面/文档/下载/主目录 + 本地磁盘 (D:)

    // ---- 进「文档」目录 ----
    await lb.locator('.lb-row.dir', { hasText: '文档' }).click();
    await expect(lb.locator('.lb-crumb-wrap')).toHaveCount(4); // 此电脑 › D: › mock-home › Documents
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('Documents');
    await expect(lb.locator('.lb-crumb')).toHaveCount(3);
    // 非 md 的 `清单.txt` 默认被挡在外面（否则一堆 .exe/.zip 会把真笔记挤出截断窗口）
    await expect(lb.locator('.lb-row.dir')).toHaveCount(1); // notes
    await expect(lb.locator('.lb-row.file')).toHaveCount(1); // 简历.md
    await expect(lb.locator('.lb-row.file .lb-name')).toHaveText('简历'); // 去扩展名显示

    // ---- 「全部文件」开关把非 md 放出来，并且置灰 ----
    await lb.locator('.lb-showall').click();
    await expect(lb.locator('.lb-showall')).toHaveAttribute('aria-pressed', 'true');
    await expect(lb.locator('.lb-showall')).toHaveText('全部文件');
    await expect(lb.locator('.lb-row.file')).toHaveCount(2);
    await expect(lb.locator('.lb-row.file.raw')).toHaveCount(1);
    await expect(lb.locator('.lb-row.file.raw .lb-name')).toHaveText('清单.txt'); // 非 md 保留扩展名
    await lb.locator('.lb-showall').click();
    await expect(lb.locator('.lb-row.file')).toHaveCount(1);

    // ---- 点 md 文件，在阅读区真的渲染出来 ----
    await lb.locator('.lb-row.file', { hasText: '简历' }).click();
    const doc = page.locator('.doc');
    await expect(doc).toBeVisible();
    await expect(doc.locator('h1')).toContainText('简历');
    await expect(doc).toContainText('TypeScript');
    // 当前打开的文件在本机面板里高亮
    await expect(lb.locator('.lb-row.file.on')).toHaveCount(1);
    await expect(lb.locator('.lb-row.file.on .lb-name')).toHaveText('简历');

    // ---- 返回上一级 ----
    const up = lb.locator('.lb-up');
    await expect(up).toHaveAttribute('aria-label', '返回上一级');
    await up.click();
    await expect(lb.locator('.lb-crumb-wrap')).toHaveCount(3); // 此电脑 › D: › mock-home
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('mock-home');
    await expect(lb.locator('.lb-row.dir')).toHaveCount(3); // Desktop/Documents/Downloads

    // ---- 面包屑可点：回到此电脑 ----
    // 面包屑条是横向可滚动的（§4.1 要求「当前目录永远在最右」），侧栏这么窄
    // 的时候最左边的「此电脑」会被滚出可视区。真实用户会横向滚一下再点，
    // 这里照做 —— 直接 click 会被祖先的 overflow 裁掉而点不中。
    await lb.locator('.lb-crumbs').evaluate((el) => {
      el.scrollLeft = 0;
    });
    await lb.locator('.lb-crumb', { hasText: '此电脑' }).click();
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('此电脑');
    await expect(lb.locator('.lb-sec')).toHaveCount(2);

    // ---- 空目录要给话说，不能白屏 ----
    await lb.locator('.lb-row.dir', { hasText: '文档' }).click();
    await lb.locator('.lb-row.dir', { hasText: 'notes' }).click();
    await expect(lb.locator('.lb-row.file')).toHaveCount(2); // 周记.md + 随笔.mdown
    await lb.locator('.lb-up').click();
    // 「下载」是空目录：单独走一遍，验证空态文案
    await lb.locator('.lb-crumb', { hasText: '此电脑' }).click();
    await lb.locator('.lb-row.dir', { hasText: '下载' }).click();
    await expect(lb.locator('.lb-empty')).toHaveText('这个文件夹里没有 Markdown 文件');

    // ---- §4.1：Backspace 返回上一级（面板本身有焦点时才生效） ----
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('Downloads');
    await lb.locator('.lb-body').click();
    await page.keyboard.press('Backspace');
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('mock-home');

    // ---- §4.1：「输入路径」框能直达任意目录，Esc 取消不冒泡 ----
    await lb.locator('.lb-path-btn').click();
    const pathInput = lb.locator('.lb-path-input');
    await expect(pathInput).toBeFocused();
    await pathInput.fill('D:\\mock-home\\Documents\\notes');
    await pathInput.press('Enter');
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('notes');
    await expect(lb.locator('.lb-row.file')).toHaveCount(2);
    // Esc 只收起输入框，不退出任何模式
    await lb.locator('.lb-path-btn').click();
    await lb.locator('.lb-path-input').press('Escape');
    await expect(lb.locator('.lb-path-input')).toHaveCount(0);
    await expect(lb.locator('.lb-crumbs')).toBeVisible();

    // ---- §4.1：「刷新当前目录」与「将当前文件夹加入工作区」两个工具按钮 ----
    await expect(lb.locator('.lb-tool-btn[aria-label="刷新当前目录"]')).toHaveCount(1);
    await expect(lb.locator('.lb-tool-btn[aria-label="将当前文件夹加入工作区"]')).toHaveCount(1);
    await lb.locator('.lb-tool-btn[aria-label="刷新当前目录"]').click();
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('notes');

    // ---- R8-4：根视图也能直接粘路径（以前只有目录视图才有这个按钮） ----
    await lb.locator('.lb-crumb', { hasText: '此电脑' }).click();
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('此电脑');
    await expect(lb.locator('.lb-path-btn')).toHaveCount(1);
    await lb.locator('.lb-path-btn').click();
    await expect(lb.locator('.lb-path-input')).toBeFocused();
    await lb.locator('.lb-path-input').fill('D:\\mock-home\\Desktop');
    await lb.locator('.lb-path-input').press('Enter');
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('Desktop');
    await expect(lb.locator('.lb-row.file')).toHaveCount(1); // 桌面便签.md

    // ---- R8-4：手打一个不存在的路径必须留在报错态，不能静默踢回「此电脑」 ----
    await lb.locator('.lb-path-btn').click();
    await lb.locator('.lb-path-input').fill('D:\\mock-home\\这个目录不存在zzz');
    await lb.locator('.lb-path-input').press('Enter');
    await expect(lb.locator('.lb-empty.lb-error')).toBeVisible();
    await expect(lb.locator('.lb-empty.lb-error')).toContainText('目录不存在');
    await expect(lb.locator('.lb-crumb-cur')).not.toHaveText('此电脑');
    // 报错态里给出退路，点它能回到根视图
    await lb.locator('.lb-error button', { hasText: '返回此电脑' }).click();
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('此电脑');

    expectNoErrors(errors);
  });

  /* ------------------------ 二、加入工作区 + 多级树 ------------------------ */
  test('本机加入工作区 → 切回文件页签看到多层目录与根目录增删按钮', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    await (await sideTab(page, '本机')).click();
    const lb = page.locator('.lb');
    await lb.locator('.lb-row.dir', { hasText: '文档' }).click();

    // 目录行上的「+」才是加工作区的入口（整行点击是「进入」）
    const notesRow = lb.locator('.lb-row.dir', { hasText: 'notes' });
    await expect(notesRow.locator('.lb-add')).toHaveAttribute('aria-label', '将此文件夹加入工作区：notes');
    await notesRow.locator('.lb-add').click();

    // 加完自动切回「文件」页签 —— 停在「本机」等于说不出加成功没有
    await expect(await sideTab(page, '文件')).toHaveClass(/on/);
    await expect(page.locator('.tree-item')).toHaveCount(3, { timeout: 15_000 }); // README + notes/a + notes/b

    // 真正的多级树：notes 是一层 `.tree-group`，计数是子树里的文件数而不是本层
    const group = page.locator('.tree-group');
    await expect(group).toHaveCount(1);
    await expect(group.locator('.tree-gt')).toHaveText('notes');
    await expect(group.locator('.tree-cnt')).toHaveText('2');
    const nested = page.locator('.tree-item').filter({ has: page.locator('.tree-name', { hasText: /^a$/ }) });
    // 层级自洽：根层文件 1、一级目录 2、目录里的文件 3（`Sidebar.tsx` 里
    // 目录行是 `d.depth + 1`、文件行是 `node.depth + 2`，与 aria 的 1 起算对齐）
    await expect(nested).toHaveAttribute('aria-level', '3');
    await expect(page.locator('.tree-item').first()).toHaveAttribute('aria-level', '1');
    await expect(group).toHaveAttribute('aria-level', '2');
    await expect(page.locator('.tree-item .tree-name')).toHaveText(['README', 'a', 'b']);

    // 折叠后只剩根层文件；再展开回来
    await group.click();
    await expect(group).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.tree-item')).toHaveCount(1);
    await group.click();
    await expect(page.locator('.tree-item')).toHaveCount(3);

    // 有根之后：`.side-add-btn`（欢迎态那个大按钮）必须消失，改用根目录工具条
    await expect(page.locator('.side-add-btn')).toHaveCount(0);
    await expect(page.locator('.side-root-select')).toHaveCount(1);
    await expect(page.locator('.side-root-add')).toHaveAttribute('aria-label', '添加文件夹');
    await expect(page.locator('.side-root-rm')).toHaveAttribute('aria-label', '移除当前文件夹');

    // ---- R8-2：过滤不到东西时必须给出「没有匹配的文件」，不能白成一片 ----
    //
    // 修之前空态判据用的是 `tree.totalFiles === 0`，而 `tree` 是按**未过滤**
    // 的 files 建的 —— 只要根里有任意一个文件这个数就恒大于 0，敲一个不存在的
    // 关键词时 `TreeNodes` 把所有行都过滤掉了、空态又永远不显示，侧栏死白。
    const filterBox = page.locator('.tree-filter');
    await filterBox.fill('zzzz不存在的东西');
    await expect(page.locator('.tree-item')).toHaveCount(0);
    await expect(page.locator('.tree-empty')).toHaveText('没有匹配的文件');
    // 真命中的关键词照样正常列出
    await filterBox.fill('README');
    await expect(page.locator('.tree-empty')).toHaveCount(0);
    await expect(page.locator('.tree-item')).toHaveCount(1);
    await filterBox.fill('');
    await expect(page.locator('.tree-item')).toHaveCount(3);

    // 移除根目录要二次确认，确认后回到「还没打开文件夹」的样子
    await page.locator('.side-root-rm').click();
    const confirm = page.locator('.modal.confirm-modal');
    await expect(confirm).toBeVisible();
    // 文案必须把「不删磁盘文件」讲清楚 —— 这是用户点「移除」前唯一的定心丸
    await expect(confirm).toContainText('磁盘上的文件不会被删除');
    await expect(confirm).toContainText('阅读进度与批注也都还留着');
    await confirm.locator('.m-foot button', { hasText: '移除' }).click();
    await expect(page.locator('.side-root-bar')).toHaveCount(0);
    await expect(page.locator('.side-add-btn')).toHaveCount(1);
    await expect(page.locator('.tree-item')).toHaveCount(0);

    expectNoErrors(errors);
  });

  /* ------------------------- 三、主题色板必须真生效 ------------------------- */

  test('三套主题下 ⋯ 菜单背景跟着 --bg3 走，设置页 .seg 选中态有高亮', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    const labels = THEME_LABELS;
    for (const label of labels) {
      await setTheme(page, label);
      const bg = await menuBackground(page);
      // 幽灵变量的表现就是三个主题都渲染成同一个 #24262b
      expect(bg, `${label} 主题下 ⋯ 菜单要用 --bg3 的 ${BG3[label]}，实际 ${bg}`).toBe(BG3[label]);
    }

    expectNoErrors(errors);
  });

  /* ---------------------- 四、Esc 只关菜单，不连带退专注 ---------------------- */

  test('⋯ 菜单开着时 Esc 只关菜单，专注模式还在', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    const menu = page.locator('.more-menu');
    await page.locator('.icon-btn[aria-label="更多"]').click();
    await expect(menu).toBeVisible();

    // 菜单开着也能进专注模式（快捷键走 App 的 window 监听，与弹层栈无关）
    await page.keyboard.press('Control+Shift+Z');
    await expect(page.locator('.shell')).toHaveClass(/zen/);

    // 这一下 Esc 被 overlayStack 在捕获阶段消费：菜单关、专注模式留着
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(page.locator('.shell')).toHaveClass(/zen/);

    // 弹层栈空了之后，Esc 才轮到 App 的 view.zenExit
    await page.keyboard.press('Escape');
    await expect(page.locator('.shell')).not.toHaveClass(/zen/);

    expectNoErrors(errors);
  });

  /* ------------------------ 五、专注模式没有拖拽条 ------------------------ */

  test('专注模式里 .panel-resizer 全部消失，退出后回来', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    // 默认：侧栏可见，所以侧栏的分隔条在
    await expect(page.locator('.panel-resizer')).toHaveCount(1);

    await page.keyboard.press('Control+Shift+Z');
    await expect(page.locator('.shell')).toHaveClass(/zen/);
    // BUG-04：`.shell.zen` 原来只藏了侧栏/右栏/顶栏/状态栏，漏了这条
    // 6px 宽、`cursor: col-resize` 的分隔条 —— 它不可见但照旧参与布局、吃掉正文左缘的点击
    await expect(page.locator('.panel-resizer')).toHaveCount(0);

    await page.keyboard.press('Control+Shift+Z');
    await expect(page.locator('.shell')).not.toHaveClass(/zen/);
    await expect(page.locator('.panel-resizer')).toHaveCount(1);

    expectNoErrors(errors);
  });

  /* --------------------- 六、进出编辑后滚动百分比继续更新 --------------------- */

  test('退出编辑模式后状态栏滚动百分比仍然跟着滚动更新', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    const longDoc = Array.from(
      { length: 240 },
      (_, i) => `## 第 ${i + 1} 节\n\n这是第 ${i + 1} 段正文，用来把页面撑到足够高，好让滚动百分比有意义。\n`,
    ).join('\n');
    await seedMockFile(page, 'long.md', `# 长文档\n\n${longDoc}`);
    await openWorkspace(page, 4);
    await openFileFromTree(page, 'long');

    const pct = page.locator('.sb-pct');
    await expect(pct).toHaveText('0%');

    const scrollToBottom = async () => {
      await page.locator('#doc-scroll').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        el.dispatchEvent(new Event('scroll'));
      });
    };

    await scrollToBottom();
    await expect(pct).toHaveText('100%');

    // 进编辑模式：正文离开视野，百分比先归零
    await page.locator('.lock-btn[aria-label="解锁"]').click();
    await page.locator('.icon-btn[aria-label="编辑模式"]').click();
    await expect(page.locator('.edit-pane')).toBeVisible();
    await expect(pct).toHaveText('0%');

    // 退出编辑（未改内容，直接退）
    await page.locator('.edit-head button', { hasText: '退出' }).click();
    await expect(page.locator('.edit-pane')).toHaveCount(0);
    await expect(page.locator('#doc-scroll')).toBeVisible();

    // BUG-06：滚动百分比那个 effect 原来漏了 editMode 依赖，退出编辑后
    // 监听器还挂在被卸载的旧节点上，百分比从此不再变化。现在必须继续更新。
    //
    // R15-U2 语义升级：退出编辑会**回到编辑器当时所在的位置**（`readJumpLine`
    // 写的是编辑器视口首行），所以这里不再归零 —— 但 BUG-06 要守的东西没变：
    // 退出后百分比必须还是活的。滚到底要变 100%，滚回顶要变 0%。
    await scrollToBottom();
    await expect(pct).toHaveText('100%');
    await page.locator('#doc-scroll').evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect(pct).toHaveText('0%');

    expectNoErrors(errors);
  });

  /* --------------------------- 七、没有哑巴按钮 --------------------------- */

  test('侧栏、本机面板与设置页都没有既无文字又无 aria-label 的按钮', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    // 欢迎页（打开文件夹 / 打开文件 两颗大按钮 + 最近列表）
    expect(await unnamedButtons(page), '欢迎页存在哑巴按钮').toEqual([]);

    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    // 文件页签：顶栏图标、树里的折叠箭头、侧栏工具条全在这一屏
    expect(await unnamedButtons(page), '文件页签存在哑巴按钮').toEqual([]);

    // 本机面板：目录行的「+」、返回键、显示全部开关
    await (await sideTab(page, '本机')).click();
    await expect(page.locator('.lb')).toBeVisible();
    await page.locator('.lb-row.dir', { hasText: '文档' }).click();
    await expect(page.locator('.lb-row.dir')).toHaveCount(1);
    expect(await unnamedButtons(page), '本机面板存在哑巴按钮').toEqual([]);

    // 设置页
    await openSettings(page);
    expect(await unnamedButtons(page), '设置页存在哑巴按钮').toEqual([]);
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal.settings-modal')).toHaveCount(0);

    expectNoErrors(errors);
  });

  /* ------------------- 八、图标不能把「图标 + 文字」拆成两行 ------------------- */

  /**
   * R8-1：`.ui-ico { display: block }` 让 `<svg>` 独占一行。
   *
   * `display: block` 下 `vertical-align` 直接失效，凡是**非 flex 容器**里写
   * 「`<Icon />` + 文字」的地方都会变成「图标一行、文字下一行」。全站有五处
   * 这种写法，肉眼在深色小字号下很容易看漏，所以用几何断言钉死：
   * 图标与它后面的文字必须**纵向重叠**（同一行），且横向不重叠（并排）。
   */
  test('图标 + 文字的容器里，图标与文字必须在同一行', async ({ page }) => {
    const errors = collectErrors(page);

    /**
     * 断言某个容器里「第一个 .ui-ico」与「其余文字」处在同一行。
     *
     * 判据是两者的垂直中心差小于图标高度的一半 —— 换行时中心差会接近行高
     * 的一整行，差距是数量级的，不存在临界值抖动。
     */
    const expectSameLine = async (selector: string, label: string): Promise<void> => {
      const box = page.locator(selector).first();
      await expect(box, `${label} 应当可见`).toBeVisible();
      const geo = await box.evaluate((el) => {
        const ico = el.querySelector('svg.ui-ico');
        if (!ico) return { hasIco: false as const };
        const a = ico.getBoundingClientRect();
        // 文字矩形 = 容器的内容盒（图标以外的部分）
        const b = el.getBoundingClientRect();
        return { hasIco: true as const, ico: { top: a.top, bottom: a.bottom, left: a.left }, box: { top: b.top, bottom: b.bottom } };
      });
      expect(geo.hasIco, `${label} 里应当有 .ui-ico 图标`).toBe(true);
      if (!geo.hasIco) return;
      const icoH = geo.ico.bottom - geo.ico.top;
      const icoMid = (geo.ico.top + geo.ico.bottom) / 2;
      const boxMid = (geo.box.top + geo.box.bottom) / 2;
      /*
       * 容器只有一行时，容器的垂直中心 == 那一行的中心。图标若掉到第二行，
       * 它的中心会比容器中心低近一整行（≥ 12px），差值是 6px 量级的两倍以上。
       */
      expect(
        Math.abs(icoMid - boxMid),
        `${label}：图标中心 ${icoMid.toFixed(1)} 与容器中心 ${boxMid.toFixed(1)} 差了 ${Math.abs(icoMid - boxMid).toFixed(1)}px，` +
          `说明图标被 display:block 挤到了单独一行（图标高 ${icoH.toFixed(1)}px）`,
      ).toBeLessThan(Math.max(6, icoH / 2));
    };

    await waitReady(page);

    // ① 侧栏空态 + 欢迎页大按钮：此时还没有任何工作区根，正好是
    //    `.side-add-btn` 的渲染分支（有根之后它整块消失，换 `.side-root-bar`）。
    await expectSameLine('.side-add-btn', '侧栏空态「打开文件夹」');
    await expectSameLine('.big-btn__title', '欢迎页「打开文件夹」大按钮');

    // ② 加一个根但**不打开任何文档** —— 欢迎页仍然在，最近列表里多了一条
    //    「图标 + 目录名」的 `.recent-row__name`，正是 display:block 会破行的地方。
    await openWorkspace(page, 3);
    const recentName = page.locator('.recent-row__name');
    await expect(page.locator('.welcome')).toBeVisible();
    await expect(recentName.first()).toBeVisible();
    await expectSameLine('.recent-row__name', '欢迎页「最近打开」');

    // ③ 工作区菜单的两颗动作按钮（`.ws-act`：保存当前 / 另存为…）
    await page.locator('.side-ws-btn[aria-label="命名工作区"]').click();
    await expect(page.locator('.ws-menu')).toBeVisible();
    await expect(page.locator('.ws-act').first()).toBeVisible();
    await expectSameLine('.ws-act', '工作区菜单「保存当前」');
    await page.keyboard.press('Escape');
    await expect(page.locator('.ws-menu')).toHaveCount(0);

    // ④ 编辑头只读角标（`.edit-locked`）：解锁 → 进编辑 → 编辑中锁回去
    await openFileFromTree(page, 'README');
    await page.locator('.lock-btn[aria-label="解锁"]').click();
    await page.locator('.icon-btn[aria-label="编辑模式"]').click();
    await expect(page.locator('.edit-pane')).toBeVisible();
    await page.keyboard.press('Control+l'); // 编辑中锁回去 → 角落出现只读角标
    await expect(page.locator('.edit-locked')).toHaveCount(1);
    await expectSameLine('.edit-locked', '编辑头「只读」角标');

    expectNoErrors(errors);
  });

  /* ------------------- 九、恢复上一位置之后手输错路径不能被静默吞掉 ------------------- */

  /**
   * R9-1：`restoreFallbackRef` 的生命周期必须严格等于「一次目录变化」。
   *
   * 旧实现只在 `catch` 里清这个标记，**成功分支从不清理**。于是：
   *
   *   1. 用户上次停在一个有效目录（应用把路径写进了 `browseDir`）；
   *   2. 重启或切走再切回「本机」→ 挂载时置 `restoreFallbackRef = true`；
   *   3. 恢复成功（走的是成功分支，标记留着没清）；
   *   4. 用户手打一个拼错的路径 → `catch` 看到标记还是 true → 静默踢回「此电脑」，
   *      零提示，用户以为回车没生效。
   *
   * 原来那条「手输错路径要留在报错态」的断言抓不到它：那个用例从干净的空态
   * 起跑，`browseDir` 一直是空，标记从头到尾没被置过 true。这条用例必须先制造
   * 「一次成功的恢复」，再手输错路径。
   */
  test('恢复到上次目录之后，手输错路径仍然留在报错态', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    // ---- 第一步：进入一个有效目录，让前端把 `browseDir` 写进偏好 ----
    await (await sideTab(page, '本机')).click();
    const lb = page.locator('.lb');
    await lb.locator('.lb-row.dir', { hasText: '文档' }).click();
    await lb.locator('.lb-row.dir', { hasText: 'notes' }).click();
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('notes');
    // 写库是 fire-and-forget，等它落地再切页签
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          // `uiGetAll()` 是 async 的 —— 不 await 的话读到的是 Promise 上的
          // `browseDir`（undefined），永远等不到。
          const w = window as unknown as {
            __MD_MOCK__?: { uiGetAll: () => Promise<Record<string, unknown>> };
          };
          const all = (await w.__MD_MOCK__?.uiGetAll()) ?? {};
          return (all.browseDir as string | undefined) ?? null;
        }),
      )
      .toContain('notes');

    /*
     * ---- 第二步：切去「文件」再切回「本机」，触发一次**成功的恢复** ----
     *
     * `Sidebar.tsx` 用 `{tab === 'browse' && <LocalBrowser />}` 条件挂载，所以
     * 切走时组件整个卸载、切回时重建 —— 这正是「恢复上次位置」那条 effect
     * 唯一会真正跑起来的时候（`restoredRef` 是新建的）。
     */
    await (await sideTab(page, '文件')).click();
    await (await sideTab(page, '本机')).click();
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('notes');

    // ---- 第三步：手输一个不存在的路径，必须留在报错态 ----
    await lb.locator('.lb-path-btn').click();
    await expect(lb.locator('.lb-path-input')).toBeFocused();
    await lb.locator('.lb-path-input').fill('D:\\mock-home\\这个路径也不存在zzz');
    await lb.locator('.lb-path-input').press('Enter');

    await expect(
      lb.locator('.lb-empty.lb-error'),
      '恢复过一次有效目录之后，手输错路径不能被静默踢回「此电脑」—— 必须如实报错',
    ).toBeVisible();
    await expect(lb.locator('.lb-empty.lb-error')).toContainText('目录不存在');
    // 关键：面包屑不能退回「此电脑」（静默回退的直接证据）
    await expect(lb.locator('.lb-crumb-cur')).not.toHaveText('此电脑');

    // ---- 第四步：报错态里按 Backspace 不能凭空跳到上一个成功目录 ----
    //
    // `resultRef` 在报错时已经清空，`parent` 拿不到，所以 Backspace 应当回根视图
    // 而不是「notes」。这条同时钉住「两处 setResult(null) 要一起清 resultRef」。
    await lb.locator('.lb-body').click();
    await page.keyboard.press('Backspace');
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('此电脑');

    expectNoErrors(errors);
  });

  /* ------------------- 十、面包屑用后端规范化后的路径（R9-2） ------------------- */

  test('输入含 .. 的路径时，面包屑与「加入工作区」都用规范化路径', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    await (await sideTab(page, '本机')).click();
    const lb = page.locator('.lb');

    await lb.locator('.lb-path-btn').click();
    await lb.locator('.lb-path-input').fill('D:\\mock-home\\Documents\\notes\\..\\notes');
    await lb.locator('.lb-path-input').press('Enter');

    // 面包屑逐段可读，且任何一段都不能是 `..`
    await expect(lb.locator('.lb-crumb-cur')).toHaveText('notes');
    await expect(lb.locator('.lb-crumbs')).not.toContainText('..');
    const segs = await lb.locator('.lb-crumb, .lb-crumb-cur').allInnerTexts();
    expect(segs, '面包屑应当只有 此电脑 › D: › mock-home › Documents › notes 五段').toEqual([
      '此电脑',
      'D:',
      'mock-home',
      'Documents',
      'notes',
    ]);

    // 「将当前文件夹加入工作区」传出去的也必须是规范化路径
    const rootsNow = (): Promise<string[]> =>
      page.evaluate(async () => {
        const w = window as unknown as { __MD_MOCK__?: { rootList: () => Promise<{ path: string }[]> } };
        const list = await (w.__MD_MOCK__?.rootList() ?? Promise.resolve([]));
        return list.map((r) => r.path);
      });
    // 进「本机」面板并打开一个目录时还没有任何工作区根（这一组从空态起跑）。
    expect(await rootsNow(), '这一组应当从「没有工作区根」的干净态起跑').toEqual([]);
    await lb.locator('.lb-tool-btn[aria-label="将当前文件夹加入工作区"]').click();
    await expect
      .poll(rootsNow, '加入工作区时不能把带 .. 的原始输入写进库')
      .toEqual(['D:\\mock-home\\Documents\\notes']);

    expectNoErrors(errors);
  });
});
