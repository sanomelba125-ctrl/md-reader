import { expect, test, type Page } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, openWorkspace, seedMockFile, waitReady } from './helpers';

/**
 * 14 · 第十一轮 Phase 6：全链路人体工学回归。
 *
 * 对应规格书 §9.1 的十条「高含金量真断言」。选这十条的理由是它们都属于
 * 「代码看起来对、跑起来未必对」的类型 —— 判据全是浏览器真实状态
 * （`aria-pressed`、DOM 顺序、CSS 变量、`scrollTop`、计算样式），
 * 而不是「函数被调用了」。
 *
 * 三条纪律（与 13/14/15 一致）：
 *   1. 前置条件一律走界面操作，不直接改 store；
 *   2. 不用 `import('/src/...')` —— Playwright 跑的是 `vite build` 产物，
 *      没有 `/src/` 路径，动态 import 会 404；
 *   3. 断言的失败信息写清楚「差在哪」，便于以后判断是产品回归还是测试写错。
 */

/* ------------------------------------------------------------------ *
 * 夹具
 * ------------------------------------------------------------------ */

/** 够长、够全的一篇文档：多级标题、链接、脚注、公式、代码、待办 */
function buildLongDoc(): string {
  const parts: string[] = [];
  parts.push('# 人体工学回归', '');
  parts.push('起始段落，用来测链接预览与脚注。[链接到 B](b.md)', '');
  parts.push('脚注引用在这里[^note]。', '');
  parts.push('[^note]: 这条脚注的正文，用来测悬浮气泡。', '');
  parts.push('## 第一章', '');
  // 文档要够长，才能滚过 1.5 屏（进度线与回顶钮的判据）
  for (let i = 0; i < 40; i++) {
    parts.push(`第 ${i + 1} 段正文。这一段要足够长，让整篇文档至少高过一屏半，
这样滚动进度细线与回顶按钮才会出现。重复一些字保证行宽被填满。`, '');
  }
  parts.push('## 第二章', '');
  parts.push('```js', 'const greet = (name) => `hi ${name}`;', '```', '');
  parts.push('结尾段落。', '');
  return parts.join('\n');
}

/** 打开工作区 + 打开长文档，返回文档标题便于断言 */
async function openLongDoc(page: Page): Promise<void> {
  await openWorkspace(page, 5);
  await openFileFromTree(page, 'long');
  await expect(page.locator('.doc h1')).toContainText('人体工学回归');
}

/** 滚到指定比例（0–1），并等滚动事件真的派发过 */
async function scrollDocTo(page: Page, ratio: number): Promise<void> {
  await page.evaluate(async (r) => {
    const el = document.getElementById('doc-scroll');
    if (!el) throw new Error('找不到 #doc-scroll');
    el.scrollTop = (el.scrollHeight - el.clientHeight) * r;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
    // 等两帧，让 rAF 节流的监听把状态推上去
    await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
  }, ratio);
}

/** 读根元素上的一个 CSS 变量 */
async function cssVar(page: Page, name: string): Promise<string> {
  return page.evaluate(
    (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(),
    name,
  );
}

/* ------------------------------------------------------------------ *
 * 用例
 * ------------------------------------------------------------------ */

test.describe('第十一轮 Phase 6：人体工学全链路', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await seedMockFile(page, 'long.md', buildLongDoc());
    await seedMockFile(page, 'b.md', '# B 笔记\n\nB 的正文。\n');
  });

  test('① 窗口置顶按钮的 aria-pressed 跟随状态，系统主题跟着 colorScheme 走', async ({ page }) => {
    const errors = collectErrors(page);
    await openLongDoc(page);

    const pin = page.locator('.topbar .icon-btn[aria-label="窗口置顶"]');
    await expect(pin).toBeVisible();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');

    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'true');

    // 再点一次回到关闭 —— 「点了不能取消」是这类开关最常见的缺陷
    await pin.click();
    await expect(pin).toHaveAttribute('aria-pressed', 'false');

    // 切「跟随系统」，再用模拟 colorScheme 验证真的跟着走
    await page.locator('.icon-btn[aria-label="设置"]').click();
    const themeRow = page
      .locator('.modal.settings-modal .set-row')
      .filter({ has: page.locator('.set-label', { hasText: '主题' }) });
    await themeRow.locator('.seg button', { hasText: '跟随系统' }).click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.modal.settings-modal')).toHaveCount(0);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // 顶栏图标在「跟随系统」时用显示器图标，而不是太阳/月亮
    // （ARIA 仍叫「切换主题」，这里只断言按钮存在且标题说明当前状态）
    await expect(page.locator('.topbar .icon-btn[aria-label="切换主题"]')).toBeVisible();

    expectNoErrors(errors);
  });

  test('② 标签：固定、关闭其他、Ctrl+Shift+T 恢复、Ctrl+1/9 切换、title 是完整路径', async ({ page }) => {
    const errors = collectErrors(page);
    await openWorkspace(page, 5);

    // 依次打开三篇，形成 3 个标签
    await openFileFromTree(page, 'README');
    await openFileFromTree(page, 'a');
    await openFileFromTree(page, 'long');
    await expect(page.locator('.tabbar .tab')).toHaveCount(3);

    // 固定第一个（README）
    await page.locator('.tabbar .tab').first().click({ button: 'right' });
    await page
      .locator('.ctx-menu--global .ctx-label', { hasText: /^固定标签$/ })
      .locator('xpath=..')
      .click();

    const pinned = page.locator('.tabbar .tab.pinned');
    await expect(pinned).toHaveCount(1);
    // 固定后不该再有关闭按钮 —— 否则误点一下就把「承诺要留着的」关掉了
    await expect(pinned.locator('.tab-x')).toHaveCount(0);

    // 关闭其他：只留下固定标签 + 当前标签
    await page.locator('.tabbar .tab').last().click({ button: 'right' });
    await page
      .locator('.ctx-menu--global .ctx-label', { hasText: /^关闭其他$/ })
      .locator('xpath=..')
      .click();
    await expect(page.locator('.tabbar .tab.pinned')).toHaveCount(1);
    await expect(page.locator('.tabbar .tab')).toHaveCount(2);

    // Ctrl+Shift+T 恢复刚关掉的 a
    await page.keyboard.press('Control+Shift+T');
    await expect(page.locator('.tabbar .tab')).toHaveCount(3);

    // Ctrl+1 回第一个；Ctrl+9 去最后一个
    await page.keyboard.press('Control+1');
    await expect(page.locator('.tabbar .tab').first()).toHaveClass(/\bon\b/);
    await page.keyboard.press('Control+9');
    await expect(page.locator('.tabbar .tab').last()).toHaveClass(/\bon\b/);

    // 悬停提示必须是完整路径（用户靠它分辨同名文件）
    //
    // 不能断言「最后一个是 long.md」：Ctrl+Shift+T 恢复的标签插在固定区之后，
    // 位置取决于当时剩下几个，那属于实现细节而不是用户契约。
    // 契约是「title 是绝对路径」，挑当前活动那个标签验证即可。
    const title = await page.locator('.tabbar .tab.on').getAttribute('title');
    expect(title ?? '', `标签 title 应当是绝对路径，实际 ${title}`).toMatch(/^[A-Za-z]:[\\/]/);
    expect(title ?? '').toMatch(/\.md$/i);

    expectNoErrors(errors);
  });

  test('③ Ctrl+滚轮突破旧上限到 24px，Ctrl+0 与底栏按钮都能回到 15px', async ({ page }) => {
    const errors = collectErrors(page);
    await openLongDoc(page);
    await expect(page.locator('.sb-fs-btn')).toHaveText('15px');

    // 先把字号推到 22（旧上限），再往上必须还能涨 —— 这正是不设上限的意义
    await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      if (!el) throw new Error('找不到 #doc-scroll');
      const fire = (dy: number) =>
        el.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, ctrlKey: true, bubbles: true, cancelable: true }));
      // 每次 80ms 节流，用假时钟骗不过真实事件循环，这里直接多打几次
      for (let i = 0; i < 10; i++) fire(-100);
    });
    // 节流会吃掉同一 tick 里的多余事件，所以真实上限靠后续单次事件推进
    for (let i = 0; i < 12; i++) {
      await page.evaluate(() => {
        const el = document.getElementById('doc-scroll');
        el?.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
      });
      await page.waitForTimeout(90);
    }

    const grown = Number((await cssVar(page, '--fs')).replace('px', ''));
    expect(grown, `Ctrl+滚轮应该能把字号推过 22，实际 ${grown}px`).toBeGreaterThan(22);

    // 缩放过程中右上角有淡显提示
    await expect(page.locator('.zoom-pill')).toBeVisible();

    // Ctrl+0 回到 15
    await page.keyboard.press('Control+0');
    await expect(page.locator('.sb-fs-btn')).toHaveText('15px');
    expect(await cssVar(page, '--fs')).toBe('15px');

    // 底栏那个按钮也能点回默认（先改一下再验证它真的有用）
    await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      el?.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.sb-fs-btn')).not.toHaveText('15px');
    await page.locator('.sb-fs-btn').click();
    await expect(page.locator('.sb-fs-btn')).toHaveText('15px');

    expectNoErrors(errors);
  });

  test('④ 浏览历史：A→B 点链接后 Alt+← 回 A、Alt+→ 再去 B，顶栏按钮禁用态联动', async ({ page }) => {
    const errors = collectErrors(page);
    await openLongDoc(page);

    const back = page.locator('.topbar .icon-btn[aria-label="后退"]');
    const forward = page.locator('.topbar .icon-btn[aria-label="前进"]');
    // 刚打开第一篇，没有历史可回
    await expect(back).toBeDisabled();
    await expect(forward).toBeDisabled();

    // 点正文里的 md 链接跳到 b.md
    await page.locator('.doc a.internal').first().click();
    await expect(page.locator('.doc h1')).toContainText('B 笔记');

    // 现在有历史了
    await expect(back).toBeEnabled();

    await page.keyboard.press('Alt+ArrowLeft');
    await expect(page.locator('.doc h1')).toContainText('人体工学回归');

    await page.keyboard.press('Alt+ArrowRight');
    await expect(page.locator('.doc h1')).toContainText('B 笔记');

    // 顶栏按钮同样能走
    await back.click();
    await expect(page.locator('.doc h1')).toContainText('人体工学回归');
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(page.locator('.doc h1')).toContainText('B 笔记');

    expectNoErrors(errors);
  });

  test('⑤ 侧栏排序：按名称 / 最近修改 / 大小切换后 .tree-item 的 DOM 顺序真的变', async ({ page }) => {
    const errors = collectErrors(page);
    await openWorkspace(page, 5);

    // 造两个文件，让「按名称」与「按时间」的结果必然不同：
    // `aaa` 先建（mtime 早）、`zzz` 后建（mtime 晚）。按名称是 aaa→zzz，
    // 按时间降序是 zzz→aaa。种子文件本身的创建顺序恰好也是字母序，
    // 不额外造这两个就写不出「顺序真的变了」这条断言。
    await seedMockFile(page, 'aaa.md', '# aaa\n\n短。\n');
    await seedMockFile(page, 'zzz.md', '# zzz\n\n这个文件长一些，用来区分大小排序。\n');
    await expect(page.locator('.tree-item')).toHaveCount(7);

    const sortBtn = page.locator('.tree-tool .tree-sort');
    await expect(sortBtn).toBeVisible();
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('名');

    /** 抓根目录下直接可见的文件名顺序（不含目录里的） */
    const fileOrder = () =>
      page.evaluate(() => {
        const items = Array.from(document.querySelectorAll('.tree-item'));
        return items
          .filter((el) => el.getAttribute('aria-level') === '1')
          .map((el) => el.querySelector('.tree-name')?.textContent?.trim() ?? '');
      });

    const byName = await fileOrder();
    expect(byName, '根目录下应当有 5 个文件').toHaveLength(5);
    expect(byName[0], '按名称时 aaa 在最前').toBe('aaa');
    expect(byName[byName.length - 1], '按名称时 zzz 在最后').toBe('zzz');

    // 切到按时间
    await sortBtn.click();
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('时');
    const byMtime = await fileOrder();
    expect(byMtime.slice().sort(), '排序只应改变顺序，不能增删文件').toEqual(byName.slice().sort());
    expect(byMtime, '按时间排序后顺序应当与按名称不同').not.toEqual(byName);

    // 切到按大小
    await sortBtn.click();
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('大');
    const bySize = await fileOrder();
    expect(bySize.slice().sort()).toEqual(byName.slice().sort());

    // 再点一次回到名称
    await sortBtn.click();
    await expect(sortBtn.locator('.tree-sort__tag')).toHaveText('名');
    expect(await fileOrder()).toEqual(byName);

    expectNoErrors(errors);
  });

  test('⑥ 锁定态划词弹出微浮条且不弹黄色 toast', async ({ page }) => {
    const errors = collectErrors(page);
    await openLongDoc(page);

    // 默认锁定：在正文选中一段文字
    await page.evaluate(() => {
      const p = document.querySelector('.doc p');
      if (!p) throw new Error('找不到 .doc p');
      const node = p.firstChild;
      if (!node) throw new Error('段落没有文本节点');
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, Math.min(20, node.textContent?.length ?? 0));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    // 浮现的是微浮条，不是「需要先解锁」的黄条
    await expect(page.locator('.ann-tip')).toBeVisible();
    // 关键回归：以前这里会堆出 N 条一摸一样的 toast（第十轮 D-28）
    await expect(page.locator('.toasts .toast.warn')).toHaveCount(0);
    // R15-U1：锁定态也直接给 5 颗色点 —— 批注只写 SQLite、不动 `.md`，
    // 「防误触」不该用在它身上。这里是「永久免锁」的回归锚点。
    await expect(page.locator('.ann-tip .ann-swatch')).toHaveCount(5);
    await page.locator('.ann-tip .ann-swatch.c-green').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);

    expectNoErrors(errors);
  });

  test('⑦ 右键菜单：文件树 / 正文链接 / 选区各有菜单，Esc 只关菜单不穿透禅模式', async ({ page }) => {
    const errors = collectErrors(page);
    await openLongDoc(page);

    // 文件树项
    await page.locator('.tree-item').first().click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu--global')).toBeHidden();

    // 正文链接
    await page.locator('.doc a.internal').first().click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();
    await page.keyboard.press('Escape');

    // 选中文字后右键 —— 菜单里应该有复制相关的条目
    await page.evaluate(() => {
      const p = document.querySelector('.doc p');
      if (!p) throw new Error('找不到 .doc p');
      const node = p.firstChild;
      if (!node) throw new Error('没有文本节点');
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, Math.min(10, node.textContent?.length ?? 0));
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
    });
    await page.locator('.doc p').first().click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();
    expect(
      await page.locator('.ctx-menu--global .ctx-label', { hasText: /复制/ }).count(),
      '选中文字后的菜单里应当有复制类条目',
    ).toBeGreaterThan(0);

    // Esc 只关菜单：先进禅模式，再开菜单，Esc 之后禅模式还在
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+Shift+Z');
    await expect(page.locator('.shell')).toHaveClass(/zen/);
    await page.locator('.doc p').first().click({ button: 'right' });
    await expect(page.locator('.ctx-menu--global')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu--global')).toBeHidden();
    await expect(page.locator('.shell'), '关菜单不该顺带退出禅模式').toHaveClass(/zen/);
    await page.keyboard.press('Escape');
    await expect(page.locator('.shell')).not.toHaveClass(/zen/);

    expectNoErrors(errors);
  });

  test('⑧ 查找条：选中词按 Ctrl+F 自动填入，Aa 切换大小写敏感会改命中数', async ({ page }) => {
    const errors = collectErrors(page);
    // 造一篇大小写混合的文档，让 Aa 真的能改变命中数
    await seedMockFile(page, 'case.md', '# 大小写\n\nNote note NOTE note\n\n结束。\n');
    await openWorkspace(page, 6);
    await openFileFromTree(page, 'case');

    // 选中正文里的 "note"，按 Ctrl+F 应该直接带着它打开查找条
    await page.evaluate(() => {
      const p = Array.from(document.querySelectorAll('.doc p')).find((el) =>
        (el.textContent ?? '').includes('Note note'),
      );
      if (!p) throw new Error('找不到大小写夹具段落');
      const node = p.firstChild;
      if (!node) throw new Error('没有文本节点');
      const text = node.textContent ?? '';
      const at = text.indexOf('note');
      const r = document.createRange();
      r.setStart(node, at);
      r.setEnd(node, at + 4);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
    });
    await page.keyboard.press('Control+f');

    const bar = page.locator('.find-bar');
    await expect(bar).toBeVisible();
    await expect(bar.locator('.find-bar__input')).toHaveValue('note');

    const status = bar.locator('.find-bar__status');
    // 不区分大小写：note / Note / NOTE 都算（夹具里 4 个）
    await expect(status).toHaveText(/\d+\s*\/\s*\d+/);
    const insensitive = await status.textContent();

    // 打开 Aa（区分大小写）→ 只剩小写的两个 note
    //
    // 这颗钮只有 title 没有 aria-label，用 title 定位。
    const caseBtn = bar.locator('.find-bar__opt[title="区分大小写"]');
    await caseBtn.click();
    await expect(caseBtn).toHaveAttribute('aria-pressed', 'true');
    // 命中数不是同步算出来的（索引在 effect 里重建），等它真的变
    await expect
      .poll(async () => await status.textContent(), { timeout: 5000 })
      .not.toBe(insensitive);
    const sensitive = await status.textContent();
    expect(sensitive, `切 Aa 后命中数应当变少：${insensitive} → ${sensitive}`).not.toBe(insensitive);

    await page.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('⑨ 渲染交互组合：Frontmatter 折叠、代码块可收回、Callout 可开、大纲能展开折叠的章节', async ({ page }) => {
    const errors = collectErrors(page);
    const doc = [
      '---',
      'title: 组合回归',
      'tags: [甲, 乙]',
      '---',
      '',
      '# 顶层',
      '',
      '## 可折叠章节',
      '',
      '> [!NOTE]- 默认收起的提示',
      '> 里面的正文。',
      '',
      '```js',
      ...Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`),
      '```',
      '',
      '## 另一节',
      '',
      '结束。',
      '',
    ].join('\n');
    await seedMockFile(page, 'mix.md', doc);
    await openWorkspace(page, 6);
    await openFileFromTree(page, 'mix');

    // Frontmatter 默认折叠
    const fm = page.locator('.doc .fm-card');
    await expect(fm).toBeVisible();
    await expect(fm).not.toHaveAttribute('open', /.*/);
    await expect(fm.locator('.fm-sum-tags .fm-tag').first()).toHaveText('#甲');

    // 超长代码块：先「展开全部」，再能「收起代码」
    const block = page.locator('.doc .codeblock').first();
    await expect(block).toBeVisible();
    const expand = block.locator('[data-act="fold"]');
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(block).not.toHaveClass(/collapsed/);
    // 旧实现在这一刻把入口删了，于是再也收不回去
    const collapse = block.locator('[data-act="fold"]');
    await expect(collapse).toHaveText(/收起/);
    await collapse.click();
    await expect(block).toHaveClass(/collapsed/);

    // 可折叠 Callout 默认收起，点一下展开
    const fold = page.locator('.doc .alert-fold').first();
    await expect(fold).toBeVisible();
    await expect(fold).not.toHaveAttribute('open', /.*/);
    await fold.locator('summary').click();
    await expect(fold).toHaveAttribute('open', /.*/);

    // 折叠章节后点大纲跳转，必须自动展开
    const h2 = page.locator('.doc h2', { hasText: '可折叠章节' });
    await expect(h2).toBeVisible();
    await h2.locator('.h-fold-btn').click();
    await expect(h2.locator('.h-fold-btn')).toHaveAttribute('aria-expanded', 'false');
    // 被折叠的正文此刻不该可见
    await expect(page.locator('.doc .alert-fold').first()).toBeHidden();

    // 打开大纲面板，点同名条目
    await page.keyboard.press('Control+Shift+O');
    const outline = page.locator('.outline-panel, .right-panel .outline-list, .ol-item').first();
    await expect(outline).toBeVisible();
    await page.locator('.ol-item', { hasText: '可折叠章节' }).first().click();
    // 关键回归：点大纲必须把被折叠的内容放出来
    await expect(page.locator('.doc .alert-fold').first()).toBeVisible();

    expectNoErrors(errors);
  });

  test('⑩ 进度线、回顶、脚注气泡、链接预览、g g 回顶', async ({ page }) => {
    const errors = collectErrors(page);
    await openLongDoc(page);

    // 起始在顶部：进度线隐藏（短文档判据）或 scaleX 为 0
    await expect(page.locator('.back-top-btn')).toHaveCount(0);

    // 滚过 1.5 屏
    await scrollDocTo(page, 0.9);
    await expect(page.locator('.read-progress')).toBeVisible();
    const scaleX = await page.evaluate(() => {
      const fill = document.querySelector<HTMLElement>('.read-progress__fill');
      if (!fill) return '';
      return getComputedStyle(fill).transform;
    });
    // matrix(a, ...) 里的 a 就是 scaleX
    const a = Number(scaleX.replace(/^matrix\(([^,]+).*$/, '$1'));
    expect(a, `进度线应当已经推进，实际 transform=${scaleX}`).toBeGreaterThan(0);

    await expect(page.locator('.back-top-btn')).toBeVisible();

    // 悬停脚注链接 → 出现气泡
    await page.locator('.doc a[href^="#fn"]').first().hover();
    await expect(page.locator('.fn-popover')).toBeVisible();
    await expect(page.locator('.fn-popover')).toContainText('这条脚注的正文');
    // 移开后收起
    await page.locator('.doc h1').hover();
    await expect(page.locator('.fn-popover')).toBeHidden();

    // 悬停正文链接 → 左下角出现预览条
    await page.locator('.doc a.internal').first().hover();
    await expect(page.locator('.link-preview')).toBeVisible();
    await expect(page.locator('.link-preview')).toContainText('b.md');

    // g g 回顶
    await page.locator('.doc h1').click();
    await page.keyboard.press('g');
    await page.keyboard.press('g');
    await page.waitForTimeout(600);
    const top = await page.evaluate(() => document.getElementById('doc-scroll')?.scrollTop ?? -1);
    expect(top, 'g g 应该回到文首').toBe(0);

    expectNoErrors(errors);
  });
});
