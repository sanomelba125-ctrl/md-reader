/**
 * 导出图片路径处理测试（第六轮 R6-2 ①③）。
 *
 * ## 这条测试要钉住什么
 *
 * 渲染期 `decorateImages` 为了能在 WebView 里显示本地图片，会把用户写的
 * 相对路径换成 asset 协议地址，并把原值存进 `data-raw-src`。导出时这份
 * HTML 会离开应用，**asset 地址在导出文件里没有任何意义**。
 *
 * 以前这里有两个真缺陷（都是用户能直接看到的）：
 *   1. 内嵌判定只写了 `/^asset:/`，而 Windows 上 `convertFileSrc()` 产出的是
 *      `http://asset.localhost/...` —— 于是「内嵌图片」开关打着一张开都没嵌，
 *      还照样弹「已导出独立 HTML」。
 *   2. 不内嵌时没人把 `data-raw-src` 还原回 `src`，导出的 HTML 里全是
 *      `http://asset.localhost/...`，换个目录打开就满篇破图。
 *
 * 由于这两个函数都不是 export（模块内部细节），测试通过 `doExport` 的
 * 可观测副作用来验证：mock backend 的 `exportSaveText` 收到什么 content。
 * 这样断言的是「用户真正拿到的文件内容」，而不是内部实现。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/* ---------------- 环境搭建 ---------------- */

/**
 * 记录调用参数的 backend 替身。
 *
 * 只实现导出链路会碰到的几个方法：其余（`docRead`、`uiGet` 等）由各个
 * 用例按需补，缺了就抛错 —— 比静默返回 undefined 更容易发现漏桩。
 */
interface SavedText {
  title: string;
  defaultName: string;
  ext: string;
  content: string;
}
interface SavedBinary {
  title: string;
  defaultName: string;
  ext: string;
  base64: string;
}
interface CopiedSource {
  title: string;
  defaultName: string;
  srcPath: string;
}

const calls = {
  text: [] as SavedText[],
  binary: [] as SavedBinary[],
  copy: [] as CopiedSource[],
};

/** 让 `exportSave*` 返回「用户点了保存」 */
let saveResult: { saved: boolean; path: string | null; bytes: number } = {
  saved: true,
  path: 'D:/out/x',
  bytes: 1,
};

const fakeBackend = {
  exportSaveText: async (a: SavedText) => {
    calls.text.push(a);
    return saveResult;
  },
  exportSaveBinary: async (a: SavedBinary) => {
    calls.binary.push(a);
    return saveResult;
  },
  exportCopySource: async (a: CopiedSource) => {
    calls.copy.push(a);
    return saveResult;
  },
  docRead: async () => ({ content: 'RAW', mtime: 1, hash: 'h', size: 3 }),
};

vi.mock('@/backend', () => ({
  get backend() {
    return fakeBackend;
  },
}));

/** toast 只记录，不渲染 */
const toasts: string[] = [];
vi.mock('@/components/toast', () => ({
  toast: {
    ok: (m: string) => toasts.push(`ok:${m}`),
    err: (m: string) => toasts.push(`err:${m}`),
    info: (m: string) => toasts.push(`info:${m}`),
    warn: (m: string) => toasts.push(`warn:${m}`),
  },
}));

/** 内容总线：测试里当作「已经渲染完」 */
vi.mock('@/render/contentBus', () => ({
  getActiveContent: () => null,
}));

/** 当前文档路径由每个用例设置 */
let currentPath = 'D:/notes/doc.md';
vi.mock('@/stores/doc', () => ({
  useDocStore: {
    getState: () => ({ doc: { path: currentPath } }),
  },
}));

/**
 * 造一个 `.doc` 容器。
 *
 * `doExport` 第一步就是 `document.querySelector('.doc')`，所以必须真的挂进
 * document，且 class 恰好是 `doc`。
 */
function mountDoc(html: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'doc';
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

/* ---------------- 剪贴板替身 ---------------- */

/**
 * `navigator.clipboard.write()` 收到的 text/html，逐条记进来。
 *
 * 复用同一个数组实例（`stubClipboard` 每次先清空），这样用例里
 * `const written = stubClipboard()` 拿到的引用在 `write` 之后就有内容。
 */
const clipboardHtml: string[] = [];
/**
 * 同一次 `write()` 里的 text/plain（R13-P2-2 用）。
 *
 * 之前只记了 text/html，于是「复制出去的无格式文本是什么」从来没被断言过 ——
 * 而那一路径恰好读的是活 DOM 的 `innerText`，会把折叠章节漏掉、
 * 还会带上按钮文案。两条通道用两个数组分开记。
 */
const clipboardPlain: string[] = [];
let clipboardBackup: PropertyDescriptor | undefined;
let clipboardItemBackup: unknown;
let clipboardStubbed = false;

/**
 * 读出一个 Blob 的文本内容。
 *
 * 不能用 `blob.text()` —— jsdom 的 `Blob` 实现里没有这个方法（实测
 * `typeof b.text === 'undefined'`），调用会抛 `TypeError: b.text is not a
 * function`，而 `copyDocHtml` 的 try/catch 会把它变成一句「复制失败」的
 * toast，测试就只会看到 `expected false to be true`，完全看不出真因。
 * `FileReader` 在 jsdom 里是完整实现的（实测能读出内容）。
 */
function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result ?? ''));
    fr.onerror = () => reject(fr.error ?? new Error('FileReader failed'));
    fr.readAsText(blob);
  });
}

/**
 * 装一个只记账的剪贴板（R12-P1-6 用）。
 *
 * jsdom 两个都没有：`ClipboardItem` 未定义、`navigator.clipboard` 只读且没
 * `write`。所以两个都得换掉。返回的数组在 `write()` 之后会多一条 text/html
 * 内容 —— 那正是「用户粘贴出去会得到什么」，比断言内部函数调用更贴近现实。
 */
function stubClipboard(): string[] {
  clipboardHtml.length = 0;
  clipboardPlain.length = 0;
  if (!clipboardStubbed) {
    clipboardBackup = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    clipboardItemBackup = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    clipboardStubbed = true;
  }
  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    writable: true,
    value: class {
      constructor(private readonly parts: Record<string, Blob>) {}
      async getType(t: string): Promise<Blob> {
        const b = this.parts[t];
        if (!b) throw new Error(`no such type: ${t}`);
        return b;
      }
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (t: string) => void clipboardHtml.push(t),
      write: async (items: { getType(t: string): Promise<Blob> }[]) => {
        for (const it of items) {
          clipboardHtml.push(await blobText(await it.getType('text/html')));
          try {
            clipboardPlain.push(await blobText(await it.getType('text/plain')));
          } catch {
            // 老实现里可能只写 text/html；缺这一路不当作失败
          }
        }
      },
    },
  });
  return clipboardHtml;
}

/** 还原全局对象。幂等：重复调用不会炸。 */
function unstubClipboard(): void {
  if (clipboardStubbed) {
    if (clipboardBackup) Object.defineProperty(navigator, 'clipboard', clipboardBackup);
    else Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'clipboard');
    if (clipboardItemBackup === undefined) {
      Reflect.deleteProperty(globalThis as unknown as Record<string, unknown>, 'ClipboardItem');
    } else {
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = clipboardItemBackup;
    }
    clipboardStubbed = false;
  }
  clipboardHtml.length = 0;
}

/* ---------------- 用例 ---------------- */

describe('导出 HTML 时的图片处理（R6-2 ①③）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    calls.text.length = 0;
    calls.binary.length = 0;
    calls.copy.length = 0;
    toasts.length = 0;
    saveResult = { saved: true, path: 'D:/out/x', bytes: 1 };
    currentPath = 'D:/notes/doc.md';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('不内嵌时把 asset 地址还原成用户原来的相对路径', async () => {
    mountDoc(
      '<p><img src="http://asset.localhost/D%3A%2Fnotes%2Fimg%2Fa.png" data-raw-src="./img/a.png" alt="a"></p>',
    );
    const { doExport } = await import('@/features/export/exportDoc');
    const ok = await doExport('html', { inlineImages: false });

    expect(ok).toBe(true);
    expect(calls.text).toHaveLength(1);
    const content = calls.text[0]!.content;
    // 还原成了可读的相对路径
    expect(content).toContain('src="./img/a.png"');
    // 内部标记不许泄漏到导出文件里
    expect(content).not.toContain('data-raw-src');
    // 也不再把 asset 地址写出去
    expect(content).not.toContain('asset.localhost');
  });

  it('内嵌模式下 http://asset.localhost 的图真的会被 fetch 并转成 data URL', async () => {
    mountDoc(
      '<p><img src="http://asset.localhost/D%3A%2Fnotes%2Fimg%2Fa.png" data-raw-src="./img/a.png" alt="a"></p>',
    );
    // 造一个最小的「PNG」字节流即可，导出侧只做 Blob → FileReader
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetched: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        fetched.push(String(url));
        return {
          ok: true,
          status: 200,
          blob: async () => new Blob([bytes], { type: 'image/png' }),
        };
      }),
    );

    const { doExport } = await import('@/features/export/exportDoc');
    const ok = await doExport('html', { inlineImages: true });

    expect(ok).toBe(true);
    // 关键回归点：这个 URL 以前被 `/^asset:/` 判定跳过，一次都没 fetch
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toBe('http://asset.localhost/D%3A%2Fnotes%2Fimg%2Fa.png');
    const content = calls.text[0]!.content;
    expect(content).toContain('src="data:image/png;base64,');
    expect(content).not.toContain('data-raw-src');
  });

  it('内嵌失败时回退到相对路径，绝不把失效的 asset 地址留在文件里', async () => {
    mountDoc(
      '<p><img src="http://asset.localhost/D%3A%2Fnotes%2Fimg%2Fb.png" data-raw-src="../assets/b.png" alt="b"></p>',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );

    const { doExport } = await import('@/features/export/exportDoc');
    const ok = await doExport('html', { inlineImages: true });

    expect(ok).toBe(true);
    const content = calls.text[0]!.content;
    expect(content).toContain('src="../assets/b.png"');
    expect(content).not.toContain('asset.localhost');
    expect(content).not.toContain('data-raw-src');
    // 失败要如实告诉用户
    expect(toasts.some((t) => t.includes('1 张内嵌失败'))).toBe(true);
  });

  it('已经是外链 / data: 的图片不受影响', async () => {
    mountDoc(
      '<p><img src="https://example.com/a.png" alt="remote"><img src="data:image/gif;base64,R0lGOD" alt="d"></p>',
    );
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { doExport } = await import('@/features/export/exportDoc');
    await doExport('html', { inlineImages: true });

    expect(fetchSpy).not.toHaveBeenCalled();
    const content = calls.text[0]!.content;
    expect(content).toContain('src="https://example.com/a.png"');
    expect(content).toContain('src="data:image/gif;base64,R0lGOD"');
  });

  it('清掉 Mermaid 舞台留下的 transform（否则导出的图会偏出画布）', async () => {
    mountDoc(
      '<div class="mermaid-stage"><svg style="transform: translate(120px,40px) scale(0.37); transition: transform 0.2s; max-width: none;" width="100%"><text>图</text></svg></div>',
    );
    const { doExport } = await import('@/features/export/exportDoc');
    await doExport('html', { inlineImages: false });

    const content = calls.text[0]!.content;
    expect(content).not.toContain('translate(120px');
    expect(content).not.toContain('scale(0.37)');
    expect(content).not.toContain('transition');
    expect(content).not.toContain('max-width: none');
    // 图表本身还在
    expect(content).toContain('<text>图</text>');
  });

  it('用户取消另存为时返回 false 且不提示成功', async () => {
    mountDoc('<p>正文</p>');
    saveResult = { saved: false, path: null, bytes: 0 };
    const { doExport } = await import('@/features/export/exportDoc');
    const ok = await doExport('html', {});

    expect(ok).toBe(false);
    expect(toasts.some((t) => t.startsWith('ok:'))).toBe(false);
  });
});

describe('导出 Markdown 原文（R6-2 ④）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    calls.text.length = 0;
    calls.binary.length = 0;
    calls.copy.length = 0;
    toasts.length = 0;
    saveResult = { saved: true, path: 'D:/out/x', bytes: 1 };
    currentPath = 'D:/notes/笔记.mdown';
  });

  it('走 exportCopySource 逐字节拷贝，而不是 docRead 解码再写', async () => {
    mountDoc('<p>正文</p>');
    const { doExport } = await import('@/features/export/exportDoc');
    const ok = await doExport('md', {});

    expect(ok).toBe(true);
    expect(calls.copy).toHaveLength(1);
    expect(calls.copy[0]!.srcPath).toBe('D:/notes/笔记.mdown');
    // 保留原扩展名，不能变成 .md
    expect(calls.copy[0]!.defaultName).toBe('笔记.mdown');
    // 绝不走文本通道
    expect(calls.text).toHaveLength(0);
  });

  it('取消时返回 false 且不提示成功', async () => {
    mountDoc('<p>正文</p>');
    saveResult = { saved: false, path: null, bytes: 0 };
    const { doExport } = await import('@/features/export/exportDoc');
    const ok = await doExport('md', {});

    expect(ok).toBe(false);
    expect(toasts.some((t) => t.startsWith('ok:'))).toBe(false);
  });

  it('后端报错时给出可见的错误提示', async () => {
    mountDoc('<p>正文</p>');
    const { doExport } = await import('@/features/export/exportDoc');
    const orig = fakeBackend.exportCopySource;
    fakeBackend.exportCopySource = async () => {
      throw new Error('磁盘只读');
    };
    try {
      const ok = await doExport('md', {});
      expect(ok).toBe(false);
      expect(toasts.some((t) => t.startsWith('err:') && t.includes('磁盘只读'))).toBe(true);
    } finally {
      fakeBackend.exportCopySource = orig;
    }
  });
});

/**
 * 第十二轮审计 P1-6：折叠章节会从导出产物里**静默消失**。
 *
 * `A5` 的章节折叠实现是给标题后继的兄弟节点打 `data-fold-owners` +
 * `.section-folded`（CSS 里是 `display: none`），标题自己只带一个
 * `.h-folded`（管箭头朝向）。`serializeDoc` 以前只展开了
 * `.codeblock.collapsed`，完全没管这一套 —— 于是用户折起一章再导出 HTML /
 * 打印 PDF / 复制全文，那一章在产物里整段不见，而界面上写的是「导出成功」。
 *
 * 这类「少内容」的缺陷最难靠肉眼发现：产物一打开是正常的，只是比屏幕上短。
 */
describe('折叠章节必须展开后再导出（R12-P1-6）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    calls.text.length = 0;
    calls.binary.length = 0;
    calls.copy.length = 0;
    toasts.length = 0;
    saveResult = { saved: true, path: 'D:/out/x', bytes: 1 };
    currentPath = 'D:/notes/doc.md';
  });

  it('导出 HTML 时清掉 section-folded / data-fold-owners / h-folded，正文回到可见', async () => {
    mountDoc(
      [
        '<h2 id="h-a" class="h-folded">第一章</h2>',
        '<p data-fold-owners="h-a" class="section-folded">被折起来的第一段</p>',
        '<p data-fold-owners="h-a" class="section-folded">被折起来的第二段</p>',
        '<h2 id="h-b">第二章</h2>',
        '<p>正常段落</p>',
      ].join(''),
    );

    const { doExport } = await import('@/features/export/exportDoc');
    const ok = await doExport('html', { inlineImages: false });
    expect(ok).toBe(true);

    const content = calls.text[0]!.content;
    // 三个折叠标记一个都不能残留（留着 = 那一段在产物里 display:none）
    expect(content).not.toContain('section-folded');
    expect(content).not.toContain('data-fold-owners');
    expect(content).not.toContain('h-folded');
    // 正文本身必须还在
    expect(content).toContain('被折起来的第一段');
    expect(content).toContain('被折起来的第二段');
    expect(content).toContain('正常段落');
  });

  it('「复制正文（含格式）」也要展开折叠章节', async () => {
    mountDoc(
      [
        '<h2 id="h-a" class="h-folded">第一章</h2>',
        '<p data-fold-owners="h-a" class="section-folded">藏起来的段落</p>',
      ].join(''),
    );
    const written = stubClipboard();

    const { copyDocHtml } = await import('@/features/export/exportDoc');
    const ok = await copyDocHtml();

    expect(toasts, `copyDocHtml 失败，toast=${JSON.stringify(toasts)}`).not.toContain(
      'err:复制失败',
    );
    expect(ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).not.toContain('section-folded');
    expect(written[0]).toContain('藏起来的段落');

    /*
     * R13-P2-2：text/plain 也必须含折叠章节里的字。
     *
     * 老实现用的是活 DOM 的 `host.innerText` —— 折叠章节是 `display:none`，
     * 按布局算的 innerText 里根本没有那几段，用户「复制正文」再粘贴到
     * 记事本，会发现少了整整一节，而且毫无提示。
     */
    expect(clipboardPlain).toHaveLength(1);
    expect(clipboardPlain[0]).toContain('藏起来的段落');
    expect(clipboardPlain[0]).toContain('第一章');
    unstubClipboard();
  });

  it('「复制正文」的纯文本不带交互层文案（R13-P2-2）', async () => {
    /*
     * 活 DOM 里 `.cb-head`（复制/换行两颗按钮）、`.task-stat`（待办统计）、
     * `.mermaid-bar` 都是**真的文字**，只是被 CSS 藏起来或画成图标。
     * `innerText` 会照单全收，粘到记事本里正文中间突然冒出「复制」「收起代码」。
     * 这里在 `.doc` 里放一个带按钮的代码块容器来复现。
     */
    mountDoc(
      [
        '<p>第一段正文</p>',
        '<div class="codeblock"><div class="cb-head"><span class="cb-lang">ts</span>',
        '<button data-act="copy">复制</button><button data-act="fold">收起代码</button></div>',
        '<div class="cb-body"><pre><code>const a = 1;</code></pre></div></div>',
        '<p>第二段正文</p>',
      ].join(''),
    );
    stubClipboard();

    const { copyDocHtml } = await import('@/features/export/exportDoc');
    await copyDocHtml();

    const plain = clipboardPlain[0] ?? '';
    expect(plain).toContain('第一段正文');
    expect(plain).toContain('const a = 1;');
    expect(plain).toContain('第二段正文');
    // 按钮文案一个都不能漏进来
    expect(plain).not.toContain('收起代码');
    expect(plain).not.toMatch(/^复制$/m);
    // 相邻两段之间要有换行，不能粘成「第一段正文const a = 1;」
    expect(plain).not.toContain('第一段正文const');
    unstubClipboard();
  });

  it('「复制正文」的纯文本不含 Mermaid 里的 CSS（R13-P3）', async () => {
    /*
     * Mermaid 渲出来是 `<svg>`，里面带 `<style>`，内容是 `.node rect { fill: … }`
     * 这种 CSS 规则。这些是**真的文字节点**，`textContent`/`innerText` 一视同仁
     * 地收集 —— 不显式跳过 STYLE/SCRIPT，粘贴出去的正文中间就会插进一大段
     * 样式表，用户看到的是乱码。
     */
    mountDoc(
      [
        '<p>图前正文</p>',
        '<div class="mermaid-stage"><svg><style>.node rect { fill: #333; }',
        '.edge { stroke: #999; }</style><g><text>节点甲</text></g></svg></div>',
        '<p>图后正文</p>',
      ].join(''),
    );
    stubClipboard();

    const { copyDocHtml } = await import('@/features/export/exportDoc');
    await copyDocHtml();

    const plain = clipboardPlain[0] ?? '';
    expect(plain).toContain('图前正文');
    expect(plain).toContain('图后正文');
    // SVG 里真正的可见文字要留下
    expect(plain).toContain('节点甲');
    // 样式规则一个字都不能漏
    expect(plain).not.toContain('.node rect');
    expect(plain).not.toContain('fill:');
    expect(plain).not.toContain('stroke:');
    unstubClipboard();
  });
});

/**
 * 第十二轮审计 P1-6 的另一半：`copyDocHtml` 漏了 `inlineRichStyles`。
 *
 * 现象是**只有一条路径有格式**：「复制选中内容」贴进微信/飞书/Word 有
 * 引用左边线、代码块底色、表格边框（`copySelectionRichText` 一直在调），
 * 而「复制正文（含格式）」贴过去是纯文本样式 —— 同一个功能两种结果，
 * 用户只会觉得「有时候好使」。
 *
 * 断言的是**内联 style 属性确实被写上了**，因为目标编辑器没有我们的样式表，
 * 也拿不到 `:root` 上的 CSS 变量。
 */
describe('复制正文（含格式）必须写内联样式（R12-P1-6 ①）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    toasts.length = 0;
    currentPath = 'D:/notes/doc.md';
  });

  it('blockquote / pre / table 都带上内联色值与边框', async () => {
    mountDoc(
      [
        '<blockquote><p>引用</p></blockquote>',
        '<pre><code>x</code></pre>',
        '<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>d</td></tr></tbody></table>',
      ].join(''),
    );
    const written = stubClipboard();

    const { copyDocHtml } = await import('@/features/export/exportDoc');
    const ok = await copyDocHtml();

    expect(ok).toBe(true);
    const html = written[0] ?? '';
    // 引用块必须有左边线（否则贴过去看不出是引用）
    expect(html).toMatch(/<blockquote[^>]*style="[^"]*border-left/);
    // 代码块必须有底色
    expect(html).toMatch(/<pre[^>]*style="[^"]*background/);
    // 表格必须有边框（border-collapse 是表格那条规则的第一句）
    expect(html).toMatch(/<table[^>]*style="[^"]*border-collapse/);
    // 单元格边框
    expect(html).toMatch(/<td[^>]*style="[^"]*border:/);
    unstubClipboard();
  });

  it('行内 code 有底色，代码块里的 code 没有（否则出现深色补丁）', async () => {
    mountDoc('<p>前 <code>inline</code> 后</p><pre><code>block</code></pre>');
    const written = stubClipboard();

    const { copyDocHtml } = await import('@/features/export/exportDoc');
    await copyDocHtml();

    const doc = new DOMParser().parseFromString(`<body>${written[0] ?? ''}</body>`, 'text/html');
    const inline = doc.querySelector('p code');
    const block = doc.querySelector('pre code');
    expect(inline?.getAttribute('style') ?? '').toContain('background');
    expect(block?.getAttribute('style') ?? '').toContain('background: transparent');
    unstubClipboard();
  });
});
