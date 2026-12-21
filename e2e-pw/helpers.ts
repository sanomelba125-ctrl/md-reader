import { expect, type Page } from '@playwright/test';

/**
 * Playwright 套件的公共工具。
 *
 * 一条纪律：**所有前置条件都通过界面操作达成，不直接改 store**。
 * 唯一例外是读取（断言时读 store 拿状态），因为那不会掩盖「点了没反应」这类缺陷。
 */

/** 等应用首屏挂载完成（`.shell` 出现且后端就绪） */
export async function waitReady(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('.shell')).toBeVisible();
  // 欢迎页或文档页都算就绪，只要能看见顶栏
  await expect(page.locator('.topbar')).toBeVisible();
}

/**
 * 通过正规入口打开一个 mock 文件：点侧栏文件树。
 *
 * 用 `.tree-name` 锚定而不是 `[title=...]`：文件树的 `title` 属性是
 * `${文档标题}\n${相对路径}`（有标题时），拿相对路径去匹配永远匹配不上。
 * `.tree-name` 是去掉 `.md` 后的文件名，正好适合精确匹配。
 */
export async function openFileFromTree(page: Page, name: string): Promise<void> {
  const item = page
    .locator('.tree-item')
    .filter({ has: page.locator('.tree-name', { hasText: new RegExp(`^${escapeRe(name)}$`) }) })
    .first();
  await expect(item).toBeVisible();
  await item.click();
  /*
   * 用 `.first()` 而不是裸 `.doc`。
   *
   * 双栏打开时页面上有**两个** `.doc`（`.split-main` 与 `.split-pane` 各一个），
   * 裸选择器会撞 Playwright 的 strict mode —— 报的是「resolved to 2 elements」，
   * 读起来像产品缺陷，实际只是这个 helper 写窄了。
   */
  await expect(page.locator('.doc').first()).toBeVisible();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 通过正规入口打开工作区：点欢迎页的「打开文件夹」。
 *
 * `expectFiles` 是这个 mock 工作区应有的**根级**文件数（种子是 3 个：
 * README / notes/a / notes/b —— 注意 `notes/` 是分组，不额外贡献条目）。
 * 造了新夹具的用例要把它一起算进去，比如多造一个 `huge.md` 就传 4。
 */
export async function openWorkspace(page: Page, expectFiles = 3): Promise<void> {
  // R7 §5.2：按钮文案前的 emoji（📁/📄）已经换成矢量图标，
  // 所以这里只按文字匹配。
  await page.locator('.big-btn__title', { hasText: /^打开文件夹$/ }).click();
  await expect(page.locator('.tree-item')).toHaveCount(expectFiles);
}

/**
 * mock 后端里造一个文件，并等文件树把新条目渲染出来。
 *
 * 必须等树刷新：`__setFile` 触发的是真实的 `fs-changed` 事件链路
 * （`useLiveSync` → `refreshTree`），是**异步**的；不等就点文件树会点空。
 */
export async function seedMockFile(page: Page, rel: string, content: string): Promise<void> {
  await page.evaluate(
    async ({ rel, content }) => {
      const w = window as unknown as {
        __MD_MOCK__?: { __setFile: (p: string, c: string) => Promise<void> };
      };
      await w.__MD_MOCK__?.__setFile(rel, content);
    },
    { rel, content },
  );
}

/** 收集运行期 JS 异常（每个用例开头调一次，末尾断言为空） */
export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return errors;
}

/** 断言没有未捕获异常 */
export function expectNoErrors(errors: string[]): void {
  expect(errors, `运行期出现异常：\n${errors.join('\n')}`).toEqual([]);
}

/** 在页内执行一段代码并拿回可序列化结果 */
export async function evalInPage<T>(page: Page, fn: () => T): Promise<T> {
  return page.evaluate(fn) as Promise<T>;
}
