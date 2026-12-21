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
 * 第十六轮（v3.1 体验收官）的回归网。
 *
 * 八条用例对应规格书 §4.1 的七条 + 拆分出来的一条边界回归。**每条都断言
 * 「点了之后真的发生了什么」**，而不是「元素存在」—— 这一轮改的全是
 * 「看起来能用、其实没反应」的地方：
 *
 *   - 全库批注能筛选，但复制出来的还是全部（R16-1）
 *   - 折叠章节里的批注点了没反应（R16-1）
 *   - 大纲「折起」把一级标题也折了，整篇变一行（R16-4）
 *   - Ctrl+P 里输 `@` 应该只在本文找标题，却去搜全文（R16-4）
 *   - 文件树只能单击打开，想对照得先开标签再右键（R16-2）
 *   - 分栏两栏各滚各的，同构文档没法对着读（R16-2）
 *   - 编辑区没有格式按钮，写 md 要背语法（R16-3）
 *   - 断电后草稿躺在库里，但没人告诉用户（R16-5）
 *
 * 一条纪律（继承 17 号）：**所有前置条件都通过界面操作达成，不直接改 store**。
 * 唯一例外是「种子化数据」与「读取」：`window.__MD_MOCK__` 的测试钩子造夹具，
 * 断言时读 DOM。改 store 会掩盖「点了没反应」这类缺陷。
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

/** 文件树里按显示名精确命中一行（`on` 是激活类，别用 `active`） */
function treeItemSelector(name: string): string {
  return `.tree-item:has(.tree-name:text-is("${name}"))`;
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
 * 带 `hint` 的条目会失配，所以锁定在没有 hint 的 `.ctx-label` 上。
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
 * 接管 `navigator.clipboard.writeText`，把写进去的文本记账。
 *
 * `copyToClipboard`（`src/render/clipboard.ts`）走的是 `writeText` 而不是
 * `write(ClipboardItem)`；headless 下真实剪贴板跨机器不穩，换成记账函数后
 * 能精确断言「我们到底把什么放进了剪贴板」—— 那才是代码的责任。
 */
async function stubClipboard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const rec = { texts: [] as string[] };
    (window as unknown as { __PWCLIP__: typeof rec }).__PWCLIP__ = rec;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        write: async () => undefined,
        read: async () => [],
        readText: async () => '',
        writeText: async (t: string) => {
          rec.texts.push(t);
        },
      },
    });
  });
}

/** 读回 stubClipboard 记下的最后一段文本 */
async function clipboardText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const rec = (window as unknown as { __PWCLIP__?: { texts: string[] } }).__PWCLIP__;
    // `noUncheckedIndexedAccess` 下下标访问是 `string | undefined`，兜一个空串
    return rec && rec.texts.length > 0 ? (rec.texts[rec.texts.length - 1] ?? '') : '';
  });
}

/** mock 里「刚才建过哪些空目录」 */
async function mockDirs(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __MD_MOCK__?: { __dirs: () => string[] } };
    return w.__MD_MOCK__?.__dirs() ?? [];
  });
}

/** mock 里当前还剩哪些草稿（键是归一化路径） */
async function mockDrafts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __MD_MOCK__?: { __drafts: () => Record<string, unknown> };
    };
    return Object.keys(w.__MD_MOCK__?.__drafts() ?? {});
  });
}

/** mock 的根目录（所有夹具路径都以它开头） */
const MOCK_ROOT = 'D:\\mock-root';

/** 造一篇 30 节的文档，够长到让编辑区与预览都能滚 */
function buildMediumDoc(title = '编辑测试'): string {
  const parts: string[] = [`# ${title}`, ''];
  for (let i = 1; i <= 30; i += 1) {
    parts.push(`## 小节 ${i}`, '', `这是第 ${i} 段的正文内容，用来把文档撑长。`, '');
  }
  return parts.join('\n');
}

/** 造一篇 60 节的文档（大纲折展用例需要足够多的 h2） */
function buildLongDoc(title = '长文测试'): string {
  const parts: string[] = [`# ${title}`, ''];
  for (let i = 1; i <= 60; i += 1) {
    parts.push(`## 小节 ${i}`, '', `这是第 ${i} 段的正文内容，用来把文档撑长。`, '');
  }
  return parts.join('\n');
}

/* ------------------------------------------------------------------ */

test.describe('第十六轮：v3.1 体验收官（R16-1 ~ R16-6）', () => {
  /**
   * R16-1：全库批注按颜色筛完之后，「复制」出来的必须只是筛完那批。
   *
   * 这里刻意造两条不同颜色的批注：筛选粉色之后复制，内容里只能有粉色那条。
   * 如果实现把未过滤的 `globalList` 直接丢给 `formatGlobalAnnotationsMd`
   * （§4.2 的变异 ①），黄色那条会一起出现在剪贴板里，本条必红。
   */
  test('R16-1 全库按颜色筛选后复制只含筛中的批注；全库模式没有「清空」按钮', async ({ page }) => {
    const errors = collectErrors(page);
    await stubClipboard(page);
    await waitReady(page);
    /*
     * 默认 README 只有一个 `<p>`。两条批注必须落在**不同段落**上，否则
     * `ann_add` 的去重键（`exact + start + prefix`）会命中第一条、拿回同一个
     * 对象，「两种颜色」根本造不出来。
     */
    await seedMockFile(
      page,
      'README.md',
      '# Mock 文档\n\n第一段黄色批注用。\n\n第二段粉色批注用。\n\n- [ ] 待办一\n- [x] 待办二\n',
    );
    await openWorkspace(page, 3);
    await openFileFromTree(page, 'README');

    // 黄一条、粉一条
    await selectInDoc(page, '.doc p', 4, 0);
    await page.locator('.ann-tip .ann-swatch.c-yellow').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);
    await selectInDoc(page, '.doc p', 4, 1);
    await page.locator('.ann-tip .ann-swatch.c-pink').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(2);

    // 打开批注面板 → 切全库
    await page.locator('.topbar button[aria-label="批注面板"]').click();
    await expect(page.locator('.ann-panel-inner')).toBeVisible();
    await page.locator('.ann-scope-btn', { hasText: '全库' }).click();
    await expect(page.locator('.ann-group').first()).toBeVisible();

    /*
     * 边界：全库时「清空」按钮必须是 0 个。
     *
     * 「清空」只属于本文模式 —— 全库清空等于一键抹掉所有笔记的批注，那是
     * 灾难级误操作，不能给一个离「复制」这么近的位置。§4.1 ⑦ 明确要求。
     */
    await expect(page.locator('[aria-label="清空本文全部批注"]')).toHaveCount(0);

    // 只留粉色
    const allFilter = page.locator('.ann-filter[aria-label="按颜色筛选全库批注"]');
    await expect(allFilter).toBeVisible();
    await allFilter.locator('.ann-filter-dot.c-pink').click();
    await expect(allFilter.locator('.ann-filter-dot.c-pink')).toHaveClass(/on/);

    await page.locator('[aria-label="复制全库批注摘要"]').click();
    await expect(page.locator('.toast', { hasText: '已复制全库批注摘要' })).toBeVisible();

    const md = await clipboardText(page);
    expect(md, '剪贴板里应该有内容').toContain('# 全库批注汇总');
    expect(md, '筛了粉色就该只有粉色那条').toContain('第二段粉');
    expect(md, '黄色那条不该被带出去').not.toContain('第一段黄');
    // 元信息行要写明当前颜色条件，否则过两天没人知道这份摘要为什么只有一条
    expect(md).toContain('颜色：粉');

    expectNoErrors(errors);
  });

  /**
   * R16-1（后半）：本文批注点一下要能穿过折叠。
   *
   * `revealSectionFor` 必须真的把 `.section-folded` 从后代身上摘掉 —— 只改标题
   * 自己的 `h-folded` 类会让箭头显示「已展开」而内容依然隐藏。
   */
  test('R16-1 点本文批注会自动展开它所在的折叠章节', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await seedMockFile(
      page,
      '折叠测试.md',
      '# 折叠测试\n\n## 第二章\n\n第二章的正文内容在这里。\n',
    );
    await openWorkspace(page, 4);
    await openFileFromTree(page, '折叠测试');

    // 给第二章的正文加一条批注
    await selectInDoc(page, '.doc p', 4);
    await page.locator('.ann-tip .ann-swatch.c-yellow').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);

    // 大纲里「折起」—— 二级标题全折，一级标题保留
    await page.locator('.topbar button[aria-label="大纲"]').click();
    await page.locator('.ol-fold[aria-label="折叠全部章节"]').click();
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(1);
    // 章节内容确实不参与排版了
    await expect(page.locator('.doc .section-folded')).toHaveCount(1);

    // 现在点本文批注 —— 必须先把章节展开，再滚过去
    await page.locator('.topbar button[aria-label="批注面板"]').click();
    await expect(page.locator('.ann-panel-inner')).toBeVisible();
    await page.locator('.ann-item').first().click();

    await expect(page.locator('.doc h2.h-folded')).toHaveCount(0);
    await expect(page.locator('.doc .section-folded')).toHaveCount(0);
    await expect(page.locator('.doc mark.ann')).toBeVisible();

    expectNoErrors(errors);
  });

  /**
   * R16-4：一键折展的层级规则 + 会话内折叠记忆 + `Ctrl+P @` 跳当前标题。
   *
   * 三条硬约束：
   *   1. `foldAllSections(host, true)` **只折 h2..h6**，故意留 h1 —— 一级标题
   *      通常就是文档标题，折掉整篇会变成一行（§4.2 的变异 ③ 就改这里）。
   *   2. 折叠状态按文档路径存在纯内存 Map 里，切走切回要恢复。
   *   3. `Ctrl+P` 输入 `@` 只在**本文**找标题，绝不触发全文搜索。
   */
  test('R16-4 大纲折起只折二级、切走切回记得住、Ctrl+P 输 @ 跳本文标题', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await seedMockFile(page, 'long.md', buildLongDoc());
    await openWorkspace(page, 4);
    await openFileFromTree(page, 'long');
    await expect(page.locator('.doc h2')).toHaveCount(60);

    await page.locator('.topbar button[aria-label="大纲"]').click();
    await expect(page.locator('.outline-panel')).toBeVisible();

    // ① 折起：h1 不折，h2 全折
    await page.locator('.ol-fold[aria-label="折叠全部章节"]').click();
    await expect(page.locator('.doc h1.h-folded')).toHaveCount(0);
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(60);

    // 展开：全恢复
    await page.locator('.ol-fold[aria-label="展开全部章节"]').click();
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(0);

    /*
     * ①b 展开之后切走再切回：不能自己又整篇折回去。
     *
     * 这一条钉的是「把 `foldAllSections()` 的返回值（**被改动的 id**）当成
     * 当前折叠集合存起来」那个 bug —— 点「展开」返回 60 条被展开的 id，
     * 存下来等于「全都折着」，切回来整篇就折叠了（用户看到的是点了展开、
     * 换一篇、再换回来，内容全消失了）。
     */
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toContainText('Mock 文档');
    await openFileFromTree(page, 'long');
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(0);

    // ② 再折起来，切走再切回：折叠状态要记着
    await page.locator('.ol-fold[aria-label="折叠全部章节"]').click();
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(60);
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toContainText('Mock 文档');
    await openFileFromTree(page, 'long');
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(60);

    /*
     * ②b 已经全折起时再点一次「折起」：必须仍然记住「全折着」。
     *
     * 同一个 bug 的另一面 —— 这一下 `foldAllSections` 一条都没改动，返回空
     * 数组；把它当折叠集合存下来等于「这篇没有折叠」，切走切回就全展开了。
     */
    await page.locator('.ol-fold[aria-label="折叠全部章节"]').click();
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toContainText('Mock 文档');
    await openFileFromTree(page, 'long');
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(60);

    // ③ Ctrl+P 输 @ → 只列本文标题，选中一条会把折叠的章节展开
    await page.keyboard.press('Control+p');
    const qo = page.locator('input.qo-input[aria-label="快速打开"]');
    await expect(qo).toBeVisible();
    /*
     * 关键词要挑**唯一**的：文档里是「小节 1」…「小节 60」，
     * 输 `@小节 3` 会同时命中 3 / 30…39（共 11 条）—— 那是子串匹配的正常
     * 结果，不是缺陷。`小节 7` 只对应一条（`小节 17`/`27` 都以数字开头，
     * 拼不出「小节 7」这个子串）。
     */
    await qo.fill('@小节 7');
    await expect(page.locator('.qo-section[data-section="heading"]')).toBeVisible();
    await expect(page.locator('.qo-heading')).toHaveCount(1);
    await expect(page.locator('.qo-heading .qo-name')).toHaveText('小节 7');
    // 标题模式下不该出现正文命中段（那样的语义是「搜全文」）
    await expect(page.locator('.qo-section[data-section="fulltext"]')).toHaveCount(0);

    await qo.press('Enter');
    await expect(qo).toHaveCount(0);
    // 目标那节被展开，剩下 59 节还折着
    await expect(page.locator('.doc h2.h-folded')).toHaveCount(59);

    expectNoErrors(errors);
  });

  /**
   * R16-2：文件树 Alt+点击 / 右键直达副栏 + 分栏「同步」滚动。
   *
   * 主栏与副栏这里刻意放**同构的两篇**（都是 60 节），否则「同步」的
   * 比例映射没有可比对的意义（短文档的 srcMax 是 0，映射结果恒为 0）。
   */
  test('R16-2 树 Alt+点击与右键都能开副栏；同步滚动开启后两栏按比例联动', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    await seedMockFile(page, 'long.md', buildLongDoc());
    await seedMockFile(page, 'long2.md', buildLongDoc('长文乙'));
    await openWorkspace(page, 5);
    await openFileFromTree(page, 'long');
    await expect(page.locator('.doc h1')).toContainText('长文测试');

    // ① Alt+点击树行 → 右侧开分栏，主栏不动
    await page.locator(treeItemSelector('long2')).click({ modifiers: ['Alt'] });
    await expect(page.locator('.split-pane')).toBeVisible();
    await expect(page.locator('.split-pane .doc h1')).toContainText('长文乙');
    await expect(page.locator('.split-main .doc h1')).toContainText('长文测试');
    await expect(page.locator('.split-name')).toHaveText('long2.md');

    // 关闭，换右键入口再来一次
    await page.locator('.split-pane button', { hasText: '关闭' }).click();
    await expect(page.locator('.split-pane')).toHaveCount(0);

    await rightClick(page, treeItemSelector('long2'));
    await clickMenu(page, '在右侧分栏打开');
    await expect(page.locator('.split-pane .doc h1')).toContainText('长文乙');
    await expect(page.locator('.split-main .doc h1')).toContainText('长文测试');

    // ② 打开「同步」，主栏滚到 60% → 副栏按比例跟进
    const sync = page.locator('.split-pane [aria-label="同步滚动"]');
    await expect(sync).toHaveAttribute('aria-pressed', 'false');
    await sync.click();
    await expect(sync).toHaveAttribute('aria-pressed', 'true');

    await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('#doc-scroll');
      if (!el) return;
      el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.6;
      el.dispatchEvent(new Event('scroll'));
    });
    // 给同步 effect 两帧的时间：`lockedBy` 靠 requestAnimationFrame 释放
    await page.waitForTimeout(400);
    const ratio = await page.evaluate(() => {
      const el = document.querySelector<HTMLElement>('.split-scroll');
      if (!el) return -1;
      const max = el.scrollHeight - el.clientHeight;
      return max > 0 ? el.scrollTop / max : -1;
    });
    expect(ratio, '副栏应该跟到 60% 附近').toBeGreaterThan(0.45);
    expect(ratio, '副栏不该越过或落后太多').toBeLessThan(0.75);

    // ③ 关掉同步：再滚副栏，主栏不动
    await sync.click();
    await expect(sync).toHaveAttribute('aria-pressed', 'false');
    const mainBefore = await page.evaluate(
      () => document.querySelector<HTMLElement>('#doc-scroll')?.scrollTop ?? 0,
    );
    await page.locator('.split-scroll').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(250);
    const mainAfter = await page.evaluate(
      () => document.querySelector<HTMLElement>('#doc-scroll')?.scrollTop ?? 0,
    );
    expect(mainAfter).toBe(mainBefore);

    // 全站只有一个 #doc-scroll（副栏用 .split-scroll）
    await expect(page.locator('#doc-scroll')).toHaveCount(1);

    expectNoErrors(errors);
  });

  /**
   * R16-6：目录右键「新建子文件夹」必须走应用内弹窗，不能是原生 `prompt`。
   *
   * 原生 `window.prompt` 在 Tauri WebView2 里同样会阻塞事件循环（与
   * `confirm`/`alert` 一个道理），所以整仓禁用。这里断言的是**我们的**
   * `.prompt-modal[role=dialog]`。
   *
   * 另外：文件树是拿 md 文件列表倒推的，**纯空目录不会出现在树里**
   * （`scanner.rs` 的设计取舍）。所以建完之后要在那个目录里放一篇笔记，
   * 才能看到分组出现 —— 提示文案也明说了这一点。
   */
  test('R16-6 目录右键新建子文件夹走应用内弹窗，建好之后能往里放笔记', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    await rightClick(page, '.tree-group[aria-label="notes"]');
    await clickMenu(page, '新建子文件夹…');

    const modal = page.locator('.prompt-modal[role="dialog"]');
    await expect(modal).toBeVisible();
    await expect(modal).toHaveAttribute('aria-label', '新建子文件夹');
    // 绝不是原生 prompt：原生框不会在 DOM 里留下任何节点
    const input = modal.locator('.prompt-input');
    await input.fill('第三章');
    await modal.locator('.m-foot button', { hasText: '创建' }).click();
    await expect(modal).toHaveCount(0);

    await expect(
      page.locator('.toast', { hasText: '已创建文件夹（往里面新建或放入笔记后会在树中显示）' }),
    ).toBeVisible();
    // 后端真的收到了（名字原样，绝不自动补 .md）
    expect(await mockDirs(page)).toContain('notes/第三章');

    // 往新目录里放一篇笔记 → 树里出现这个分组
    await seedMockFile(page, 'notes/第三章/开篇.md', '# 开篇\n\n第三章的第一篇。\n');
    await expect(page.locator('.tree-group[aria-label="第三章"]')).toBeVisible();
    await expect(page.locator('.tree-item')).toHaveCount(4);
    await expect(page.locator('.tree-item .tree-name', { hasText: /^开篇$/ })).toBeVisible();

    expectNoErrors(errors);
  });

  /**
   * R16-3：纯源码切换 + 8 键格式条 + `Ctrl+Z` 可撤 + 预览点击反跳源码。
   *
   * 三个易错点：
   *   1. 格式条按钮必须 `onMouseDown preventDefault`，否则点一下编辑器就失焦，
   *      选区没了，「加粗」只能加出四个星号（§4.2 的变异 ②）。
   *   2. `toggleLinePrefix` 必须幂等且**跳过空行** —— 给空行加 `- [ ] ` 会凭空
   *      多出一条空待办。
   *   3. 切回分屏时预览必须立刻补画，不能等 500ms 防抖（用户盯空白会以为切坏了）。
   */
  test('R16-3 纯源码/预览切换、格式条加粗与待办、Ctrl+Z 撤销、预览点击反跳源码', async ({
    page,
  }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await page.setViewportSize({ width: 1600, height: 900 });
    await seedMockFile(page, 'edit-long.md', buildMediumDoc());
    await openWorkspace(page, 4);
    await openFileFromTree(page, 'edit-long');

    // 进编辑（Auto-unlock：Ctrl+E 是明确意图）
    await page.keyboard.press('Control+e');
    await expect(page.locator('.edit-pane')).toBeVisible();
    await expect(page.locator('.cm-editor')).toBeVisible();
    await expect(page.locator('.edit-clean')).toBeVisible();

    // ① 纯源码：右侧预览消失，左栏吃满
    const toggle = page.locator('[aria-label="切换纯源码模式"]');
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.edit-right')).toHaveCount(0);
    await expect(page.locator('.edit-body.source-only')).toHaveCount(1);

    // 在纯源码里改内容，切回分屏后预览必须同步到最新文本（不丢改动）
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('纯源码模式下补的一行。');
    await expect(page.locator('.cm-content')).toContainText('纯源码模式下补的一行。');
    await expect(page.locator('.edit-dirty')).toBeVisible();

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.edit-right')).toBeVisible();
    await expect(page.locator('.edit-preview-scroll .doc')).toContainText('纯源码模式下补的一行。');

    // ② 格式条：全选后加粗（走 onMouseDown preventDefault，选区不能丢）
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+a');
    await page.locator('.edit-fmt-bar [aria-label="加粗 (Ctrl+B)"]').click();
    await expect(page.locator('.cm-content')).toContainText('**');
    // 一次点击就是一步 history：Ctrl+Z 能整步撤销
    const bolded = await page.locator('.cm-content').innerText();
    expect(bolded.trimStart().startsWith('**')).toBe(true);
    await page.keyboard.press('Control+z');
    const afterUndo = await page.locator('.cm-content').innerText();
    expect(afterUndo.trimStart().startsWith('**')).toBe(false);

    // 待办：行首加 `- [ ] `
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+a');
    await page.locator('.edit-fmt-bar [aria-label="切换待办（行首 - [ ] ）"]').click();
    await expect(page.locator('.cm-content')).toContainText('- [ ] ');
    await page.keyboard.press('Control+z');
    await expect(page.locator('.cm-content')).not.toContainText('- [ ] 这是第 1 段');

    // ③ 预览里点末尾一段 → 源码跳到对应行
    //
    // 必须先 `Control+a` 之外的收尾：上一段刚做过全选，CodeMirror 会把 DOM 选区
    // 同步成「整篇选中」。`onPreviewClick` 见到非空选区会主动 return（那是
    // 「用户在预览里划词」的意图，不该被滚走）。所以这里用**真实鼠标点击**
    // （Playwright 的 click 会先塌陷选区）而不是 `el.click()`。
    await page.locator('.cm-scroller').evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(150);
    const topBefore = await page.evaluate(
      () => document.querySelector<HTMLElement>('.cm-scroller')?.scrollTop ?? 0,
    );
    expect(topBefore).toBeLessThan(60);

    const lastP = page.locator('.edit-preview-scroll .doc p').last();
    await expect(lastP).toBeVisible();
    const lastLine = await lastP.evaluate((el) =>
      Number(el.getAttribute('data-line-start') ?? '-1'),
    );
    expect(lastLine, '预览块应该带 data-line-start').toBeGreaterThan(0);
    await lastP.scrollIntoViewIfNeeded();
    await lastP.click();
    await expect
      .poll(
        async () =>
          page.evaluate(
            () => document.querySelector<HTMLElement>('.cm-scroller')?.scrollTop ?? 0,
          ),
        { timeout: 3000, message: '点预览应该把源码滚到对应行' },
      )
      .toBeGreaterThan(100);

    // 退出编辑（脏 → 弹出未保存确认，选保存）
    await page.keyboard.press('Control+e');
    const confirm = page.locator('.confirm-modal');
    await expect(confirm).toBeVisible();
    await confirm.locator('.m-foot button', { hasText: '丢弃修改' }).click();
    await expect(page.locator('.edit-pane')).toHaveCount(0);

    expectNoErrors(errors);
  });

  /**
   * R16-5：断电草稿的提示条三动作。
   *
   * 造法：直接往 mock 的 `drafts` 表种一条与磁盘不同的草稿，然后打开那篇文档
   * —— `DraftBar` 的 effect 在 `docPath` 变化时才读，所以必须先种后开。
   *
   * 「丢弃草稿」这条是 §4.2 变异 ④ 的靶子：如果 `dirtyGuard.discard` 忘了
   * `draftDelete`，草稿会留在库里，下次打开又弹一遍提示条。
   */
  test('R16-5 草稿提示条能看差异、能恢复进编辑器；丢弃后不再出现', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page, 3);

    const readmeAbs = `${MOCK_ROOT}\\README.md`;
    const draftText = '# Mock 文档\n\n这是断电前没保存的草稿内容。\n';
    await page.evaluate(
      ({ path, content }) => {
        const w = window as unknown as {
          __MD_MOCK__?: { __seedDraft: (p: string, c: string) => void };
        };
        w.__MD_MOCK__?.__seedDraft(path, content);
      },
      { path: readmeAbs, content: draftText },
    );

    // 打开那篇 → 提示条出现
    await openFileFromTree(page, 'README');
    const bar = page.locator('.draft-bar[role="status"][aria-label="未保存草稿恢复提示"]');
    await expect(bar).toBeVisible();
    await expect(bar).toContainText('发现上次未保存的草稿');

    // ① 查看差异：应用内差异视图（CodeMirror merge），不是 window.open
    await bar.locator('button', { hasText: '查看差异' }).click();
    const diff = page.locator('.diff-modal[role="dialog"]');
    await expect(diff).toBeVisible();
    await expect(diff).toHaveAttribute('aria-label', '差异对比');
    await diff.locator('.m-foot button', { hasText: '关闭' }).click();
    await expect(diff).toHaveCount(0);

    // ② 恢复到编辑器：进编辑态、草稿内容在编辑器里、标记未保存
    await bar.locator('button', { hasText: '恢复到编辑器' }).click();
    await expect(page.locator('.edit-pane')).toBeVisible();
    await expect(page.locator('.cm-content')).toContainText('这是断电前没保存的草稿内容。');
    await expect(page.locator('.edit-dirty')).toBeVisible();
    // 进编辑态后提示条自己收起来（`editMode` 为真时 DraftBar 返回 null）
    await expect(bar).toHaveCount(0);

    // ③ 退出编辑并丢弃修改 → 草稿必须从库里清掉
    await page.keyboard.press('Control+e');
    const confirm = page.locator('.confirm-modal');
    await expect(confirm).toBeVisible();
    await confirm.locator('.m-foot button', { hasText: '丢弃修改' }).click();
    await expect(page.locator('.edit-pane')).toHaveCount(0);

    await expect.poll(async () => (await mockDrafts(page)).length, { timeout: 3000 }).toBe(0);
    await expect(bar).toHaveCount(0);

    // 再切走切回：不能又冒出来
    await openFileFromTree(page, 'a');
    await openFileFromTree(page, 'README');
    await expect(bar).toHaveCount(0);

    expectNoErrors(errors);
  });

  /**
   * 边界回归：三条「改完容易顺手弄坏」的老行为。
   *
   *   1. 全库模式永远没有「清空」（已经在用例 1 断过，这里再钉一次「本文也没
   *      东西可清时按钮消失」，防止有人把条件写成恒真）。
   *   2. 纯源码模式下打字后再切回分屏，预览显示的必须是最新文本 ——
   *      预览 effect 在 `viewMode !== 'split'` 时是早退的，切回来必须补画。
   *   3. 分栏关闭后 `#doc-scroll` 仍只一个（副栏绝不能拿到这个 id）。
   */
  test('边界：本文无批注时没有清空按钮；纯源码改动切回预览仍是最新文本', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await seedMockFile(page, 'edge.md', '# 边界测试\n\n原始的正文段落。\n');
    await openWorkspace(page, 4);
    await openFileFromTree(page, 'edge');

    // ① 没有批注 → 没有「清空」，也没有颜色筛选条
    await page.locator('.topbar button[aria-label="批注面板"]').click();
    await expect(page.locator('.ann-panel-inner')).toBeVisible();
    await expect(page.locator('.ann-empty')).toContainText('这篇还没有批注');
    await expect(page.locator('[aria-label="清空本文全部批注"]')).toHaveCount(0);
    await expect(page.locator('.ann-filter[aria-label="按颜色筛选批注"]')).toHaveCount(0);

    // ② 纯源码改文本 → 切回分屏 → 预览同步
    await page.keyboard.press('Control+e');
    await expect(page.locator('.cm-editor')).toBeVisible();
    await page.locator('[aria-label="切换纯源码模式"]').click();
    await expect(page.locator('.edit-right')).toHaveCount(0);
    await page.locator('.cm-content').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText('# 边界测试\n\n纯源码里换过的正文。\n');
    await page.locator('[aria-label="切换纯源码模式"]').click();
    await expect(page.locator('.edit-preview-scroll .doc')).toContainText('纯源码里换过的正文。');
    // 旧文本必须已经不在了（不是两份都在）
    await expect(page.locator('.edit-preview-scroll .doc')).not.toContainText('原始的正文段落');

    // 退出编辑，选丢弃（这条用例不关心落盘）
    await page.keyboard.press('Control+e');
    const confirm = page.locator('.confirm-modal');
    await expect(confirm).toBeVisible();
    await confirm.locator('.m-foot button', { hasText: '丢弃修改' }).click();
    await expect(page.locator('.edit-pane')).toHaveCount(0);

    // ③ 分栏关闭后 #doc-scroll 唯一
    await expect(page.locator('#doc-scroll')).toHaveCount(1);
    await expect(page.locator('.split-pane')).toHaveCount(0);

    expectNoErrors(errors);
  });
});
