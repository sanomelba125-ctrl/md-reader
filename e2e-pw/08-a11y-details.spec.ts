import { expect, test, type Page } from '@playwright/test';
import { collectErrors, expectNoErrors, openFileFromTree, openWorkspace, waitReady } from './helpers';

/**
 * 08 · 无障碍与细节补齐（审计 P2-1）。
 *
 * 这一组只测「能在界面上看见的行为」：
 *   1. 图标按钮都有可读名字（`aria-label`），屏幕阅读器不念「按钮」；
 *   2. 未解锁时划词给出的不是黄色警告条，而是带 5 颗色点的浮动条（R15-U1：批注永久免锁）；
 *   3. 恢复阅读位置会提示「已回到上次位置（N%）」；
 *   4. 欢迎页有「继续阅读」卡片，而且点了真能回到那篇；
 *   5. `.mdown` / `.mkd` 这些扩展名与 `.md` 同等对待；
 *   6. 历史版本时间带年份、是本地时间格式（`YYYY-MM-DD HH:MM:SS`）；
 *   7. 设置页有「旧版数据」手动导入入口。
 *
 * 不测的部分：真正的「重启后仍然如此」（属 Rust `store.rs`，`cargo test` 覆盖，
 * 理由见 `06-persist.spec.ts` 头注释）、注册表写入（会污染测试机）。
 */

/* ------------------------------- 工具 ------------------------------- */

/** 顶栏与各面板里所有「没有可读名字」的按钮 */
async function unnamedButtons(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const bad: string[] = [];
    const buttons = Array.from(document.querySelectorAll('button'));
    for (const b of buttons) {
      const label = (b.getAttribute('aria-label') ?? '').trim();
      const title = (b.getAttribute('title') ?? '').trim();
      const text = (b.textContent ?? '').trim();
      // 屏幕阅读器会念 textContent；只要三者有其一就不算「哑巴按钮」。
      if (!label && !title && !text) {
        bad.push(b.className || '(无类名)');
      }
    }
    return bad;
  });
}

/** 打开设置面板 */
async function openSettings(page: Page): Promise<void> {
  await page.locator('.icon-btn[aria-label="设置"]').click();
  await expect(page.locator('.modal.settings-modal')).toBeVisible();
}

/** 在一个元素里选中前 N 个字符并触发 mouseup（模拟划词） */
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

/** 读 mock 后端里某个文件的进度记录 */
function readProgress(page: Page, path: string): Promise<{ ratio: number } | null> {
  return page.evaluate(
    (p) =>
      (
        window as unknown as {
          __MD_MOCK__: { progressGet(x: string): Promise<{ ratio: number } | null> };
        }
      ).__MD_MOCK__.progressGet(p),
    path,
  ) as Promise<{ ratio: number } | null>;
}

/* ------------------------------- 用例 ------------------------------- */

test.describe('08 无障碍与细节', () => {
  test('图标按钮都有可读名字（顶栏 + 三个面板 + 设置页）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    // 欢迎页
    expect(await unnamedButtons(page), '欢迎页有哑巴按钮').toEqual([]);

    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    // 阅读态：顶栏 + 大纲 + 批注面板 + 反链面板 + 查找条
    expect(await unnamedButtons(page), '阅读态有哑巴按钮').toEqual([]);

    for (const label of ['大纲', '批注面板', '反向链接']) {
      await page.locator(`.icon-btn[aria-label="${label}"]`).click();
      expect(await unnamedButtons(page), `${label} 打开后有哑巴按钮`).toEqual([]);
    }

    // 查找条（Ctrl+F）
    await page.keyboard.press('Control+F');
    await expect(page.locator('.find-bar')).toBeVisible();
    expect(await unnamedButtons(page), '查找条有哑巴按钮').toEqual([]);
    await page.keyboard.press('Escape');

    // 设置页
    await openSettings(page);
    expect(await unnamedButtons(page), '设置页有哑巴按钮').toEqual([]);

    expectNoErrors(errors);
  });

  test('未解锁时划词：浮动条照常出现，5 颗色点直接可用', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    await expect(page.locator('.lock-btn[aria-label="解锁"]')).toBeVisible();
    await selectInDoc(page, '.doc p', 6);

    // R11-P1：锁定态**不再弹黄色 toast** —— 划词是读文档时的高频动作，
    // 每次想复制一段字都被拦一下、连划几次摞一屏黄条，是纯粹的干扰。
    //
    // R15-U1：批注只写 SQLite、从不改 `.md` 原文，所以它**永久免锁** ——
    // 锁定态下浮条直接给满 5 颗色点，不再有一颗「解锁高亮」的中间步骤。
    // 「防误触」留给真正会写盘的操作（编辑、勾选待办）。
    await expect(page.locator('.toast.warn')).toHaveCount(0);
    const tip = page.locator('.ann-tip');
    await expect(tip).toBeVisible();
    // 只读半区永远可用
    await expect(tip.locator('.ann-tip-copy')).toBeVisible();
    await expect(tip.locator('.ann-tip-find')).toBeVisible();
    // 批注半区：锁定态也直接给色点
    await expect(tip.locator('.ann-swatch')).toHaveCount(5);
    await expect(tip.locator('.ann-tip-unlock')).toHaveCount(0);
    // 还没点色点，所以还没有批注
    await expect(page.locator('.doc mark.ann')).toHaveCount(0);

    // 点色点直接出高亮，而顶栏仍然是「解锁」（说明高亮没顺手解开锁）
    await page.locator('.ann-tip .ann-swatch.c-yellow').click();
    await expect(page.locator('.doc mark.ann')).toHaveCount(1);
    await expect(page.locator('.lock-btn[aria-label="解锁"]')).toBeVisible();

    expectNoErrors(errors);
  });

  test('恢复阅读位置会提示「已回到上次位置（N%）」', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 造一篇够长的文档，滚动才有意义
    const long = Array.from({ length: 60 }, (_, i) => `## 第 ${i + 1} 节\n\n${'正文。'.repeat(30)}\n`).join(
      '\n',
    );
    await page.evaluate(
      async (content) => {
        await (
          window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): Promise<void> } }
        ).__MD_MOCK__.__setFile('长文.md', content);
      },
      `# 长文\n\n${long}`,
    );
    await expect(page.locator('.tree-item')).toHaveCount(4);
    await openFileFromTree(page, '长文');

    // 滚到中间，等防抖 500ms 把 ratio 写进库
    await page.evaluate(() => {
      const el = document.querySelector('#doc-scroll') as HTMLElement | null;
      if (!el) throw new Error('找不到滚动容器');
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.5);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await expect
      .poll(async () => (await readProgress(page, 'D:\\mock-root\\长文.md'))?.ratio ?? 0, {
        timeout: 6000,
      })
      .toBeGreaterThan(0.3);

    // 切到别的文件再切回来 → 应弹「已回到上次位置」
    await openFileFromTree(page, 'README');
    await openFileFromTree(page, '长文');

    const hint = page.locator('.toast.info', { hasText: '已回到上次位置' });
    await expect(hint).toBeVisible({ timeout: 6000 });
    await expect(hint).toContainText('%');

    expectNoErrors(errors);
  });

  test('欢迎页「继续阅读」卡片：显示进度，点了回到那篇', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    // 一开始没读过任何东西 → 不该有卡片
    await expect(page.locator('.welcome__continue')).toHaveCount(0);

    // 造一篇够长的文档：短文件滚不动，进度永远是 0（`save()` 里
    // `if (el.scrollTop < 1) return`），第一版就是这么假失败的。
    const long = Array.from({ length: 60 }, (_, i) => `## 第 ${i + 1} 节\n\n${'正文。'.repeat(30)}\n`).join(
      '\n',
    );
    await page.evaluate(
      async (content) => {
        await (
          window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): Promise<void> } }
        ).__MD_MOCK__.__setFile('长文.md', content);
      },
      `# 长文\n\n${long}`,
    );
    await expect(page.locator('.tree-item')).toHaveCount(4);
    await openFileFromTree(page, '长文');

    await page.evaluate(() => {
      const el = document.querySelector('#doc-scroll') as HTMLElement | null;
      if (!el) throw new Error('找不到滚动容器');
      el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) * 0.5);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await expect
      .poll(async () => (await readProgress(page, 'D:\\mock-root\\长文.md'))?.ratio ?? 0, {
        timeout: 6000,
      })
      .toBeGreaterThan(0.02);

    // 回到欢迎页：命令面板 →「关闭所有标签」。
    //
    // R11-S4 把标签右键菜单从 3 项扩到 6 项，并**移除了「全部关闭」**
    // （浏览器里「关闭其他」才是常用动作，「全部」更多是误触）。但「全部关闭」
    // 这个动作本身还在，只是搬到了命令面板（`tab.closeAll`）—— 而且它保留了
    // 固定标签，只是在没有固定标签时才会把阅读区一起关掉，正是这里要的。
    //
    // 不能用 Ctrl+W：只剩一个标签时它按设计保留当前文档
    // （`src/stores/tabs.ts`「最后一个标签：保留 doc，只是回到无标签状态」），
    // 欢迎页根本不会出现。
    await page.keyboard.press('Control+Shift+P');
    const cmd = page.locator('.cmd-input');
    await expect(cmd).toBeVisible({ timeout: 8000 });
    await cmd.fill('关闭所有标签');
    await expect(page.locator('.cmd-title')).toHaveText('关闭所有标签（保留固定标签）');
    await page.keyboard.press('Enter');
    await expect(page.locator('.welcome')).toBeVisible();

    const card = page.locator('.welcome__continue');
    await expect(card).toBeVisible();
    await expect(card.locator('.welcome__continue-label')).toHaveText('继续阅读');
    await expect(card.locator('.welcome__continue-name')).toContainText('长文');
    await expect(card.locator('.welcome__continue-pct')).toContainText('读到');
    // 进度条宽度是有效值（不是 0%）
    const w = await card
      .locator('.welcome__continue-fill')
      .evaluate((el) => (el as HTMLElement).style.width);
    expect(w).toMatch(/^\d+(\.\d+)?%$/);
    expect(parseFloat(w)).toBeGreaterThan(1);

    // 点它 → 回到那篇
    await card.click();
    await expect(page.locator('.doc')).toBeVisible();
    await expect(page.locator('.doc h1')).toContainText('长文');

    expectNoErrors(errors);
  });

  test('.mdown / .mkd 与 .md 同等对待（文件树、能读、能编辑）', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);

    for (const name of ['笔记一.mdown', '笔记二.mkd', '笔记三.markdown']) {
      await page.evaluate(
        async (rel) => {
          await (
            window as unknown as { __MD_MOCK__: { __setFile(p: string, c: string): Promise<void> } }
          ).__MD_MOCK__.__setFile(rel, `# ${rel}\n\n这是 ${rel} 的正文。\n`);
        },
        name,
      );
    }
    await expect(page.locator('.tree-item')).toHaveCount(6);

    // 三个都在树里，且名字按 markdown 处理（去掉了扩展名）
    for (const [full, shown] of [
      ['笔记一.mdown', '笔记一'],
      ['笔记二.mkd', '笔记二'],
      ['笔记三.markdown', '笔记三'],
    ] as const) {
      const item = page.locator('.tree-item', {
        has: page.locator('.tree-name', { hasText: new RegExp(`^${shown}$`) }),
      });
      await expect(item, `${full} 应显示为 ${shown}`).toHaveCount(1);
    }

    // 能读
    await openFileFromTree(page, '笔记一');
    await expect(page.locator('.doc h1')).toContainText('笔记一.mdown');

    // 能解锁编辑并保存（说明后端也把它当 markdown）
    await page.locator('.lock-btn[aria-label="解锁"]').click();
    await page.locator('.icon-btn[aria-label="编辑模式"]').click();
    await expect(page.locator('.edit-pane')).toBeVisible();

    expectNoErrors(errors);
  });

  test('历史版本列表的时间带年份且是本地时间格式', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openWorkspace(page);
    await openFileFromTree(page, 'README');

    // 历史版本按钮 `disabled={!unlocked}`，必须先解锁
    await page.locator('.lock-btn[aria-label="解锁"]').click();
    await expect(page.locator('.lock-btn[aria-label="锁定"]')).toBeVisible();
    await page.locator('.icon-btn[aria-label="历史版本"]').click();
    const panel = page.locator('.history-panel');
    await expect(panel).toBeVisible();

    const time = panel.locator('.history-time').first();
    await expect(time).toBeVisible();
    // 审计 P2-1：旧实现是 UTC + 只有 `MM-DD HH:MM:SS`（没有年份）
    await expect(time).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    expectNoErrors(errors);
  });

  test('设置页有「旧版数据」手动导入入口', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    await openSettings(page);

    // 分隔标题 + 行 + 按钮
    await expect(
      page.locator('.modal.settings-modal .set-sep', { hasText: '旧版数据' }),
    ).toBeVisible();
    const row = page
      .locator('.modal.settings-modal .set-row')
      .filter({ has: page.locator('.set-label', { hasText: '从旧版导入阅读记录' }) });
    await expect(row).toHaveCount(1);
    const btn = row.locator('button.mini-btn');
    await expect(btn).toBeVisible();
    await expect(btn).toContainText('选择文件夹导入');

    // mock 里没有旧数据 → 点了会提示「这个文件夹里没有…」，不会崩
    await btn.click();
    await expect(
      page.locator('.toast.warn', { hasText: '没有旧版的 _tools/state/state.json' }),
    ).toBeVisible();

    expectNoErrors(errors);
  });
});
