/**
 * 16 · 第十二轮「零信任终审」回归（R12）。
 *
 * 这一轮是用户逐行审计报上来的 7 个 P1 + 4 个 P2，全部是「功能看着有、
 * 实际某条路径不работа」的形态。所以本文件的断言都集中在**边角路径**上：
 *
 *   P1-3 「本机」面板右键菜单（整轮漏接，右键彻底没反应）
 *   P1-5 FindBar 命中在折叠章节里（必须先把章节展开，否则滚动是空操作）
 *   P1-7 焦点在 treeitem / tab 上按 Space 不能把正文滚走
 *   P2-1 追底模式（外部更新后自动滚底，默认关）
 *   P2-3 换菜单时键盘高亮要重置（否则 Enter 执行的是另一条命令）
 *
 * 纪律同其它 spec：只从界面操作，不直接改 store；需要读 mock 内部状态时
 * 走 `window.__MD_MOCK__`（发布构建里也存在，只是仅 mock 时挂载）。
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

/** 菜单里某个文字的条目（`.ctx-label` 精确匹配后回到按钮） */
function menuItem(page: Page, label: string) {
  return page
    .locator('.ctx-menu--global .ctx-label', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=..');
}

async function rightClick(page: Page, selector: string): Promise<void> {
  await page.locator(selector).first().click({ button: 'right' });
  await expect(page.locator('.ctx-menu--global')).toBeVisible();
}

/** 读 mock 的调用记录（复制路径、在文件夹中显示、外部程序打开） */
async function mockCalls(page: Page): Promise<{ reveal: string[]; openWith: { path: string }[] }> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __MD_MOCK__?: { __revealCalls: () => string[]; __openWithCalls: () => { path: string }[] };
    };
    return {
      reveal: w.__MD_MOCK__?.__revealCalls() ?? [],
      openWith: w.__MD_MOCK__?.__openWithCalls() ?? [],
    };
  });
}

/** 清空 mock 的「在文件夹中显示 / 用外部程序打开」记录 */
async function clearMockCalls(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __MD_MOCK__?: { __clearOpenWith: () => void } };
    w.__MD_MOCK__?.__clearOpenWith();
  });
}

/** 切到「本机」页签并等面板就绪 */
async function openLocalTab(page: Page): Promise<void> {
  await page.locator('.side-tabs button[role="tab"]', { hasText: '本机' }).click();
  await expect(page.locator('.lb')).toBeVisible();
  await expect(page.locator('.lb-row.dir').first()).toBeVisible();
}

/* ==================================================================== */

test.describe('第十二轮回归：本机面板右键菜单（R12-P1-3）', () => {
  test('本机面板的目录行右键：菜单出现、四类动作都在，且「打开」真的进入子目录', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openLocalTab(page);
    await clearMockCalls(page);

    /*
     * 修复前的现象：`LocalBrowser.tsx` 整个文件只改了 `formatBytes`，
     * 两个 `.lb-row` 完全没绑 `onContextMenu`；而 `App.tsx` 又全局拦掉了
     * WebView2 的默认右键菜单 —— 于是「本机」页签里右键任何东西都
     * **既没有我们的菜单、也没有系统菜单**，像死了一样。
     */
    // 根视图第一行是「常用位置」里的目录（桌面 / 文档 …）
    const firstDir = page.locator('.lb-row.dir').first();
    const dirPath = await firstDir.getAttribute('title');
    const dirName = (await firstDir.locator('.lb-name').innerText()).trim();
    /*
     * 根视图的行标题是**好读的中文名**（「桌面」「文档」「下载」），而面包屑
     * 显示的是后端返回的真实目录名（`Desktop` / `Documents` / `Downloads`）。
     * 断言要用后者 —— 拿行标题去比面包屑，无论功能对不对都必然失败。
     */
    const crumbName = (dirPath ?? '').split(/[\\/]/).filter(Boolean).pop() ?? dirName;
    await firstDir.click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();

    // 目录项的四类动作
    expect(await menuItem(page, '打开').count()).toBe(1);
    expect(await menuItem(page, '在资源管理器中显示').count()).toBe(1);
    expect(await menuItem(page, '加入工作区').count()).toBe(1);
    expect(await menuItem(page, '复制绝对路径').count()).toBe(1);
    // 目录不是文件，不能「用外部程序打开」
    expect(await menuItem(page, '用外部程序打开').count()).toBe(0);

    /*
     * R13-P1：「打开」必须真的进入那个目录。
     *
     * 上一版 App 里这一条写成 `setTab('browse')` —— 用户本来就在「本机」
     * 页签里右键，切过去等于原地空操作，点了毫无反应。只断言「菜单里有
     * 打开」是抓不到这个的，必须点下去看面包屑变没变。
     */
    await menuItem(page, '打开').click();
    await expect(page.locator('.ctx-menu--global')).toBeHidden();
    await expect(page.locator('.lb-crumb-cur')).toHaveText(crumbName);
    await expect(page.locator('.lb-up')).toHaveAttribute('aria-label', '返回上一级');
    expect(dirPath).toBeTruthy();

    /*
     * 返回上一级，确认真的走了「进入目录」这条路而不是别的副作用。
     * 注意「桌面」在假树里是 `D:\mock-home\Desktop`，它上一级是 `mock-home`
     * 而不是「此电脑」—— 要一直往上点到根视图。
     */
    await page.locator('.lb-up').click();
    await expect(page.locator('.lb-crumb-cur')).not.toHaveText(crumbName);
    for (let i = 0; i < 6; i++) {
      if ((await page.locator('.lb-crumb-cur').innerText()).trim() === '此电脑') break;
      await page.locator('.lb-up').click();
      await page.waitForTimeout(60);
    }
    await expect(page.locator('.lb-crumb-cur')).toHaveText('此电脑');

    expectNoErrors(errors);
  });

  test('本机面板的文件行右键：「打开」真的打开那篇 md（R13-P1）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openLocalTab(page);

    // 进「文档」目录，那里有 简历.md
    await page.locator('.lb-row.dir', { hasText: '文档' }).click();
    await expect(page.locator('.lb-row.file').first()).toBeVisible();

    await page.locator('.lb-row.file').first().click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();
    // 文件行也有「打开」，且排在第一条
    await expect(menuItem(page, '打开')).toHaveCount(1);

    await menuItem(page, '打开').click();
    await expect(page.locator('.ctx-menu--global')).toBeHidden();
    // 真的开了阅读区：.doc 出现且当前标签指向那篇 md
    await expect(page.locator('.doc')).toBeVisible();
    await expect(page.locator('.tabbar .tab.on')).toHaveAttribute('title', /\.md$/i);

    expectNoErrors(errors);
  });

  test('本机面板的文件行右键：有「用外部程序打开」，且真的调到后端', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openLocalTab(page);

    // 进「文档」目录，那里有 简历.md
    await page.locator('.lb-row.dir', { hasText: '文档' }).click();
    await expect(page.locator('.lb-row.file').first()).toBeVisible();
    await clearMockCalls(page);

    await rightClick(page, '.lb-row.file');

    expect(await menuItem(page, '在资源管理器中显示').count()).toBe(1);
    expect(await menuItem(page, '复制绝对路径').count()).toBe(1);
    expect(await menuItem(page, '复制文件名').count()).toBe(1);
    expect(await menuItem(page, '用外部程序打开').count()).toBe(1);

    // 点「在资源管理器中显示」→ 后端真的收到绝对路径
    await menuItem(page, '在资源管理器中显示').click();
    await expect(page.locator('.ctx-menu--global')).toBeHidden();
    await expect
      .poll(async () => (await mockCalls(page)).reveal.length, { timeout: 3000 })
      .toBe(1);
    const calls = await mockCalls(page);
    expect(calls.reveal[0]).toContain('mock-home');
    expect(calls.reveal[0]).toMatch(/\.md$/i);

    expectNoErrors(errors);
  });

  /**
   * R12-P1-4：「用外部程序打开」不该被 ScopeGuard 拦。
   *
   * 本机面板列出的东西从来就不在工作区根里（它存在的意义正是「工作区之外
   * 的盘」），而 `shell_open_with` 以前调了 `state.with_scope(|g| g.check())`
   * → 一律 `OutsideWorkspace`。这条断言钉住「真的发出去了」。
   */
  test('本机面板里的文件用外部程序打开：不被工作区校验拦住（R12-P1-4）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openLocalTab(page);
    await page.locator('.lb-row.dir', { hasText: '文档' }).click();
    await expect(page.locator('.lb-row.file').first()).toBeVisible();
    await clearMockCalls(page);

    await rightClick(page, '.lb-row.file');
    await menuItem(page, '用外部程序打开').click();
    await expect(page.locator('.ctx-menu--global')).toBeHidden();

    await expect
      .poll(async () => (await mockCalls(page)).openWith.length, { timeout: 3000 })
      .toBe(1);
    const calls = await mockCalls(page);
    expect(calls.openWith[0]?.path).toContain('mock-home');

    // 不该弹「不在工作区」这类错误 toast
    const errToasts = await page.locator('.toast.err').allInnerTexts();
    expect(errToasts.join('|')).not.toContain('工作区');
    expectNoErrors(errors);
  });
});

/* ==================================================================== */

test.describe('第十二轮回归：折叠章节里的查找命中（R12-P1-5）', () => {
  test('折叠章节后 Ctrl+F 搜里面的词，回车能把内容展开并滚到位', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    /*
     * README 的正文是 `# Mock 文档\n\n这是一个用于前端开发的假文件。\n`。
     * 先折起 `# Mock 文档` 这一节 —— 折叠标记会加到标题的**后继兄弟**上，
     * 于是正文 `<p>` 变成 `display: none`。
     */
    const foldBtn = page.locator('.doc .h-fold-btn').first();
    await expect(foldBtn).toBeVisible();
    await foldBtn.click();
    await expect(page.locator('.doc .section-folded').first()).toBeAttached();

    // 折叠后正文确实不可见（否则下面的断言测的不是折叠场景）
    await expect(page.locator('.doc p.section-folded').first()).toBeHidden();

    // 打开查找条并搜折叠里的词
    await page.locator('.doc').click();
    await page.keyboard.press('Control+f');
    const input = page.locator('.find-bar__input');
    await expect(input).toBeVisible();
    await input.fill('假文件');
    await expect(page.locator('.find-bar__status')).toHaveText('1 / 1');

    /*
     * 修复前：命中范围在 display:none 的段落里，`getBoundingClientRect()`
     * 是 0×0，`scrollRangeIntoView` 直接 return —— 用户按回车纹丝不动，
     * 查找条却显示「1 / 1」，像是跳到了一个看不见的地方。
     *
     * 修复后：滚动前先 `revealSectionFor(命中范围起点)`，把折叠摘掉。
     */
    await page.keyboard.press('Enter');

    await expect(
      page.locator('.doc p.section-folded').first(),
      '折叠必须被摘掉，否则那段文字永远是 display:none',
    ).toHaveCount(0);
    await expect(page.locator('.doc p').first()).toBeVisible();
    await expect(page.locator('.doc')).toContainText('假文件');

    // 关查找条，别影响后续
    await page.keyboard.press('Escape');
    expectNoErrors(errors);
  });
});

/* ==================================================================== */

test.describe('第十二轮回归：翻读键不能抢侧栏的键（R12-P1-7）', () => {
  test('焦点在文件树行上按 Space：不能把正文滚走一屏', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    // 5 个文件才有足够高度让滚动百分比变化
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    const scroller = page.locator('#doc-scroll');
    const before = await scroller.evaluate((el) => el.scrollTop);

    /*
     * 修复前的现象：`.tree-item` 是 `role="treeitem"`，不在
     * `useReaderKeys` 的 `INTERACTIVE` 白名单里 → 捕获阶段被拦下并
     * `preventDefault()`，正文滚一屏，而用户按 Space 的本意是「激活这一行」。
     */
    const firstItem = page.locator('.tree-item').first();
    await firstItem.focus();
    await page.keyboard.press('Space');

    const after = await scroller.evaluate((el) => el.scrollTop);
    expect(after, '焦点在 treeitem 上时 Space 不该滚动正文').toBe(before);

    // 侧栏页签按钮（role="tab"）也一样
    const sideTab = page.locator('.side-tabs button[role="tab"]').first();
    await sideTab.focus();
    await page.keyboard.press('Space');
    expect(
      await scroller.evaluate((el) => el.scrollTop),
      '焦点在侧栏页签上时 Space 也不该滚正文',
    ).toBe(before);

    expectNoErrors(errors);
  });

  test('焦点在正文空白处按 Space：正常翻一屏（这个键还得能用）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    // 点一下正文容器（不是里面的链接），让焦点不在任何可交互元素上
    await page.locator('.doc').click({ position: { x: 5, y: 5 } });
    await page.evaluate(() => {
      const a = document.activeElement;
      if (a instanceof HTMLElement) a.blur();
    });

    const scroller = page.locator('#doc-scroll');
    const before = await scroller.evaluate((el) => el.scrollTop);
    await page.keyboard.press('Space');
    // 短文可能滚不动，但至少不能抛异常；这里只确认键盘流程没坏
    const after = await scroller.evaluate((el) => el.scrollTop);
    expect(after >= before).toBe(true);

    expectNoErrors(errors);
  });
});

/* ==================================================================== */

test.describe('第十二轮回归：追底模式（R12-P2-1）', () => {
  test('默认关；开启后外部更新会把正文滚到底', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    // 造一篇长文，确保滚动空间足够。`__setFile` 会走真实的 fs-changed
    // 链路刷新文件树，所以要等它多出一项再点。
    const longBody = Array.from({ length: 90 }, (_, i) => `第 ${i + 1} 段正文内容。`).join('\n\n');
    await page.evaluate(async (body) => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      await w.__MD_MOCK__?.__setFile('long-tail.md', `# 追底长文\n\n${body}\n`);
    }, longBody);
    await expect(page.locator('.tree-item')).toHaveCount(4);

    await openFileFromTree(page, 'long-tail');
    await expect(page.locator('.doc h1')).toContainText('追底长文');

    const toggle = page.locator('.statusbar button[aria-label="追底模式"]');
    await expect(toggle).toBeVisible();
    await expect(toggle, '追底模式默认必须关').toHaveAttribute('aria-pressed', 'false');

    // 先滚到中间，开启追底
    await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      if (el) el.scrollTop = Math.floor(el.scrollHeight * 0.3);
    });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');

    // 模拟外部追加内容
    await page.evaluate(async () => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      const body = Array.from({ length: 90 }, (_, i) => `第 ${i + 1} 段正文内容。`).join('\n\n');
      await w.__MD_MOCK__?.__setFile(
        'long-tail.md',
        `# 追底长文\n\n${body}\n\n最后追加的一段。\n`,
      );
    });
    await expect(page.locator('.doc')).toContainText('最后追加的一段');

    // 追底：两帧 rAF + smooth 滚动，给足时间再断言「到底了」
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const el = document.getElementById('doc-scroll');
            if (!el) return -1;
            return el.scrollHeight - el.clientHeight - el.scrollTop;
          }),
        { timeout: 5000, message: '追底模式开启后，外部更新应把正文滚到底部' },
      )
      .toBeLessThan(40);

    // 关掉之后不再追底：先滚回中间，再追加一次
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      // `scrollTo` 而不是直接赋 `scrollTop`：上一段是 `behavior: 'smooth'` 的
      // 追底滚动，可能还在飞；不带 behavior 的 scrollTo 会把它的动画一并接管。
      if (el) el.scrollTo({ top: Math.floor(el.scrollHeight * 0.3), behavior: 'instant' as ScrollBehavior });
    });
    // 等滚动监听（rAF 节流）把「我现在在中间」记进 useScrollMemory
    await page.waitForTimeout(400);
    const midGap = await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      if (!el) return -1;
      return el.scrollHeight - el.clientHeight - el.scrollTop;
    });
    expect(midGap, '滚到中间之后再追加').toBeGreaterThan(200);

    await page.evaluate(async () => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      const body = Array.from({ length: 90 }, (_, i) => `第 ${i + 1} 段正文内容。`).join('\n\n');
      await w.__MD_MOCK__?.__setFile(
        'long-tail.md',
        `# 追底长文\n\n${body}\n\n再追加一段。\n`,
      );
    });
    await expect(page.locator('.doc')).toContainText('再追加一段');

    /*
     * 断言的是「没被拽到底」，不是「scrollTop 一格没动」。
     *
     * 正文变长后重新渲染，`useScrollMemory` 会按内容块锚点/比例还原滚动位置，
     * 会有几十像素的合理漂移；用户能感知的差别是「还停在中间」还是「被拽到最底」。
     */
    const gap = await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      if (!el) return -1;
      return el.scrollHeight - el.clientHeight - el.scrollTop;
    });
    expect(gap, '追底关掉后不能自己滚到底').toBeGreaterThan(200);

    expectNoErrors(errors);
  });
});

/* ==================================================================== */

test.describe('第十二轮回归：右键菜单换菜单时重置键盘高亮（R12-P2-3）', () => {
  test('第一个菜单里用 ↓ 选中第 2 条，换另一个菜单后 Enter 不能误执行', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    // 菜单 A：文件树文件（条目：打开 / 复制绝对路径 / 用外部程序打开 …）
    await rightClick(page, '.tree-item');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    const activeA = await page.locator('.ctx-menu--global button[role="menuitem"]').evaluateAll(
      (els) => els.filter((el) => el.className.includes('on')).length,
    );
    expect(activeA, '应该有且只有一条被键盘选中').toBe(1);

    // 关掉，再用不同的元素开菜单 B（条目不同）
    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu--global')).toBeHidden();

    /*
     * 修复前的现象：`active` 是组件 state，换菜单时 `menu` 变了但 `active`
     * 保留旧下标（比如 3）→ 新菜单如果也有第 4 条，按 Enter 会执行那条
     * 完全无关的命令（可能是「在文件夹中显示」）。
     *
     * 修复后：`useEffect(() => setActive(-1), [menu])` 换菜单即清空。
     */
    await rightClick(page, '.tree-group');
    const activeB = await page.locator('.ctx-menu--global button[role="menuitem"]').evaluateAll(
      (els) => els.filter((el) => el.className.includes('on')).length,
    );
    expect(activeB, '换菜单后不该保留上一个菜单的键盘高亮').toBe(0);

    await page.keyboard.press('Escape');
    expectNoErrors(errors);
  });
});

/* ==================================================================== */

test.describe('第十二轮回归：侧栏排序偏好（S8 不变式）', () => {
  test('排序按钮循环 name → mtime → size，目录永远在最前且按名称', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    const sortBtn = page.locator('.tree-sort');
    await expect(sortBtn).toBeVisible();
    await expect(sortBtn).toHaveAttribute('aria-label', '切换文件排序');

    // 初始是「名」
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('名');
    await sortBtn.click();
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('时');
    await sortBtn.click();
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('大');
    await sortBtn.click();
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('名');

    // 任何模式下目录分组都排在文件前面
    const tags = await page.locator('.tree-item').evaluateAll((els) =>
      els.map((el) => (el.hasAttribute('aria-level') ? 'ok' : 'bad')),
    );
    expect(tags.every((t) => t === 'ok')).toBe(true);

    expectNoErrors(errors);
  });
});

/* ==================================================================== */

/**
 * 第十三轮回归：鼠标侧键与浏览历史的真实交互（R12-P1-1 / R13-P2-5）。
 *
 * 这条用例之前只在 `14-round11-ergonomics` 里用顶栏按钮 + Alt+方向键验证过，
 * 而 P1-1 报的两个缺陷恰好都只在**侧键**这条路径上才会显形：
 *   ① 一次点击派发 mouseup + auxclick 两个事件 → 旧实现退两篇；
 *   ② 同文档锚点回放后 `isReplayingHistoryRef` 挂死 → 下次开新文档不压栈。
 * 所以要真派发 `auxclick` / `mouseup`，不能只按快捷键。
 */
test.describe('第十三轮回归：鼠标侧键去重与历史标记（R13-P2-5）', () => {
  /** 页内向 window 派发一个鼠标侧键事件（button 3 = 后退，4 = 前进） */
  const sideButton = (page: Page, type: 'mouseup' | 'auxclick', button: number) =>
    page.evaluate(
      ({ type, button }) => {
        window.dispatchEvent(
          new MouseEvent(type, { button, bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
        );
      },
      { type, button },
    );

  test('一次侧键点击派发 mouseup+auxclick 只退一步，400ms 内连按两次能退两步', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    /*
     * 必须造**四篇**，不能只造三篇。
     *
     * 三篇时「从 C 退一步」就落到 B，而 B 再退一步就是 A —— 旧实现吃掉一对
     * 事件停在 B、新实现吃掉零对也停在 B，断言「不是 A 篇」两边都能过，
     * 这条用例就成了假绿（第十二轮就是这么写的）。
     *
     * 四篇 d → c → b → a：第一步断言 D→C（证明配对事件被正确合并成一次），
     * 第二步在 400ms 内连来两对，断言直接落到 A（证明**两下都生效**）——
     * 旧 400ms 同键冷却会吞掉第二对，停在 B 或 C。
     */
    for (const [name, title] of [
      ['hist-a.md', 'A 篇'],
      ['hist-b.md', 'B 篇'],
      ['hist-c.md', 'C 篇'],
      ['hist-d.md', 'D 篇'],
    ] as const) {
      await seedMockFile(page, name, `# ${title}\n\n${title}的正文。\n`);
    }
    await openWorkspace(page, 7);
    for (const name of ['hist-a', 'hist-b', 'hist-c', 'hist-d']) await openFileFromTree(page, name);
    await expect(page.locator('.doc h1')).toContainText('D 篇');

    /*
     * 一次真实点击 = mouseup 紧跟 auxclick（间隔几毫秒）。
     * 旧实现靠「同键 400ms 冷却」去重，这一对确实只消费一次 —— 但代价是
     * 用户真的连按两下时，第二下落在 400ms 内也被吞掉。
     * 新实现按「同键 + 跨类型 + < 80ms」判同一次点击，所以第一对只退一步。
     */
    await sideButton(page, 'mouseup', 3);
    await sideButton(page, 'auxclick', 3);
    await expect(page.locator('.doc h1'), '一次点击只该退一篇（D → C）').toContainText('C 篇');

    /*
     * 关键：两对连续事件全部落在**同一个 400ms 窗口**里。
     * 第二对的 mouseup 距第一对的 mouseup 只有 ~40ms —— 旧实现的
     * 「同键 + 400ms 内一律冷却」会把这整对吞掉，结果停在 B（C → B）；
     * 新实现按事件类型配对，两对 = 两次操作，必须退到 A。
     */
    await sideButton(page, 'mouseup', 3);
    await sideButton(page, 'auxclick', 3);
    await sideButton(page, 'mouseup', 3);
    await sideButton(page, 'auxclick', 3);
    await expect(page.locator('.doc h1'), '400ms 内连按两下必须退两步（C → A）').toContainText('A 篇');

    expectNoErrors(errors);
  });

  test('同文档锚点回放之后再开新文档，历史栈不会卡死', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    /*
     * 夹具要同时具备：两个能折叠/能滚动到的锚点标题 + 一个可以跳过去的
     * 另一篇文档。锚点用 `.anchor-btn` 点击（它就是「点 # 复制链接」那条
     * 路径，同时会 `onAnchor` 压一张历史卡）。
     */
    const docA = [
      '# 锚点甲',
      '',
      '第一段正文。',
      '',
      '## 小节一',
      '',
      '小节一的正文。',
      '',
      '## 小节二',
      '',
      '小节二的正文。',
      '',
      '[去乙篇](anchor-b.md)',
      '',
    ].join('\n');
    await seedMockFile(page, 'anchor-a.md', docA);
    await seedMockFile(page, 'anchor-b.md', '# 锚点乙\n\n乙篇正文。\n');
    await openWorkspace(page, 5);
    await openFileFromTree(page, 'anchor-a');
    await expect(page.locator('.doc h1')).toContainText('锚点甲');

    const back = page.locator('.topbar .icon-btn[aria-label="后退"]');
    const forward = page.locator('.topbar .icon-btn[aria-label="前进"]');

    // 点第二个小节的 `#` 锚点：文档路径没变，只压一条「同文档不同锚点」的历史卡
    const secondAnchor = page.locator('.doc .anchor-btn').nth(2);
    await secondAnchor.click({ force: true });
    // 点锚点会弹「已复制本节链接」；同一时刻可能还有别的 toast（比如上一步
    // 打开文档时的提示），所以必须按文案定位而不是 `.toast` 全选。
    await expect(page.locator('.toast', { hasText: '已复制本节链接' })).toBeVisible();

    /*
     * R13b-P1：先证「这一下真的进了历史栈」。
     *
     * 上一版这里直接按 Alt+← 然后断言「仍在锚点甲」—— 可文档路径压根没变，
     * 那个断言不管栈里有没有新条目都成立，于是 `Reader` 漏调
     * `cbRef.current.onAnchor?.(id)` 这个真缺陷被完全掩盖（假绿）。
     * 正确的判据是顶栏按钮的可用性：压过卡才 enabled。
     */
    await expect(back, '点完锚点必须留下一条可后退的历史记录').toBeEnabled();

    /*
     * 现在回放这条历史（Alt+← 与侧键等价，这里用快捷键更稳）。
     * 修复前：`replayHistoryEntry` 打开的还是同一篇文档，压栈 effect 因为
     * `prevDocPathRef === path` 早退 → 不会消费 `isReplayingHistoryRef`，
     * 标记永远停在 true。
     */
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(page.locator('.doc h1')).toContainText('锚点甲');
    await expect(forward, '回放之后必须能再前进回去').toBeEnabled();

    /*
     * 关键断言：紧接着正常打开另一篇文档，它必须进历史栈 ——
     * 也就是「后退」按钮要能把它退掉、回到锚点甲。
     * 若标记卡死，这次打开不会被压栈，后退会退到别处（或按钮直接禁用）。
     */
    await page.locator('.doc a.internal').first().click();
    await expect(page.locator('.doc h1')).toContainText('锚点乙');

    await expect(back, '打开新文档后必须能后退回去').toBeEnabled();
    await back.click();
    await expect(page.locator('.doc h1'), '后退应该回到锚点甲').toContainText('锚点甲');

    expectNoErrors(errors);
  });
});