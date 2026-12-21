import { expect, test, type Page } from '@playwright/test';
import {
  collectErrors,
  expectNoErrors,
  openFileFromTree,
  openWorkspace,
  seedMockFile,
  waitReady,
} from './helpers';

/**
 * 15 路线第十五轮 Phase 6（降低使用摩擦 U1–U5 + F1–F4）。
 *
 * 十条用例逐条对应规格书 §6.1，**每条都断言「点了之后真的发生了什么」**，
 * 而不是「元素存在」。这一轮修的多数是「看起来能用、其实没反应」的缺陷
 * （锁定态划词只能看不能高亮、Ctrl+E 要按两次、大纲跳转后被拉回顶部……），
 * 只有断言副作用才能钉住。
 *
 * 一条纪律：所有前置条件都通过**界面操作**达成，不直接改 store。
 * 唯一例外是读取（断言时读 DOM / store 拿状态）。
 */

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * 在 `.doc` 里选中某段头几个字，并派发 mouseup 触发划词逻辑。
 *
 * **不能直接用 `p.firstChild`**：一旦这段文字被打上批注高亮，`repaintAnns`
 * 会把文本节点切开（`<p><mark>这是一个</mark>用于…</p>`），前面常常留下一个
 * 长度为 0 的文本节点。拿它 `setEnd(node, 0)` 得到的是空选区，
 * `selectionAnchor()` 因 `sel.toString().trim()===''` 返回 null，浮条根本不会弹
 * —— 表现成「划过词但没反应」。这里改成按 TreeWalker 找第一个**有内容**的
 * 文本节点，并跳过它的前导空白。
 */
async function selectInDoc(page: Page, selector: string, chars: number, nth = 0): Promise<void> {
  await page.evaluate(
    ({ selector, chars, nth }) => {
      const p = document.querySelectorAll(selector)[nth];
      if (!p) throw new Error(`找不到 ${selector}[${nth}]`);
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      let startNode: Text | null = null;
      let startOff = 0;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n as Text;
        if (t.data.trim().length === 0) continue;
        startNode = t;
        startOff = t.data.length - t.data.replace(/^\s+/, '').length;
        break;
      }
      if (!startNode) throw new Error(`找不到可选的文本节点：${selector}`);
      const r = document.createRange();
      r.setStart(startNode, startOff);
      r.setEnd(startNode, Math.min(startOff + chars, startNode.data.length));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      (p as HTMLElement).dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    },
    { selector, chars, nth },
  );
}

/** 清掉选区（否则裸方向键/`[` `]` 会被「有选区」守卫拦下） */
async function clearSelection(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    (document.activeElement as HTMLElement | null)?.blur();
  });
}

/** 在某个元素上右键，等全局菜单出现 */
async function rightClick(page: Page, selector: string): Promise<void> {
  await page.locator(selector).first().click({ button: 'right' });
  await expect(page.locator('.ctx-menu--global')).toBeVisible();
}

/**
 * 菜单里某个文字的条目。
 *
 * **必须精确匹配**：`hasText: '打开'` 会同时命中「用外部程序打开」；
 * 带 `hint` 的条目（比如「从此处编辑 第 42 行」）会失配，所以锁定在
 * 没有 hint 的 `.ctx-label` 上。
 */
function menuItem(page: Page, label: string) {
  return page
    .locator('.ctx-menu--global .ctx-label', { hasText: new RegExp(`^${label}$`) })
    .locator('xpath=..');
}

/** 点菜单里的某一项（先断言存在，再点，避免误点空白关掉菜单） */
async function clickMenu(page: Page, label: string): Promise<void> {
  const item = menuItem(page, label);
  await expect(item).toHaveCount(1);
  await item.click();
}

/**
 * 文件树里按显示名精确命中一行（`on` 是激活类，别用 `active`）。
 *
 * 这里返回选择器字符串而不是 Locator，因为 `rightClick` 只收选择器；
 * 用 `:text-is()` 而不是 `hasText` 正则，避免 `round15-new` 命中
 * `round15-new-2`。
 */
function treeItemSelector(name: string): string {
  return `.tree-item:has(.tree-name:text-is("${name}"))`;
}

/** 找到第一个 `data-line-start >= minLine` 的正文块，滚进视野并右键它 */
async function rightClickAtLine(page: Page, minLine: number): Promise<number> {
  const attr = await page.evaluate((min) => {
    const els = Array.from(document.querySelectorAll<HTMLElement>('.doc [data-line-start]'));
    const hit = els.find(
      (e) => Number(e.dataset.lineStart) >= min && (e.textContent ?? '').trim().length > 0,
    );
    if (!hit) return -1;
    hit.scrollIntoView({ block: 'center' });
    return Number(hit.dataset.lineStart);
  }, minLine);
  expect(attr, `正文里找不到第 ${minLine} 行之后的块`).toBeGreaterThan(0);
  await page
    .locator(`.doc [data-line-start="${attr}"]`)
    .first()
    .click({ button: 'right' });
  await expect(page.locator('.ctx-menu--global')).toBeVisible();
  return attr;
}

/** 造一篇足够长的文档（60 节），供 U2 的行号对接用 */
function buildLongDoc(title = '长文测试'): string {
  const parts: string[] = [`# ${title}`, ''];
  for (let i = 1; i <= 60; i += 1) {
    parts.push(`## 小节 ${i}`, '', `这是第 ${i} 段的正文内容，用来把文档撑长。`, '');
  }
  return parts.join('\n');
}

/** 1×1 透明 PNG（68 字节） */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** 切到搜索页签并搜一个词 */
async function searchFor(page: Page, query: string): Promise<void> {
  await page.keyboard.press('Control+Shift+F');
  const input = page.locator('.search-panel .sp-input');
  await expect(input).toBeVisible();
  await input.fill(query);
}

test.describe('第十五轮 Phase 6：降低使用摩擦', () => {
  /* ---------------- U1-a：锁定态划词直接高亮 ---------------- */
  test('U1-a 锁定态划词：只读半区与 5 颗色点同时可见，点色点直接高亮且不解锁', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    // 只读态
    await expect(page.locator('.lock-txt')).toHaveText('只读');

    await selectInDoc(page, '.doc p', 4);
    const tip = page.locator('.ann-tip');
    await expect(tip).toBeVisible();
    // R15-U1：只读半区（复制/页内搜）与 5 颗色点必须同时可见
    await expect(tip.locator('.ann-swatch')).toHaveCount(5);
    // 不再弹黄色「先解锁」提示
    await expect(page.locator('.toast.warn')).toHaveCount(0);

    await tip.locator('.ann-swatch.c-yellow').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);
    // 高亮只写 SQLite，锁状态一点没变
    await expect(page.locator('.lock-txt')).toHaveText('只读');

    expectNoErrors(errors);
  });

  /* ---------------- U1-b：Ctrl+E 一步进编辑 + 待办一步勾选 ---------------- */
  test('U1-b 锁定态 Ctrl+E 直接进编辑；待办 toast 的「解锁并勾选」一步到位', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');
    await expect(page.locator('.lock-txt')).toHaveText('只读');

    // 一次 Ctrl+E 进编辑，且自动解锁
    await page.keyboard.press('Control+e');
    await expect(page.locator('.cm-editor')).toBeVisible();
    await expect(page.locator('.toast.info', { hasText: '已自动解锁并进入编辑模式' })).toBeVisible();
    await expect(page.locator('.lock-txt')).toHaveText('可编辑');

    // 退出编辑（没有改动，直接退）
    await page.locator('.edit-head button', { hasText: '退出' }).click();
    await expect(page.locator('.edit-pane')).toHaveCount(0);

    // 重新上锁
    await page.locator('.lock-btn').click();
    await expect(page.locator('.lock-txt')).toHaveText('只读');

    // 点待办方框 → 拦一条带「解锁并勾选」的 toast
    const firstTask = page.locator('.doc li.task').first();
    await expect(firstTask).not.toHaveClass(/done/);
    await firstTask.click();
    const toast = page.locator('.toast.warn', { hasText: '要改 md 原文' });
    await expect(toast).toBeVisible();
    await toast.locator('button', { hasText: '解锁并勾选' }).click();

    // 一步到位：这一下就把待办勾上了，不用再点第二次
    await expect(firstTask).toHaveClass(/done/);

    expectNoErrors(errors);
  });

  /* ---------------- P0：退出编辑模式不能静默丢稿 ---------------- */
  test('P0 编辑区有未保存改动时，Ctrl+E 与顶栏铅笔都必须先弹确认框；点取消原地不动', async ({
    page,
  }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    // 进编辑（README 是干净文档，进来时不该有脏标记）
    await page.keyboard.press('Control+e');
    await expect(page.locator('.cm-editor')).toBeVisible();
    await expect(page.locator('.edit-dirty')).toHaveCount(0);

    // 打一段不保存的草稿
    const draft = '这段草稿还没有保存，退出时必须拦住。';
    await page.locator('.cm-content').click();
    await page.keyboard.type(draft);
    await expect(page.locator('.edit-dirty')).toBeVisible();

    /*
     * 入口一：Ctrl+E。
     *
     * 第八轮 P0 之前，这条路径直接 `setEditMode(false)` —— `EditPane` 里那份
     * 未保存的 `text` 连同脏标记一起被丢掉，`confirmLeave` 只挂在编辑器自己的
     * 「退出」按钮上，快捷键退出等于静默丢稿。断言要盯住三件事：弹框出现、
     * 取消之后还留在编辑器、草稿一个字都没少。
     */
    await page.keyboard.press('Control+e');
    const modal = page.locator('.confirm-modal');
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute('aria-label', '还有没保存的修改');
    // 文案要说清是哪个动作要离开 —— 只说「要离开当前文档」用户会以为是切文档
    await expect(modal.locator('.m-body')).toContainText('要退出编辑模式');

    await modal.locator('button', { hasText: '取消' }).click();
    await expect(page.locator('.confirm-modal')).toHaveCount(0);
    await expect(page.locator('.cm-editor')).toBeVisible();
    await expect(page.locator('.edit-pane')).toHaveCount(1);
    await expect(page.locator('.cm-content')).toContainText(draft);
    await expect(page.locator('.edit-dirty')).toBeVisible();

    /*
     * 入口二：顶栏铅笔按钮。
     *
     * 它调的是 `enterEditMode()`（已编辑时转调 `exitEditModeRef.current()`），
     * 与 Ctrl+E 不同的一条真实入口 —— 两处以前各写一遍 `setEditMode(false)`，
     * 修的时候必须都收口到同一个函数，否则只修一条路径等于没修。
     */
    await page.locator('.topbar button[aria-label="编辑模式"]').click();
    const modal2 = page.locator('.confirm-modal');
    await expect(modal2).toBeVisible();
    await expect(modal2.locator('.m-body')).toContainText('要退出编辑模式');
    // 这次选「保存并继续」：改动要真的落盘，然后才退出
    await modal2.locator('button', { hasText: '保存并继续' }).click();
    await expect(page.locator('.confirm-modal')).toHaveCount(0);
    await expect(page.locator('.edit-pane')).toHaveCount(0);
    await expect(page.locator('.doc')).toContainText(draft);

    // 再打开确认真的写进文件了（不是只留在内存里）
    await openFileFromTree(page, 'a');
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc')).toContainText(draft);

    expectNoErrors(errors);
  });

  /* ---------------- U2：阅读 ↔ 编辑双向行号对接 ---------------- */
  test('U2 正文右键「从此处编辑」带着行号进编辑器，退出后阅读区仍停在原处', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await seedMockFile(page, 'long.md', buildLongDoc());
    // 第八轮 P1 的回归夹具：另造一篇同样很长、库里会有进度的文档。
    // 判据是「退出过一次编辑之后，切到别的篇还能不能正常恢复」——
    // 那一轮修的缺陷正是「跳过一次恢复」的通行证永不复位，导致整个会话瘫痪。
    await seedMockFile(page, 'long2.md', buildLongDoc('长文乙'));
    await openWorkspace(page, 5);

    // 先给长文乙留一条 50% 的进度（此时还没有进过编辑模式）
    await openFileFromTree(page, 'long2');
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('#doc-scroll');
      if (!el) return;
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.5);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await page.waitForTimeout(900);

    // 再回到长文甲做主线操作
    await openFileFromTree(page, 'long');

    // 先在文档靠前的位置停一下并等进度落库 —— 这是「库里的旧进度」。
    // 没有这一步，`progressGet` 返回空，`skipRestore` 不管有没有都不会
    // 产生差别，U2 就等于没测到东西（第一版就栽在这里）。
    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('#doc-scroll');
      if (!el) return;
      el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * 0.12);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await page.waitForTimeout(900);

    // 右键第 40 行之后的第一个正文块
    const line = await rightClickAtLine(page, 40);
    await clickMenu(page, '从此处编辑');
    await expect(page.locator('.ctx-menu--global')).toBeHidden();

    // 进了编辑器，而且不是停在文档开头
    await expect(page.locator('.cm-editor')).toBeVisible();
    /*
     * 必须轮询，不能读一次就断言：`consumeEditJumpLine` 内部是
     * `requestAnimationFrame(() => scrollToLine(...))`（就绪那一刻行高还没量出来，
     * 立刻滚会算到 0），而 `.cm-editor` 可见只代表 DOM 挂上了、rAF 还没跑。
     * 单跑时这一拍总能赶上，两个 worker 并行时会被挤压成 0 —— 那不是产品缺陷，
     * 是"读得太早"。
     */
    await expect
      .poll(
        async () =>
          page.evaluate(
            () => document.querySelector<HTMLElement>('.cm-scroller')?.scrollTop ?? 0,
          ),
        { timeout: 3000, message: `右键第 ${line} 行进编辑器后，编辑器还停在顶部` },
      )
      .toBeGreaterThan(40);

    // 在编辑器里继续往下翻到文末 —— 这才是「退出编辑要回到哪」的真实场景：
    // 阅读区上次存的进度停在第 40 行附近，而用户此刻在文末。退出时必须以
    // 编辑器视口为准；如果 `skipRestore` 没传，`useScrollMemory` 会拿库里的
    // 旧进度把阅读区一把拽回第 40 行（R15-U2 修的正是这条）。
    const editorScrolled = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('.cm-scroller');
      if (!el) return null;
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
      return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    });
    expect(editorScrolled, '找不到编辑器的滚动容器').not.toBeNull();
    await page.waitForTimeout(400);

    // 退出编辑 → 阅读区要停在编辑器刚才那一屏，不能被库里的旧进度拽回去
    await page.locator('.edit-head button', { hasText: '退出' }).click();
    await expect(page.locator('.doc')).toBeVisible();
    await page.waitForTimeout(600);
    const read = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('#doc-scroll');
      if (!el) return null;
      return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    });
    expect(read, '找不到阅读区滚动容器').not.toBeNull();
    const r = read as { top: number; max: number };
    expect(r.max, '长文应该足够长，才有鉴定力').toBeGreaterThan(1200);
    // 以编辑器为锚：退出后应该落在文档靠后的位置（>60%），而不是第 40 行附近
    expect(
      r.top / Math.max(1, r.max),
      `退出编辑后阅读区跑到了 ${(r.top / Math.max(1, r.max) * 100).toFixed(1)}%（应该停在文末附近）`,
    ).toBeGreaterThan(0.6);

    /*
     * 第八轮 P1 的回归断言：**退出过一次编辑之后，别的文档还得能恢复进度**。
     *
     * 旧实现里 `skipRestore` 是 `Reader` 上的一个 ref，初始为 false、整个
     * 生命周期再也没被写过 —— 只进过一次编辑模式，之后这个会话里切到
     * B/C/D 任何一篇，`useScrollMemory` 都会判成「这次是退出编辑触发的重挂」
     * 而直接跳过恢复。用户看到的症状是「退出编辑一次之后，所有文档都从
     * 开头读起」——比 U2 原本要修的竞态严重得多，但现有用例完全测不到
     * （U2 自始至终都停在同一篇上）。
     *
     * 判据必须用「库里真有进度」的那一篇：进度是退出编辑**之前**就存好的，
     * 所以这次切过去只有恢复逻辑会去读它。
     *
     * 断言必须是**区间**而不是下界：退出编辑后阅读区正停在长文甲底部
     * （≈100%），而 `.doc-scroll` 是同一个 DOM 元素、换文档时没人会把它归零。
     * 也就是说「跳过恢复」的世界里 `scrollTop` 原样留着，ratio 照样 > 0.4 ——
     * 只写下界的话这条断言永远绿（第一版就这么写的，变异②直接漏过去了）。
     * 真正能区分的是「落在 50% 附近」。
     */
    await openFileFromTree(page, 'long2');
    await page.waitForTimeout(700);
    const other = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('#doc-scroll');
      if (!el) return null;
      return { top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
    });
    expect(other, '找不到阅读区滚动容器').not.toBeNull();
    const o = other as { top: number; max: number };
    const otherRatio = o.top / Math.max(1, o.max);
    expect(o.max, '第二篇长文也应该足够长').toBeGreaterThan(1200);
    expect(
      otherRatio,
      `退出过一次编辑之后，切到另一篇有进度的文档停在了 ${(otherRatio * 100).toFixed(1)}%（库里存的是 50%，说明没恢复）`,
    ).toBeGreaterThan(0.35);
    expect(
      otherRatio,
      `切到另一篇文档后停在了 ${(otherRatio * 100).toFixed(1)}%（应该是库里的 50%，不是上一篇留下的位置）`,
    ).toBeLessThan(0.68);

    expectNoErrors(errors);
  });

  /* ---------------- U3：文件树自动跟随 + 面包屑 ---------------- */
  test('U3 跳进深层文档后文件树自动展开并高亮；面包屑能切同目录的兄弟篇', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await seedMockFile(
      page,
      'sub/deep/target.md',
      '# 深层目标\n\n这里有一个独特词：蓝鲸计划。\n',
    );
    await seedMockFile(page, 'sub/deep/sibling.md', '# 同级兄弟\n\n另一篇。\n');
    // 种子 3 篇 + target + sibling；`sub/` 与 `notes/` 都是分组，不额外计数
    await openWorkspace(page, 5);
    await openFileFromTree(page, 'README');

    // 手动折叠 sub
    await page.locator('.tree-group[aria-label="sub"]').click();
    await expect(page.locator('.tree-group[aria-label="sub"]')).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(page.locator('.tree-item', { hasText: 'target' })).toHaveCount(0);

    // 通过搜索跳进深层文档
    await searchFor(page, '蓝鲸计划');
    const hit = page.locator('.sp-hit').first();
    await expect(hit).toBeVisible();
    await hit.click();
    await expect(page.locator('.doc h1')).toContainText('深层目标');

    // 回到「文件」页签：自动跟随只在树可见时做（搜索页签里摊开树没有意义，
    // 用户还在看命中列表）。切回去这一下就是真实的用户动作 —— 之前手动折叠的
    // `sub` 必须被自动展开，且当前篇要高亮，不需要用户再点一次箭头。
    await page.locator('.side-tabs button[role="tab"]', { hasText: '文件' }).click();

    // 文件树自动展开两层，并把当前篇标成 on
    await expect(page.locator('.tree-group[aria-label="sub"]')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(page.locator('.tree-group[aria-label="deep"]')).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(page.locator('.tree-item.on .tree-name')).toHaveText('target');

    // 面包屑点「deep」→ 列出同目录笔记 → 切到 sibling
    await page.locator('.doc-crumb-btn', { hasText: /^deep$/ }).click();
    const menu = page.locator('.doc-crumb-menu');
    await expect(menu).toBeVisible();
    await menu.locator('.doc-crumb-item', { hasText: 'sibling' }).click();
    await expect(page.locator('.doc h1')).toContainText('同级兄弟');

    expectNoErrors(errors);
  });

  /* ---------------- U4-a：方向键防误切 ---------------- */
  test('U4-a 有选区时按 ArrowRight 不切篇；清掉选区后按 ] 才切', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await seedMockFile(page, 'page-1.md', '# 页面一\n\n第一页的正文。\n');
    await seedMockFile(page, 'page-2.md', '# 页面二\n\n第二页的正文。\n');
    await openWorkspace(page, 5);
    await openFileFromTree(page, 'page-1');

    // 有选区 → 裸方向键必须还给浏览器（走光标），不能切篇
    await selectInDoc(page, '.doc p', 3);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.doc h1')).toContainText('页面一');

    // 清掉选区 → `]` 是「下一篇」
    await clearSelection(page);
    await page.locator('.doc p').first().click();
    await page.keyboard.press(']');
    await expect(page.locator('.doc h1')).toContainText('页面二');

    expectNoErrors(errors);
  });

  /* ---------------- U4-b：搜索 → 篇内查找 → Esc 清高亮 ---------------- */
  test('U4-b 搜索跳转后 Ctrl+F 自动预填；连按两下 Esc 清掉黄底且不误进禅模式', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    await searchFor(page, '假文件');
    const hit = page.locator('.sp-hit').first();
    await expect(hit).toBeVisible();
    await hit.click();

    await expect(page.locator('.doc mark.hit').first()).toBeVisible();

    // Ctrl+F 打开查找条，输入框已经预填搜索词
    await page.keyboard.press('Control+f');
    const findInput = page.locator('.find-bar__input');
    await expect(findInput).toBeVisible();
    await expect(findInput).toHaveValue('假文件');

    // 第一下 Esc 关查找条
    await page.keyboard.press('Escape');
    await expect(page.locator('.find-bar')).toHaveCount(0);
    await expect(page.locator('.shell')).not.toHaveClass(/zen/);

    // 第二下 Esc 清黄底（而不是退专注模式）
    await page.keyboard.press('Escape');
    await expect(page.locator('.doc mark.hit')).toHaveCount(0);
    await expect(page.locator('.shell')).not.toHaveClass(/zen/);

    expectNoErrors(errors);
  });

  /* ---------------- U5：状态栏分层减负 ---------------- */
  test('U5 状态栏常用项仍在，文档元信息收进气泡且含编码与字节数', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    // 常用项一个都不能少
    await expect(page.locator('.sb-pct')).toBeVisible();
    await expect(page.locator('.sb-fs-btn')).toBeVisible();
    await expect(page.locator('.statusbar button[aria-label="追底模式"]')).toBeVisible();

    // 元信息气泡
    const metaBtn = page.locator('.sb-meta-btn');
    await expect(metaBtn).toHaveText(/UTF-8/);
    await metaBtn.click();
    const pop = page.locator('.sb-meta-pop');
    await expect(pop).toBeVisible();
    await expect(pop).toContainText('UTF-8');
    await expect(pop).toContainText('文件大小');

    await page.keyboard.press('Escape');
    await expect(pop).toHaveCount(0);

    expectNoErrors(errors);
  });

  /* ---------------- F1：新建 / 重命名（迁移批注）/ 回收站 ---------------- */
  test('F1 新建笔记 → 加批注 → 重命名（批注跟着走）→ 移入回收站', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    // 新建
    await page.locator('.tree-tool button[aria-label="新建笔记"]').click();
    const prompt = page.locator('.prompt-modal');
    await expect(prompt).toBeVisible();
    await prompt.locator('.prompt-input').fill('round15-new');
    await prompt.locator('button', { hasText: '创建' }).click();

    // 建完自动打开并进编辑
    await expect(page.locator('.doc h1')).toContainText('round15-new');
    await expect(page.locator('.cm-editor')).toBeVisible();

    // 写一段正文并保存（后面要靠它划词加批注）
    await page.locator('.cm-content').click();
    await page.keyboard.type('这是新建笔记的正文段落。');
    await page.keyboard.press('Control+s');
    await expect(page.locator('.edit-clean')).toBeVisible();
    await page.locator('.edit-head button', { hasText: '退出' }).click();
    await expect(page.locator('.edit-pane')).toHaveCount(0);
    await expect(page.locator('.doc p')).toContainText('新建笔记的正文');

    // 加一条批注
    await selectInDoc(page, '.doc p', 4);
    await page.locator('.ann-tip .ann-swatch.c-yellow').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);

    // 重命名
    await rightClick(page, treeItemSelector('round15-new'));
    await clickMenu(page, '重命名…');
    const renamePrompt = page.locator('.prompt-modal');
    await expect(renamePrompt).toBeVisible();
    await renamePrompt.locator('.prompt-input').fill('round15-renamed');
    await renamePrompt.locator('button', { hasText: '重命名' }).click();

    // 改名之后能证明「文档真的换了路径」的是标签名与面包屑里的文件名；
    // 正文 H1 仍然是用户写的那行 `# round15-new` —— 改文件名不该动内容。
    // 标签名带扩展名（标签栏显示的就是文件名），面包屑显示的是去扩展名的名字。
    await expect(page.locator('.tabbar .tab.on .tab-name')).toHaveText('round15-renamed.md');
    await expect(page.locator('.doc-crumb-file')).toContainText('round15-renamed');

    /*
     * 批注必须跟着迁移到新路径 —— 断言方式很关键。
     *
     * 第八轮 P1-4 之前这里写的是 `expect.poll(mark.ann.count()).toBe(1)`，
     * 是一条**假绿**：`mark.ann` 是已经画在 DOM 上的高亮，改路径既不会
     * 把它摘掉、也不会重画，所以哪怕 `useAnnStore` 里挂的还是旧路径那批
     * 批注（刷新一次就全没了），这条断言照样绿。
     *
     * 真正的判据是「重新读盘 + 重新查库之后还在」：先切到 README、再切回
     * 改名后的那篇，这一步会真的 `docRead` + `annList`（新路径）。
     */
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toContainText('Mock 文档');
    await openFileFromTree(page, 'round15-renamed');
    await expect(page.locator('.doc h1')).toContainText('round15-new');
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);
    // 侧栏那条批注角标也应该是 1（它读的是 `annCounts`，按路径聚合）
    await expect(
      page.locator(`${treeItemSelector('round15-renamed')} .tree-badge.ann`).first(),
    ).toHaveText('1');

    // 移入回收站
    await rightClick(page, treeItemSelector('round15-renamed'));
    await clickMenu(page, '移入回收站');
    const confirmBox = page.locator('.confirm-modal');
    await expect(confirmBox).toBeVisible();
    await confirmBox.locator('button', { hasText: '移入回收站' }).click();

    await expect(page.locator('.tree-item:has(.tree-name:text-is("round15-renamed"))')).toHaveCount(0);
    await expect(page.locator('.tabbar .tab', { hasText: 'round15-renamed' })).toHaveCount(0);

    expectNoErrors(errors);
  });

  /* ---------------- F2：双栏并排阅读 ---------------- */
  test('F2 右侧分栏打开第二篇：全站只有一个 #doc-scroll，两栏滚动互不影响；Alt+点击与副栏链接各自成篇', async ({
    page,
  }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    await seedMockFile(page, 'long.md', buildLongDoc());
    // 第八轮 P1-3：给「两栏里点内部链接」各造一篇目标。
    // `hub.md` 在主栏 → Alt+点击应该在右侧开 `notes/a.md`；
    // `notes/a.md` 里再放一条指向 `b.md` 的链接 → 在副栏里点它应该把副栏换成 B 篇。
    await seedMockFile(
      page,
      'hub.md',
      '# 导航页\n\n- [去 A 篇](notes/a.md)\n- [去 B 篇](notes/b.md)\n',
    );
    await seedMockFile(
      page,
      'notes/a.md',
      '# A 笔记\n\n内容 A。\n\n- [ ] A 的待办\n\n- [跳到 B](b.md)\n',
    );
    await openWorkspace(page, 5);
    await openFileFromTree(page, 'long');
    await openFileFromTree(page, 'README');

    // 把长文那篇分到右侧对照栏
    const longTab = page.locator('.tabbar .tab', { hasText: 'long' });
    await longTab.click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();
    await clickMenu(page, '在右侧分栏打开');

    await expect(page.locator('.split-pane')).toBeVisible();
    await expect(page.locator('.split-pane .doc h1')).toContainText('长文测试');
    await expect(page.locator('.split-main .doc h1')).toContainText('Mock 文档');

    // 五条隔离铁律的第①条：全站只有一个 #doc-scroll
    await expect(page.locator('#doc-scroll')).toHaveCount(1);
    await expect(page.locator('.split-scroll')).toHaveCount(1);

    // 副栏滚动不影响主栏
    const mainBefore = await page.evaluate(
      () => document.querySelector<HTMLElement>('#doc-scroll')?.scrollTop ?? 0,
    );
    await page.locator('.split-scroll').evaluate((el) => {
      el.scrollTop = 600;
      el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(150);
    const mainAfter = await page.evaluate(
      () => document.querySelector<HTMLElement>('#doc-scroll')?.scrollTop ?? 0,
    );
    expect(mainAfter).toBe(mainBefore);

    /*
     * 第八轮 P1-3：两栏里的内部链接都必须能点。
     *
     * 旧实现把 pipeline 给的**相对路径**裸传给 `openSplitPane`（它要的是
     * 绝对路径），于是点击 100% 失败而且**静默无提示** —— 用户只会觉得
     * 「双栏里点链接没反应」。副栏更严重：它连 `toAssetUrl`/`abs` 都共用
     * 主栏那套，跨根对照时图片全 404。
     */
    await openFileFromTree(page, 'hub');
    await expect(page.locator('.split-main .doc h1')).toContainText('导航页');

    // ① 主栏 Alt+点击内部链接 → 右侧分栏换成 A 篇（原来的长文被替换）
    await page.locator('.split-main .doc a.internal', { hasText: '去 A 篇' }).click({
      modifiers: ['Alt'],
    });
    await expect(page.locator('.split-pane .doc h1')).toContainText('A 笔记');
    await expect(page.locator('.split-name')).toHaveText('a.md');
    // 主栏没被顺手换掉（Alt+点击只动副栏）
    await expect(page.locator('.split-main .doc h1')).toContainText('导航页');

    // ② 在副栏里点内部链接 → 副栏自己换到 B 篇
    await page.locator('.split-pane .doc a.internal', { hasText: '跳到 B' }).click();
    await expect(page.locator('.split-pane .doc h1')).toContainText('B 笔记');
    await expect(page.locator('.split-name')).toHaveText('b.md');
    await expect(page.locator('.split-main .doc h1')).toContainText('导航页');

    // 关闭分栏，恢复单栏
    await page.locator('.split-pane button', { hasText: '关闭' }).click();
    await expect(page.locator('.split-pane')).toHaveCount(0);
    await expect(page.locator('#doc-scroll')).toHaveCount(1);

    expectNoErrors(errors);
  });

  /* ---------------- F3 + F4：收藏筛选、全库批注、粘贴截图 ---------------- */
  test('F3+F4 收藏与胶囊筛选生效、全库批注能跳回；编辑态粘贴 PNG 落盘并插入路径', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    /*
     * 给 README 多补一段正文。
     *
     * 「全库列表不能是一次性缓存」这一条要在**同一篇文档**里再造一条批注，
     * 而默认 README 只有一个 `<p>`；第二条如果还选在同一段上，`ann_add`
     * 的去重键（`exact + start + prefix`）会命中第一条、拿回同一个对象，
     * 于是「列表从 1 条变 2 条」永远造不出来。
     */
    await seedMockFile(
      page,
      'README.md',
      '# Mock 文档\n\n这是一个用于前端开发的假文件。\n\n第二段专门用来加第二条批注。\n\n- [ ] 待办一\n- [x] 待办二\n',
    );
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    // 收藏当前篇
    await page.locator('.doc-crumb-star').click();
    await expect(page.locator('.doc-crumb-star')).toHaveAttribute('aria-pressed', 'true');

    // 侧栏「收藏」胶囊只剩已收藏那篇
    await page.locator('.side-filter-pill', { hasText: '收藏' }).click();
    await expect(page.locator('.tree-item')).toHaveCount(1);
    await expect(page.locator('.tree-item .tree-name')).toHaveText('README');
    await page.locator('.side-filter-pill', { hasText: '收藏' }).click(); // 再点回全部

    // 加一条批注，供全库视图用
    await selectInDoc(page, '.doc p', 4);
    await page.locator('.ann-tip .ann-swatch.c-green').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);

    // 切到另一篇，打开批注面板并切「全库」
    await openFileFromTree(page, 'a');
    await page.locator('.topbar button[aria-label="批注面板"]').click();
    await expect(page.locator('.ann-panel-inner')).toBeVisible();
    await page.locator('.ann-scope-btn', { hasText: '全库' }).click();
    const group = page.locator('.ann-group', { hasText: 'README' });
    await expect(group).toBeVisible();

    // 点它 → 跳回 README 并闪一下
    await group.locator('.ann-item').first().click();
    await expect(page.locator('.doc h1')).toContainText('Mock 文档');
    await expect
      .poll(async () => page.locator('.doc mark.ann.flash-ann').count(), { timeout: 3000 })
      .toBeGreaterThan(0);

    /*
     * 第八轮 P1-5：全库列表不能是「一次性缓存」。
     *
     * 旧实现里 `globalList` 一旦拿到就永久短路（`if (globalList !== null) return;`），
     * 于是在「全库」视图里新增一条批注之后列表纹丝不动 —— 用户以为没存上，
     * 反复点保存。这里用真实操作制造变化：在当前篇（README）再加一条**不同
     * 颜色**的批注，全库列表必须立刻从 1 条变成 2 条。
     *
     * 选区必须换一段：`ann_add` 的去重键是 `exact + start + prefix`，用同一段
     * 文字再点一次色点只会拿回原来那条，等于什么都没造。
     */
    await selectInDoc(page, '.doc p', 10, 1);
    await page.locator('.ann-tip .ann-swatch.c-pink').click();
    await expect(page.locator('.ann-panel-inner')).toBeVisible();
    const readmeGroup = page.locator('.ann-group', { hasText: 'README' });
    await expect(readmeGroup.locator('.ann-item')).toHaveCount(2);
    await expect(readmeGroup.locator('.ann-group-count')).toHaveText('2');

    /*
     * 全库视图也要有颜色筛选条，而且是「颜色 AND 关键词」。
     * 点绿点之后只剩绿的那条（粉的被滤掉）；点「全部」恢复两条。
     */
    const allFilter = page.locator('.ann-filter[aria-label="按颜色筛选全库批注"]');
    await expect(allFilter).toBeVisible();
    await allFilter.locator('.ann-filter-dot.c-green').click();
    await expect(allFilter.locator('.ann-filter-dot.c-green')).toHaveClass(/on/);
    await expect(page.locator('.ann-group', { hasText: 'README' }).locator('.ann-item')).toHaveCount(1);
    await allFilter.locator('.ann-filter-dot[aria-label="显示全部颜色"]').click();
    await expect(page.locator('.ann-group', { hasText: 'README' }).locator('.ann-item')).toHaveCount(2);
    // 关掉面板，免得影响后面的编辑态断言
    await page.locator('.topbar button[aria-label="批注面板"]').click();

    // F4：编辑态粘贴 PNG
    await page.keyboard.press('Control+e');
    await expect(page.locator('.cm-editor')).toBeVisible();
    await page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const file = new File([bytes], 'shot.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const ev = new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      document.querySelector('.cm-content')?.dispatchEvent(ev);
    }, PNG_BASE64);

    // 源码里插入了相对路径，预览里出现了图
    await expect(page.locator('.cm-content')).toContainText('assets/', { timeout: 5000 });
    await expect(page.locator('.cm-content')).toContainText('![shot]');
    await expect(page.locator('.edit-right .doc img').first()).toBeVisible();

    expectNoErrors(errors);
  });
});
