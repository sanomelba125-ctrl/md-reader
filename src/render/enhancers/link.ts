/**
 * 链接分流（F06）。
 *
 * 规则对照旧版 `app.js` 的 `fixAnchor`：
 *   1. `#锚点`      → 页内平滑滚动 + 闪烁高亮
 *   2. 其他 md 链接  → 应用内打开（支持 `#锚点` 与 URL 编码中文路径）
 *   3. 失效的 md    → 置灰 + 提示
 *   4. 目录链接      → 弹出该目录的 md 列表
 *   5. `.html`      → 用系统浏览器打开
 *   6. 外链          → 系统浏览器
 *   7. 其他文件      → 系统默认程序（危险扩展名二次确认）
 *
 * 关键：href 可能是 URL 编码的（中文路径），判定时必须解码。
 */

export type LinkKind =
  | 'anchor'
  | 'md'
  | 'md-missing'
  | 'dir'
  | 'html'
  | 'external'
  | 'file'
  | 'ignore';

export interface LinkTarget {
  kind: LinkKind;
  /** 原始 href */
  href: string;
  /** 解析后的相对路径（已解码，用 / 分隔），anchor/ignore 为空 */
  path: string;
  /** 锚点（不含 #） */
  anchor: string;
}

/**
 * 危险扩展名：**仅用于提前给 UI 提示**（例如链接标红）。
 *
 * 真正的判定与拦截在 Rust 侧 —— `src-tauri/src/shell.rs` 的 `DANGEROUS_EXTS`
 * 才是权威名单，且后端会在 `confirmed != true` 时直接拒绝并返回
 * `needs_confirm`。两边名单不同步也不会放行危险文件，只会多弹一次确认框。
 */
export const DANGEROUS_EXTS = new Set([
  'bat', 'cmd', 'ps1', 'exe', 'vbs', 'msi', 'com', 'scr', 'jar', 'reg', 'hta',
]);

const MD_EXT_RE = /\.(md|markdown|mdown|mkd)$/i;
const HTML_EXT_RE = /\.html?$/i;
/** 看起来像"有扩展名"的路径 */
const HAS_EXT_RE = /\.[a-z0-9]{1,8}$/i;

/** 安全解码：失败就原样返回 */
export function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * 把 `dir` + `rel` 解析成站点内相对路径，处理 `..` 与 `./`。
 *
 * ## 第三轮审计 P2-1：单文件模式下不能吞掉 `../`
 *
 * 原实现用 `stack.pop()` 处理 `..`，栈空时 pop 是空操作。这在两种模式下
 * 后果完全不同，所以现在**分开处理**：
 *
 * - **工作区模式**（`currentPath` 非空，我们知道文档在根里的深度）：
 *   `..` 越出根时**夹到根**。这是既有的、用户依赖的宽容行为 ——
 *   `notes/a.md` 里写 `../../_实验课/today.html`（多写了一个 `..`）时，
 *   夹到 `_实验课/today.html` 能打开，保留成 `../_实验课/today.html`
 *   反而是死链。`link.test.ts` 的「html 用系统浏览器」用例钉的就是这个。
 *
 * - **单文件模式**（`currentPath` 为空 —— 拖进来的单篇笔记、双击 `.md`
 *   打开的独立文件，`relPath` 是 null）：**完全没有参照系**，
 *   `../图.png` 只能保留。夹掉它会让调用方算成「文档同目录下的 图.png」，
 *   而用户实际要的是**上一层目录**的图 —— 表现为「图片莫名其妙不显示，
 *   也不报错」，最难查。
 */
export function resolveRel(dir: string, rel: string): string {
  const r = rel.replace(/\\/g, '/');
  // 有没有参照系：`dir` 为空说明调用方不知道当前文档在根里的位置
  const hasFrame = dir.length > 0;
  const parts = `${dir}${r}`.split('/');
  const stack: string[] = [];
  let up = 0;
  for (const p of parts) {
    if (p === '..') {
      if (stack.length > 0) stack.pop();
      else if (hasFrame) continue; // 工作区模式：夹到根
      else up += 1; // 单文件模式：保留越界层级
    } else if (p !== '.' && p !== '') {
      stack.push(p);
    }
  }
  return `${'../'.repeat(up)}${stack.join('/')}`;
}

export interface ClassifyOptions {
  /** 当前文档路径（相对 root，用 / 分隔） */
  currentPath: string;
  /** 已知的 md 路径集合（相对 root）；不传则不判断"是否存在" */
  knownMd?: Set<string>;
}

/**
 * 判断一个 href 应该走哪种分流。
 */
export function classifyLink(href: string, opts: ClassifyOptions): LinkTarget {
  const raw = (href ?? '').trim();
  const dir = opts.currentPath.includes('/')
    ? opts.currentPath.slice(0, opts.currentPath.lastIndexOf('/') + 1)
    : '';

  if (!raw) return { kind: 'ignore', href: raw, path: '', anchor: '' };

  // 1) 页内锚点
  if (raw.startsWith('#')) {
    return { kind: 'anchor', href: raw, path: '', anchor: safeDecode(raw.slice(1)) };
  }

  // 2) 危险协议直接忽略
  if (/^(javascript|vbscript|data):/i.test(raw)) {
    return { kind: 'ignore', href: raw, path: '', anchor: '' };
  }
  if (/^(mailto|tel):/i.test(raw)) {
    return { kind: 'external', href: raw, path: '', anchor: '' };
  }

  // 3) 外链（含协议相对 //）
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.startsWith('//')) {
    return { kind: 'external', href: raw, path: '', anchor: '' };
  }

  // 4) 拆出锚点与查询串
  const hashIdx = raw.indexOf('#');
  const anchor = hashIdx >= 0 ? safeDecode(raw.slice(hashIdx + 1)) : '';
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = beforeHash.indexOf('?');
  const clean = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
  const decodedClean = safeDecode(clean);

  // 5) 只有锚点的情况（如 "file.md#sec"）
  const full = resolveRel(dir, decodedClean);

  // 6) markdown
  if (MD_EXT_RE.test(decodedClean)) {
    if (opts.knownMd && !opts.knownMd.has(full)) {
      return { kind: 'md-missing', href: raw, path: full, anchor };
    }
    return { kind: 'md', href: raw, path: full, anchor };
  }

  // 7) 目录（没有扩展名，或指向已知目录）
  if (!HAS_EXT_RE.test(decodedClean)) {
    return { kind: 'dir', href: raw, path: full, anchor };
  }

  // 8) html
  if (HTML_EXT_RE.test(decodedClean)) {
    return { kind: 'html', href: raw, path: full, anchor };
  }

  // 9) 其他文件
  return { kind: 'file', href: raw, path: full, anchor };
}

/** 取扩展名（小写，不含点） */
export function extOf(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? '';
  const i = base.lastIndexOf('.');
  return i >= 0 ? base.slice(i + 1).toLowerCase() : '';
}

/** 是否是需要二次确认的危险扩展名 */
export function isDangerous(path: string): boolean {
  return DANGEROUS_EXTS.has(extOf(path));
}

/** 是否是图片 */
export function isImage(path: string): boolean {
  return new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']).has(
    extOf(path),
  );
}

/**
 * 把 `file://` / 裸盘符路径规范成「根相对」或原样返回绝对路径。
 *
 * ## 第三轮审计 P2-1
 *
 * 用户会从各种地方粘贴路径：
 * - `file:///C:/Users/x/图.png`（浏览器地址栏 / 文件管理器「复制为路径」的 URL 形式）
 * - `C:\Users\x\图.png`（资源管理器 Shift+右键）
 * - `C:/Users/x/图.png`
 *
 * 这三种都是**绝对路径**，不该丢进 `resolveRel` 当相对路径拼接 ——
 * 拼完会变成 `当前目录/C:/Users/x/图.png`，必然找不到。
 * 但图片解析最终只能走 `toUrl(根相对路径)`，所以这里返回 `null` 表示
 * 「这是绝对路径，我处理不了」，由调用方退回原 src（WebView 可能能直接显示
 * file:// 或至少显示破图而不是错误路径）。
 *
 * 返回 `Some(相对路径或原样)` 时调用方才继续。
 */
function normalizeAbsolute(p: string): string | null {
  let s = p.trim();
  if (!s) return null;
  // file:///C:/a/b.png → C:/a/b.png
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    // UNC 形式 file://server/share/x → //server/share/x
    if (s.startsWith('/') && /^\/(?!\/)/.test(s) && /^\/[a-zA-Z]:/.test(s)) s = s.slice(1);
  }
  // 反斜杠统一
  s = s.replace(/\\/g, '/');
  // 盘符绝对路径
  if (/^[a-zA-Z]:\//.test(s)) return s;
  // UNC
  if (s.startsWith('//')) return s;
  return null;
}

/**
 * 把文档内的相对图片路径解析成可加载的 URL。
 *
 * 传 `toUrl` 是为了让调用方决定走 asset 协议还是 blob。
 *
 * ## 第三轮审计 P2-1：三处修正
 *
 * 1. **剥掉 `?query` / `#fragment`**：`![](图.png?v=2)` 与 `![](图.png#top)`
 *    是合法的 Markdown（作者多半想强制刷新缓存）。原实现把整串当文件名，
 *    磁盘上当然没有 `图.png?v=2`，图片就静默破了。链接分流
 *    （`classifyLink`）早就做了这一步，图片这边漏了。
 * 2. **识别绝对路径**（`file://` / `C:/` / UNC）：绝对路径丢进 `resolveRel`
 *    会被当相对路径拼接，永远解析不出来。
 * 3. **`window` 相对协议保持不动**（`asset:` / `tauri:` / `http` / `data` / `blob`）。
 */
export function resolveImageSrc(
  src: string,
  currentPath: string,
  toUrl: (relPath: string) => string,
): string | null {
  const raw = (src ?? '').trim();
  if (!raw) return null;
  // 已经是绝对 URL / data URI
  if (/^(https?:|data:|blob:)/i.test(raw)) return raw;
  // 已经是应用内部协议
  if (/^(asset:|tauri:)/i.test(raw)) return raw;

  // 剥掉查询串与片段（顺序：先 # 再 ?，因为 ? 可能出现在 # 之后但那时属于片段）
  const hashIdx = raw.indexOf('#');
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = beforeHash.indexOf('?');
  const clean = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
  if (!clean) return null;

  // 绝对路径：本函数只产出「根相对」，绝对路径交给调用方
  const abs = normalizeAbsolute(clean);
  if (abs) return null;

  const dir = currentPath.includes('/')
    ? currentPath.slice(0, currentPath.lastIndexOf('/') + 1)
    : '';
  const rel = resolveRel(dir, safeDecode(clean.replace(/\\/g, '/')));
  return toUrl(rel);
}
