import { expect, test, type Page } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, openWorkspace, waitReady } from './helpers';

/**
 * 14 · 第十一轮 Phase 3（人体工学 · 交互细节）。
 *
 * 覆盖规格书 §5 的四项：
 *   S6-FE 全站原生右键菜单（正文 / 文件树 / 最近列表 / 标签栏）
 *   P1    只读划词微浮条（锁定态不弹黄条，只读半区永远可用）
 *   P5    FindBar 区分大小写 + 选区预填 + 搜索结果展开
 *   P7-FE 单文件（工作区外）热同步 + 「已同步」微标
 *
 * 一条纪律：所有前置条件都通过**界面操作**达成，不直接改 store。
 *
 * 为什么这些断言值得写：这四个功能各自都「点了有反应」，但错的往往是
 * 「什么情况下不该有反应」—— 锁定态不该弹 toast、输入框里右键不该被拦、
 * 菜单开着按 Esc 不该连带退专注模式。这些都是机器一跑就现形的点。
 */

/** 在 `.doc p` 的第 n 个文字节点上选一段，并派发 mouseup 触发划词逻辑 */
async function selectInDoc(page: Page, selector: string, chars: number): Promise<void> {
  await page.evaluate(
    ({ selector, chars }) => {
      const p = document.querySelector(selector);
      if (!p) throw new Error(`找不到 ${selector}`);
      const node = p.firstChild;
      if (!node) throw new Error('没有文本节点');
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, Math.min(chars, node.textContent?.length ?? 0));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    },
    { selector, chars },
  );
}

/** 在某个元素上右键，返回菜单可见性 */
async function rightClick(page: Page, selector: string): Promise<void> {
  await page.locator(selector).first().click({ button: 'right' });
  await expect(page.locator('.ctx-menu--global')).toBeVisible();
}

/**
 * 菜单里某个文字的条目（定位 `.ctx-label` 再回到按钮）。
 *
 * **必须精确匹配**：`hasText: '打开'` 会同时命中「用外部程序打开」，
 * 断言 `.count()` 就会莫名其妙变成 2 —— 这类「测试自己的写法错」在本会话
 * 已经浪费过好几次时间。`hasText` 对按钮整体文本匹配，带 `hint` 的条目
 * （比如「复制纯文本 6 字」）会失配，所以锚定在没有 hint 的 `.ctx-label` 上。
 */
function menuItem(page: Page, label: string) {
  return page
    .locator('.ctx-menu--global .ctx-label', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=..');
}

test.describe('第十一轮 Phase 3：右键菜单、划词浮条、查找、单文件同步', () => {
  test('正文右键：空白处的菜单有本文链接/全文，且 Esc 只关菜单', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    // 正文空白处右键 → 全局宿主接管（不是 WebView2 的原生菜单）
    await rightClick(page, '.doc p');
    expect(await menuItem(page, '复制本文链接').count()).toBe(1);
    expect(await menuItem(page, '复制全文（含格式）').count()).toBe(1);
    expect(await menuItem(page, '在资源管理器中显示').count()).toBe(1);

    // R11-S4 / overlayStack：Esc 只关菜单
    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu--global')).toBeHidden();

    // 再开一次，进专注模式后 Esc 仍然只关菜单（不穿透退专注）
    await rightClick(page, '.doc p');
    await page.keyboard.press('Control+Shift+Z');
    await expect(page.locator('.shell')).toHaveClass(/zen/);
    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu--global')).toBeHidden();
    await expect(page.locator('.shell')).toHaveClass(/zen/);
    await page.keyboard.press('Escape');
    await expect(page.locator('.shell')).not.toHaveClass(/zen/);

    expectNoErrors(errors);
  });

  test('正文右键：点链接弹的是链接菜单，选中的文字优先', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    // 先造一个带链接的段落（走 mock 后端的真实 fs-changed 链路）
    await page.evaluate(async () => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      await w.__MD_MOCK__?.__setFile(
        'README.md',
        '# Mock 文档\n\n去 [A 笔记](notes/a.md) 看看。\n\n- [ ] 待办一\n',
      );
    });
    await expect(page.locator('.doc p a')).toHaveCount(1);

    await rightClick(page, '.doc p a');
    expect(await menuItem(page, '打开链接').count()).toBe(1);
    expect(await menuItem(page, '复制链接地址').count()).toBe(1);
    await page.keyboard.press('Escape');

    // 在链接上**拖选** → 选区优先，给的是复制类条目而不是「打开链接」
    await page.evaluate(() => {
      const a = document.querySelector('.doc p a');
      if (!a) throw new Error('没有链接');
      const node = a.firstChild;
      if (!node) throw new Error('链接没有文本');
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, Math.min(3, node.textContent?.length ?? 0));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
    });
    await page.locator('.doc p a').first().click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();
    expect(await menuItem(page, '复制纯文本').count()).toBe(1);
    expect(await menuItem(page, '复制为富文本').count()).toBe(1);
    expect(await menuItem(page, '打开链接').count()).toBe(0);

    expectNoErrors(errors);
  });

  test('文件树右键：文件与目录给出不同菜单', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 文件行
    await rightClick(page, '.tree-item');
    expect(await menuItem(page, '打开').count()).toBe(1);
    expect(await menuItem(page, '复制绝对路径').count()).toBe(1);
    expect(await menuItem(page, '用外部程序打开').count()).toBe(1);
    // 根级文件没有「复制相对路径」（rel === name，没有意义）
    expect(await menuItem(page, '复制相对路径').count()).toBe(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu--global')).toBeHidden();

    // 目录行（notes 分组）
    await rightClick(page, '.tree-group');
    expect(await menuItem(page, '加入工作区').count()).toBe(1);
    expect(await menuItem(page, '在资源管理器中显示').count()).toBe(1);
    // 目录不能「用外部程序打开」
    expect(await menuItem(page, '用外部程序打开').count()).toBe(0);
    await page.keyboard.press('Escape');

    expectNoErrors(errors);
  });

  test('输入框里右键不被拦：放行 WebView 原生菜单', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    // 侧栏过滤框是 input：右键应放行原生菜单（不弹我们的 .ctx-menu--global）
    const filter = page.locator('.tree-filter');
    await expect(filter).toBeVisible();
    await filter.click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeHidden();

    // 正文里右键仍然被接管
    await rightClick(page, '.doc p');

    expectNoErrors(errors);
  });

  test('锁定态划词：不弹黄条，只读半区与 5 色点直接可用，高亮不改变只读锁', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    await expect(page.locator('.lock-btn[aria-label="解锁"]')).toBeVisible();
    await selectInDoc(page, '.doc p', 6);

    // 核心回归：**一条黄色警告都没有**
    await expect(page.locator('.toast.warn')).toHaveCount(0);

    const tip = page.locator('.ann-tip');
    await expect(tip).toBeVisible();
    // 只读半区永远可用
    await expect(tip.locator('.ann-tip-count')).toHaveText(/^\d+ 字$/);
    await expect(tip.locator('.ann-tip-copy')).toBeVisible();
    await expect(tip.locator('.ann-tip-find')).toBeVisible();
    // R15-U1：批注永久免锁 —— 锁定态也直接给满 5 颗色点，没有「解锁高亮」中间步骤
    await expect(tip.locator('.ann-swatch')).toHaveCount(5);
    await expect(tip.locator('.ann-tip-unlock')).toHaveCount(0);

    // 直接点色点就落高亮，而顶栏仍是「解锁」—— 高亮不等于解锁
    await tip.locator('.ann-swatch.c-blue').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);
    await expect(page.locator('.lock-btn[aria-label="解锁"]')).toBeVisible();

    expectNoErrors(errors);
  });

  test('划词浮条的「页内搜」把选中词填进查找框', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    await selectInDoc(page, '.doc p', 4);
    const tip = page.locator('.ann-tip');
    await expect(tip).toBeVisible();
    const selected = (await tip.locator('.ann-tip-count').textContent()) ?? '';
    expect(selected).toMatch(/^\d+ 字$/);

    await tip.locator('.ann-tip-find').click();
    await expect(page.locator('.find-bar')).toBeVisible();
    const q = await page.locator('.find-bar__input').inputValue();
    expect(q.length).toBeGreaterThan(0);
    // 命中数不是 0（选中的字就来自正文）
    await expect(page.locator('.find-bar__status')).not.toHaveText('');

    expectNoErrors(errors);
  });

  test('查找条：Aa 区分大小写能改变命中数', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    // 造一段大小写混合的正文
    await page.evaluate(async () => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      await w.__MD_MOCK__?.__setFile(
        'README.md',
        '# Mock 文档\n\nFoo foo FOO fOo。\n\nend\n',
      );
    });
    await expect(page.locator('.doc')).toContainText('Foo foo FOO');

    await page.locator('.doc').click();
    await page.keyboard.press('Control+F');
    await expect(page.locator('.find-bar')).toBeVisible();
    await page.locator('.find-bar__input').fill('foo');
    // 默认不区分大小写 → 4 处
    await expect(page.locator('.find-bar__status')).toHaveText('1 / 4');

    // 打开 Aa → 只剩小写那 1 处
    const aa = page.locator('.find-bar__opt[title="区分大小写"]');
    await expect(aa).toHaveAttribute('aria-pressed', 'false');
    await aa.click();
    await expect(aa).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.find-bar__status')).toHaveText('1 / 1');

    await page.keyboard.press('Escape');
    await expect(page.locator('.find-bar')).toBeHidden();

    expectNoErrors(errors);
  });

  test('查找条：选中一个词按 Ctrl+F 自动填进去', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    // 关掉查找条先（前一个用例可能留下 query）
    await page.keyboard.press('Escape');
    // 选中正文里的「Mock」两字（不派发 mouseup，免得弹出划词浮条）
    await page.evaluate(() => {
      const p = document.querySelector('.doc p');
      if (!p) throw new Error('没有段落');
      const node = p.firstChild;
      if (!node) throw new Error('没有文本');
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, 6);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
    });
    const picked = (await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim();
    expect(picked.length).toBeGreaterThan(0);

    await page.keyboard.press('Control+F');
    await expect(page.locator('.find-bar')).toBeVisible();
    await expect(page.locator('.find-bar__input')).toHaveValue(picked);

    expectNoErrors(errors);
  });

  test('搜索结果：超过 10 条的文件可以展开看全部', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 造一个 20 处命中的文件，再搜它
    await page.evaluate(async () => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      const lines = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行 needle 出现`);
      await w.__MD_MOCK__?.__setFile('many.md', `# Many\n\n${lines.join('\n\n')}\n`);
    });

    await page.locator('.side-tabs button[role="tab"]', { hasText: '搜索' }).click();
    const input = page.locator('.sp-input');
    await expect(input).toBeVisible();
    await input.fill('needle');
    await input.press('Enter');

    const more = page.locator('button.sp-hit-more');
    await expect(more).toBeVisible();
    await expect(more).toHaveText(/展开其余 \d+ 处/);
    const before = await page.locator('.sp-hit').count();
    expect(before).toBe(10);

    await more.click();
    await expect(page.locator('button.sp-hit-more')).toHaveText('收起');
    const after = await page.locator('.sp-hit').count();
    expect(after).toBeGreaterThan(before);

    // 收起
    await page.locator('button.sp-hit-more').click();
    await expect(page.locator('.sp-hit')).toHaveCount(10);

    expectNoErrors(errors);
  });

  test('单文件（工作区外）也能热同步，状态栏闪「已同步」', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    // 不打开工作区，直接用 Ctrl+O 打开一个文件：此时没有任何根，
    // `ownerRootId` 是 null → 走「独立单文件」分支。
    // 以前这条路径压根不启动监听（`useLiveSync` 只认 rootId），
    // 外部改盘之后界面永远不动，而且一声不响。
    await page.keyboard.press('Control+O');
    await expect(page.locator('.doc')).toBeVisible();
    await expect(page.locator('.tree-item')).toHaveCount(0);

    // 确认这确实是「无根」状态（否则下面的断言测的不是单文件分支）
    const owner = await page.evaluate(() => {
      const el = document.querySelector('.doc');
      return el?.getAttribute('data-doc-path') ?? '';
    });
    expect(owner).not.toBe('');

    // 模拟外部改盘：mock 会走真实的 `fs-changed` 推送链路
    await page.evaluate(async () => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      await w.__MD_MOCK__?.__setFile(
        'README.md',
        '# Mock 文档\n\n这是被外部程序改写过的正文。\n',
      );
    });
    await expect(page.locator('.doc')).toContainText('被外部程序改写过的正文');
    // 状态栏闪一下「已同步」（代替原来每次都弹的蓝色 toast）
    await expect(page.locator('.sb-synced')).toBeVisible();
    await expect(page.locator('.sb-synced')).toHaveText('已同步');

    expectNoErrors(errors);
  });

  test('设置页：外部编辑器输入框写进偏好，后端真的收到', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    await page.locator('.icon-btn[aria-label="设置"]').click();
    const modal = page.locator('.modal.settings-modal');
    await expect(modal).toBeVisible();

    const box = modal.locator('.set-row', { hasText: '外部编辑器' }).locator('input.set-text');
    await expect(box).toBeVisible();
    await expect(box).toHaveAttribute('placeholder', /留空弹出系统/);
    await box.fill('notepad.exe');

    // 写进 ui store 的偏好快照（等一拍让 debounce 落库）。走 mock 的
    // `uiGetAll()` 而不是 import store 模块：这是发布构建里也能用的入口。
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const w = window as unknown as {
            __MD_MOCK__?: { uiGetAll: () => Promise<Record<string, unknown>> };
          };
          const all = await w.__MD_MOCK__?.uiGetAll();
          return all?.externalEditor ?? null;
        }),
      )
      .toBe('notepad.exe');

    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();

    expectNoErrors(errors);
  });
});
