/**
 * 路径与扩展名的**唯一**判定来源。
 *
 * 后端有两处权威清单：
 * - `src-tauri/src/scanner.rs` 的 `MD_EXTS`（扫描时认哪些文件）
 * - `src-tauri/src/fileassoc.rs` 的 `EXTS`（双击/打开方式认哪些扩展名）
 *
 * 前端原先散落着 12 处 `/\.(md|markdown)$/i`，只认两个扩展名，
 * 于是 `.mdown` / `.mkd` 在侧栏里显示为普通文件、拖进来被当目录、
 * 单实例转发直接丢掉。这里统一成一份，任何地方要判断 Markdown
 * 都必须调 `isMarkdownPath` / `stripMdExt`，不要再手写正则。
 */

/** 能被阅读器打开的 Markdown 扩展名（小写、不含点） */
export const MD_EXTS = ['md', 'markdown', 'mdown', 'mkd'] as const;

/** 只取扩展名（小写、不含点），没有扩展名返回空串 */
export function extOf(nameOrPath: string): string {
  const base = nameOrPath.split(/[\\/]/).pop() ?? '';
  const i = base.lastIndexOf('.');
  // 以点开头的隐藏文件（`.gitignore`）不算扩展名
  if (i <= 0) return '';
  return base.slice(i + 1).toLowerCase();
}

/**
 * 是否是阅读器能打开的 Markdown 文件。
 *
 * **必须走 `extOf`，不能用 `MD_PATH_RE.test()`**：正则 `\.(md|…)$`
 * 会把「文件名就叫 `.md`」的隐藏文件也判成 Markdown——`.md` 里那个点
 * 被当成「扩展名分隔符」，可它实际上是文件名的第一个字符。
 * `extOf` 里 `i <= 0` 的分支就是专门挡这种情况的。
 */
export function isMarkdownPath(path: string): boolean {
  return (MD_EXTS as readonly string[]).includes(extOf(path));
}

/** 去掉 Markdown 扩展名；不是 Markdown 就原样返回 */
export function stripMdExt(nameOrPath: string): string {
  if (!isMarkdownPath(nameOrPath)) return nameOrPath;
  const i = nameOrPath.lastIndexOf('.');
  // i === 0 只可能出现在纯扩展名（`.md`）上，而此时 isMarkdownPath 已返回 false，
  // 所以这里 i 一定 > 0。
  return i > 0 ? nameOrPath.slice(0, i) : nameOrPath;
}

/** 取路径最后一段（文件名） */
export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** 基准目录是否看起来是 Windows 形态（盘符打头，如 `D:` / `D:/x` / `D:\x`） */
export function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:/.test(path);
}

/**
 * 按**基准目录**的形态拼一个子路径（v3.2 跨平台移植）。
 *
 * 为什么需要它：仓库里大量地方写着 `` `${root.path}\${rel}` ``，这在
 * Windows 上没问题（显示路径统一是 `D:/x`，拼出的 `D:/x\a.md` 能被
 * Win32 正确解析），但 Android 上根目录是 `/storage/emulated/0/notes`，
 * 拼出来变成 `/storage/emulated/0/notes\a.md` —— POSIX 只认 `/`，
 * 这会被当成**一个**名字里带反斜杠的目录项，文件永远找不到。
 *
 * 判据与 [`isWindowsPath`] 一致：盘符打头用 `\`，其余（以 `/` 开头的
 * POSIX 绝对路径）用 `/`。相对基准目录（空串/`.`）也按 `/` 处理，因为
 * 那只会出现在测试里。
 *
 * `rel` 里的两种分隔符都会归一成目标平台的分隔符，前导分隔符与多余的
 * 尾分隔符会被吃掉。基准为空时直接返回规范化后的 `rel`。
 */
export function joinPath(base: string | null | undefined, rel: string): string {
  const b = (base ?? '').replace(/[\\/]+$/, '');
  const win = isWindowsPath(b);
  const sep = win ? '\\' : '/';
  const tail = rel
    .replace(/^[\\/]+/, '')
    .replace(/[\\/]+/g, sep)
    .replace(/[\\/]+$/, '');
  if (!b) return tail;
  return tail ? `${b}${sep}${tail}` : b;
}
