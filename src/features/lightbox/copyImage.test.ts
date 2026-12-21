/**
 * 复制图片到剪贴板的测试（R11-P6 + R12-P2-2）。
 *
 * ## 这条测试要钉住什么
 *
 * 复制图片这条链路有三段，每段都可能悄悄失败而用户只看到一句
 * 「复制图片失败」：
 *
 *   1. `fetch(src)` 拿字节（不能用 `<img>` + canvas，`asset:` 协议会让
 *      canvas 被污染，`toBlob()` 抛 `SecurityError`）；
 *   2. 转成 PNG —— 剪贴板只认 `image/png`（Chromium 对其它格式支持不稳）；
 *   3. 写 `ClipboardItem`。
 *
 * **R12-P2-2 修的是第 2 段的一个空洞**：`createImageBitmap(svgBlob)` 在
 * WebView2 / Chromium 里直接抛 `InvalidStateError`（规范允许实现拒收 SVG），
 * 于是复制任何本地 `.svg` 都稳定报错。修法是单独走一条 `<img>` + canvas 的
 * 光栅化路径。
 *
 * jsdom 没有 `<img>` 解码、没有 `createImageBitmap`、`canvas.getContext`
 * 也返回 null —— 所以这里没法验证「SVG 真的被画出来」，只能验证**分派
 * 逻辑**：SVG 走的是哪条路、失败时 toast 说的是什么、临时对象有没有被
 * 释放。真正的端到端效果由 `e2e-pw` 覆盖（灯箱里真点一次复制）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toasts: string[] = [];
vi.mock('@/components/toast', () => ({
  toast: {
    ok: (m: string) => toasts.push(`ok:${m}`),
    err: (m: string) => toasts.push(`err:${m}`),
    info: (m: string) => toasts.push(`info:${m}`),
    warn: (m: string) => toasts.push(`warn:${m}`),
  },
}));

/* ---------------- 环境搭建 ---------------- */

/** 记录 `createImageBitmap` 被调用了几次、拿到什么 MIME */
let bitmapCalls: string[] = [];
/** 记录 `createObjectURL` / `revokeObjectURL` 的配对情况 */
let createdUrls: string[] = [];
let revokedUrls: string[] = [];
/** 记录写进剪贴板的 Blob MIME */
let clipboardWrites: string[] = [];
/** 让 `ClipboardItem` 存在 */
let clipboardBackup: PropertyDescriptor | undefined;
let clipboardItemBackup: unknown;

function installEnv(opts: { svgDecodes: boolean }): void {
  clipboardBackup = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  clipboardItemBackup = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;

  Object.defineProperty(globalThis, 'ClipboardItem', {
    configurable: true,
    writable: true,
    value: class {
      constructor(public readonly parts: Record<string, Blob>) {}
      async getType(t: string): Promise<Blob> {
        return this.parts[t]!;
      }
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async () => undefined,
      write: async (items: { parts?: Record<string, Blob> }[]) => {
        for (const it of items) {
          const keys = Object.keys(it.parts ?? {});
          clipboardWrites.push(...keys);
        }
      },
    },
  });

  // 对象 URL：给一个稳定的假地址，并记账
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: (b: Blob) => {
      const u = `blob:fake/${createdUrls.length}`;
      createdUrls.push(`${u}#${b.type || 'unknown'}`);
      return u;
    },
    revokeObjectURL: (u: string) => {
      revokedUrls.push(u);
    },
  });

  /*
   * `Image`：jsdom 不会真的解码任何东西，`onload` 永远不触发。
   * 这里按 `svgDecodes` 决定立即成功还是失败，模拟「浏览器能不能解这张 SVG」。
   * 注意复制图片这条链路上只有 SVG 分支会用到 `Image`。
   */
  class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 0;
    naturalHeight = 0;
    width = 0;
    height = 0;
    #src = '';
    set src(v: string) {
      this.#src = v;
      queueMicrotask(() => {
        if (opts.svgDecodes) {
          this.naturalWidth = 4;
          this.naturalHeight = 4;
          this.onload?.();
        } else {
          this.onerror?.();
        }
      });
    }
    get src(): string {
      return this.#src;
    }
  }
  vi.stubGlobal('Image', FakeImage);

  // canvas：jsdom 的 getContext 返回 null，这条路径会走「失败」分支
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => null) as never);

  // createImageBitmap：真被调到就说明分派错了
  vi.stubGlobal('createImageBitmap', async (b: Blob) => {
    bitmapCalls.push(b.type);
    return { width: 2, height: 2, close: () => undefined };
  });
}

function restoreEnv(): void {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (clipboardBackup) Object.defineProperty(navigator, 'clipboard', clipboardBackup);
  else Reflect.deleteProperty(navigator as unknown as Record<string, unknown>, 'clipboard');
  if (clipboardItemBackup === undefined) {
    Reflect.deleteProperty(globalThis as unknown as Record<string, unknown>, 'ClipboardItem');
  } else {
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = clipboardItemBackup;
  }
}

/** 造一个 `fetch` 替身：返回指定 MIME 的字节 */
function stubFetch(type: string, ok = true): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok,
      status: ok ? 200 : 404,
      blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type }),
    })),
  );
}

beforeEach(() => {
  toasts.length = 0;
  bitmapCalls = [];
  createdUrls = [];
  revokedUrls = [];
  clipboardWrites = [];
});

afterEach(() => {
  restoreEnv();
});

/* ---------------- 用例 ---------------- */

describe('复制图片：分派与错误提示（R11-P6）', () => {
  it('空地址：给出可读提示，不碰网络', async () => {
    installEnv({ svgDecodes: true });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    const ok = await copyImageToClipboard('');

    expect(ok).toBe(false);
    expect(toasts).toContain('err:这张图没有可复制的地址');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('环境没有 ClipboardItem：直接说「不支持」，不去 fetch', async () => {
    installEnv({ svgDecodes: true });
    Reflect.deleteProperty(globalThis as unknown as Record<string, unknown>, 'ClipboardItem');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    const ok = await copyImageToClipboard('asset://localhost/x.png');

    expect(ok).toBe(false);
    expect(toasts).toContain('err:当前环境不支持复制图片');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('PNG 直通：不重编码，直接写 image/png', async () => {
    installEnv({ svgDecodes: true });
    stubFetch('image/png');

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    const ok = await copyImageToClipboard('asset://localhost/x.png');

    expect(ok).toBe(true);
    expect(clipboardWrites).toEqual(['image/png']);
    expect(toasts).toContain('ok:已复制图片');
    // PNG 不需要解码
    expect(bitmapCalls).toEqual([]);
    expect(createdUrls).toEqual([]);
  });

  it('HTTP 非 2xx：报复制失败', async () => {
    installEnv({ svgDecodes: true });
    stubFetch('image/png', false);

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    const ok = await copyImageToClipboard('https://example.com/x.png');

    expect(ok).toBe(false);
    expect(toasts).toContain('err:复制图片失败');
    expect(clipboardWrites).toEqual([]);
  });
});

describe('SVG 走光栅化而不是 createImageBitmap（R12-P2-2）', () => {
  it('svg 绝不交给 createImageBitmap —— 它在 Chromium 里对 SVG 直接抛', async () => {
    installEnv({ svgDecodes: true });
    stubFetch('image/svg+xml');

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    const ok = await copyImageToClipboard('asset://localhost/图.svg');

    /*
     * 这条断言是这次修复的核心：修复前 svg 会落到 `createImageBitmap`
     * 分支（`bitmapCalls` 里会有一条 `image/svg+xml`），然后在真实
     * WebView2 里抛 `InvalidStateError` → 用户看到「复制图片失败」。
     */
    expect(bitmapCalls).toEqual([]);
    // 走的是 ObjectURL + Image 那条路
    expect(createdUrls).toEqual(['blob:fake/0#image/svg+xml']);
    // 无论后续成败，临时 URL 都必须释放（否则每复制一次漏一份图）
    expect(revokedUrls).toEqual(['blob:fake/0']);
    // jsdom 里 canvas.getContext 返回 null，所以最终成功不了 —— 但失败原因
    // 必须是「画不出来」，不是「分派错了」
    expect(ok).toBe(false);
    expect(toasts).toContain('err:复制图片失败');
  });

  it('SVG 解码失败也要释放 ObjectURL', async () => {
    installEnv({ svgDecodes: false });
    stubFetch('image/svg+xml');

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    await copyImageToClipboard('asset://localhost/坏图.svg');

    expect(createdUrls).toHaveLength(1);
    expect(revokedUrls).toHaveLength(1);
    expect(bitmapCalls).toEqual([]);
  });

  it('MIME 带 charset（image/svg+xml;charset=utf-8）也认得出是 SVG', async () => {
    installEnv({ svgDecodes: true });
    stubFetch('image/svg+xml;charset=utf-8');

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    await copyImageToClipboard('asset://localhost/x.svg');

    expect(bitmapCalls).toEqual([]);
    expect(createdUrls).toHaveLength(1);
  });

  it('非 PNG 非 SVG（webp）：仍然走 createImageBitmap', async () => {
    installEnv({ svgDecodes: true });
    stubFetch('image/webp');

    const { copyImageToClipboard } = await import('@/features/lightbox/copyImage');
    await copyImageToClipboard('asset://localhost/x.webp');

    expect(bitmapCalls).toEqual(['image/webp']);
    // 不走 Image 那条 SVG 专用路
    expect(createdUrls).toEqual([]);
  });
});
