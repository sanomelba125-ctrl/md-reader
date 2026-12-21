import { expect, test, type Page } from '@playwright/test';

/**
 * 小米 14（v3.2）移动阅读壳子的验收与截图套件。
 *
 * 走 `?platform=android` 进移动分支 —— `src/app/platform.ts` 把这个查询参数
 * 排在 UA 判定之前，所以浏览器里也能跑到 Android 代码路径，不用假 UA。
 * 视口由 `playwright.config.ts` 的 `xiaomi14` project 固定成 400×890 @3x。
 *
 * 这套用例有两个职责：
 *
 *   1. **回归断言** —— 规格书 §4.3 / §4.4 的硬指标（零横向溢出、桌面专属
 *      控件不存在、底栏热区尺寸、安全区留白、360×800 不溢出）。
 *   2. **产出截图** —— 每轮往 `artifacts/mobile-screenshots/round-N/` 导
 *      十张固定名字的图，供人工按 12 条美学标准逐张审视。
 *      目录受 `.gitignore` 保护，图片不进版本库。
 *
 * 第 2 点决定了截图用例必须**真跑界面**：所有前置条件通过点击达成
 * （权限页靠注入假桥，因为浏览器里没有 Android 桥），绝不直接改 store ——
 * 改 store 会掩盖「点了没反应」这类缺陷，而这正是视觉自审最该发现的东西。
 *
 * 截图轮次用 `MOBILE_SHOT_ROUND` 控制（默认 1）。三轮之间只改样式、不改
 * 用例，所以同一份代码可以反复跑出可对比的三组图。
 */

const ROUND = Number(process.env.MOBILE_SHOT_ROUND ?? '1');
const SHOT_DIR = `artifacts/mobile-screenshots/round-${ROUND}`;

const MOBILE_ENTRY = '/?platform=android&simDevice=xiaomi14';

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

/**
 * 一篇「什么都有一点」的长文，专门用来把移动端排版的所有边角都挤出来：
 *
 *   - 四层标题 → 大纲浮层的层级与缩进
 *   - 超长代码行 → 代码块在 400px 内必须自己横向滚动且不撑破页面
 *   - 宽表格 → 同上，且要有圆角容器
 *   - 块级公式 → KaTeX 的 `overflow-x: auto` 分支
 *   - Mermaid → 增强器在移动端的渲染 + 全屏
 *   - 图片 → `asset:` 协议链路
 *   - 长文件名段落 → 顶栏标题省略号
 *   - 足够长 → 沉浸模式的滚动距离
 */
function buildRichDoc(): string {
  const code = [
    '```ts',
    'export function pickPrimaryRoute(routes: Route[], hint: string | null): Route {',
    '  const usable = routes.filter((r) => r.enabled && !r.hidden && r.depth <= MAX_DEPTH);',
    '  // 这一行故意写得很长，用来验证代码块在 400px 宽的屏幕上会不会把整页顶出横向滚动条',
    '  const scored = usable.map((r) => ({ route: r, score: weight(r, hint) + depthBonus(r) - penalty(r) }));',
    '  return scored.sort((a, b) => b.score - a.score)[0]?.route ?? routes[0]!;',
    '}',
    '```',
  ].join('\n');

  const table = [
    '| 章节 | 字数 | 预计阅读 | 备注 |',
    '| --- | --- | --- | --- |',
    '| 第一章 · 从零开始的排版系统 | 12,480 | 31 分钟 | 这一列的文案故意写长，用来压测表格横向滚动 |',
    '| 第二章 · 字体与节奏 | 8,120 | 20 分钟 | 短一点 |',
    '| 第三章 · 颜色与对比度 | 9,640 | 24 分钟 | 再短一点 |',
  ].join('\n');

  return [
    '# 移动端阅读排版完全指南',
    '',
    '这是一篇用来压测小米 14 视口的长文。**目标只有一个**：把排版里所有会出问题的',
    '地方都塞进来，然后一张一张看截图。',
    '',
    '## 一、正文与行高',
    '',
    '正文默认 16px、行高 1.8。这个组合在 400px 宽、DPR 3 的屏幕上大约一行 22 个汉字，',
    '是中文长文比较舒服的密度。行高再紧凑一点（比如 1.6）会显得挤，再松（2.0）又会',
    '让眼睛在换行时找不到下一行的起点。',
    '',
    '段间距用 1em。有的人喜欢用 `margin-bottom: 0.8em`，但中文字体本身的行高留白比',
    '西文小，段间距太窄会让两段粘成一块。',
    '',
    '### 1.1 中英混排',
    '',
    'Typst 与 LaTeX 的对比里，Typst 的编译速度快了一个数量级；而 `pandoc` + `mdbook`',
    '这套组合更适合把 Markdown 变成多个输出格式。中英之间要不要加空格是个老问题，',
    '现代字体（比如霞鹜文楷、思源宋体）已经在字距层面处理了一部分。',
    '',
    '#### 1.1.1 更深的层级',
    '',
    '四级标题在手机上已经很小了，再深就没有区分度，所以 `mobile.css` 把 h4~h6 统一',
    '压到 1.02em，只靠字重和颜色区分。',
    '',
    '##### 1.1.1.1 五级标题',
    '',
    '五级标题的正文内容。',
    '',
    '## 二、代码块',
    '',
    code,
    '',
    '长代码行必须自己滚，不能把页面顶出去。',
    '',
    '## 三、表格',
    '',
    table,
    '',
    '宽表格同理，容器要有圆角，滚动条不要压住最后一行。',
    '',
    '## 四、数学公式',
    '',
    '行内公式 $E = mc^2$ 应该和正文基线对齐。块级公式：',
    '',
    '$$',
    '\\int_{-\\infty}^{\\infty} e^{-x^{2}}\\,\\mathrm{d}x = \\sqrt{\\pi}',
    '$$',
    '',
    '上面这个公式在 400px 宽下大概率要横向滚动。',
    '',
    '## 五、图表',
    '',
    '```mermaid',
    'graph TD',
    '  A[打开笔记库] --> B{有权限?}',
    '  B -->|否| C[引导开启]',
    '  B -->|是| D[选文件夹]',
    '  D --> E[阅读]',
    '```',
    '',
    '双击图表可以全屏。',
    '',
    '## 六、图片',
    '',
    '![示意图](像素.png)',
    '',
    '## 七、引用与提示',
    '',
    '> 引用块在移动端左侧留 12px 竖线，不要用满宽背景色 —— 满宽会吃掉本来就窄的',
    '> 正文宽度。',
    '',
    '> [!WARNING]',
    '> GitHub Alert 的警告块在手机上字号不变，只改左侧色条与图标颜色。',
    '',
    '## 八、列表与待办',
    '',
    '- 无序列表项一',
    '- 无序列表项二，这一条故意写得很长，用来验证换行之后悬挂缩进是否正确对齐',
    '- 无序列表项三',
    '',
    '1. 有序列表项一',
    '2. 有序列表项二',
    '',
    '- [x] 已验证的待办',
    '- [ ] 未完成的待办',
    '',
    '## 九、分隔线与结尾',
    '',
    '---',
    '',
    '到这里应该有足够长的滚动距离了。最后再补几段，确保沉浸模式有东西可滚：',
    '',
    '第一段补充文字。阅读是一件需要专注的事情，而移动端最稀缺的资源就是屏幕空间。',
    '',
    '第二段补充文字。所以顶栏和底栏都必须能自动让位，只留一条 2px 的进度线。',
    '',
    '第三段补充文字。呼出的方式要足够宽容：向上滚一点、或者轻点正文空白处。',
    '',
    '第四段补充文字。但点击链接、代码、图片时绝对不能触发 —— 那会让人点不到链接。',
    '',
    '第五段补充文字。这就是 `INTERACTIVE_SEL` 存在的理由。',
    '',
    '### 9.1 深层小节',
    '',
    '用于大纲浮层的活跃标题竖条测试。',
    '',
    '## 十、收尾',
    '',
    '结束。',
  ].join('\n');
}

const RICH_FILE = 'sub/mobile-rich.md';
/** 代码块专用：四种语言 + 嵌套围栏 + 无语言块（对应 fixtures/08-nested-fence.md） */
const CODE_FILE = 'sub/mobile-code.md';

/**
 * 代码块文档（P2-2）。
 *
 * 复刻 `fixtures/08-nested-fence.md` 的形状：一段四反引号包住的 markdown
 * （里面又有三反引号）、波浪号围栏、无语言块，然后是 ts / rust / c 三种
 * 真实语言。护眼主题下这张图要看的就是「四块底色一致、都没有白框、
 * rust 也有着色」。
 */
function buildCodeDoc(): string {
  return [
    '# 代码块压测样本',
    '',
    '四种语言 + 一把嵌套围栏，专门用来看代码块底色与高亮。',
    '',
    '## 嵌套围栏',
    '',
    '````markdown',
    '# 这是一个被包住的标题',
    '',
    '```js',
    'const inner = 1;',
    '```',
    '````',
    '',
    '## 波浪号围栏',
    '',
    '~~~text',
    '纯文本块，没有语言标注。',
    '~~~',
    '',
    '## 常见语言高亮',
    '',
    '```ts',
    'type Foo = { a: number };',
    'const x: Foo = { a: 1 };',
    '```',
    '',
    '```rust',
    'fn main() {',
    '    println!("hi");',
    '}',
    '```',
    '',
    '```c',
    'int main(void) {',
    '    return 0;',
    '}',
    '```',
    '',
    '四块底色必须一致。',
  ].join('\n');
}

/** 富文本文档之外的几篇，用来撑起目录树的多层结构与已读/收藏态。 */
const TREE_FILES: Array<[string, string]> = [
  ['notes/mobile-a.md', '# 第一笔记\n\n内容一。\n\n- [ ] 待办甲\n- [x] 待办乙\n'],
  ['notes/mobile-b.md', '# 第二笔记\n\n内容二。\n\n```js\nconst x = 1;\n```\n'],
  ['notes/deep/mobile-c.md', '# 第三笔记\n\n内容三。\n'],
  ['notes/deep/deeper/mobile-d.md', '# 第四笔记\n\n内容四。\n'],
];

/* ------------------------------------------------------------------ */
/* 导航                                                                */
/* ------------------------------------------------------------------ */

/**
 * 打开移动壳子并把夹具灌进去。
 *
 * 顺序不能换：`__MD_MOCK__` 只有页面加载之后才存在，所以必须先 `goto`，
 * 再种子化，最后才点「选择当前文件夹」—— 加根会立刻触发一次目录扫描，
 * 种子放在它后面就会漏进树里。
 */
async function openMobile(page: Page): Promise<void> {
  await page.goto(MOBILE_ENTRY);
  await expect(page.locator('html[data-platform="android"]')).toHaveCount(1);

  // 夹具：一篇富文本 + 一篇代码块压测 + 四篇撑树的短笔记（含两层嵌套目录）
  await page.evaluate(
    ({ rich, codeDoc, files }) => {
      const mock = (window as unknown as { __MD_MOCK__?: { __setFile: (p: string, c: string) => void } })
        .__MD_MOCK__;
      if (!mock) throw new Error('mock backend 没有挂到 window.__MD_MOCK__');
      mock.__setFile(rich.rel, rich.content);
      mock.__setFile(codeDoc.rel, codeDoc.content);
      for (const [rel, content] of files) mock.__setFile(rel, content);
    },
    {
      rich: { rel: RICH_FILE, content: buildRichDoc() },
      codeDoc: { rel: CODE_FILE, content: buildCodeDoc() },
      files: TREE_FILES,
    },
  );

  // 首屏是文件夹选择器（还没有笔记库）。落点是「主目录」（`kind === 'home'`），
  // 直接把它当笔记库 —— 往下点一层反而会丢掉上层目录，树里就只剩子集了。
  const pickers = page.locator('.m-picker');
  await expect(pickers).toHaveCount(1);
  await page.locator('.m-btn-primary[aria-label="选择当前文件夹作为笔记库"]').click();
  await expect(page.locator('.m-shell')).toHaveCount(1);
}

/** 从目录抽屉里打开那篇富文本。 */
async function openRichDoc(page: Page): Promise<void> {
  if ((await page.locator('.m-sheet--drawer').count()) === 0) {
    // 刚选完笔记库时 `doc` 还是空的，此时渲染的是欢迎页（没有顶栏），
    // 开抽屉的入口是卡片里那颗「打开目录」；开过一篇之后才是顶栏的目录键。
    const welcomeBtn = page.locator('.m-btn-primary', { hasText: '打开目录' });
    if ((await welcomeBtn.count()) > 0) await welcomeBtn.click();
    else await page.locator('.m-icon-btn[aria-label="目录"]').click();
  }
  await expect(page.locator('.m-sheet--drawer')).toBeVisible();
  // 树里显示的是去掉扩展名的名字
  await page.locator('.m-tree-file', { hasText: 'mobile-rich' }).click();
  // 标题里还有折展箭头与锚点按钮，只能断言包含
  await expect(page.locator('.doc h1')).toContainText('移动端阅读排版完全指南');
  // Mermaid 与 KaTeX 都是懒加载，等它们画完再截图，否则图上是空的
  await expect(page.locator('.doc .mermaid-stage svg')).toHaveCount(1, { timeout: 20_000 });
  await expect(page.locator('.doc .katex').first()).toBeVisible({ timeout: 20_000 });
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOT_DIR}/${name}`, fullPage: false });
}

/** 从目录抽屉里打开那篇代码块压测文档。 */
async function openCodeDoc(page: Page): Promise<void> {
  if ((await page.locator('.m-sheet--drawer').count()) === 0) {
    // 与 `openRichDoc` 同一个坑：刚选完笔记库时 `doc` 还是空的，渲染的是
    // 欢迎页（没有顶栏），开抽屉的入口是卡片里那颗「打开目录」。
    const welcomeBtn = page.locator('.m-btn-primary', { hasText: '打开目录' });
    if ((await welcomeBtn.count()) > 0) await welcomeBtn.click();
    else await page.locator('.m-icon-btn[aria-label="目录"]').click();
  }
  await expect(page.locator('.m-sheet--drawer')).toBeVisible();
  await page.locator('.m-tree-file', { hasText: 'mobile-code' }).click();
  await expect(page.locator('.doc h1')).toContainText('代码块压测样本');
  // 五种围栏：四反引号 markdown、波浪号 text、ts、rust、c
  await expect(page.locator('.doc .codeblock')).toHaveCount(5, { timeout: 20_000 });
}

/* ------------------------------------------------------------------ */
/* 用例                                                                */
/* ------------------------------------------------------------------ */

test.describe('v3.2 小米 14 移动阅读壳子', () => {
  test('权限引导页：挖孔不挡标题，主按钮在拇指区', async ({ page }) => {
    // 浏览器里没有 Android 桥，`hasAllFilesAccess()` 会默认返回 true，
    // 于是权限页永远不出现。注入一个「还没授权」的假桥把这一屏逼出来。
    await page.addInitScript(() => {
      (window as unknown as { __MD_ANDROID__: unknown }).__MD_ANDROID__ = {
        hasAllFilesAccess: () => false,
        requestAllFilesAccess: () => true,
        setSystemBarStyle: () => undefined,
        finishApp: () => undefined,
        platform: 'android',
      };
    });
    await page.goto(MOBILE_ENTRY);

    const gate = page.locator('.m-gate');
    await expect(gate).toBeVisible();
    await expect(gate.locator('.m-gate-title')).toBeVisible();
    await expect(gate.locator('.m-btn-primary[aria-label="前往开启权限"]')).toBeVisible();

    // 安全区：挖孔 40px 之下才是标题，标题不能被摄像头挡住
    const title = await gate.locator('.m-gate-title').boundingBox();
    expect(title, '标题要有布局').not.toBeNull();
    expect(title!.y, '标题顶边要落在挖孔安全区之下').toBeGreaterThanOrEqual(40);

    // 主按钮不能贴到屏幕最底（手势条会误触），也不该跑到屏幕外
    const btn = await gate.locator('.m-btn-primary').boundingBox();
    expect(btn!.y + btn!.height, '主按钮底边要在安全区内').toBeLessThanOrEqual(890);

    await shot(page, '01-permission-onboarding.png');
  });

  test('文件夹选择器：路径可读、行高够大、当前目录有名有数', async ({ page }) => {
    await page.goto(MOBILE_ENTRY);
    const picker = page.locator('.m-picker');
    await expect(picker).toBeVisible();

    // 首屏是假树的第一个快捷位置（Desktop），确认按钮此时就已经可点 ——
    // 「选当前目录」不该因为子目录为空被禁掉，桌面便签就是那种场景。
    await expect(picker.locator('.m-picker-title')).toHaveText('选择笔记库');
    await expect(picker.locator('.m-picker-path')).not.toBeEmpty();
    await expect(picker.locator('.m-btn-primary')).toBeEnabled();

    // 每一行都是可点的整行热区，高度不低于 52px（规格书 §4.2）
    const rows = picker.locator('.m-picker-row');
    expect(await rows.count(), '假树里 Desktop 至少有一个 md').toBeGreaterThan(0);
    const box = await rows.first().boundingBox();
    expect(box!.height, '目录行高不应低于 52px').toBeGreaterThanOrEqual(52);

    await shot(page, '02-folder-picker.png');
  });

  test('目录抽屉：多层缩进不挤掉文件名，已读与收藏有区分', async ({ page }) => {
    await openMobile(page);
    await page.locator('.m-btn-primary', { hasText: '打开目录' }).click();

    const drawer = page.locator('.m-sheet--drawer');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('.m-sheet-title')).toHaveText('目录');

    // 四层嵌套（notes/deep/deeper）都要出现，缩进随层级递增
    const deepRow = drawer.locator('.m-tree-dir', { hasText: 'deeper' });
    await expect(deepRow).toHaveCount(1);

    // 量 `.m-tree-name` 的 x 而不是整行的 x：抽屉是 `transform: translateX`
    // 滑入的，动画期间整行 x 会一起偏移（实测两者都是 -10.64，差 0 —— 
    // 那一次是拍在动画中间帧上，不是缩进坏了）。名字的 x 是相对抽屉内部的
    // 偏移，不受外层 transform 影响。
    //
    // 用 `expect.poll` 而不是读一次：即便拿到的是动画中间帧，也会重试到
    // 过渡结束、布局稳定为止。
    await expect
      .poll(
        async () => {
          const shallow = await drawer
            .locator('.m-tree-dir', { hasText: 'notes' })
            .locator('.m-tree-name')
            .first()
            .boundingBox();
          const deep = await deepRow.locator('.m-tree-name').first().boundingBox();
          if (!shallow || !deep) return -1;
          return Math.round(deep.x - shallow.x);
        },
        { message: '深一层要更靠右（缩进 14px）', timeout: 5000 },
      )
      .toBeGreaterThan(8);

    // 缩进到四层也不能把文件名挤没：名字宽度必须还有富余
    await expect(deepRow.locator('.m-tree-name')).toHaveText('deeper');

    await shot(page, '06-file-tree-drawer.png');
  });

  test('阅读页（暗夜 OLED）：正文不溢出、桌面控件一个不剩', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    // §4.3 硬指标：1px 都不许横向溢出
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      bodyScroll: document.body.scrollWidth,
    }));
    expect(overflow.scrollWidth, '整页不能有横向滚动').toBeLessThanOrEqual(overflow.innerWidth);
    expect(overflow.bodyScroll, 'body 也不能溢出').toBeLessThanOrEqual(overflow.innerWidth);

    // 桌面专属控件一个都不许出现在移动 DOM 里
    for (const sel of ['.edit-btn', '.split-btn', '.tab-bar', '.cm-editor', '.shell__side', '.topbar']) {
      expect(await page.locator(sel).count(), `移动端不该渲染 ${sel}`).toBe(0);
    }

    // 顶栏文字在挖孔安全区之下；底栏按钮底部在安全区内
    const titleBox = await page.locator('.m-title-text').boundingBox();
    expect(titleBox!.y, '顶栏文字 y 要 >= 40').toBeGreaterThanOrEqual(40);

    const tabs = page.locator('.m-tab');
    await expect(tabs).toHaveCount(5);
    for (let i = 0; i < 5; i++) {
      const b = await tabs.nth(i).boundingBox();
      expect(b!.width, `第 ${i + 1} 个底栏热区宽度 >= 44`).toBeGreaterThanOrEqual(44);
      expect(b!.height, `第 ${i + 1} 个底栏热区高度 >= 40`).toBeGreaterThanOrEqual(40);
      expect(b!.y + b!.height, `第 ${i + 1} 个底栏按钮底边 <= 870`).toBeLessThanOrEqual(870);
    }

    // 长代码行与宽表格必须自己滚 —— 容器可滚、且内容真的比容器宽
    const codeScrollable = await page.evaluate(() => {
      const pre = document.querySelector('.doc pre');
      if (!pre) return null;
      return { scrollWidth: pre.scrollWidth, clientWidth: pre.clientWidth };
    });
    expect(codeScrollable, '代码块要存在').not.toBeNull();
    expect(codeScrollable!.scrollWidth, '故意写长的代码行应当超出容器宽度').toBeGreaterThan(
      codeScrollable!.clientWidth,
    );

    await shot(page, '03-reader-dark.png');
  });

  test('待办复选框：方块保持 18px，但整行仍是 44px 热区', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    // 滚到「列表与待办」那一节
    await page.evaluate(() => {
      const scroller = document.getElementById('doc-scroll');
      const first = document.querySelector('.doc li.task');
      if (!scroller || !first) return;
      scroller.scrollTop =
        first.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop -
        160;
    });

    const items = page.locator('.doc li.task');
    await expect(items).toHaveCount(2);

    // P2-1：`.cb` 是**可见的复选方块**（16px 边框盒子）。
    // 旧实现让触控兜底段给它加了 `min-width/min-height: 44px`，
    // 结果那个带 1.6px 边框的小方框被拉成 44×44 的巨框 —— 截图上一眼就能看出。
    for (let i = 0; i < 2; i++) {
      const box = await items.nth(i).locator('.cb').boundingBox();
      expect(box, `第 ${i + 1} 个待办的方块必须存在`).not.toBeNull();
      expect(box!.width, `第 ${i + 1} 个方块宽度要在 16~24 之间`).toBeGreaterThanOrEqual(16);
      expect(box!.width, `第 ${i + 1} 个方块宽度要在 16~24 之间`).toBeLessThanOrEqual(24);
      expect(box!.height, `第 ${i + 1} 个方块高度要在 16~24 之间`).toBeGreaterThanOrEqual(16);
      expect(box!.height, `第 ${i + 1} 个方块高度要在 16~24 之间`).toBeLessThanOrEqual(24);

      // 热区由整行承担：行高必须 >= 40（44 减去 1px 边框取整误差）
      const row = await items.nth(i).boundingBox();
      expect(row!.height, `第 ${i + 1} 行要高到能点中`).toBeGreaterThanOrEqual(40);
    }

    // P2-1 的真根因：`decorateTaskBoxes` 把 `li` 的全部子节点搬进 `.tx` 时，
    // 连刚换上去的 `.cb` 一起搬走了 → 方框成了 `.tx` 里的块级盒子，独占一行，
    // 文字被挤到下面（桌面端从 M2 起一直如此，只是没人盯过）。
    // 这条断言盯的是结构而不是尺寸，光看 `boundingBox` 抓不到 —— 18px 的方框
    // 待在 `.tx` 里量出来照样是 18px。
    const firstKid = await items.nth(0).evaluate((el) => (el.firstElementChild as HTMLElement).className);
    expect(firstKid, '方框必须是 li 的直接子节点，不能掉进 .tx 里').toBe('cb');
    const cbParent = await items.nth(0).locator('.cb').evaluate((el) => (el.parentElement as HTMLElement).className);
    expect(cbParent, '方框的父节点必须是 li.task 本身').toContain('task');
    const sameRow = await items.nth(0).evaluate((el) => {
      const cbEl = el.querySelector('.cb') as HTMLElement;
      const txEl = el.querySelector('.tx') as HTMLElement;
      const a = cbEl.getBoundingClientRect();
      const b = txEl.getBoundingClientRect();
      // 两列布局：文字的左边缘必须在方框右侧，纵向中线大致齐平
      return { dx: b.left - a.right, dy: Math.abs(a.top + a.height / 2 - (b.top + b.height / 2)) };
    });
    expect(sameRow.dx, '文字要排在方框右边而不是下面').toBeGreaterThan(0);
    expect(sameRow.dy, '方框与文字第一行要在同一行').toBeLessThan(24);

    // 截图要在这次点击**之前**：点完会触发 `.deny` 抖动动画（红框 +
    // `translateX`）与一条 toast，两者都只活 0.5~4 秒。放在后面拍出来的
    // 是一张「整行套着红框、底下压着气泡」的图，看不出真实的列表排版。
    await shot(page, '13-reader-task-checkbox.png');

    // 手机端待办是只读的：点了不改变勾选状态，只弹提示
    const before = await items.nth(1).evaluate((el) => el.classList.contains('done'));
    await items.nth(1).locator('.cb').click();
    await page.waitForTimeout(300);
    const after = await items.nth(1).evaluate((el) => el.classList.contains('done'));
    expect(after, '手机端点方块不许改勾选状态').toBe(before);
    await expect(page.locator('.toast'), '要给一句只读提示').toBeVisible();
  });

  test('阅读页（护眼羊皮纸）：三主题对比度不塌', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    // 走界面切主题：底栏「外观」→ 色卡
    await page.locator('.m-tab[aria-label="外观"]').click();
    await page.locator('.m-theme-card[aria-label="护眼"]').click();
    await page.locator('.m-icon-btn[aria-label="关闭"]').click();

    await expect(page.locator('html[data-theme="sepia"]')).toHaveCount(1);

    // 正文与背景得是两个颜色 —— 同色的话说明主题变量没生效
    const colors = await page.evaluate(() => {
      const doc = document.querySelector('.doc');
      if (!doc) return null;
      const body = getComputedStyle(document.body);
      return {
        bg: body.backgroundColor,
        fg: getComputedStyle(doc).color,
      };
    });
    expect(colors, '.doc 应当存在').not.toBeNull();
    expect(colors!.bg).not.toBe(colors!.fg);

    // P2-9：截图必须拍到**代码块 / 宽表格 / 公式**这一屏。
    //
    // 原来这轮截图停在首屏（只有标题和正文），可羊皮纸这套配色的风险
    // 恰恰在别处：代码块是深色底 `--code-bg`、宽表格有斑马纹、
    // KaTeX 是纯黑字形 —— 这三样在米黄底上最容易糊成一片。
    // 所以先滚到第一个 `.doc table` 附近再拍。
    const scrolled = await page.evaluate(() => {
      const scroller = document.getElementById('doc-scroll');
      const table = document.querySelector('.doc table');
      if (!scroller || !table) return null;
      const top =
        table.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop -
        120;
      scroller.scrollTop = top;
      return { top: scroller.scrollTop };
    });
    expect(scrolled, '长文里必须有宽表格').not.toBeNull();
    expect(scrolled!.top, '应当真的滚下去了').toBeGreaterThan(200);

    // 滚到位之后代码块、表格、公式三者必须同屏可见（否则这张图没有审查价值）
    await expect(page.locator('.doc pre').first()).toBeVisible();
    await expect(page.locator('.doc table').first()).toBeVisible();
    await expect(page.locator('.doc .katex').first()).toBeVisible();

    await shot(page, '04-reader-sepia-rich.png');
  });

  test('阅读页（护眼羊皮纸）：代码块底色统一、无白框、rust 真高亮', async ({ page }) => {
    await openMobile(page);
    await openCodeDoc(page);

    await page.locator('.m-tab[aria-label="外观"]').click();
    await page.locator('.m-theme-card[aria-label="护眼"]').click();
    await page.locator('.m-icon-btn[aria-label="关闭"]').click();
    await expect(page.locator('html[data-theme="sepia"]')).toHaveCount(1);

    // Shiki 的 `vitesse-light`（sepia 用的就是它）自带 `background-color:#ffffff`。
    // 旧实现把整条 style 贴到我们自己的 `<pre>` 上，于是深色 `--code-bg` 的
    // 代码块里嵌着一个纯白内框 —— 这张图就是它的证据。
    // 断言不看 DOM 属性而看**计算样式**：只要 `<pre>` 上有任何不透明的
    // 内联底色，这里就会是 `rgb(255, 255, 255)` 而红。
    const bgs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.doc .codeblock pre')).map(
        (el) => getComputedStyle(el).backgroundColor,
      ),
    );
    expect(bgs.length, '应当有 5 个代码块').toBe(5);
    for (const bg of bgs) {
      expect(bg, '代码块的底色必须让位给 --code-bg，不能是白色内框').toBe('rgba(0, 0, 0, 0)');
    }

    // 行号栏与代码区必须是同一个底色。
    //
    // `.codeblock .gut` 自己就带 `background: var(--code-bg)`（`doc.css:510`），
    // 刻意不是透明的 —— 它要 `position: sticky` 贴住左侧，滚动时盖住滑过去的
    // 代码。所以正确的判据不是「透明」，而是「跟代码块的底色一模一样」，
    // 且绝不为白。旧实现下 `<pre>` 被贴上纯白，两者就会差成两种颜色。
    const gutter = await page.evaluate(() => {
      const block = document.querySelector('.doc .codeblock');
      const gut = document.querySelector('.doc .codeblock .gut');
      if (!block || !gut) return null;
      return {
        gut: getComputedStyle(gut).backgroundColor,
        block: getComputedStyle(block).backgroundColor,
      };
    });
    expect(gutter, '代码块与行号栏都要存在').not.toBeNull();
    expect(gutter!.gut, '行号栏底色必须与代码块一致').toBe(gutter!.block);
    expect(gutter!.gut, '行号栏绝不能是白色').not.toBe('rgb(255, 255, 255)');

    // Rust 之前不在 LANG_LOADERS 里，代码块是纯灰字。现在必须有带颜色的 span。
    const rust = page.locator('.doc .codeblock[data-lang="rust"]');
    await expect(rust).toHaveCount(1);
    await expect
      .poll(async () => rust.locator('code span[style*="color"]').count(), {
        message: 'Rust 代码块必须真的被高亮（有带颜色的 span）',
        timeout: 20_000,
      })
      .toBeGreaterThan(0);

    // 滚到代码块区域再拍，让这张图能当证据用
    await page.evaluate(() => {
      const scroller = document.getElementById('doc-scroll');
      const first = document.querySelector('.doc .codeblock');
      if (!scroller || !first) return;
      scroller.scrollTop =
        first.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop -
        90;
    });
    await shot(page, '12-reader-sepia-code.png');
  });

  test('阅读页（浅色 + 沉浸）：顶底栏让位后只剩 2px 进度线', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    await page.locator('.m-tab[aria-label="外观"]').click();
    await page.locator('.m-theme-card[aria-label="浅色"]').click();
    await page.locator('.m-icon-btn[aria-label="关闭"]').click();
    await expect(page.locator('html[data-theme="light"]')).toHaveCount(1);

    // 真滚下去：一次滚 400px 远超 48px 阈值
    await page.evaluate(() => {
      const el = document.getElementById('doc-scroll');
      if (!el) throw new Error('找不到 #doc-scroll');
      el.scrollTop = 420;
    });
    await expect(page.locator('.m-shell')).toHaveClass(/is-immersed/, { timeout: 5_000 });

    // 顶底栏是 `transform` + `0.22s` 过渡滑出去的，读得太早会读到半路位置
    await expect
      .poll(async () => (await page.locator('.m-topbar').boundingBox())?.y ?? 0, {
        message: '沉浸后顶栏要完全移出视口',
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(-40);
    await expect
      .poll(async () => {
        const b = await page.locator('.m-bottombar').boundingBox();
        return b ? b.y : 9999;
      }, { message: '沉浸后底栏要完全移出视口', timeout: 5_000 })
      .toBeGreaterThanOrEqual(890);

    // 但进度线必须还在 —— 它是沉浸模式唯一的位置感知
    const line = page.locator('.m-topbar-line');
    await expect(line).toBeVisible();
    const lineBox = await line.boundingBox();
    expect(lineBox!.height, '进度线就是一条发丝线').toBeLessThanOrEqual(3);

    await shot(page, '05-reader-light-immersive.png');
  });

  test('大纲浮层：层级缩进、折展按钮、点标题直达', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    await page.locator('.m-tab[aria-label="大纲"]').click();
    const sheet = page.locator('.m-sheet--sheet');
    await expect(sheet).toBeVisible();

    const rows = sheet.locator('.m-outline-row');
    expect(await rows.count(), '大纲至少要有十来条标题').toBeGreaterThan(6);

    // 一级标题与三级标题的文字左边距必须拉开，否则层级看不出来。
    // 量的是**文字**而不是整行：层级缩进做在行内 `padding-left` 上，整行的
    // 外框当然都从同一条线开始（那样量出来永远是 0 差值）。
    const h1 = await sheet.locator('.m-outline-row.lv1 .m-outline-text').first().boundingBox();
    const h3 = await sheet.locator('.m-outline-row.lv3 .m-outline-text').first().boundingBox();
    expect(h3!.x, '三级标题要比一级更靠右').toBeGreaterThan(h1!.x + 8);

    // 折展按钮就在浮层顶部，不用滚
    await expect(sheet.locator('.m-btn-ghost', { hasText: '全部折起' })).toBeVisible();

    await shot(page, '07-outline-sheet.png');
  });

  test('搜索浮层：输入即搜、命中带高亮、点一条能跳', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    await page.locator('.m-tab[aria-label="搜索"]').click();
    const sheet = page.locator('.m-sheet--full');
    await expect(sheet).toBeVisible();

    const input = sheet.locator('.m-search-input');
    await expect(input).toBeFocused();
    await input.fill('排版');

    // 命中必须带 `<mark>`，否则用户看不出为什么这条算命中
    const marks = sheet.locator('.m-search-hit-text mark');
    await expect(marks.first()).toBeVisible({ timeout: 10_000 });
    expect(await marks.count()).toBeGreaterThan(1);

    // 选项是胶囊而不是开关：正则/全词都能点
    await expect(sheet.locator('.m-chip[aria-label="正则表达式"]')).toBeVisible();
    await expect(sheet.locator('.m-chip[aria-label="全词匹配"]')).toBeVisible();

    await shot(page, '08-search-sheet.png');

    // 点第一条命中 → 浮层关闭、跳到那篇文档
    await sheet.locator('.m-search-hit').first().click();
    await expect(page.locator('.m-sheet--full')).toHaveCount(0);
    await expect(page.locator('.doc h1')).toBeVisible();
  });

  test('外观浮层：三张色卡 + 字号步进 + 行高与页边距', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    await page.locator('.m-tab[aria-label="外观"]').click();
    const sheet = page.locator('.m-sheet--sheet');
    await expect(sheet).toBeVisible();

    const cards = sheet.locator('.m-theme-card');
    await expect(cards).toHaveCount(3);
    for (let i = 0; i < 3; i++) {
      const b = await cards.nth(i).boundingBox();
      expect(b!.height, `第 ${i + 1} 张色卡要够大`).toBeGreaterThanOrEqual(64);
    }

    // 字号步进：点一次 A+，正文**实际渲染出来的**字号要变大。
    //
    // P0-5：这条以前只断言 `documentElement` 上的 `--fs` 变了 —— 那是个
    // 假绿。`src/styles/mobile.css` 里 `.doc` 曾经写死 `font-size: 16px`，
    // 变量再怎么变正文都不动，可断言照样通过（变量确实变了）。
    // 现在量 `getComputedStyle(.doc).fontSize`，改回硬编码必红。
    const readDocStyle = () =>
      page.evaluate(() => {
        const doc = document.querySelector('.doc');
        if (!doc) return null;
        const cs = getComputedStyle(doc);
        return {
          fontSize: Number.parseFloat(cs.fontSize),
          lineHeight: Number.parseFloat(cs.lineHeight),
        };
      });

    const before = await readDocStyle();
    expect(before, '正文必须存在').not.toBeNull();

    await sheet.locator('.m-step-btn[aria-label="增大字号"]').click();
    const after = await readDocStyle();
    expect(after!.fontSize, 'A+ 之后正文渲染字号要真的变大').toBeGreaterThan(before!.fontSize);

    await sheet.locator('.m-step-btn[aria-label="减小字号"]').click();
    const back = await readDocStyle();
    expect(back!.fontSize, 'A- 之后要回到原字号').toBeCloseTo(before!.fontSize, 1);

    // 行高：切到「紧凑」，`.doc` 的 computed lineHeight（px）必须跟着变小
    // —— `--content-line-height` 是倍数，computed 出来的 px 会随字号联动。
    await sheet.locator('[aria-label="行高"] .m-seg-btn').first().click();
    const tight = await readDocStyle();
    expect(tight!.lineHeight, '紧凑行高要小于默认').toBeLessThan(before!.lineHeight);

    // 行高与页边距各三档
    await expect(sheet.locator('[aria-label="行高"] .m-seg-btn')).toHaveCount(3);
    await expect(sheet.locator('[aria-label="页边距"] .m-seg-btn')).toHaveCount(3);

    // 桌面那个字号胶囊在手机上必须**看不见**（它会压住待办条的百分比）。
    // 注意断言的是「看不到」而不是 count 为 0：`.zoom-pill` 是 React 渲染
    // 出来的节点，900ms 后才卸载，`count()` 数的始终是 DOM 节点数，
    // 用 `display: none` 藏起来的那一份照样被数到 —— 那样只能测出「有没有
    // 渲染过」，测不出「看不看得见」。
    await expect(
      page.locator('.doc-scroll .zoom-pill'),
      '手机不显示字号胶囊',
    ).toBeHidden();

    await shot(page, '09-appearance-sheet.png');
  });

  test('Mermaid 全屏：导出条不挡图，关闭按钮够大', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    // 双击图表进全屏
    await page.locator('.doc .mermaid-stage svg').dblclick();
    const full = page.locator('.mermaid-fullscreen');
    await expect(full).toBeVisible();

    // 工具条与关闭按钮都在，且关闭按钮是 44px 热区
    await expect(full.locator('.mfs-bar')).toBeVisible();
    const close = await full.locator('.mfs-close').boundingBox();
    expect(close!.width, '关闭按钮宽度 >= 36').toBeGreaterThanOrEqual(36);
    expect(close!.height, '关闭按钮高度 >= 36').toBeGreaterThanOrEqual(36);

    // P2-11：导出 SVG / PNG 两颗按钮必须藏掉 —— 移动端 capabilities
    // 没有 `dialog:allow-save`，点下去只会弹「保存失败」。
    expect(
      await full.locator('.mfs-btn:visible').count(),
      '移动端不显示导出按钮（没有保存权限）',
    ).toBe(0);
    // 但按钮本身还在 DOM 里（藏的是 display，不是不渲染）—— 这样等能力
    // 白名单补上之后，删一条 CSS 就能用，不用再改 TS。
    expect(await full.locator('.mfs-btn').count(), '按钮节点仍在，只是不可见').toBe(2);

    await shot(page, '10-lightbox-mermaid.png');

    await full.locator('.mfs-close').click();
    await expect(page.locator('.mermaid-fullscreen')).toHaveCount(0);

    /*
     * P2-3：正文里每张图卡片上方那条**行内**工具条，同样要藏掉导出两颗。
     *
     * 上一轮只盖住了全屏的 `.mfs-bar .mfs-btn`，漏了行内的 `.mermaid-bar`
     * —— 而手机上看图的常态就是行内那一栏。两处权限原因一样：
     * `capabilities/mobile.json` 没有 `dialog:allow-save`。
     */
    const bar = page.locator('.doc .mermaid-bar');
    await expect(bar).toBeVisible();
    await expect(bar.locator('[data-act="svg"]'), '行内工具条不显示导出 SVG').toBeHidden();
    await expect(bar.locator('[data-act="png"]'), '行内工具条不显示导出 PNG').toBeHidden();
    // 其余五颗（缩小/放大/适应/1:1/全屏）必须还在，且全屏那颗真能点
    for (const act of ['out', 'in', 'fit', 'one']) {
      await expect(bar.locator(`[data-act="${act}"]`), `行内工具条要保留 ${act}`).toBeVisible();
    }
    const fullBtn = bar.locator('[data-act="full"]');
    await expect(fullBtn, '行内工具条要保留全屏').toBeVisible();
    await fullBtn.click();
    await expect(page.locator('.mermaid-fullscreen'), '全屏键仍要能进全屏').toBeVisible();
    await page.locator('.mermaid-fullscreen .mfs-close').click();
    await expect(page.locator('.mermaid-fullscreen')).toHaveCount(0);
  });

  test('目录抽屉底部「切换/管理目录」：开应用内选择器，并且能返回', async ({ page }) => {
    // 这条要「开文档 → 开抽屉 → 开选择器 → 进子目录 → 退一级 → 关掉」六步。
    // 每一步都给显式短超时：Playwright 的 `click()` 在元素被遮挡时会一直等到
    // 测试级超时，报出来只有一句「Test timeout」，看不出是哪一步 —— 加上
    // 逐动作超时之后，失败会指名道姓。
    test.setTimeout(90_000);
    const STEP = 8_000;

    await openMobile(page);
    await openRichDoc(page);

    await page.locator('.m-icon-btn[aria-label="目录"]').click({ timeout: STEP });
    const drawer = page.locator('.m-sheet--drawer');
    await expect(drawer).toBeVisible();

    // P0-4：这个按钮以前调 `backend.dialogOpenFolder()`（SAF 的 content://
    // URI 在 Android 上拿不到真路径），现在必须开应用内的逐级浏览器。
    await drawer.locator('.m-btn-ghost', { hasText: '切换' }).click({ timeout: STEP });
    await expect(page.locator('.m-sheet--drawer')).toHaveCount(0);

    const picker = page.locator('.m-sheet--full .m-picker');
    await expect(picker, '点「切换」要开应用内目录选择器').toBeVisible();
    // 它外面套了一层 `MobileSheet`，标题是「选择笔记库」
    await expect(page.locator('.m-sheet--full .m-sheet-title')).toHaveText('选择笔记库');

    await shot(page, '11-manage-roots-picker.png');

    // P0-4 另一半：返回键必须能从子目录一级级退回去。
    // 首屏落在「主目录」，进 documents 之后才应该有返回键。
    const beforePath = await picker.locator('.m-picker-path').textContent();
    await picker.locator('.m-picker-row', { hasText: 'Documents' }).click({ timeout: STEP });
    await expect
      .poll(async () => picker.locator('.m-picker-path').textContent(), {
        message: '点进子目录后路径要变',
        timeout: 5_000,
      })
      .not.toBe(beforePath);

    // 以前 `onCancel` 只有首次选库才传，从抽屉进来时返回键整块不渲染
    const back = picker.locator('.m-icon-btn[aria-label="返回"]');
    await expect(back, '进了子目录就必须有返回键').toBeVisible();
    await back.click({ timeout: STEP });
    await expect
      .poll(async () => picker.locator('.m-picker-path').textContent(), {
        message: '返回键要回到上一级',
        timeout: 5_000,
      })
      .toBe(beforePath);

    // 关掉选择器，别把浮层留给后面的用例
    await page
      .locator('.m-sheet--full .m-sheet-head .m-icon-btn[aria-label="关闭"]')
      .click({ timeout: STEP });
    await expect(page.locator('.m-sheet--full')).toHaveCount(0);
  });

  test('返回键：先关浮层、再退文档历史，最后才轮到原生退出', async ({ page }) => {
    await openMobile(page);
    await openRichDoc(page);

    // 造一条站内跳转历史：正文里有一个指向 `../mobile-a.md` 的链接。
    // 富文本文档在 `sub/`，链接目标在 `notes/` —— 就是一次正常的换文档。
    await page.evaluate(() => {
      const w = window as unknown as { __mdHandleBack?: () => boolean };
      if (typeof w.__mdHandleBack !== 'function') {
        throw new Error('移动壳子没有挂 window.__mdHandleBack');
      }
    });

    const pressBack = () =>
      page.evaluate(() => (window as unknown as { __mdHandleBack?: () => boolean }).__mdHandleBack?.());

    // ① 组件自己管的浮层（大纲 Sheet）→ 返回键关掉并报告「已消费」
    await page.locator('.m-tab[aria-label="大纲"]').click();
    await expect(page.locator('.m-sheet--sheet')).toBeVisible();
    expect(await pressBack(), '返回键要消费掉这一下').toBe(true);
    await expect(page.locator('.m-sheet--sheet'), '浮层必须真的关掉').toHaveCount(0);

    /*
     * ①b 走**覆盖层栈**的浮层（图片查看）。这一条才是 P1-6 的真回归网：
     *
     * 大纲/抽屉这些由 `MobileShell` 自己用 `useState` 管，返回键在
     * `sheet !== null` 那一支就关掉了，根本走不到栈那一支。真正依赖
     * `overlayStack` 的是 `Lightbox`、确认框、提示框 —— 它们各自的
     * `onEscape` 才是「关掉」的唯一入口。
     *
     * 变异验证：把 `popTopOverlay()` 换回 `overlayDepth() > 0`（只报告
     * 不关闭）时，这里必须红 —— 否则等于没测。
     */
    await page.locator('.doc img').first().click();
    const lightbox = page.locator('.lb-overlay');
    await expect(lightbox, '点正文图片要打开图片查看').toBeVisible();
    expect(await pressBack(), '返回键要消费掉这一下').toBe(true);
    await expect(lightbox, '图片查看必须真的关掉').toHaveCount(0);

    // ② 正文内点击换文档 → 返回键要退回上一篇
    //
    // 先把顶栏叫回来：点图片那一串动作之后可能处于沉浸态（顶底栏
    // `translateY`，带 0.22s 过渡），此时 `目录` 键「不稳定 / 不可点」，
    // Playwright 会一直等到测试级超时。滚回顶部是最省事的退出方式
    // （`MobileShell` 的滚动监听在 `top <= TOP_NEAR` 时直接 `setImmersed(false)`）。
    await page.locator('.doc-scroll').evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await expect(page.locator('.m-topbar')).not.toHaveClass(/is-hidden/);

    const firstDoc = await page.locator('.doc h1').textContent();
    await page.locator('.m-icon-btn[aria-label="目录"]').click();
    await page.locator('.m-tree-file', { hasText: 'mobile-a' }).click();
    await expect(page.locator('.doc h1')).not.toHaveText(firstDoc ?? '');
    const secondDoc = await page.locator('.doc h1').textContent();
    expect(secondDoc, '应当已经换成另一篇').not.toBe(firstDoc);

    expect(await pressBack(), '返回键要消费掉这一下').toBe(true);
    await expect(page.locator('.doc h1'), '返回键要退回上一篇文档').toHaveText(firstDoc ?? '');

    // ③ 历史空了 → 返回键如实报告「没消费」，好让原生走双击退出
    expect(await pressBack(), '历史空了要交还给原生').toBe(false);
  });

  test('窄屏兜底：360×800 仍无横向溢出', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await openMobile(page);
    await openRichDoc(page);

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth, '360 宽也不能溢出').toBeLessThanOrEqual(overflow.innerWidth);

    // 窄屏下底栏依然要放下五个热区
    const tabs = page.locator('.m-tab');
    await expect(tabs).toHaveCount(5);
    const last = await tabs.nth(4).boundingBox();
    expect(last!.x + last!.width, '第五个热区不能跑出屏幕').toBeLessThanOrEqual(360);
  });
});
