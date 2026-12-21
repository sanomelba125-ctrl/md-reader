import { expect, test, type Page } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, waitReady } from './helpers';

/**
 * 03 · 编辑与批注：解锁 → 编辑 → 保存 → 待办勾选 → 划词高亮。
 *
 * 这一组守的是「改坏用户文件」的红线，所以每条都走真实界面：
 * 解锁按钮、编辑按钮、Ctrl+S、行内待办 checkbox、划词浮动条。
 */

/** 解锁（.lock-btn 初始是 aria-label="解锁"） */
async function unlock(page: Page): Promise<void> {
  const btn = page.locator('.lock-btn[aria-label="解锁"]');
  await expect(btn).toBeVisible();
  await btn.click();
  await expect(page.locator('.lock-btn[aria-label="锁定"]')).toBeVisible();
}

/** 进入编辑模式（顶栏 .icon-btn[aria-label="编辑模式"]） */
async function enterEdit(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="编辑模式"]').click();
  await expect(page.locator('.edit-pane')).toBeVisible();
}

/** 从 mock 拿某个文件的当前内容 */
async function mockGet(page: Page, rel: string): Promise<string | null> {
  return page.evaluate((r) => {
    const m = (window as unknown as { __MD_MOCK__: { __getFile(p: string): string | undefined } })
      .__MD_MOCK__;
    return m.__getFile(r) ?? null;
  }, rel);
}

/** 在 CodeMirror 里全选替换 */
async function replaceEditorText(page: Page, next: string): Promise<void> {
  const cm = page.locator('.md-editor .cm-content');
  await expect(cm).toBeVisible();
  await cm.click();
  await page.keyboard.press('Control+A');
  await page.keyboard.insertText(next);
}

test.describe('03 编辑与批注', () => {
  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await expect(page.locator('.tree-item')).toHaveCount(3);
  });

  test('锁定时点编辑会自动解锁并进入编辑；Ctrl+S 落盘', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');

    /*
     * R15-U1：编辑按钮**不再**因为锁定而禁用。
     *
     * 「点编辑」本身就是明确意图，再要用户先按 Ctrl+L 解锁是多余的一道门。
     * 现在的契约是：按钮始终可点，点下去会自动解锁并进编辑模式，只弹一句
     * 「已自动解锁并进入编辑模式」告知。真正会误触的写盘动作（勾待办）
     * 仍然拦着 —— 那条在别的用例里测。
     */
    const editBtn = page.locator('.icon-btn[aria-label="编辑模式"]');
    await expect(editBtn).toBeEnabled();
    await expect(page.locator('.lock-btn[aria-label="解锁"]')).toBeVisible();
    await expect(page.locator('.edit-pane')).toHaveCount(0);

    // 点一下就进去了，同时锁自动解开
    await editBtn.click();
    await expect(page.locator('.edit-pane')).toBeVisible();
    await expect(page.locator('.lock-btn[aria-label="锁定"]')).toBeVisible();
    await expect(page.locator('.toasts .toast.info')).toContainText('已自动解锁并进入编辑模式');

    // 编辑头显示编码与换行，并且初始是「已保存」
    await expect(page.locator('.edit-title')).toHaveText('编辑中');
    await expect(page.locator('.edit-clean')).toHaveText('已保存');
    await expect(page.locator('.edit-meta')).toContainText('UTF-8');

    const before = await mockGet(page, 'README.md');
    expect(before).toContain('Mock 文档');

    await replaceEditorText(page, '# Mock 文档\n\n正文被 E2E 改过了。\n');
    // 改了内容 → 未保存标记出现，「还原」按钮变为可用
    await expect(page.locator('.edit-dirty')).toHaveText('● 未保存');
    await expect(page.locator('.edit-head button', { hasText: '还原' })).toBeEnabled();

    // Ctrl+S 保存
    await page.keyboard.press('Control+S');
    await expect(page.locator('.edit-clean')).toHaveText('已保存');
    const after = await mockGet(page, 'README.md');
    expect(after).toContain('正文被 E2E 改过了。');
    expect(after).not.toContain('这是一个用于前端开发的假文件。');

    expectNoErrors(errors);
  });

  test('「还原」按钮丢弃未保存改动，不写盘', async ({ page }) => {
    const errors = collectErrors(page);
    // 文件树里 notes/ 是分组标题（`.tree-gt`），条目的 `.tree-name` 只是 `a`。
    // 传 'notes/a' 会匹配不到（第一版就是这么失败的）。
    await openFileFromTree(page, 'a');
    await unlock(page);
    await enterEdit(page);

    const original = await mockGet(page, 'notes/a.md');
    await replaceEditorText(page, '# A 笔记\n\n这段不该被保存。\n');
    await expect(page.locator('.edit-dirty')).toBeVisible();

    await page.locator('.edit-head button', { hasText: '还原' }).click();
    await expect(page.locator('.edit-clean')).toHaveText('已保存');
    // 编辑器里的内容回到原文
    await expect(page.locator('.md-editor .cm-content')).toContainText('内容 A。');
    // 磁盘上没变
    expect(await mockGet(page, 'notes/a.md')).toBe(original);

    expectNoErrors(errors);
  });

  test('勾选待办会改磁盘上的 markdown 源', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');

    // 锁定时待办是不可交互的
    const tasks = page.locator('.doc li.task');
    await expect(tasks).toHaveCount(2);
    await expect(tasks.first()).toHaveAttribute('role', 'checkbox');

    await unlock(page);

    // 第一条 `- [ ] 待办一` 初始未勾选
    const first = tasks.first();
    await expect(first).not.toHaveClass(/done/);
    await first.click();
    await expect(first).toHaveClass(/done/);

    // 等写盘（后端是异步的）
    await expect
      .poll(() => mockGet(page, 'README.md'), { timeout: 5000 })
      .toContain('- [x] 待办一');

    expectNoErrors(errors);
  });

  test('划词加高亮：浮动条 → 选色 → mark.ann 出现 → 批注面板列出', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');
    await unlock(page);

    // 用真实选区选中正文里的一段字
    await page.evaluate(() => {
      const p = document.querySelector('.doc p');
      if (!p) throw new Error('找不到正文段落');
      const node = p.firstChild;
      if (!node) throw new Error('段落没有文本节点');
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, 6);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    // 浮动条出现，五个颜色
    const tip = page.locator('.ann-tip');
    await expect(tip).toBeVisible();
    await expect(tip.locator('.ann-swatch')).toHaveCount(5);
    await expect(tip.locator('.ann-tip-label')).toHaveText('高亮');

    // 选黄色 → 正文出现 mark.ann，编辑框自动弹出
    await tip.locator('.ann-swatch.c-yellow').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);
    // 弹了编辑框：写一句话再保存
    const ed = page.locator('.ann-editor');
    await expect(ed).toBeVisible();
    await ed.locator('.ann-editor-note').fill('E2E 写的批注');
    await ed.locator('button[data-act="save"]').click();
    await expect(ed).toBeHidden();

    // 打开批注面板能看到这条
    await page.locator('.icon-btn[aria-label="批注面板"]').click();
    const panel = page.locator('.ann-panel-inner');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.ann-panel-sub')).toContainText('1');
    await expect(panel.locator('.ann-item-note')).toHaveText('E2E 写的批注');

    // 删掉它，收尾干净
    await panel.locator('.ann-item-act.danger[title="删除"]').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(0);

    expectNoErrors(errors);
  });

  test('编辑中按 Ctrl+L 锁回去：编辑器留着但只读，草稿不丢，存盘也拦', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');
    await unlock(page);
    await enterEdit(page);

    const cm = page.locator('.md-editor .cm-content');
    await expect(cm).toBeVisible();
    const before = await mockGet(page, 'README.md');

    // 先留一段未保存的草稿，用来验证「锁定不会把草稿扔了」
    await replaceEditorText(page, '# Mock 文档\n\n这段草稿还没保存。\n');
    await expect(cm).toContainText('这段草稿还没保存');
    await expect(page.locator('.edit-dirty')).toHaveText('● 未保存');

    // 按 Ctrl+L 锁回去
    await page.keyboard.press('Control+L');
    await expect(page.locator('.lock-btn[aria-label="解锁"]')).toBeVisible();

    // 关键：编辑区还在（不是被踢回阅读模式），草稿也还在
    await expect(cm).toBeVisible();
    await expect(cm).toContainText('这段草稿还没保存');
    // 头上有「已锁定」角标，用户知道为什么打不进去
    // R7 §5.2：🔒 换成矢量图标，文本只剩「只读」
    await expect(page.locator('.edit-locked')).toHaveText('只读');
    await expect(page.locator('.edit-title')).toHaveText('编辑中（已锁定）');

    // 锁着的时候打不进字
    await cm.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('# 锁着的时候打不进去\n');
    await expect(cm).not.toContainText('锁着的时候打不进去');
    await expect(cm).toContainText('这段草稿还没保存');

    // Ctrl+S 也不该落盘
    await page.keyboard.press('Control+S');
    await page.waitForTimeout(300);
    expect(await mockGet(page, 'README.md')).toBe(before);

    // 再解锁：角标消失，能继续在草稿上打字
    await unlock(page);
    await expect(page.locator('.edit-locked')).toHaveCount(0);
    await expect(page.locator('.edit-title')).toHaveText('编辑中');
    await expect(cm).toContainText('这段草稿还没保存');
    await cm.click();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText('解锁之后接着写。\n');
    await expect(cm).toContainText('解锁之后接着写');

    expectNoErrors(errors);
  });

  test('未解锁时划词：浮动条同样给满 5 颗色点，加高亮只写库不动原文', async ({ page }) => {
    const errors = collectErrors(page);
    await openFileFromTree(page, 'README');
    // 没解锁
    await expect(page.locator('.lock-btn[aria-label="解锁"]')).toBeVisible();

    await page.evaluate(() => {
      const p = document.querySelector('.doc p');
      if (!p) throw new Error('找不到正文段落');
      const node = p.firstChild;
      if (!node) throw new Error('段落没有文本节点');
      const r = document.createRange();
      r.setStart(node, 0);
      r.setEnd(node, 6);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(r);
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    // R15-U1：锁定态**也**给满 5 颗色点 —— 批注只写 SQLite（`mark.ann` 是
    // 正文里的壳、真源在库里），从不碰 `.md` 原文，所以「防误触」不该用在
    // 它身上。只读那一半（复制/页内搜）照旧。点色点能直接生成高亮，
    // 而且顶栏仍然显示只读 —— 高亮不等于解锁。
    const tip = page.locator('.ann-tip');
    await expect(tip).toBeVisible();
    await expect(tip.locator('.ann-swatch')).toHaveCount(5);
    await expect(tip.locator('.ann-tip-copy')).toBeVisible();
    await tip.locator('.ann-swatch.c-yellow').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);
    await expect(page.locator('.lock-btn')).toHaveClass(/locked/);

    expectNoErrors(errors);
  });
});
