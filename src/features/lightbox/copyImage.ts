/**
 * 把一张图片复制到系统剪贴板（R11-P6，灯箱与正文右键菜单共用）。
 *
 * 为什么要绕这一圈：
 *   1. `navigator.clipboard.writeText` 只能放文字，放图片必须走 `ClipboardItem`，
 *      而 `ClipboardItem` 的载荷是 **Blob** —— 屏幕上那个 `<img>` 不是 Blob。
 *   2. 直接 `canvas.drawImage(img)` 会踩「Tainted Canvas」：`<img>` 没有
 *      `crossOrigin` 且来源是 `asset:` 协议时，`toBlob()` 抛 `SecurityError`。
 *      所以统一走 `fetch(src)` 拿字节（CSP 的 `connect-src` 已放行 `asset:`），
 *      不依赖 `<img>` 的 CORS 状态。
 *   3. 剪贴板对 PNG 支持最好（Chromium 只保证 `image/png`）。非 PNG 走
 *      `createImageBitmap` + 离屏 canvas 转成 PNG，转换失败就不写，
 *      免得塞进去一个别的应用读不出来的 Blob。
 *
 * 所有临时对象（ObjectURL、ImageBitmap）都在 `finally` 释放，
 * 大图反复复制不会累积内存。
 */

import { toast } from '@/components/toast';

/** 剪贴板里只放 PNG（Chromium 的 ClipboardItem 对其它格式支持不稳） */
const CLIPBOARD_MIME = 'image/png';

/** 这张 Blob 是不是 SVG（`image/svg+xml`，asset 协议与文件里都是这个 MIME） */
function isSvg(blob: Blob): boolean {
  return blob.type.toLowerCase().includes('svg');
}

/**
 * SVG → PNG 的降级路径（R12-P2-2）。
 *
 * 为什么必须单独一条：`createImageBitmap(svgBlob)` 在 WebView2 / Chromium 里
 * **直接抛 `InvalidStateError`** —— 规范允许实现拒绝 SVG Blob（Chrome 至今未
 * 支持），于是复制任意本地 `.svg` 都报「复制图片失败」。而 SVG 是
 * 矢量图，剪贴板只认位图，所以只能自己光栅化：
 *
 *   1. `URL.createObjectURL(blob)` 造一个同源地址（不经过 `asset:`，
 *      也不会踩 CORS）；
 *   2. `<img>` 解码 SVG —— 这一步浏览器认，SVG 里引用的外部资源会被
 *      自动忽略（等于白底）；
 *   3. 画进 canvas 再 `toBlob(png)`。
 *
 * 注意 `<img>` 引 ObjectURL 不会污染 canvas（同源），所以 `toBlob` 不会抛
 * `SecurityError`；用完立刻 `revokeObjectURL`，否则每复制一次泄漏一份图。
 */
function rasterizeSvg(blob: Blob): Promise<Blob | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    const done = (out: Blob | null) => {
      URL.revokeObjectURL(url);
      resolve(out);
    };
    img.onload = () => {
      try {
        // `naturalWidth` 对没有 width/height 属性的 SVG 是 0，
        // 那时退回布局尺寸（浏览器给 SVG 的默认尺寸是 300×150）。
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        if (!w || !h) {
          done(null);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          done(null);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob((b) => done(b), CLIPBOARD_MIME);
      } catch {
        done(null);
      }
    };
    img.onerror = () => done(null);
    img.src = url;
  });
}

/** Blob 转 PNG；本来就是 PNG 直接返回，否则解码重编码 */
async function toPngBlob(blob: Blob): Promise<Blob | null> {
  if (blob.type === CLIPBOARD_MIME) return blob;
  // SVG 必须先走 `<img>` 光栅化，`createImageBitmap` 对它是拒收的（见上）
  if (isSvg(blob)) return rasterizeSvg(blob);

  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0);
    const png = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((b) => resolve(b), CLIPBOARD_MIME);
    });
    return png;
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

/**
 * 复制图片。成功与失败都由本函数 toast，调用方不用管。
 *
 * @param src 图片地址。正文里是 `asset:` / `http://asset.localhost/...`，
 *            灯箱里可能是外链 `http(s):` —— 外链同样靠 `fetch`，
 *            拿不到（跨域无 CORS）就提示失败，不会静默什么都不做。
 */
export async function copyImageToClipboard(src: string): Promise<boolean> {
  if (!src) {
    toast.err('这张图没有可复制的地址');
    return false;
  }
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    toast.err('当前环境不支持复制图片');
    return false;
  }
  try {
    const res = await fetch(src);
    if (!res.ok) throw new Error(String(res.status));
    const raw = await res.blob();
    const png = await toPngBlob(raw);
    if (!png) throw new Error('convert failed');
    await navigator.clipboard.write([new ClipboardItem({ [CLIPBOARD_MIME]: png })]);
    toast.ok('已复制图片');
    return true;
  } catch {
    toast.err('复制图片失败');
    return false;
  }
}
