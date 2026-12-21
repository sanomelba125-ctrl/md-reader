/**
 * 深链接与历史导航（F15）。
 *
 * 用 URL hash 保存「文件路径 + 锚点」，格式：
 *   `#file=<urlencoded rel path>&anchor=<id>`
 *
 * 这样：
 *   - 刷新后能回到同一位置
 *   - 「复制链接」可以得到可分享的地址
 *   - 浏览器式前进/后退（Alt+←/→）可用
 */

export interface DeepLink {
  /** 相对根目录的路径（/ 分隔） */
  file: string;
  /** 锚点 id */
  anchor: string;
  /**
   * 绝对路径（BUG-12）。
   *
   * `Alt+←/→` 回放时只拿 `file` 是找不到东西的：跨根、独立文件（不在任何根
   * 下面）、本机浏览里随手点开的文件，`file` 里存的是 `rel` 或者干脆是文件名，
   * 拿它去当前活动根的 `files` 里查必然是 `undefined`，于是前进/后退「点了没反应」。
   *
   * 刻意**不参与** `encodeDeepLink` 序列化 —— 那是分享用的链接，把用户本机
   * 绝对路径写进去既没意义也是隐私泄漏。它只活在内存里的导航栈中。
   */
  absPath?: string;
}

/** 把深链接序列化到 hash */
export function encodeDeepLink(link: DeepLink): string {
  const params = new URLSearchParams();
  if (link.file) params.set('file', link.file);
  if (link.anchor) params.set('anchor', link.anchor);
  const s = params.toString();
  return s ? `#${s}` : '';
}

/** 从 hash 解析深链接；解析不出返回 null */
export function decodeDeepLink(hash: string): DeepLink | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  // 兼容老格式 `#section-id`
  if (!raw.includes('=')) {
    return { file: '', anchor: decodeURIComponent(raw) };
  }
  const params = new URLSearchParams(raw);
  const file = params.get('file') ?? '';
  const anchor = params.get('anchor') ?? '';
  if (!file && !anchor) return null;
  return { file, anchor };
}

/** 生成可复制的完整链接 */
export function buildShareUrl(link: DeepLink): string {
  const base = typeof location !== 'undefined' ? `${location.origin}${location.pathname}` : '';
  return base + encodeDeepLink(link);
}

/**
 * 轻量历史栈：记录打开过的 (file, anchor)，支持前进/后退。
 *
 * 不用 `history.pushState` 是因为 Tauri 的 WebView 里
 * 浏览器前进/后退会连带影响页面本身；自己的栈更可控。
 */
export class NavHistory {
  private stack: DeepLink[] = [];
  private cur = -1;
  private readonly limit: number;

  constructor(limit = 100) {
    this.limit = limit;
  }

  /** 推入一个新位置；如果与当前相同则不重复 */
  push(link: DeepLink): void {
    const cur = this.current();
    // BUG-12：去重必须连 `absPath` 一起比。两个不同的根下完全可能有同名文件
    // （`a/README.md` 与 `b/README.md` 的 rel 都可能是 `README.md`），只比
    // `file` 会把第二个文件的访问当成「原地重复」直接丢掉，历史里就少了一格。
    const curKey = cur ? (cur.absPath ?? cur.file) : null;
    const nextKey = link.absPath ?? link.file;
    if (cur && curKey === nextKey && cur.anchor === link.anchor) return;
    // 丢弃当前位置之后的（新分支）
    this.stack = this.stack.slice(0, this.cur + 1);
    this.stack.push({ ...link });
    if (this.stack.length > this.limit) {
      this.stack.shift();
    }
    this.cur = this.stack.length - 1;
  }

  canBack(): boolean {
    return this.cur > 0;
  }

  canForward(): boolean {
    return this.cur >= 0 && this.cur < this.stack.length - 1;
  }

  back(): DeepLink | null {
    if (!this.canBack()) return null;
    this.cur -= 1;
    return this.current();
  }

  forward(): DeepLink | null {
    if (!this.canForward()) return null;
    this.cur += 1;
    return this.current();
  }

  current(): DeepLink | null {
    if (this.cur < 0 || this.cur >= this.stack.length) return null;
    return this.stack[this.cur] ?? null;
  }

  reset(): void {
    this.stack = [];
    this.cur = -1;
  }

  size(): number {
    return this.stack.length;
  }
}
