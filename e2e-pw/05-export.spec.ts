import { expect, test, type Download, type Page } from '@playwright/test';
import {
  collectErrors,
  expectNoErrors,
  openFileFromTree,
  seedMockFile,
  waitReady,
} from './helpers';

/**
 * 读出 download 的完整字节。
 *
 * Playwright 的 `download.path()` 在部分环境拿不到，用流最稳。
 * 放在模块作用域是因为两个 describe（导出 / Mermaid 图表导出）都要用。
 */
async function downloadBytes(download: Download): Promise<Buffer> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/**
 * 05 · 导出与打印（F30）。
 *
 * 两处平台 API 必须先接管，否则用例要么挂住要么测不到东西：
 *
 *   - `window.print()`：在真实 WebView2 里它会弹出系统打印对话框并**同步阻塞**
 *     到用户关掉；在 headless Chromium 里同样可能一直等。替换成记账函数后
 *     能精确断言「打印前那一刻 DOM 摆对了没有」—— `#print-root` 挂上了、
 *     `body.printing` 打了、`document.title` 换成了文档名（Chromium 的
 *     「另存为 PDF」默认拿标题当文件名）。
 *   - `navigator.clipboard.write`：headless 下虽然 localhost 是安全上下文，
 *     但剪贴板读写依赖权限与真实系统剪贴板，跨机器不穩。替换成记账函数，
 *     断言我们**传进去的 ClipboardItem 里到底有什么**，这才是代码的责任。
 *
 * 下载（html / md）走真实链路：监听 `download` 事件拿建议文件名，再读出内容。
 */
test.describe('05 导出与打印', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const rec = {
        printCalls: [] as { title: string; printing: boolean; root: boolean }[],
        clip: [] as { types: string[]; html: string; plain: string }[],
      };
      (window as unknown as { __PW__: typeof rec }).__PW__ = rec;

      window.print = () => {
        rec.printCalls.push({
          title: document.title,
          printing: document.body.classList.contains('printing'),
          root: document.getElementById('print-root') !== null,
        });
      };

      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          write: async (items: ClipboardItem[]) => {
            const item = items[0] as ClipboardItem;
            const html = item.types.includes('text/html')
              ? await (await item.getType('text/html')).text()
              : '';
            const plain = item.types.includes('text/plain')
              ? await (await item.getType('text/plain')).text()
              : '';
            rec.clip.push({ types: item.types.slice(), html, plain });
          },
          read: async () => [],
          readText: async () => '',
          writeText: async () => undefined,
        },
      });
    });
  });

  async function openReadme(page: Page): Promise<void> {
    await waitReady(page);
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await expect(page.locator('.tree-item')).toHaveCount(3);
    await openFileFromTree(page, 'README');
    await expect(page.locator('.doc h1')).toHaveText(/#\s*Mock 文档$/);
  }

  function printRec(page: Page) {
    return page.evaluate(() =>
      (window as unknown as { __PW__: { printCalls: unknown[] } }).__PW__.printCalls.slice(),
    ) as Promise<{ title: string; printing: boolean; root: boolean }[]>;
  }

  function clipRec(page: Page) {
    return page.evaluate(() =>
      (window as unknown as { __PW__: { clip: unknown[] } }).__PW__.clip.slice(),
    ) as Promise<{ types: string[]; html: string; plain: string }[]>;
  }

  test('没有打开文档时导出按钮是禁用的', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);

    await expect(page.locator('.icon-btn[aria-label="导出"]')).toBeDisabled();

    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await openFileFromTree(page, 'README');

    await expect(page.locator('.icon-btn[aria-label="导出"]')).toBeEnabled();
    expectNoErrors(errors);
  });

  test('导出对话框：四个选项齐全，默认选中独立 HTML，说明文字跟着切换', async ({ page }) => {
    const errors = collectErrors(page);
    await openReadme(page);

    await page.locator('.icon-btn[aria-label="导出"]').click();

    const modal = page.locator('.modal.export-modal');
    await expect(modal).toBeVisible();
    await expect(modal.locator('h3')).toHaveText('导出');

    await expect(modal.locator('.exp-opt')).toHaveCount(4);
    await expect(modal.locator('.exp-opt')).toHaveText([
      '独立 HTML',
      '打印 / 另存为 PDF',
      'Markdown 原文',
      '复制正文（含格式）',
    ]);

    // 默认选中第一项，说明文字与它对应
    await expect(modal.locator('.exp-opt.on')).toHaveText('独立 HTML');
    await expect(modal.locator('.exp-desc')).toContainText('双击即可用浏览器打开');

    // 点第三项，选中态与说明一起换
    await modal.locator('.exp-opt', { hasText: 'Markdown 原文' }).click();
    await expect(modal.locator('.exp-opt.on')).toHaveText('Markdown 原文');
    await expect(modal.locator('.exp-desc')).toContainText('未经渲染的原始 Markdown');

    // 取消：对话框关掉，什么都没导出
    await modal.locator('.m-foot button', { hasText: '取消' }).click();
    await expect(modal).toHaveCount(0);
    expect(await printRec(page)).toEqual([]);
    expect(await clipRec(page)).toEqual([]);

    expectNoErrors(errors);
  });

  test('导出独立 HTML：文件名正确，内容是自包含的单文件且去掉了交互装饰', async ({ page }) => {
    const errors = collectErrors(page);
    await openReadme(page);

    await page.locator('.icon-btn[aria-label="导出"]').click();
    const modal = page.locator('.modal.export-modal');
    await expect(modal).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      modal.locator('.m-foot button', { hasText: '导出' }).click(),
    ]);

    expect(download.suggestedFilename()).toBe('README.html');
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.toast.ok', { hasText: '已导出独立 HTML' })).toBeVisible();

    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    const html = Buffer.concat(chunks).toString('utf8');

    // 自包含：有 doctype 与内联样式，正文是渲染后的 HTML
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('<article class="doc markdown-body">');
    expect(html).toContain('Mock 文档');
    expect(html).toContain('导出自「MD 阅读器」');
    expect(html).toContain('README.md');
    // 主题跟着当前主题走
    expect(html).toMatch(/data-theme="(dark|light|sepia)"/);

    // 交互装饰必须被清掉，否则粘贴到别处会出现一堆 `#` 和复制按钮。
    // 注意只能查 <article> 那一段：`collectStyles()` 把整个样式表内联进了
    // <style>，里面当然还有 `.anchor-btn { … }` 这类规则 —— 那些是给不存在的
    // 元素留的死规则（无害），查全文会误判成「没清干净」。
    const body = html.slice(html.indexOf('<article'), html.indexOf('</article>'));
    expect(body.length).toBeGreaterThan(100);
    expect(body).not.toContain('anchor-btn');
    expect(body).not.toContain('cb-head');
    expect(body).not.toContain('task-stat');
    expect(body).not.toContain('data-ann-id');

    // 正文本身是完整的渲染结果（标题、段落、待办复选框都在）
    expect(body).toContain('<h1');
    expect(body).toContain('这是一个用于前端开发的假文件');
    expect(body).toContain('role="checkbox"');

    expectNoErrors(errors);
  });

  test('导出 Markdown 原文：与源文件逐字节一致', async ({ page }) => {
    const errors = collectErrors(page);
    await openReadme(page);

    await page.locator('.icon-btn[aria-label="导出"]').click();
    const modal = page.locator('.modal.export-modal');
    await modal.locator('.exp-opt', { hasText: 'Markdown 原文' }).click();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      modal.locator('.m-foot button', { hasText: '导出' }).click(),
    ]);

    expect(download.suggestedFilename()).toBe('README.md');
    await expect(page.locator('.toast.ok', { hasText: '已导出 Markdown 原文' })).toBeVisible();

    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');

    // 走的是后端的 docRead（未渲染原文），不是阅读区的 innerText
    const source = await page.evaluate(() =>
      (window as unknown as { __MD_MOCK__: { __getFile(p: string): string | undefined } }).__MD_MOCK__.__getFile(
        'README.md',
      ),
    );
    expect(text).toBe(source);
    expect(text).toContain('- [ ] 待办一');

    expectNoErrors(errors);
  });

  test('复制正文（含格式）：同时写 text/html 与 text/plain', async ({ page }) => {
    const errors = collectErrors(page);
    await openReadme(page);

    await page.locator('.icon-btn[aria-label="导出"]').click();
    const modal = page.locator('.modal.export-modal');
    await modal.locator('.exp-opt', { hasText: '复制正文' }).click();
    await modal.locator('.m-foot button', { hasText: '导出' }).click();

    await expect(page.locator('.toast.ok', { hasText: '已复制正文（含格式）' })).toBeVisible();
    await expect(modal).toHaveCount(0);

    const rec = await clipRec(page);
    expect(rec).toHaveLength(1);
    const one = rec[0]!;
    expect(one.types).toEqual(['text/html', 'text/plain']);
    // html 那一份是渲染结果（带标签），不是纯文本
    expect(one.html).toContain('<h1');
    expect(one.html).toContain('Mock 文档');
    expect(one.html).not.toContain('anchor-btn');
    // plain 那一份是纯文本，不含标签
    expect(one.plain).toContain('Mock 文档');
    expect(one.plain).not.toContain('<h1');

    expectNoErrors(errors);
  });

  test('打印：打印前把正文复制到 #print-root，标题换成文档名，事后清理干净', async ({ page }) => {
    const errors = collectErrors(page);
    await openReadme(page);

    const titleBefore = await page.title();

    await page.locator('.icon-btn[aria-label="导出"]').click();
    const modal = page.locator('.modal.export-modal');
    await modal.locator('.exp-opt', { hasText: '打印' }).click();
    await modal.locator('.m-foot button', { hasText: '导出' }).click();

    await expect(page.locator('.toast.info', { hasText: '另存为 PDF' })).toBeVisible();

    // 打印那一刻的快照：容器在、printing class 在、标题已换
    const calls = await printRec(page);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.root).toBe(true);
    expect(calls[0]!.printing).toBe(true);
    expect(calls[0]!.title).toBe('README');

    // 打印返回后 1 秒内清理：容器移除、printing 摘掉、标题还原
    await expect(page.locator('#print-root')).toHaveCount(0, { timeout: 3000 });
    await expect(page.locator('body')).not.toHaveClass(/printing/);
    expect(await page.title()).toBe(titleBefore);

    expectNoErrors(errors);
  });

  /* ============ 第六轮（R6-2 / R6-3）新增契约 ============ */

  test('没有图片时内嵌开关置灰也不该崩，导出照常成功', async ({ page }) => {
    const errors = collectErrors(page);
    await openReadme(page);

    await page.locator('.icon-btn[aria-label="导出"]').click();
    const modal = page.locator('.modal.export-modal');
    // 打开内嵌开关（README 里没有本地图，等于 0 张可嵌）
    const check = modal.locator('.exp-check input[type="checkbox"]');
    if (await check.count()) await check.check();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      modal.locator('.m-foot button', { hasText: '导出' }).click(),
    ]);
    const html = (await downloadBytes(download)).toString('utf8');
    expect(html).toContain('<!doctype html>');
    expectNoErrors(errors);
  });

  test('独立 HTML（相对路径模式）：图片还原成用户写的相对路径，内部标记不外泄', async ({ page }) => {
    const errors = collectErrors(page);
    await waitReady(page);
    // 夹具：一个引用本地图片的文档。图片文件本身不存在也没关系 ——
    // 这条用例验的是**导出的 HTML 里写了什么**，不是图片能不能显示。
    // 路径不带空格：`![x](./a b.png)` 在 CommonMark 里会被空格截断，
    // 那样的图片压根不会渲染成 img，测不到我们要测的东西。
    await seedMockFile(
      page,
      'pic-ref.md',
      '# 带图文档\n\n![说明](./img/pic.png)\n\n![中文](./img/图.png)\n',
    );
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await openFileFromTree(page, 'pic-ref');
    await expect(page.locator('.doc h1')).toContainText('带图文档');

    await page.locator('.icon-btn[aria-label="导出"]').click();
    const modal = page.locator('.modal.export-modal');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      modal.locator('.m-foot button', { hasText: '导出' }).click(),
    ]);
    const html = (await downloadBytes(download)).toString('utf8');
    const body = html.slice(html.indexOf('<article'), html.indexOf('</article>'));

    // 关键回归点：渲染期 src 被换成了 asset/data URL，导出必须还原成相对路径
    expect(body).toContain('src="./img/pic.png"');
    // 中文名：markdown-it 渲染时就把 src 做了 percent-encoding，
    // 导出继承的正是这个规范形式（浏览器照样能解码），不必二次解码。
    expect(body).toContain('src="./img/%E5%9B%BE.png"');
    // `data-raw-src` 是内部实现细节，绝不能出现在用户文件里
    expect(body).not.toContain('data-raw-src');
    // 也不该把 asset 协议地址写出去（换了目录就打不开）
    expect(body).not.toContain('asset.localhost');
    expect(body).not.toContain('asset:');

    expectNoErrors(errors);
  });
});

/**
 * Mermaid 导出（第六轮 R6-3）。
 *
 * 这一组用例存在的理由：旧实现在真机 WebView2 里**点了完全没反应** ——
 * `toBlob` 回调里那个游离的 `<a download>.click()` 不被兑现，用户既拿不到
 * 文件也看不到报错。现在改成走 `exportSave*`，于是在浏览器里就能通过
 * Playwright 的 `download` 事件真实验证「有没有文件出来、内容对不对」。
 */
test.describe('05b Mermaid 图表导出', () => {
  const MERMAID_DOC = [
    '# 图表文档',
    '',
    '```mermaid',
    'flowchart LR',
    '  A[开始] --> B{判断}',
    '  B -->|是| C[结束]',
    '```',
  ].join('\n');

  test.beforeEach(async ({ page }) => {
    await waitReady(page);
    await seedMockFile(page, 'chart.md', MERMAID_DOC);
    await page.locator('.big-btn', { hasText: '打开文件夹' }).click();
    await openFileFromTree(page, 'chart');
    // 等 Mermaid 真的画出来（首帧是「渲染中…」占位）
    await expect(page.locator('.mermaid-stage svg')).toBeVisible({ timeout: 20_000 });
  });

  test('导出 SVG：带显式像素宽高、零 transform、含 XML 声明', async ({ page }) => {
    const errors = collectErrors(page);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('.mermaid-bar [data-act="svg"]').click(),
    ]);

    expect(download.suggestedFilename()).toMatch(/^mermaid-\d+\.svg$/);
    const svg = (await downloadBytes(download)).toString('utf8');

    // XML 声明 + 命名空间：独立打开必需
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    // 显式像素尺寸（bindStage 把 height 删了，导出必须补回来）
    const w = /width="(\d+)"/.exec(svg);
    const h = /height="(\d+)"/.exec(svg);
    expect(w).not.toBeNull();
    expect(h).not.toBeNull();
    expect(Number(w![1])).toBeGreaterThan(0);
    expect(Number(h![1])).toBeGreaterThan(0);
    // 不再是 width="100%"
    expect(svg).not.toContain('width="100%"');

    // 缩放/平移痕迹不许带出去。
    //
    // 注意只能查**根 <svg> 起始标签**：Mermaid 自己的图元上到处是
    // `transform="translate(x, y)"`（节点定位），那是图形本身的一部分，
    // 用全文 includes 会误报。根节点上出现 transform 才是我们的 pan/zoom
    // 被固化进去了。
    const rootTag = /<svg\b[^>]*>/.exec(svg)?.[0] ?? '';
    expect(rootTag).not.toBe('');
    expect(rootTag).not.toContain('transform');
    expect(rootTag).not.toContain('translate(');
    // 根节点行内样式里也不该有 transform
    expect(rootTag).not.toMatch(/style="[^"]*transform/);

    await expect(page.locator('.toast.ok', { hasText: '已导出 SVG 图表' })).toBeVisible();
    expectNoErrors(errors);
  });

  test('导出 PNG：真出文件，头 8 字节是 PNG 魔数且尺寸大于 0', async ({ page }) => {
    const errors = collectErrors(page);

    // 先放大再导出：验证 transform 不会被固化进图里（旧实现的经典症状）
    await page.locator('.mermaid-bar [data-act="in"]').click();
    await page.locator('.mermaid-bar [data-act="in"]').click();
    await expect(page.locator('.mermaid-bar .mb-zoom')).not.toHaveText('100%');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('.mermaid-bar [data-act="png"]').click(),
    ]);

    expect(download.suggestedFilename()).toMatch(/^mermaid-\d+\.png$/);
    const png = await downloadBytes(download);

    // PNG 魔数：旧实现在这里根本没有文件，用户点了只会看到「什么也没发生」
    expect(png.length).toBeGreaterThan(1000);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // IHDR 里的宽高（big-endian uint32，偏移 16/20）
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    // 2 倍分辨率，且单边不超过 8192
    expect(Math.max(width, height)).toBeLessThanOrEqual(8192);

    await expect(page.locator('.toast.ok', { hasText: '已导出 PNG 图片' })).toBeVisible();
    expectNoErrors(errors);
  });

  test('全屏工具条里的两个导出按钮走同一条链路', async ({ page }) => {
    const errors = collectErrors(page);

    await page.locator('.mermaid-stage svg').dblclick();
    const overlay = page.locator('.mermaid-fullscreen');
    await expect(overlay).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      overlay.locator('.mfs-btn', { hasText: '导出 SVG' }).click(),
    ]);
    const svg = (await downloadBytes(download)).toString('utf8');
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    const rootTag = /<svg\b[^>]*>/.exec(svg)?.[0] ?? '';
    expect(rootTag).not.toContain('transform');

    expectNoErrors(errors);
  });
});
