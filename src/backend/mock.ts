/**
 * Mock 后端：纯浏览器开发与前端单元测试用。
 *
 * 用内存里的假文件系统模拟后端能力，使前端可以脱离 Rust 独立开发、
 * 也能被 Playwright E2E 直接驱动（架构文档 §10）。
 */

import {
  BackendError,
  type Annotation,
  type AppInfo,
  type Backend,
  type DocRead,
  type DraftRecord,
  type FileEntry,
  type FsChangeBatch,
  type MigrateReport,
  type NativeDragEvent,
  type PastedImageResult,
  type RenameResult,
  type BacklinkRef,
  type RootInfo,
  type WorkspaceInfo,
  type ScanMode,
  type SearchOptions,
  type TreeResult,
} from './types';
import { isMarkdownPath } from '@/app/paths';

interface MockFile {
  content: string;
  mtime: number;
  encoding: string;
  bom: boolean;
  eol: 'lf' | 'crlf';
}

export interface MockBackendOptions {
  root?: string;
  files?: Record<string, string>;
}

export interface MockBackend extends Backend {
  /** 测试用：直接改文件（模拟外部编辑器保存） */
  __setFile(path: string, content: string): void;
  /** 测试用：读取当前内存文件 */
  __getFile(path: string): string | undefined;
  /** 测试用：所有路径 */
  __list(): string[];
  /**
   * R7-2 测试用：读出最近一次 `setWindowTheme` 收到的主题。
   *
   * 浏览器里没有原生标题栏，「窗口跟着主题变色」这件事本身无法观测 ——
   * 能验证的只是「前端确实把主题传下去了」。这个钩子就是那个证据。
   */
  __windowTheme(): 'light' | 'dark' | 'sepia';
  /**
   * R11 S1 测试用：读出最近一次 `setAlwaysOnTop` 收到的值。
   *
   * 浏览器里没有真窗口，`setAlwaysOnTop` 无法观测 —— 能验证的只是
   * 「前端确实把请求传下去了」。`null` 表示一次都没调过。
   */
  __alwaysOnTop(): boolean | null;
  /**
   * R11 S6 测试用：取出所有 `shellOpenWith` 调用记录。
   *
   * `editor` 为 `null` 表示走的是系统「打开方式」对话框分支。
   */
  __openWithCalls(): { path: string; editor: string | null }[];
  /** R11 S6 测试用：清空 `shellOpenWith` 调用记录 */
  __clearOpenWith(): void;
  /** R11 S6 测试用：取出所有 `browseReveal` 收到的路径 */
  __revealCalls(): string[];
  /** R11 P7 测试用：读出最近一次 `watchStart` 收到的 `standalonePath` */
  __watchStandalone(): string | null;
  /** P0-1 测试用：取出所有「系统打开」调用记录 */
  __opened(): { kind: 'url' | 'file' | 'reveal'; target: string; confirmed: boolean }[];
  /** P0-1 测试用：清空调用记录 */
  __clearOpened(): void;
  /** P1-4 测试用：取出最近一次 `relinkOrphanClean` 收到的路径 */
  __orphanCleanPaths(): string[];
  /**
   * R15-F4 测试用：读出落盘过的粘贴图片（`relMarkdownPath -> data URL`）。
   *
   * 真实后端写的是磁盘文件，浏览器里看不到；mock 把它存成 `data:` URL，
   * 这样 `assetUrl()` 返回的东西真的能被 `<img src>` 加载 —— 否则
   * 「粘贴截图后右侧预览出图」这条 E2E 就只能查字符串、看不到渲染结果。
   */
  __pastedImages(): Record<string, string>;
  /**
   * R16-5 测试用：直接把一条草稿塞进内存表（跳过界面）。
   *
   * 「应用崩溃前留下了草稿」这个前提在浏览器里没法自然产生 —— 不能真的
   * 杀页面。所以测试必须先种一条草稿、再让界面去发现它。钩子不接受
   * `updatedAt`，用真实的「刚刚」，避免断言里出现 1970 年。
   */
  __seedDraft(path: string, content: string, baseMtime?: number, baseHash?: string): void;
  /** R16-5 测试用：读出当前所有草稿（按归一化键） */
  __drafts(): Record<string, { content: string; baseMtime: number; baseHash: string }>;
  /** R16-6 测试用：读出 mock 里建过的空目录（小写相对路径） */
  __dirs(): string[];
  /** P0-3 测试用：模拟一次原生拖放（浏览器里没法造真的拖放） */
  __emitDrag(e: NativeDragEvent): void;
  /**
   * P1-6 测试用：让下一次 `dialogOpenFolder` 返回指定目录。
   *
   * 真实后端弹的是原生选择器，mock 里只能返回那个固定的 `root`。
   * 多根 / 多工作区的用例需要第二个目录，没有这个钩子就只能绕过界面
   * 直接改 store —— 那恰好绕开了「入口存在与否」这个被审计点名的缺陷。
   */
  __nextFolder(path: string): void;
  /**
   * P0-5 测试用：模拟一次窗口关闭请求。
   *
   * 返回 true 表示「这次关闭被放行了」（等价于真机上窗口真的关掉）；
   * 返回 false 表示被未保存修改保护拦下了。
   */
  __emitCloseRequest(): Promise<boolean>;
}

const EOL = '\n';

/** 从内容里抽取待办（与 Rust 端语义一致：跳过围栏） */
function scanTasks(text: string): { line: number; checked: boolean }[] {
  const out: { line: number; checked: boolean }[] = [];
  let fence: string | null = null;
  text.split('\n').forEach((line, i) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const mark = trimmed.startsWith('```') ? '`' : '~';
      if (fence === null) fence = mark;
      else if (fence === mark) fence = null;
      return;
    }
    if (fence !== null) return;
    const m = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/.exec(line);
    if (m?.[1]) {
      out.push({ line: i, checked: m[1] !== ' ' });
    }
  });
  return out;
}

/** 迁移的「什么都没找到」结果 —— 后端与 mock 共用同一形状 */
function emptyMigrateReport(): MigrateReport {
  return {
    found: false,
    source: '',
    progressImported: 0,
    recentImported: 0,
    annotationsImported: 0,
    historyFilesCopied: 0,
    progressSkipped: 0,
    annotationsSkipped: 0,
    notes: [],
  };
}

function titleOf(text: string): string {
  let firstBody: string | null = null;
  const lines = text.split('\n');
  for (let i = 0; i < Math.min(lines.length, 41); i++) {
    const s = (lines[i] ?? '').trim().replace(/^\uFEFF/, '');
    if (!s || s.startsWith('```') || s.startsWith('>')) continue;
    const hm = /^(#{1,3})\s+(.*)$/.exec(s);
    if (hm?.[2]) return hm[2].replace(/#+\s*$/, '').trim();
    if (/^#{4,}/.test(s)) continue;
    if (s.startsWith('|') || s.startsWith('![')) continue;
    if (firstBody === null) {
      firstBody = s.replace(/[*`_[\]]/g, '').trim().slice(0, 60);
    }
  }
  return firstBody ?? '';
}

/** 与 `workspace.rs::LARGE_ROOT_FILE_THRESHOLD` 同值 */
const LARGE_ROOT_FILE_THRESHOLD = 20_000;
/** 模拟出来的「超大目录」估算文件数（要大于阈值才有说服力） */
const LARGE_ROOT_FILE_COUNT = 23_456;

/**
 * mock 里「一眼就是文件」的扩展名（对应 `workspace.rs::prepare_root` 的
 * `NotFound("…（这不是一个文件夹）")` 分支）。
 *
 * 刻意只列常见的可执行/文档扩展名：`笔记.v2` 这种带点的目录名很常见，
 * 用「有没有点」判定会把目录误伤。真实的「是不是目录」只有文件系统知道。
 */
const MOCK_FILE_EXTS = /\.(exe|bat|cmd|ps1|com|scr|msi|zip|rar|7z|pdf|docx?|xlsx?|pptx?|txt|png|jpe?g|gif|mp4|mp3)$/i;

/**
 * mock 的 `assetUrl` 返回值：1x1 透明 PNG 的 data URL。
 *
 * 为什么不返回原路径：普通浏览器会把 `D:\x\y.png` 当 `file:///D:/x/y.png`
 * 去加载并拒绝，控制台留下 `Not allowed to load local resource`，让
 * 「没有运行期异常」的断言误报。data URL 既能真的 load，又不碰文件系统。
 */
const MOCK_ASSET_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk' +
  'YPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/**
 * 估算一个目录里有多少文件（P2-2）。
 *
 * 对应 `workspace.rs::estimate_file_count`。造 2 万个真文件不现实，
 * 所以按名字约定触发：路径里含 `huge` 或 `大目录` 就报一个超阈值的数。
 */
function estimateFileCount(path: string, realCount: number): number {
  const low = path.toLowerCase();
  return low.includes('huge') || path.includes('大目录') ? LARGE_ROOT_FILE_COUNT : realCount;
}

/**
 * 从一段 Markdown 里抽出所有出链 —— 与 `search.rs::extract_outlinks` 对齐。
 *
 * 两条硬规则都照 Rust 抄：
 * 1. **跳过围栏代码块**（``` 或 ~~~），否则示例代码里的链接会被当真正链接；
 * 2. wiki 链接取 `[[目标|别名]]` 的目标部分。
 */
interface MockOutLink {
  target: string;
  line: number;
  kind: 'md' | 'wiki';
}

function scanOutlinks(rel: string, content: string): MockOutLink[] {
  const slash = rel.lastIndexOf('/');
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
  const out: MockOutLink[] = [];
  let fence: string | null = null;
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const trimmed = line.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const mark = trimmed.startsWith('```') ? '`' : '~';
      if (fence === null) fence = mark;
      else if (fence === mark) fence = null;
      continue;
    }
    if (fence !== null) continue;
    for (const t of findWikiTargets(line)) {
      out.push({ target: resolveRel(dir, t), line: i, kind: 'wiki' });
    }
    for (const t of findMdTargets(line)) {
      out.push({ target: resolveRel(dir, t), line: i, kind: 'md' });
    }
  }
  return out;
}

function findWikiTargets(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i + 1 < line.length) {
    if (line[i] === '[' && line[i + 1] === '[') {
      const end = line.indexOf(']]', i + 2);
      if (end >= 0) {
        const inner = line.slice(i + 2, end);
        const target = (inner.split('|')[0] ?? inner).trim();
        if (target) out.push(target);
        i = end + 2;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * 抽 `[文字](目标)` 形式的 md 链接。
 *
 * 只认指向 `.md` 一类文件的链接：`https://…`、`#anchor`、`mailto:` 都不算
 * 反向链接（Rust 侧 `find_md_links` 之后还有一层 `is_md_path` 过滤）。
 */
function findMdTargets(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === ']' && line[i + 1] === '(') {
      const end = line.indexOf(')', i + 2);
      if (end >= 0) {
        const raw = line.slice(i + 2, end).trim();
        // 去掉尖括号包裹与 title 部分： [x](a.md "t")
        const bare = raw.replace(/^</, '').replace(/>$/, '').split(/\s+/)[0] ?? '';
        const noAnchor = bare.split('#')[0] ?? '';
        if (noAnchor && /\.(md|markdown|mdown|mkd)$/i.test(noAnchor)) out.push(noAnchor);
        i = end + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/** 与 `search.rs::resolve_rel` 一致：拼上所在目录再把 `..`/`.` 折掉 */
function resolveRel(dir: string, rel: string): string {
  const stack: string[] = [];
  for (const part of `${dir}${rel}`.split('/')) {
    if (part === '..') stack.pop();
    else if (part !== '.' && part !== '') stack.push(part);
  }
  return stack.join('/');
}

/** 与 `search.rs::wiki_resolves_to` 一致：wiki 链接按**文件名**解析 */
function wikiResolves(linkTarget: string, targetRel: string, targetName: string): boolean {
  const t = linkTarget.trim();
  if (!t) return false;
  if (t === targetRel) return true;
  const strip = (s: string): string => {
    const lower = s.toLowerCase();
    for (const ext of ['.markdown', '.mdown', '.mkd', '.md']) {
      if (lower.endsWith(ext)) return s.slice(0, s.length - ext.length);
    }
    return s;
  };
  const a = strip(t);
  const b = strip(targetRel);
  if (a === b) return true;
  // 只写了文件名（不含目录）才算同名匹配 —— 与 Rust 侧 `!t.contains('/')` 一致，
  // 否则 `[[other/b]]` 会误指到任何叫 b.md 的文件。
  if (!t.includes('/')) return a === strip(targetName);
  return false;
}

/**
 * 搜索匹配器 —— 与 `src-tauri/src/search.rs::build_matcher` 保持同一套语义。
 *
 * 审计书 P2-2 点名「补齐 `mock.ts` 的正则/全词搜索」：以前 mock 只做
 * `terms.every(t => low.includes(t))`，于是前端把「正则 / 全词」开关打开后，
 * Playwright 跑在 mock 上根本看不到行为差异 —— 测试等于没测。这里照 Rust
 * 端逐条对齐：
 * - `regex` 单独开：查询当正则，大小写不敏感；
 * - `wholeWord` 单独开：查询当字面量转义后套 `\b`（**不能反过来先套 \b 再转义**，
 *   否则用户输入 `a.b` 里的 `.` 会被当通配符）；
 * - 两者都开：查询当正则但套 `\b`；
 * - 都不开：按空白切词，每个词都命中才算（AND）。
 *
 * 正则不合法时返回 `null`，调用方按 Rust 端的样子返回空结果（Rust 是把错误塞进
 * `terms` 字段）。
 */
interface MockMatcher {
  terms: string[];
  matches: (lower: string) => boolean;
  ranges: (lower: string) => Array<[number, number]> | null;
}

function mockMatcher(q: string, opts?: SearchOptions): MockMatcher | null {
  const trimmed = q.trim();
  if (trimmed === '') return null;
  const useRegex = opts?.regex === true;
  const whole = opts?.wholeWord === true;

  if (useRegex || whole) {
    let src: string;
    if (whole && useRegex) src = `\\b(?:${trimmed})\\b`;
    else if (whole) src = `\\b${escapeRe(trimmed)}\\b`;
    else src = trimmed;
    let re: RegExp;
    try {
      // Rust 端用 regex_lite，没有 u 标志；这里也不加，保持 \b 的 ASCII 语义一致。
      re = new RegExp(src, 'gi');
    } catch {
      return null;
    }
    const collect = (lower: string): Array<[number, number]> | null => {
      re.lastIndex = 0;
      const out: Array<[number, number]> = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(lower)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        out.push([m.index, m.index + m[0].length]);
        if (out.length > 50) break;
      }
      return out.length === 0 ? null : out;
    };
    return {
      // 与 search.rs::Matcher::terms 一致：正则分支返回 `vec![原始查询]`（不是转义后的 src）
      terms: [trimmed],
      matches: (lower) => collect(lower) !== null,
      ranges: collect,
    };
  }

  const terms = trimmed
    .split(/\s+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return null;
  return {
    terms,
    matches: (lower) => terms.every((t) => lower.includes(t)),
    ranges: (lower) => {
      const out: Array<[number, number]> = [];
      for (const t of terms) {
        const p = lower.indexOf(t);
        if (p < 0) return null;
        out.push([p, p + t.length]);
      }
      return out.length === 0 ? null : out;
    },
  };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把 JS 的 UTF-16 码元区间换算成 UTF-8 字节区间。
 *
 * 真实后端（Rust）返回的 `ranges` 全是字节偏移，前端 `SearchPanel` 按字节切；
 * mock 里 `String.prototype.indexOf` 给的是码元偏移。纯 ASCII 两者相同，一旦
 * 出现中文/emoji 就会错位，把 `highlightRanges` 切坏成乱码。
 */
function toByteRanges(text: string, ranges: Array<[number, number]>): Array<[number, number]> {
  const byteOf = new Array<number>(text.length + 1);
  let acc = 0;
  for (let i = 0; i < text.length; i++) {
    byteOf[i] = acc;
    const code = text.charCodeAt(i);
    if (code < 0x80) acc += 1;
    else if (code < 0x800) acc += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // 代理对：两个码元合起来 4 字节，第一个码元记起点，第二个码元不推进
      acc += 4;
      byteOf[i + 1] = acc;
      i += 1;
    } else acc += 3;
  }
  byteOf[text.length] = acc;
  return ranges.map(([s, e]) => [
    byteOf[Math.min(s, text.length)] ?? acc,
    byteOf[Math.min(e, text.length)] ?? acc,
  ]);
}

/* ---------------------- R6-1：mock 导出辅助函数 ---------------------- */

/**
 * 触发一次浏览器下载。
 *
 * mock 没有系统「另存为」对话框可用，所以退化成 `<a download>`：这样
 * `npm run dev` 与 Playwright 的 `page.waitForEvent('download')` 都能拿到
 * 真实文件名与字节流，前端调用路径（含 `saved` 判断）与真机完全一致。
 *
 * `revokeObjectURL` 必须延后：立刻 revoke 会让下载在部分浏览器里拿到 0 字节。
 */
function triggerBrowserDownload(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** 清洗导出的推荐文件名（与 Rust `sanitize_file_name` 同规则）。 */
function sanitizeMockName(raw: string): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  return cleaned || 'export';
}

/** 补上后缀（与 Rust `ensure_ext` 同规则：已有同名后缀就不动）。 */
function ensureMockExt(name: string, ext: string): string {
  return new RegExp(`\\.${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i').test(name)
    ? name
    : `${name}.${ext}`;
}

/** 裸 Base64 → 字节（mock 侧只需要能触发下载，不做严格校验）。 */
function base64ToBytesMock(input: string): ArrayBuffer {
  const bin = atob(input.replace(/\s+/g, ''));
  // 用 ArrayBuffer 而不是 Uint8Array：TS 6 的 `BlobPart` 只接受
  // `ArrayBufferView<ArrayBuffer>`，而 `new Uint8Array(n)` 推断出的
  // backing buffer 是 `ArrayBufferLike`（可能被 SharedArrayBuffer 满足），
  // 直接传进 `new Blob([...])` 会报 TS2322。
  const buf = new ArrayBuffer(bin.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i += 1) view[i] = bin.charCodeAt(i);
  return buf;
}

/* ------------------- R7-2：本机文件夹浏览的假树 ------------------- */

/**
 * mock 浏览树的根前缀。
 *
 * 刻意不用 `D:\mock-root`（工作区根的路径）—— 两者混在一起会让
 * 「在工作区里打开的文档」和「从本机浏览打开的文档」在某些断言里看起来
 * 一样，测出来的东西就不可信了。
 */
const MOCK_BROWSE = 'D:\\mock-home';

interface MockBrowseNode {
  name: string;
  isDir: boolean;
  isMd: boolean;
  size: number;
  mtime: number;
}

/**
 * 一棵稳定的假目录树（键为**小写正斜杠**路径）。
 *
 * 形状与真实磁盘一致：`mock-home`（主目录）下挂 `Desktop` / `Documents` /
 * `Downloads` 三个常用位置，`Documents` 里再嵌一层 `notes` 用来测「逐级进入」
 * 与「面包屑返回」。`showAll` 的差异靠一个 `.txt` 体现。
 */
const MOCK_BROWSE_TREE: Record<string, MockBrowseNode[]> = {
  'd:/mock-home': [
    { name: 'Desktop', isDir: true, isMd: false, size: 0, mtime: 0 },
    { name: 'Documents', isDir: true, isMd: false, size: 0, mtime: 0 },
    { name: 'Downloads', isDir: true, isMd: false, size: 0, mtime: 0 },
  ],
  'd:/mock-home/desktop': [
    { name: '桌面便签.md', isDir: false, isMd: true, size: 42, mtime: 1_700_000_000_000 },
  ],
  'd:/mock-home/documents': [
    { name: 'notes', isDir: true, isMd: false, size: 0, mtime: 0 },
    { name: '简历.md', isDir: false, isMd: true, size: 128, mtime: 1_700_000_001_000 },
    { name: '清单.txt', isDir: false, isMd: false, size: 9, mtime: 1_700_000_002_000 },
  ],
  'd:/mock-home/documents/notes': [
    { name: '周记.md', isDir: false, isMd: true, size: 64, mtime: 1_700_000_003_000 },
    { name: '随笔.mdown', isDir: false, isMd: true, size: 55, mtime: 1_700_000_004_000 },
  ],
  'd:/mock-home/downloads': [],
  'd:/': [
    { name: 'mock-home', isDir: true, isMd: false, size: 0, mtime: 0 },
  ],
};

/**
 * 假目录树里那几个 `.md` 的正文（键同样是**小写正斜杠**绝对路径）。
 *
 * 为什么非要给它们内容：R7-3 起「本机」面板可以点开任意 md，走的
 * `openDoc(absPath)`。以前 mock 的 `docRead` 只查工作区种子文件的 `files`
 * 表，点开假树里的 `简历.md` 一律 404 —— 于是 E2E 里「点 md 在阅读区
 * 渲染打开」这条断言根本写不出来（只能断言「点了没崩」这种废话）。
 * 现在这几个文件是真能打开的真文档。
 */
const MOCK_BROWSE_FILES: Record<string, string> = {
  'd:/mock-home/desktop/桌面便签.md': '# 桌面便签\n\n从「本机」面板打开的示例文档。\n',
  'd:/mock-home/documents/简历.md': '# 简历\n\n## 技能\n\n- TypeScript\n- Rust\n',
  'd:/mock-home/documents/notes/周记.md': '# 周记\n\n这一周把多级目录树做完了。\n',
  'd:/mock-home/documents/notes/随笔.mdown': '# 随笔\n\n.mdown 也是 Markdown。\n',
};

/**
 * 把字面量 `.` / `..` 段解开，并去掉尾随斜杠（R9-2）。
 *
 * 真后端用 `path_guard::canonicalize`（`std::fs::canonicalize` 的薄封装），
 * 它会把 `D:\a\b\..\b` 折成 `D:\a\b`。mock 没有磁盘可问，只能自己算：
 *
 *  * 盘符根（`D:\`）与 UNC（`\\server\share`）原样保留前缀；
 *  * `.` 段直接丢掉；`..` 段弹掉栈里最后一段，但**不弹出根前缀** ——
 *    `D:\..` 仍然是 `D:\`，这是 Windows 的实际语义；
 *  * 输出统一反斜杠，与真后端 `display_path` 的口径一致。
 *
 * 这里只做「纯字符串层面成立」的化简，不做符号链接解析 —— 用户能看到的
 * `..` 也就这些，剩下的交给真后端。
 */
function normalizeBrowsePath(raw: string): string {
  const unified = raw.trim().replace(/\//g, '\\');
  const drive = /^([A-Za-z]:)\\?(.*)$/.exec(unified);
  const unc = /^(\\\\[^\\]+\\[^\\]+)\\?(.*)$/.exec(unified);
  const prefix = drive ? `${drive[1]}\\` : unc ? `${unc[1]}\\` : '';
  const rest = drive ? drive[2] : unc ? unc[2] : unified.replace(/^\\+/, '');
  const stack: string[] = [];
  for (const seg of (rest ?? '').split('\\')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      // 根前缀不可弹：`D:\..` 就是 `D:\`。
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  if (!prefix) return stack.join('\\');
  return stack.length > 0 ? `${prefix}${stack.join('\\')}` : prefix;
}

/** 算 mock 路径的父目录；盘符根返回 null */
function parentOfMock(dir: string): string | null {
  const norm = dir.replace(/\\/g, '/').replace(/\/+$/, '');
  // `d:` 这种盘符根没有父目录
  if (/^[a-z]:$/i.test(norm)) return null;
  const i = norm.lastIndexOf('/');
  if (i < 0) return null;
  const parent = norm.slice(0, i);
  return parent.length === 2 && /^[a-z]:$/i.test(parent) ? `${parent}\\` : parent;
}

/**
 * mock 侧的「自定义忽略规则」判定（R6-4）。
 *
 * 真实实现在 Rust 里用 `ignore::gitignore::GitignoreBuilder` 编译，
 * Playwright 跑的是 mock 后端，拿不到那段代码。为了让「侧栏隐藏 +
 * 搜索搜不到」这条链路**离线可测**，这里实现 gitignore 的一个子集：
 *
 *  * 空行与 `#` 注释跳过；
 *  * `!` 前缀表示取反（后匹配的覆盖先匹配的）；
 *  * 尾部 `/` 只匹配目录（但目录被忽略时，其内部文件也算被忽略）；
 *  * 不含 `/` 的 pattern 匹配**任意层级**的 basename（gitignore 语义，
 *    不是 shell glob 的「只在当前层」）；
 *  * 含 `**` 的 pattern 按「任意层级」翻译成正则。
 *
 * **不追求 100% 等价**：真实语义的一些角落（比如「`a` + 双星 + `/b`」
 * 那种要求 `**` 至少吃掉一层的写法）这里用 `.*` 近似。测试断言的场景
 * （`**\/drafts/**`、`*.tmp.md`）都是精确的。
 */
export function mockIgnoreMatcher(rawRules: string): (rel: string, isDir: boolean) => boolean {
  interface Rule {
    re: RegExp;
    negate: boolean;
    dirOnly: boolean;
  }
  const rules: Rule[] = [];
  for (const rawLine of rawRules.split(/\r?\n/)) {
    let line = rawLine.trim().replace(/\\/g, '/');
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) {
      negate = true;
      line = line.slice(1);
    }
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    if (!line) continue;
    // 逐个字符翻译成正则：只特殊处理 `*` / `**` / `?`，其余转义。
    let src = '';
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '*') {
        if (line[i + 1] === '*') {
          // `**` → 任意层级（含空）
          src += '.*';
          i += 1;
          // 吃掉 `**/` 里那个多余的斜杠，避免要求「至少一层」
          if (line[i + 1] === '/') i += 1;
        } else {
          src += '[^/]*';
        }
      } else if (ch === '?') {
        src += '[^/]';
      } else {
        src += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      }
    }
    // 不含 `/` 的 pattern 匹配任意层级的 basename；含 `/` 的从头锚定。
    const anchored = line.includes('/');
    const body = anchored ? `^${src}$` : `(?:^|/)${src}$`;
    rules.push({ re: new RegExp(body), negate, dirOnly });
  }
  if (rules.length === 0) return () => false;

  return (rel: string, isDir: boolean): boolean => {
    const normalized = rel.replace(/\\/g, '/');
    const segments = normalized.split('/');
    // 祖先目录前缀（**不含自己**）：`a/b/c.md` → `['a', 'a/b']`。
    //
    // 这是 `Gitignore::matched_path_or_any_parents` 等价物的关键：
    // 问「`drafts/a.md` 是否被忽略」时，必须连 `drafts` 这个目录本身
    // 也拿去匹配，否则 `drafts/`（目录规则）和 `drafts`（无斜杠的
    // basename 规则）都不会命中文件。
    const ancestors: string[] = [];
    for (let i = 1; i < segments.length; i += 1) ancestors.push(segments.slice(0, i).join('/'));

    let ignored = false;
    for (const rule of rules) {
      // 目录规则只对目录生效：文件只能被它的**祖先**目录命中，
      // 不能因为自己的名字恰好等于某个目录规则就被忽略
      // （`build/` 不该吃掉一个叫 `build` 的文件）。
      const candidates = rule.dirOnly
        ? isDir
          ? [...ancestors, normalized]
          : ancestors
        : [normalized, ...ancestors];
      if (candidates.some((c) => rule.re.test(c))) ignored = !rule.negate;
    }
    return ignored;
  };
}

export function createMockBackend(opts: MockBackendOptions = {}): MockBackend {  const root = opts.root ?? 'D:\\mock-root';
  const files = new Map<string, MockFile>();
  let clock = 1_700_000_000_000;
  /** R7-2：最近一次 `setWindowTheme` 的入参，供测试断言「主题同步给了原生窗口」 */
  let windowTheme: 'light' | 'dark' | 'sepia' = 'dark';
  /** R11 S1：最近一次 `setAlwaysOnTop` 的入参（`null` = 没调过） */
  let alwaysOnTop: boolean | null = null;
  /** R11 S6：`shellOpenWith` 与 `browseReveal` 的调用记录 */
  const openWithCalls: { path: string; editor: string | null }[] = [];
  const revealCalls: string[] = [];
  /** R11 P7：最近一次 `watchStart` 收到的工作区外单文件路径 */
  let watchStandalone: string | null = null;
  const roots: RootInfo[] = [];
  /* P1-6：多命名工作区。
     `activeWsId` 是「当前正在用的那个」——`roots` 始终代表它。
     mock 里没有数据库，这份数组就是全部真相；真实后端把它存在 SQLite 里。 */
  const workspaces: WorkspaceInfo[] = [];
  let activeWsId: string | null = null;
  let wsSeq = 0;
  /**
   * 把当前内存里的工作区写回 `workspaces`（P1-6 保真）。
   *
   * 对应 `commands.rs::persist_workspace` —— 真实后端在 `root_add` /
   * `root_remove` 之后都会调它，所以「加了一个根」这件事会立刻落到当前
   * 工作区的记录里，切走再切回来根还在。
   *
   * mock 以前只在 `workspaceSave` 里存快照，于是「另存为之后再加根」的
   * 场景切回来只剩一个根 —— 那不是产品缺陷，是 mock 没做持久化。
   * 没有活动工作区时是空操作（第一次保存才建记录）。
   */
  function persistWorkspace(): void {
    if (!activeWsId) return;
    const at = workspaces.findIndex((w) => w.id === activeWsId);
    if (at < 0) return;
    workspaces[at] = {
      ...workspaces[at]!,
      roots: roots.map((r) => ({ ...r })),
      lastUsedAt: Date.now(),
    };
  }
  /** P1-6 测试用：下一次 `dialogOpenFolder` 返回这个目录（用完即清） */
  let nextFolder: string | null = null;
  const progress = new Map();
  const recents: Array<{ kind: 'file' | 'folder'; path: string; pinned: boolean; at: number }> = [];
  const uiPrefs: Record<string, unknown> = {};
  let session: Record<string, unknown> | null = null;
  const anns: Annotation[] = [];
  let watching = false;
  /**
   * R15-F4：粘贴图片的内存表（`relMarkdownPath` → `data:` URL）。
   *
   * 真实后端写到 `<文档目录>/assets/` 下；mock 不碰磁盘，把它存成 data URL
   * 让 `assetUrl()` 能返回一个真的能被 `<img>` 加载的地址。
   */
  const pastedImages = new Map<string, string>();

  /**
   * R16-5：未保存草稿表（归一化路径键 → 记录）。
   *
   * 键必须是「小写 + 正斜杠」的归一化形态，才能和真实后端的 `path_key`
   * 行为一致 —— 否则「同一文件用反斜杠再存一次就变成两条草稿」这类问题
   * 在 mock 里永远测不出来（Rust 侧有 `draft_keys_are_slash_and_case_insensitive`
   * 单测钉住，mock 必须同构）。
   */
  const drafts = new Map<string, DraftRecord>();
  const draftKey = (path: string): string => path.replace(/\\/g, '/').toLowerCase();

  /**
   * R16-6：mock 里「刚才建过哪些空目录」。
   *
   * 真实后端建的是真文件夹，但侧栏树是从 Markdown 文件列表反推的，空目录
   * **本来就不会出现在树里**。所以这里也不需要把 mockDirs 塞进文件表 ——
   * 它只用来实现「同目录不能建两次」这条契约，以及给测试断言用。
   */
  const mockDirs = new Set<string>();

  /**
   * 当前自定义忽略规则的判定函数（R6-4）。
   *
   * 每次都按 `uiPrefs.ignoreRules` 现编：规则串只有几行，编译成本可以忽略，
   * 而缓存反而要处理「uiSet 之后失效」的时序。真实后端是按根缓存编译结果的，
   * mock 只有单根，现编最简单也最不容易错。
   */
  function ignoreHit(rel: string, isDir = false): boolean {
    const raw = uiPrefs['ignoreRules'];
    if (typeof raw !== 'string' || raw.trim() === '') return false;
    return mockIgnoreMatcher(raw)(rel, isDir);
  }

  /* N09 文件关联的内存状态：真实实现写注册表，mock 只记在内存里 */
  const assoc = {
    registered: false,
    exe: 'D:\\mock-root\\md-reader.exe',
    progId: 'MDReader.md',
    supportedExts: ['.md', '.markdown', '.mdown', '.mkd'],
    extensions: ['.md', '.markdown', '.mdown', '.mkd'].map((ext) => ({
      ext,
      isDefault: false,
      inOpenWith: false,
    })),
  };
  const shellMenu = { enabled: false };

  /* P0-1：记录所有「系统打开」调用，E2E 用它验证分流是否走对路径。
     真实后端会真的去调系统，mock 只记账。 */
  const opened: { kind: 'url' | 'file' | 'reveal'; target: string; confirmed: boolean }[] = [];
  const DANGEROUS_MOCK = new Set([
    'bat', 'cmd', 'ps1', 'ps1xml', 'ps2', 'psc1', 'psc2', 'vbs', 'vbe', 'vb', 'wsf', 'wsh',
    'js', 'jse', 'mjs', 'hta', 'sh', 'bash', 'zsh', 'py', 'rb', 'pl',
    'exe', 'com', 'scr', 'pif', 'msi', 'msp', 'msix', 'appx', 'jar', 'application', 'cpl', 'msc',
    'reg', 'inf', 'scf', 'gpedit',
    'lnk', 'url',
  ]);

  const mockShellMenu = () => ({
    supported: true,
    enabled: shellMenu.enabled,
    label: '用 MD 阅读器打开',
    exe: assoc.exe,
    targets: [
      { id: 'file', label: '用 MD 阅读器打开', enabled: shellMenu.enabled },
      { id: 'directory', label: '用 MD 阅读器打开', enabled: shellMenu.enabled },
      { id: 'background', label: '用 MD 阅读器打开', enabled: shellMenu.enabled },
    ],
  });
  const mockAssoc = () => ({
    supported: true,
    registered: assoc.registered,
    progId: assoc.progId,
    exe: assoc.exe,
    extensions: assoc.extensions.map((e) => ({ ...e })),
    supportedExts: [...assoc.supportedExts],
  });
  let pendingChanges: FsChangeBatch | null = null;

  const seed: Record<string, string> = opts.files ?? {
    'README.md': '# Mock 文档\n\n这是一个用于前端开发的假文件。\n\n- [ ] 待办一\n- [x] 待办二\n',
    'notes/a.md': '# A 笔记\n\n内容 A。\n\n- [ ] A 的待办\n',
    'notes/b.md': '# B 笔记\n\n内容 B。\n\n```js\nconst x = 1;\n```\n',
  };
  for (const [rel, content] of Object.entries(seed)) {
    files.set(rel, { content, mtime: clock++, encoding: 'utf-8', bom: false, eol: 'lf' });
  }

  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  // P0-3：原生拖放单独一条通道（真实后端由 onDragDropEvent 补齐 type）
  const dragListeners = new Set<(e: NativeDragEvent) => void>();
  // P0-5：窗口关闭请求的拦截器（真实后端由 Rust 侧 window event 触发）
  const closeListeners = new Set<() => Promise<boolean> | boolean>();
  // P1-3：全屏状态（真实后端由 wry 的 window.setFullscreen 管）
  let mockFullscreen = false;
  // P1-4：最近一次 `relinkOrphanClean` 收到的路径（E2E 断言用）
  let lastOrphanCleanPaths: string[] = [];
  // P1-7：后台扫描作业（jobId → 已取消标记）。真实后端用 AtomicBool，
  // mock 里扫描本来就是同步跑完的，这个表只为了让 cancel 的返回值有意义。
  const scanJobs = new Set<string>();

  function emit(event: string, payload: unknown) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch {
        /* ignore */
      }
    }
  }

  function entryOf(rel: string): FileEntry | null {
    const f = files.get(rel);
    if (!f) return null;
    const name = rel.split('/').pop() ?? rel;
    const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    return {
      path: `${root}\\${rel.replace(/\//g, '\\')}`,
      rel,
      name,
      dir,
      size: f.content.length,
      mtime: f.mtime / 1000,
      title: titleOf(f.content),
      // P2-1：四个扩展名都算 Markdown，与 `scanner.rs::MD_EXTS` 保持一致
      isMd: isMarkdownPath(name),
      ext: (name.split('.').pop() ?? '').toLowerCase(),
    };
  }

  function ensureRoot(): RootInfo {
    if (roots.length === 0) {
      roots.push({ id: 'mock-root', path: root, name: 'mock-root', fileCount: files.size });
    }
    return roots[0] as RootInfo;
  }

  /**
   * 把 IPC 收到的绝对路径换算成 mock 内部用的根内相对路径（正斜杠）。
   *
   * 前端传进来的路径可能来自 `FileEntry.path`（反斜杠、`${root}\...`），
   * 也可能来自 `openDoc` 之类直接拿到的正斜杠形式，两种都得认。
   */
  function relOfPath(path: string): string {
    const slashed = path.replace(/\\/g, '/').replace(/\/+$/, '');
    const r = root.replace(/\\/g, '/').replace(/\/+$/, '');
    // R15-F1：路径正好等于根本身时必须返回空串（=「就在根目录里」）。
    // 以前只判 `startsWith(root + '/')`，于是 `D:\mock-root` 原样落进
    // 「相对路径」分支变成 `D:/mock-root`，调用方（fsCreateFile）拿它去
    // 校验目录存在性 → 永远 false → 报「找不到这个文件夹」。
    if (slashed.toLowerCase() === r.toLowerCase()) return '';
    if (slashed.toLowerCase().startsWith(`${r.toLowerCase()}/`)) {
      return slashed.slice(r.length + 1);
    }
    return slashed.replace(/^\/+/, '');
  }

  return {
    kind: 'mock',

    async backendReady() {
      return true;
    },

    async appInfo(): Promise<AppInfo> {
      return {
        name: 'MD 阅读器（Mock）',
        version: '3.0.0-mock',
        dataDir: 'D:\\mock-data',
        portable: false,
        schemaVersion: 1,
      };
    },

    async dialogOpenFolder() {
      // P1-6：多根用例需要第二个目录；设过 `__nextFolder` 就消费掉它。
      if (nextFolder !== null) {
        const p = nextFolder;
        nextFolder = null;
        return p;
      }
      return root;
    },

    async dialogOpenFiles() {
      const first = files.keys().next();
      return first.done ? [] : [`${root}\\${first.value}`];
    },

    async rootAdd(path, confirm) {
      // P2-2/mock 保真：真实后端对「存在但不是文件夹」的路径抛
      // `AppError::NotFound("…（这不是一个文件夹）")`（见
      // `src-tauri/src/workspace.rs::prepare_root`）。mock 以前无脑成功，
      // 于是「拖一个 .exe 进来」在离线套件里会变成「静默加了个根」，
      // 而真机上用户看到的是明确拒收 —— 两边行为不一致就测不出问题。
      //
      // mock 没有真实文件系统，只能用扩展名列表近似。这里刻意保守：
      // 只认常见的「一眼就是文件」的扩展名，其它（包括 `笔记.v2` 这种
      // 带点的目录名）仍当目录放行，避免把目录用例误伤。
      if (MOCK_FILE_EXTS.test(path)) {
        throw new BackendError('not_found', `找不到这个路径：${path}（这不是一个文件夹）`);
      }
      // P2-2：大目录阈值模拟。
      //
      // 真实后端在 `workspace.rs::prepare_root` 里估算文件数，超过
      // `LARGE_ROOT_FILE_THRESHOLD = 20_000` 就抛 `needs_confirm` +
      // `detail.fileCount/path`，前端据此弹三选一。以前 mock 永远返回成功，
      // 于是「加一个几十万文件的目录」这条最容易出事、也最需要确认的路径
      // 在离线 Playwright 里完全测不到（审计 P2-2 点名的另一项）。
      //
      // 判据：路径里带 `huge` / `大目录` 字样（`estimateFileCount` 负责判定），
      // 造 2 万个真文件在 mock 里不现实。用显式开关而不是随机行为，
      // 否则其它用例会被莫名其妙拦下来。
      const estimated = estimateFileCount(path, files.size);
      if (!confirm && estimated > LARGE_ROOT_FILE_THRESHOLD) {
        throw new BackendError(
          'needs_confirm',
          '这个文件夹很大',
          'largeDirectory',
          undefined,
          { fileCount: estimated, path: path.replace(/\\/g, '/') },
        );
      }
      // 幂等：重复添加同一个目录直接返回已有的根（与 Rust 侧语义一致）
      const exists = roots.find((r) => r.path === path);
      if (exists) return exists;
      // P1-6：根的 id 必须唯一。以前这里写死 `'mock-root'`，多根用例里
      // 第二个根本拿到同一个 id —— `setActiveRoot` / `<select value>` 全都
      // 认不出是哪一个，切工作区时会静默跳回第一个根。
      const info: RootInfo = {
        id: roots.length === 0 ? 'mock-root' : `mock-root-${roots.length + 1}`,
        path,
        name: path.split(/[\\/]/).pop() ?? path,
        fileCount: files.size,
      };
      roots.push(info);
      // 与 `commands::root_add` 末尾的 `persist_workspace(&state)` 对齐
      persistWorkspace();
      return info;
    },

    async rootRemove(rootId) {
      const i = roots.findIndex((r) => r.id === rootId);
      if (i < 0) return false;
      roots.splice(i, 1);
      // 与 `commands::root_remove` 对齐（它只在真的删掉了才落库）
      persistWorkspace();
      return true;
    },

    async rootList() {
      return [...roots];
    },

    async workspaceList() {
      // 真实后端按 `last_used_at` 倒序返回，这里照做 —— 前端 `init()` 直接取
      // `saved[0]` 当作「上次用的那个」，顺序错了就会恢复错工作区。
      return [...workspaces]
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
        .map((w) => ({ ...w, roots: w.roots.map((r) => ({ ...r })) }));
    },

    async workspaceSave(name) {
      if (name !== undefined && name.trim() === '') {
        throw new BackendError('other', '工作区名字不能为空');
      }
      const now = Date.now();
      const cur = activeWsId ? workspaces.find((w) => w.id === activeWsId) : undefined;
      const next: WorkspaceInfo = {
        id: cur?.id ?? `mock-ws-${++wsSeq}`,
        name: name?.trim() ?? cur?.name ?? 'mock',
        roots: roots.map((r) => ({ ...r })),
        lastUsedAt: now,
      };
      const at = workspaces.findIndex((w) => w.id === next.id);
      if (at >= 0) workspaces[at] = next;
      else workspaces.push(next);
      activeWsId = next.id;
      return { ...next, roots: next.roots.map((r) => ({ ...r })) };
    },

    async workspaceCreate(name) {
      const n = name.trim();
      if (n === '') throw new BackendError('other', '工作区名字不能为空');
      if (roots.length === 0) {
        throw new BackendError('other', '这个工作区还没有根目录，没什么可另存的');
      }
      // 与 `commands::workspace_create` 同构：**必须新建一条**，不能复用
      // `activeWsId` —— 复用就等于「保存」而不是「另存为」，验收标准里
      // 「可新建保存多个命名工作区」正是靠这一点。
      const next: WorkspaceInfo = {
        id: `mock-ws-${++wsSeq}`,
        name: n,
        roots: roots.map((r) => ({ ...r })),
        lastUsedAt: Date.now(),
      };
      workspaces.push(next);
      activeWsId = next.id;
      return { ...next, roots: next.roots.map((r) => ({ ...r })) };
    },

    async workspaceSwitch(workspaceId) {
      const w = workspaces.find((x) => x.id === workspaceId);
      if (!w) throw new BackendError('not_found', '找不到这个工作区');
      // 真实后端会把内存里的工作区整个换掉（根目录组跟着变），这里同样
      // 用目标工作区的根覆盖 `roots`，否则切完之后侧栏还是旧的根。
      roots.splice(0, roots.length, ...w.roots.map((r) => ({ ...r })));
      activeWsId = w.id;
      w.lastUsedAt = Date.now();
      return { roots: roots.map((r) => ({ ...r })), missing: [] };
    },

    async workspaceDelete(workspaceId) {
      if (activeWsId === workspaceId) {
        throw new BackendError('other', '这是当前正在用的工作区，先切换到别的再删');
      }
      const at = workspaces.findIndex((w) => w.id === workspaceId);
      if (at < 0) return false;
      workspaces.splice(at, 1);
      return true;
    },

    async treeList(_rootId, mode: ScanMode = 'md'): Promise<TreeResult> {
      ensureRoot();
      const all = Array.from(files.keys())
        .map(entryOf)
        .filter((e): e is FileEntry => e !== null)
        .filter((e) => (mode === 'all' ? true : e.isMd))
        // R6-4：被自定义规则忽略的文件不进树（真实后端在 filter_entry 剪枝）
        .filter((e) => !ignoreHit(e.rel));
      all.sort((a, b) => a.rel.localeCompare(b.rel, 'zh'));
      return { rootId: 'mock-root', files: all, truncated: false };
    },

    async treeListPath(_path, mode: ScanMode = 'md') {
      return this.treeList('mock-root', mode);
    },

    /**
     * P1-7：后台扫描。
     *
     * 真实后端会 spawn_blocking 慢慢扫并推 scan-progress；mock 的文件表都在
     * 内存里，同步算完就行 —— 但**仍然把 scan-progress 推一遍**，
     * 否则前端那条进度条在离线 Playwright 里永远测不到。
     */
    async treeScan({ rootId, mode, maxDepth, jobId }) {
      scanJobs.add(jobId);
      const res = await this.treeList(rootId, mode ?? 'md');
      // maxDepth 只是裁剪，用它过滤比再造一份数据简单：
      // 相对路径里 '/' 的个数就是目录层数，0 层表示直属文件。
      const files =
        maxDepth === undefined
          ? res.files
          : res.files.filter((f) => f.rel.split('/').length - 1 <= maxDepth);
      scanJobs.delete(jobId);
      emit('scan-progress', { rootId, jobId, scanned: files.length, done: false });
      emit('scan-progress', { rootId, jobId, scanned: files.length, done: true });
      return { rootId, files, truncated: res.truncated };
    },

    async scanCancel(jobId) {
      // mock 里扫描是同步完成的，正常情况下根本赶不上取消。
      // 只有「这个 jobId 从没注册过」才返回 false —— 与真实后端的语义一致。
      const known = scanJobs.has(jobId);
      scanJobs.delete(jobId);
      return known;
    },

    async docRead(path): Promise<DocRead> {
      const rel = path.replace(/^.*[\\/]mock-root[\\/]/, '').replace(/\\/g, '/');
      const key = files.has(rel) ? rel : (files.has(path) ? path : null);
      if (!key) {
        // R7-3：「本机」面板打开的绝对路径不在工作区的 `files` 表里，
        // 改查假目录树的正文表。查到了就按真文档返回 —— 否则点开
        // `D:\mock-home\documents\简历.md` 会 404，前端弹「找不到这个路径」，
        // E2E 里「从本机打开 md」这条链路等于测不到。
        const bro = MOCK_BROWSE_FILES[path.replace(/\\/g, '/').toLowerCase()];
        if (bro === undefined) throw new BackendError('not_found', `找不到这个路径：${path}`);
        return {
          path,
          content: bro,
          mtime: 1_700_000_005,
          mtimeMs: 1_700_000_005_000,
          hash: `mock-browse-${bro.length}`,
          size: bro.length,
          encoding: 'utf-8',
          bom: false,
          eol: 'lf',
          tasks: scanTasks(bro),
          // 真实后端这里会是 true（不在任何根里，只能靠 standalone 白名单）；
          // mock 没有作用域，标 true 让前端「单文件模式」的分支能被跑到。
          standalone: true,
          lossy: false,
        };
      }
      const f = files.get(key) as MockFile;
      return {
        path,
        content: f.content,
        mtime: f.mtime / 1000,
        mtimeMs: f.mtime,
        hash: `mock-${f.mtime}`,
        size: f.content.length,
        encoding: f.encoding,
        bom: f.bom,
        eol: f.eol,
        tasks: scanTasks(f.content),
        standalone: false,
        lossy: false,
      };
    },

    async fileAllowStandalone(path) {
      return path;
    },

    async fileRevokeStandalone(path) {
      // Mock 没有 asset 协议、也没有作用域，吊销是空操作；返回 true 让前端的
      // 「已收回」分支在测试里也能走到。
      void path;
      return true;
    },

    assetUrl(absPath) {
      // Mock 跑在普通浏览器里，没有 asset 协议。
      //
      // 以前这里直接 `return absPath`，于是 `<img src="D:\mock-root\图.png">`
      // 会被浏览器当成 `file:///D:/mock-root/图.png` 去加载，控制台留下
      // `Not allowed to load local resource` —— 那是**mock 专属噪音**，但它会
      // 让「断言没有运行期异常」的用例误报（P1-6 的灯箱用例就是这么红的）。
      //
      // 返回一张 1x1 透明 PNG 的 data URL：`<img>` 能正常 load，灯箱能正常显示，
      // 控制台干干净净。真实 Tauri 走 `asset:` 协议，不受影响。
      //
      // R15-F4：粘贴图片单独查表 —— 存的就是那张图自己的 data URL，
      // 这样「粘贴后右侧预览真的出图」才验得出来（不是一张透明 1x1）。
      const hit = pastedImages.get(absPath.replace(/\\/g, '/').toLowerCase());
      if (hit) return hit;
      return MOCK_ASSET_PNG;
    },

    async startupPaths() {
      return [];
    },

    /* ---- 搜索（内存实现，语义与 Rust 端一致）---- */
    async searchQuery({ q, scope, current, opts }) {
      const sm = mockMatcher(q, opts);
      if (!sm) {
        return { q, total: 0, truncated: false, files: [], terms: [] };
      }
      const out: Array<{
        path: string;
        rel: string;
        name: string;
        title: string;
        nameHit: boolean;
        count: number;
        hits: Array<{ line: number; text: string; ranges: Array<[number, number]> }>;
      }> = [];
      let total = 0;
      for (const [rel, f] of files.entries()) {
        // R6-4：被自定义规则忽略的文件不该出现在搜索结果里。
        // 真实后端是「索引里就没有它」，mock 没有索引，在遍历处判等价。
        if (ignoreHit(rel)) continue;
        if (scope === 'file' && current) {
          // 与 search.rs 一致：current 可能是绝对路径也可能是相对路径
          const want = current.replace(/\\/g, '/');
          const relNorm = rel.replace(/\\/g, '/');
          const absNorm = `${root}\\${rel}`.replace(/\\/g, '/');
          const hitSelf =
            relNorm === want ||
            absNorm === want ||
            absNorm.endsWith(`/${want}`) ||
            relNorm.endsWith(`/${want}`);
          if (!hitSelf) continue;
        }
        const name = rel.split('/').pop() ?? rel;
        const title = titleOf(f.content);
        const nameHit = sm.matches(name.toLowerCase()) || sm.matches(title.toLowerCase());
        const lines = f.content.split('\n');
        const hits: Array<{ line: number; text: string; ranges: Array<[number, number]> }> = [];
        for (let i = 0; i < lines.length; i++) {
          const raw = lines[i] ?? '';
          const found = sm.ranges(raw.toLowerCase());
          if (found === null) continue;
          // Rust 的 `str::find` / `regex_lite::find_iter` 给的是 **UTF-8 字节偏移**，
          // 前端 `SearchPanel.highlightRanges` 按字节切。mock 里 JS 的 index 是
          // UTF-16 码元偏移，纯 ASCII 时两者相同、中文时就错位，必须换算。
          hits.push({ line: i + 1, text: raw.slice(0, 400), ranges: toByteRanges(raw, found) });
          if (hits.length >= 50) break;
        }
        if (hits.length === 0 && !nameHit) continue;
        total += hits.length;
        out.push({
          // R15-U3：`path` 必须与 `entryOf`（文件树）同一种写法 —— 全反斜杠。
          // 以前这里直接拼 `${root}\\${rel}`，而 `rel` 里是正斜杠，得到
          // `D:\mock-root\sub/deep/target.md` 这种混合形态；前端拿它和
          // 文件树里的 `D:\mock-root\sub\deep\target.md` 严格比字符串，
          // 于是「当前文档在树上高亮 / 自动展开」永远不成立。
          path: `${root}\\${rel.replace(/\//g, '\\')}`,
          rel,
          name,
          title,
          nameHit,
          count: hits.length,
          hits,
        });
      }
      out.sort((a, b) => Number(b.nameHit) - Number(a.nameHit) || b.count - a.count);
      return { q, total, truncated: false, files: out, terms: sm.terms };
    },

    async backlinksGet(_rootId, path) {
      // P2-2：原来这里是 `return []` —— 反向链接在离线开发与 Playwright 里
      // 永远空白，等于这条功能在 mock 后端上根本不存在。
      // 现在按 Rust `search.rs::backlinks` 的语义真算：
      //   * 普通 md 链接：解析后的相对路径直接比；
      //   * wiki 双链：按文件名解析（`[[b]]`、`[[b.md]]`、`[[notes/b]]` 都指向 b.md）。
      const targetRel = relOfPath(path);
      const targetName = targetRel.slice(targetRel.lastIndexOf('/') + 1);
      const out: BacklinkRef[] = [];
      for (const [rel, f] of files) {
        if (rel === targetRel) continue;
        const name = rel.slice(rel.lastIndexOf('/') + 1);
        if (!isMarkdownPath(name)) continue;
        const links = scanOutlinks(rel, f.content);
        for (const link of links) {
          const hit =
            link.kind === 'md'
              ? link.target === targetRel
              : wikiResolves(link.target, targetRel, targetName);
          if (!hit) continue;
          const text = f.content.split('\n')[link.line] ?? '';
          out.push({
            sourcePath: `${root}\\${rel.replace(/\//g, '\\')}`,
            sourceRel: rel,
            sourceName: name,
            title: titleOf(f.content),
            // Rust 侧 line 是 1 基，这里保持同一口径
            line: link.line + 1,
            text: Array.from(text).slice(0, 300).join(''),
            kind: link.kind,
          });
        }
      }
      out.sort((a, b) => a.sourceRel.localeCompare(b.sourceRel) || a.line - b.line);
      return out;
    },

    /* ---- 进度 ---- */
    async progressGet(path) {
      return progress.get(path) ?? null;
    },
    async progressPatch({ path, ratio, read, readsInc, fingerprint, starred }) {
      const cur = progress.get(path) ?? {
        path,
        ratio: 0,
        read: false,
        reads: 0,
        lastAt: 0,
        fingerprint: '',
        starred: false,
      };
      if (typeof ratio === 'number') {
        cur.ratio = Math.max(0, Math.min(1, ratio));
        if (cur.ratio > 0.96) cur.read = true;
      }
      if (typeof read === 'boolean') cur.read = read;
      if (readsInc) cur.reads += 1;
      if (fingerprint) cur.fingerprint = fingerprint;
      // R15-F3：只在新值不是 undefined 时才动 starred —— 与真实后端
      // `patch_progress(..., starred: Option<bool>)` 的语义保持一致，
      // 否则「只推进度」会把收藏抹掉，Playwright 里看不出来、真机上丢数据。
      if (typeof starred === 'boolean') cur.starred = starred;
      cur.lastAt = clock++;
      progress.set(path, cur);
      return { ...cur };
    },
    async progressAll() {
      return Array.from(progress.values());
    },

    /* ---- 最近 ---- */
    async recentList(limit = 20) {
      return recents.slice(0, limit);
    },
    async recentPush(kind, path) {
      const i = recents.findIndex((r) => r.kind === kind && r.path === path);
      if (i >= 0) recents.splice(i, 1);
      recents.unshift({ kind, path, pinned: false, at: clock++ });
      if (recents.length > 20) recents.length = 20;
      return [...recents];
    },
    async recentRemove(kind, path) {
      const i = recents.findIndex((r) => r.kind === kind && r.path === path);
      if (i >= 0) recents.splice(i, 1);
      return [...recents];
    },
    async recentPin(kind, path, pinned) {
      const r = recents.find((x) => x.kind === kind && x.path === path);
      if (r) r.pinned = pinned;
      return [...recents];
    },

    /* ---- 文件监听（mock 用内存事件） ---- */
    async watchStart(_rootId?: string, standalonePath?: string) {
      // R11 P7-BE：把「打开的是工作区外单文件」这件事记下来，供单测断言
      // 前端确实把 standalonePath 传下去了（真后端据此做非递归监听）。
      watching = true;
      watchStandalone = standalonePath && standalonePath.trim() ? standalonePath : null;
      return true;
    },
    async watchStop() {
      watching = false;
      pendingChanges = null;
      return true;
    },
    async watchPoll() {
      const b = pendingChanges;
      pendingChanges = null;
      return b;
    },
    // P1-2：与真实后端一致的主动推送——攒下的变化同时发 fs-changed 事件。
    // mock 里没有定时器，所以由这里代替后端把事件推出去。
    async watchPump() {
      const b = pendingChanges;
      pendingChanges = null;
      if (!b) return 0;
      emit('fs-changed', b);
      return b.created.length + b.modified.length + b.removed.length + b.renamed.length;
    },
    async watchNoteSelfWrite() {
      return true;
    },
    async watchStatus() {
      return { watching, root: watching ? root : null };
    },

    /* ---- 旧版迁移（M8 / N08） ---- */
    async migrateProbe() {
      // Mock 后端没有真实磁盘，永远当作「没有旧数据」
      return { found: false, source: null, root: null, fromDefaultProbe: false };
    },
    async migrateRun() {
      return emptyMigrateReport();
    },
    async migrateRunFrom(_root: string) {
      // 真实后端会校验目录存在；mock 也照做，否则界面里的错误分支永不被测到
      return emptyMigrateReport();
    },

    /* ---- N07 重新关联（Mock 恒无候选） ---- */
    async relinkCandidates() {
      return [];
    },
    async relinkApply(_from: string, to: string) {
      return { annotationsMoved: 0, progressMoved: false, to };
    },
    async relinkOrphans() {
      return { count: 0, items: [] };
    },
    async relinkOrphanClean(paths: string[]) {
      // mock 里没有真孤儿记录，报告「删了 0 条」即可。
      // 但要把调用记下来，方便 E2E 验证界面确实发了请求、参数也对。
      lastOrphanCleanPaths = paths.slice();
      return { annotations: 0, progress: 0, paths: 0 };
    },

    /* ---- N09 文件关联（mock 里模拟一个可切换的内存状态） ---- */
    async fileAssocStatus() {
      return mockAssoc();
    },
    async fileAssocRegister() {
      assoc.registered = true;
      for (const e of assoc.extensions) e.inOpenWith = true;
      return mockAssoc();
    },
    async fileAssocUnregister() {
      assoc.registered = false;
      assoc.extensions = assoc.extensions.map((e) => ({
        ...e,
        inOpenWith: false,
        isDefault: false,
      }));
      return mockAssoc();
    },
    /* ---- N12 右键菜单 ---- */
    async shellContextMenuGet() {
      return mockShellMenu();
    },
    async shellContextMenuSet(enabled) {
      shellMenu.enabled = enabled;
      return mockShellMenu();
    },

    /* ---- P0-1 链接分流 ----
       mock 只模拟判定与「需要确认」两条路径，不真的去调系统。
       这样 E2E 可以在无 GUI 的环境里验证前端的红字警告流程。 */
    async shellOpen(target, confirmed) {
      const t = target.trim();
      if (!t) throw new BackendError('invalid_path', '要打开的目标是空的');
      const low = t.toLowerCase();
      if (
        low.startsWith('javascript:') ||
        low.startsWith('vbscript:') ||
        low.startsWith('data:') ||
        low.startsWith('file:')
      ) {
        throw new BackendError('other', `出于安全考虑，不允许打开这种链接：${t.slice(0, 12)}`);
      }
      if (/^(https?|mailto|tel):/.test(low) || low.startsWith('//')) {
        opened.push({ kind: 'url', target: t, confirmed: !!confirmed });
        return `已用系统浏览器打开：${t}`;
      }
      const ext = (/\.[^./\\]+$/.exec(t)?.[0] ?? '').slice(1).toLowerCase();
      if (DANGEROUS_MOCK.has(ext) && !confirmed) {
        throw new BackendError('needs_confirm', '这个操作需要先确认才能继续', 'dangerousFile');
      }
      opened.push({ kind: 'file', target: t, confirmed: !!confirmed });
      return `已用默认程序打开：${t}`;
    },
    async shellReveal(path) {
      opened.push({ kind: 'reveal', target: path, confirmed: true });
      return `已在文件夹中显示：${path}`;
    },
    async shellExtInfo(path) {
      const ext = (/\.[^./\\]+$/.exec(path)?.[0] ?? '').slice(1).toLowerCase();
      return { ext, dangerous: DANGEROUS_MOCK.has(ext) };
    },

    /* ---- R6-1：原生导出通道的 mock 版 ---- */
    //
    // 真实后端弹系统「另存为」对话框，mock 没有 OS 对话框可用 —— 退化成
    // `<a download>` 触发浏览器下载。这样 `npm run dev` 与 Playwright 的
    // `page.waitForEvent('download')` 都能照常拿到真实的文件名与字节流，
    // 前端代码路径（含 `saved` 判断）与真机完全一致，只是落点从「用户选的
    // 路径」变成「浏览器默认下载目录」。
    async exportSaveText(args) {
      const name = ensureMockExt(sanitizeMockName(args.defaultName), args.ext);
      triggerBrowserDownload(name, new Blob([args.content], { type: 'text/plain;charset=utf-8' }));
      return { saved: true, path: name, bytes: args.content.length };
    },
    async exportSaveBinary(args) {
      const name = ensureMockExt(sanitizeMockName(args.defaultName), args.ext);
      const bin = base64ToBytesMock(args.base64);
      triggerBrowserDownload(name, new Blob([bin], { type: 'application/octet-stream' }));
      return { saved: true, path: name, bytes: bin.byteLength };
    },
    async exportCopySource(args) {
      // 与 `docRead` 用同一套键解析（先按相对路径试，再退化为原样路径），
      // 否则真机上能导出的文件在 mock 里会导出一份空白。
      const rel = args.srcPath.replace(/^.*[\\/]mock-root[\\/]/, '').replace(/\\/g, '/');
      const key = files.has(rel) ? rel : args.srcPath;
      const raw = files.get(key)?.content ?? '';
      const name = sanitizeMockName(args.defaultName);
      triggerBrowserDownload(name, new Blob([raw], { type: 'text/plain;charset=utf-8' }));
      return { saved: true, path: name, bytes: raw.length };
    },

    /* ---- R7-2：本机文件夹浏览的 mock 版 ---- */
    //
    // 真后端读真实磁盘；mock 没有磁盘，但**必须让 Playwright 能跑完整的
    // 浏览流程**（逐级进入 → 点 md 打开 → 面包屑返回）。所以这里造一棵
    // 稳定的假树，形状刻意与真机一致：常用位置 3 个 + 两个磁盘根。
    //
    // 树里的路径用 `D:\mock-browse\...` 这类看起来像真的形式，且 `.md` 文件名
    // 与 mock 的种子文件**不重叠** —— 否则「点了打开」会打开一棵假树里的
    // 幽灵文件，`docRead` 找不到内容，测试会以看错的原因失败。
    async fsBrowseRoots() {
      return [
        { name: '桌面', path: `${MOCK_BROWSE}\\Desktop`, kind: 'known' as const },
        { name: '文档', path: `${MOCK_BROWSE}\\Documents`, kind: 'known' as const },
        { name: '下载', path: `${MOCK_BROWSE}\\Downloads`, kind: 'known' as const },
        { name: '主目录', path: MOCK_BROWSE, kind: 'home' as const },
        { name: '本地磁盘 (D:)', path: 'D:\\', kind: 'drive' as const },
      ];
    },
      async fsBrowseDir(args) {
        /*
         * R9-2：先把 `.` / `..` 解开，再查表、再回填 `path`。
         *
         * 真后端 `browse_dir` 走 `path_guard::canonicalize`，返回的 `path` 是
         * 规范化之后的绝对路径；用户在「输入路径」里敲 `D:\a\b\..\b`，界面
         * 把它折成 `D:\a\b`、面包屑里不会出现 `..`。mock 以前原样回传
         * `args.path`，于是这条行为在测试里根本不存在 —— 前端哪怕继续拿
         * 脏路径画面包屑也是绿的。
         */
        const norm = normalizeBrowsePath(args.path);
        /*
         * 盘符根（`D:\`）折成 `D:` 之后查表要补回尾斜杠 —— 假树里登记的是
         * `'d:/'` 而不是 `'d:'`。这与真后端的语义也一致：`D:` 单独写是「D 盘的
         * 当前目录」、`D:\` 才是根，`normalizeBrowsePath` 输出的永远是后者。
         */
        const dir = norm.replace(/\\/g, '/').replace(/\/+$/, '');
        const tableKey = /^[a-z]:$/i.test(dir) ? `${dir.toLowerCase()}/` : dir.toLowerCase();
        const showAll = args.showAll ?? false;
        /*
         * R8-4：没铺设的路径要**报错**，不能一律当空目录。
         *
         * 真后端 `browse_dir` 会先 `path_guard::canonicalize` + `metadata`，
         * 路径不存在时抛「目录不存在」。mock 以前谎报成功，于是「粘一个拼错的
         * 路径」在测试里永远看不到报错态 —— 这轮修的正是那个静默回退缺陷，
         * mock 必须跟着真后端走，否则修没修都测不出来。
         *
         * 「真实的空目录」用 `[]` 显式登记（`'d:/mock-home/downloads'`）。
         */
        const nodes = MOCK_BROWSE_TREE[tableKey];
        if (!nodes) {
          throw new BackendError('not_found', `目录不存在：${norm}`);
        }
        const entries = nodes
          .filter((n) => showAll || n.isDir || n.isMd)
          .map((n) => ({
            name: n.name,
            path: `${dir.replace(/\//g, '\\')}\\${n.name}`,
            isDir: n.isDir,
            isMd: n.isMd,
            size: n.isDir ? 0 : n.size,
            mtime: n.mtime,
          }));
        return {
          path: norm,
          parent: parentOfMock(dir),
          entries,
          truncated: false,
        };
      },
    async setWindowTheme(theme) {
      // 浏览器里没有原生标题栏可改；把选择记下来供测试断言即可。
      windowTheme = theme;
    },
    async setAlwaysOnTop(on) {
      // R11 S1：同款「记下来」策略，真后端调的是 getCurrentWindow().setAlwaysOnTop。
      alwaysOnTop = on;
    },
    async browseReveal(path) {
      revealCalls.push(path);
      return `已在文件夹中显示：${path}`;
    },
    async shellOpenWith(args) {
      const editor = args.editor && args.editor.trim() ? args.editor.trim() : null;
      openWithCalls.push({ path: args.path, editor });
      return editor
        ? `已用 ${editor} 打开：${args.path}`
        : `已弹出「打开方式」对话框：${args.path}`;
    },

    async fileAssocSetDefault(ext) {
      assoc.registered = true;
      for (const e of assoc.extensions) {
        e.inOpenWith = true;
        if (e.ext === ext) e.isDefault = true;
        else e.isDefault = false;
      }
      return mockAssoc();
    },

    /* ---- 保存 / 历史 ---- */
    async docSave(args) {
      const rel = args.path.replace(/^.*[\\/]mock-root[\\/]/, '').replace(/\\/g, '/');
      const key = files.has(rel) ? rel : args.path;
      const f = files.get(key);
      if (!f) throw new BackendError('not_found', `找不到这个路径：${args.path}`);
      if (!args.force && args.baseMtime !== undefined && Math.abs(args.baseMtime - f.mtime / 1000) > 0.0015) {
        // P1-5：结构化载荷走第四个参数，不再 JSON.stringify 塞进 message
        throw new BackendError(
          'conflict',
          '这个文件在磁盘上被改过了',
          undefined,
          {
            currentMtime: f.mtime / 1000,
            currentHash: `mock-${f.mtime}`,
            currentContent: f.content,
            encoding: f.encoding,
            eol: f.eol,
          },
        );
      }
      const unchanged = f.content === args.content;
      f.content = args.content;
      if (args.allowUtf8Fallback) f.encoding = 'utf-8';
      if (!unchanged) f.mtime = clock++;
      return {
        ok: true,
        mtime: f.mtime / 1000,
        mtimeMs: f.mtime,
        hash: `mock-${f.mtime}`,
        bytes: args.content.length,
        backup: unchanged ? '' : `history/mock/${f.mtime}.bak`,
        unchanged,
        tasks: scanTasks(f.content),
        encoding: f.encoding,
        eol: f.eol,
        bom: f.bom ?? false,
      };
    },
    async historyList(path) {
      const rel = path.replace(/^.*[\\/]mock-root[\\/]/, '').replace(/\\/g, '/');
      const f = files.get(rel) ?? files.get(path);
      if (!f) return [];
      // `at` 的格式必须与 Rust 侧 `history::format_local_ms` 一致
      // （`YYYY-MM-DD HH:MM:SS`，19 字符本地时间）—— 审计 P2-1 之前是
      // UTC 且只有 `MM-DD HH:MM`，北京时间下每条都少 8 小时。
      const at = '2026-11-15 10:00:00';
      return [{ file: 'history/mock/1.bak', at, atMs: 1, size: f.content.length }];
    },
    async historyRead() {
      return '# 历史版本（mock）\n';
    },

    /* ---- 待办 ---- */
    async taskToggle({ path, line, expectedLineText, checked }) {
      const rel = path.replace(/^.*[\\/]mock-root[\\/]/, '').replace(/\\/g, '/');
      const key = files.has(rel) ? rel : path;
      const f = files.get(key);
      if (!f) throw new BackendError('not_found', `找不到这个路径：${path}`);
      const lines = f.content.split('\n');
      const cur = lines[line];
      if (cur === undefined) throw new BackendError('stale', '文件内容已变化，请刷新后重试');
      if (expectedLineText !== undefined && cur !== expectedLineText) {
        throw new BackendError('stale', '文件内容已变化，请刷新后重试');
      }
      const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/.exec(cur);
      if (!m) throw new BackendError('stale', '文件内容已变化，请刷新后重试');
      const prefix = m[1] ?? '';
      lines[line] = cur.slice(0, prefix.length) + (checked ? 'x' : ' ') + cur.slice(prefix.length + 1);
      const content = lines.join('\n');
      f.content = content;
      f.mtime = clock++;
      return {
        mtime: f.mtime / 1000,
        mtimeMs: f.mtime,
        hash: `mock-${f.mtime}`,
        tasks: scanTasks(content),
        lineText: lines[line] ?? '',
        backup: `history/mock/${f.mtime}.bak`,
      };
    },

    /* ---- 批注 ---- */
    async annList(path) {
      return anns.filter((a) => a.path === path);
    },
    async annAdd(path, ann) {
      const now = new Date().toISOString();
      const row = {
        id: `a${anns.length + 1}`,
        path,
        exact: ann.exact,
        prefix: ann.prefix ?? '',
        suffix: ann.suffix ?? '',
        start: ann.start ?? 0,
        lineHint: ann.lineHint ?? 0,
        note: ann.note ?? '',
        color: (ann.color ?? 'yellow') as Annotation['color'],
        createdAt: now,
        updatedAt: now,
      };
      anns.push(row);
      return row;
    },
    async annUpdate(id, patch) {
      const row = anns.find((a) => a.id === id);
      if (!row) throw new BackendError('not_found', '找不到这条批注');
      if (patch.note !== undefined) row.note = patch.note;
      if (patch.color) row.color = patch.color as Annotation['color'];
      row.updatedAt = new Date().toISOString();
      return row;
    },
    async annDelete(id) {
      const i = anns.findIndex((a) => a.id === id);
      if (i < 0) return false;
      anns.splice(i, 1);
      return true;
    },
    async annClear(path) {
      const before = anns.length;
      for (let i = anns.length - 1; i >= 0; i--) {
        if (anns[i]?.path === path) anns.splice(i, 1);
      }
      return before - anns.length;
    },
    async annCounts(): Promise<Record<string, number>> {
      const m: Record<string, number> = {};
      for (const a of anns) m[a.path] = (m[a.path] ?? 0) + 1;
      return m;
    },
    async annExport(path) {
      const list = anns.filter((a) => a.path === path);
      const lines = [`# 批注 · ${path}`, ''];
      for (const a of list) {
        lines.push(`## ${a.exact.slice(0, 40)}`, '', `> ${a.exact}`, '', a.note || '_（只做了高亮）_', '', '---', '');
      }
      return lines.join('\n');
    },

    /* ---- 第十五轮：全库批注 / 文件管理 / 粘贴图片 ---- */
    async annListAll(limit = 200): Promise<Annotation[]> {
      const n = Math.min(Math.max(1, limit), 2000);
      return anns
        .slice()
        .sort(
          (a, b) =>
            b.updatedAt.localeCompare(a.updatedAt) ||
            b.createdAt.localeCompare(a.createdAt) ||
            a.id.localeCompare(b.id),
        )
        .slice(0, n)
        .map((a) => ({ ...a }));
    },

    async fsCreateFile({ dirPath, fileName, initialContent }) {
      // 与 Rust `fs_ops::create_file` 同语义：自动补 `.md`、已存在就报错、绝不覆盖。
      let name = fileName.trim();
      if (!name) throw new BackendError('invalid_path', '文件名不能是空的');
      if (!/\.(md|markdown|mdown|mkd)$/i.test(name)) name += '.md';
      const dirRel = relOfPath(dirPath).replace(/\/+$/, '');
      const rel = dirRel ? `${dirRel}/${name}` : name;
      if (files.has(rel)) {
        throw new BackendError('other', `「${name}」已经存在了，换个名字吧`);
      }
      // 目录必须存在：mock 里「有文件在该目录下」或「就是根本身」才算存在
      if (dirRel) {
        const dirExists = Array.from(files.keys()).some((k) => k.startsWith(`${dirRel}/`));
        if (!dirExists) throw new BackendError('not_found', `找不到这个文件夹：${dirPath}`);
      }
      const stem = name.replace(/\.(md|markdown|mdown|mkd)$/i, '');
      files.set(rel, {
        content: initialContent ?? `# ${stem}\n\n`,
        mtime: clock++,
        encoding: 'utf-8',
        bom: false,
        eol: 'lf',
      });
      const abs = `${root}\\${rel.replace(/\//g, '\\')}`;
      const entry = { kind: 'created' as const, rel, path: abs };
      const batch: FsChangeBatch = {
        created: [entry],
        modified: [],
        removed: [],
        renamed: [],
      };
      pendingChanges = batch;
      emit('fs-changed', batch);
      return abs;
    },

    async fsRenameFile({ oldPath, newName }): Promise<RenameResult> {
      const oldRel = relOfPath(oldPath);
      const f = files.get(oldRel);
      if (!f) throw new BackendError('not_found', `找不到这个路径：${oldPath}`);

      let name = newName.trim();
      if (!name) throw new BackendError('invalid_path', '文件名不能是空的');
      if (!/\.(md|markdown|mdown|mkd)$/i.test(name)) name += '.md';
      if (/[\\/:*?"<>|]/.test(name)) {
        throw new BackendError('invalid_path', '文件名里不能有路径分隔符或这些字符');
      }
      const dirRel = oldRel.includes('/') ? oldRel.slice(0, oldRel.lastIndexOf('/')) : '';
      const newRel = dirRel ? `${dirRel}/${name}` : name;
      // 只允许大小写改名；真的撞到别的文件才报错
      const sameFile = oldRel.toLowerCase() === newRel.toLowerCase();
      if (oldRel !== newRel && files.has(newRel) && !sameFile) {
        throw new BackendError('other', `「${name}」已经存在了，换个名字吧`);
      }
      if (oldRel === newRel) {
        return { oldPath, newPath: oldPath, migratedAnns: 0, migratedProgress: false };
      }

      const oldAbs = `${root}\\${oldRel.replace(/\//g, '\\')}`;
      const newAbs = `${root}\\${newRel.replace(/\//g, '\\')}`;

      // 内容搬家（大小写改名时 newRel 与 oldRel 的 lower 相同，先删旧再放新）
      files.delete(oldRel);
      files.set(newRel, { ...f, mtime: clock++ });

      // SQLite 三张表的搬家（真实后端在 `rename_path_records` 单事务里做）
      const movedProgress = progress.get(oldAbs) ?? progress.get(oldRel);
      progress.delete(oldAbs);
      progress.delete(oldRel);
      progress.delete(newAbs);
      if (movedProgress) progress.set(newAbs, { ...movedProgress, path: newAbs });
      const migratedProgress = movedProgress !== undefined;
      let migratedAnns = 0;
      for (const a of anns) {
        if (a.path === oldAbs || a.path === oldRel) {
          a.path = newAbs;
          migratedAnns += 1;
        }
      }
      const ri = recents.findIndex((r) => r.kind === 'file' && (r.path === oldAbs || r.path === oldRel));
      if (ri >= 0) recents[ri] = { ...recents[ri]!, path: newAbs };

      // R16-5 联动：草稿也要跟着改名（真实后端在 `rename_path_records` 单事务里做）
      const movedDraft = drafts.get(draftKey(oldAbs)) ?? drafts.get(draftKey(oldRel));
      drafts.delete(draftKey(oldAbs));
      drafts.delete(draftKey(oldRel));
      drafts.delete(draftKey(newAbs));
      if (movedDraft) drafts.set(draftKey(newAbs), { ...movedDraft, path: newAbs });

      const batch: FsChangeBatch = {
        created: [],
        modified: [],
        removed: [],
        renamed: [{ kind: 'renamed', rel: newRel, path: newAbs }],
      };
      pendingChanges = batch;
      emit('fs-changed', batch);

      return {
        oldPath: oldAbs,
        newPath: newAbs,
        migratedAnns,
        migratedProgress,
      };
    },

    async fsTrashFile(path) {
      /**
       * mock 的「回收站」= 从内存表里移走。
       *
       * **注意语义对应关系**：真实后端走 `SHFileOperationW`（可还原），
       * 绝不是 `std::fs::remove_file`；这里没有文件系统，能验证的只有
       * 「前端调了这个命令、文件从树里消失、标签被关掉」。真正的
       * 「进没进回收站」由 Rust 单测 + 真机手点覆盖。
       */
      const rel = relOfPath(path);
      if (!files.has(rel)) throw new BackendError('not_found', `找不到这个路径：${path}`);
      const abs = `${root}\\${rel.replace(/\//g, '\\')}`;
      files.delete(rel);
      // R16-5 联动：文件被扔掉后草稿不能留成幽灵（与真实后端 `trash_file` 一致）
      drafts.delete(draftKey(abs));
      drafts.delete(draftKey(path));
      const batch: FsChangeBatch = {
        created: [],
        modified: [],
        removed: [{ kind: 'removed', rel, path: abs }],
        renamed: [],
      };
      pendingChanges = batch;
      emit('fs-changed', batch);
      return abs;
    },

    async docSavePastedImage({ docPath, mime, dataBase64 }): Promise<PastedImageResult> {
      const ext = /^image\/(png|jpeg|jpg|webp|gif)$/i.exec(mime)?.[1]?.toLowerCase();
      if (!ext) throw new BackendError('invalid_path', '只支持 PNG / JPEG / WebP / GIF 图片');
      const docRel = relOfPath(docPath);
      const stem = (docRel.split('/').pop() ?? 'image').replace(/\.[^.]+$/, '');
      const safeStem = stem.replace(/[^\p{L}\p{N}_-]+/gu, '-');
      const stamp = '20260101-000000';
      const base = `assets/${safeStem}-${stamp}`;
      let rel = `${base}.${ext === 'jpg' ? 'jpg' : ext}`;
      let n = 0;
      while (pastedImages.has(rel.toLowerCase())) {
        n += 1;
        rel = `${base}-${n}.${ext}`;
      }
      const payload = dataBase64.includes('base64,')
        ? dataBase64.slice(dataBase64.indexOf('base64,') + 7)
        : dataBase64;
      const abs = `${root}\\${rel.replace(/\//g, '\\')}`;
      pastedImages.set(abs.replace(/\\/g, '/').toLowerCase(), `data:image/${ext};base64,${payload}`);
      return { absPath: abs, relMarkdownPath: rel.replace(/ /g, '%20') };
    },

    /* ---- 第十六轮 R16-5：防崩溃草稿 ---- */
    async draftSave({ path, content, baseMtime, baseHash }) {
      if (!path.trim()) throw new BackendError('invalid_path', '草稿的文档路径是空的');
      if (/^[\\/]{2}/.test(path)) {
        throw new BackendError('invalid_path', '不支持网络路径（UNC）');
      }
      // 与真实后端 `MAX_DRAFT_BYTES` 同数额：超限直接拒，让前端「静默吞掉」的
      // 分支也能在单测里被真正走到（否则那条 `.catch(() => undefined)` 是死代码）。
      if (content.length > 10 * 1024 * 1024) {
        throw new BackendError('invalid_path', '草稿太大了，这次不做暂存');
      }
      drafts.set(draftKey(path), {
        path,
        content,
        baseMtime,
        baseHash,
        updatedAt: Date.now(),
      });
    },
    async draftGet(path) {
      if (!path.trim()) throw new BackendError('invalid_path', '草稿的文档路径是空的');
      return drafts.get(draftKey(path)) ?? null;
    },
    async draftDelete(path) {
      if (!path.trim()) throw new BackendError('invalid_path', '草稿的文档路径是空的');
      return drafts.delete(draftKey(path));
    },

    /* ---- 第十六轮 R16-6：新建文件夹 ---- */
    async fsCreateDir({ parentDir, name }) {
      /**
       * mock 没有真实目录表，所以这里只做**契约级**校验，然后把新目录记进
       * `mockDirs`，让「建完之后能不能在里面建笔记」这类断言有东西可查。
       *
       * 三条校验与 `fs_ops::create_dir_in` 对齐：空名字 / 非法字符 / 保留设备名，
       * 且**绝不补 `.md`**（文件夹不是笔记）。
       */
      const raw = parentDir.trim();
      if (!raw) throw new BackendError('invalid_path', '父文件夹不能为空');
      const clean = name.trim();
      if (!clean) throw new BackendError('invalid_path', '名字是空的');
      if (/[\\/:*?"<>|\t\n]/.test(clean)) {
        throw new BackendError('invalid_path', '名字里不能有路径分隔符或这些字符');
      }
      if (clean === '.' || clean === '..') {
        throw new BackendError('invalid_path', '这个名字不能用');
      }
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(clean)) {
        throw new BackendError('invalid_path', '这是 Windows 的保留设备名');
      }
      const parentRel = relOfPath(raw);
      const rel = parentRel ? `${parentRel}/${clean}` : clean;
      const abs = `${root}\\${rel.replace(/\//g, '\\')}`;
      if (mockDirs.has(rel.toLowerCase()) || files.has(rel)) {
        throw new BackendError('other', `文件夹「${clean}」已经存在了`);
      }
      mockDirs.add(rel.toLowerCase());
      return { path: abs };
    },

    /* ---- UI / 会话 ---- */
    async uiGetAll() {
      return { ...uiPrefs };
    },
    async uiGet(key) {
      return uiPrefs[key] ?? null;
    },
    async uiSet(key, value) {
      uiPrefs[key] = value;
    },
    async sessionGet() {
      return session;
    },
    async sessionSet(value) {
      session = value;
    },

    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      const set = listeners.get(event);
      if (!set) return () => undefined;
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },

    onDragDrop(handler) {
      dragListeners.add(handler);
      return () => {
        dragListeners.delete(handler);
      };
    },

    __emitDrag(e) {
      for (const fn of dragListeners) {
        try {
          fn(e);
        } catch {
          /* ignore */
        }
      }
    },

    __nextFolder(path) {
      nextFolder = path;
    },

    onCloseRequested(handler) {
      closeListeners.add(handler);
      return () => {
        closeListeners.delete(handler);
      };
    },

    async toggleFullscreen() {
      // 与真实后端语义一致：切换并返回切换后的状态。
      mockFullscreen = !mockFullscreen;
      return mockFullscreen;
    },

    async isFullscreen() {
      return mockFullscreen;
    },

    async __emitCloseRequest() {
      // 与真实后端一致：任一 handler 说「不许关」就整体拦住。
      // 顺序执行（不是 Promise.all）：多个拦截器不该并行弹两个对话框。
      for (const fn of closeListeners) {
        try {
          const allow = await fn();
          if (!allow) return false;
        } catch {
          // handler 抛错一律当「不许关」，宁可多问一次也不要丢数据
          return false;
        }
      }
      return true;
    },

    __setFile(path, content) {
      // R15：原来只取 basename，于是 `__setFile('sub/deep/target.md')` 会
      // 建在根下叫 `target.md` —— 多层目录的夹具根本造不出来（U3 的
      // 自动展开用例就卡在这）。现在按形状分流：
      //   * 绝对路径 / 纯文件名（不含分隔符）→ 先按原名查，再退化到 basename
      //   * 显式相对路径（`a/b/c.md`）→ 原样当 rel，父目录会自动成像
      const looksRelative = !/^[A-Za-z]:[\\/]/.test(path) && /[\\/]/.test(path);
      const rel = path.replace(/^.*[\\/]/, '');
      const key = looksRelative
        ? path.replace(/\\/g, '/').replace(/^\/+/, '')
        : files.has(rel)
          ? rel
          : path;
      const existed = files.has(key);
      files.set(key, {
        content,
        mtime: clock++,
        encoding: 'utf-8',
        bom: false,
        eol: content.includes('\r\n') ? 'crlf' : 'lf',
      });
      // 新建的键要报 `created` 而不是 `modified`：文件树只对增删改重命名刷新
      // （见 `useLiveSync` 的 onRefreshTree），全报 modified 的话新文件永远不会
      // 出现在树里 —— 这就是「大纲用例点了切 tab 也只看到 3 个文件」的原因。
      const entry = { kind: existed ? ('modified' as const) : ('created' as const), rel: key, path: root + '\\' + key };
      const batch: FsChangeBatch = {
        created: existed ? [] : [entry],
        modified: existed ? [entry] : [],
        removed: [],
        renamed: [],
      };
      pendingChanges = batch;
      emit('fs-changed', batch);
    },

    __getFile(path) {
      return files.get(path)?.content;
    },

    __list() {
      return Array.from(files.keys());
    },

    /* ---- R15-F4 测试辅助 ---- */
    __pastedImages() {
      return Object.fromEntries(pastedImages);
    },

    /* ---- R16-5 测试辅助 ---- */
    __seedDraft(path, content, baseMtime = 0, baseHash = '') {
      drafts.set(draftKey(path), { path, content, baseMtime, baseHash, updatedAt: Date.now() });
    },
    __drafts() {
      const out: Record<string, { content: string; baseMtime: number; baseHash: string }> = {};
      for (const [k, v] of drafts) {
        out[k] = { content: v.content, baseMtime: v.baseMtime, baseHash: v.baseHash };
      }
      return out;
    },

    /* ---- R16-6 测试辅助 ---- */
    __dirs() {
      return Array.from(mockDirs);
    },

    /* ---- R7-2 测试辅助 ---- */
    __windowTheme() {
      return windowTheme;
    },

    /* ---- R11 Phase 1 测试辅助 ---- */
    __alwaysOnTop() {
      return alwaysOnTop;
    },
    __openWithCalls() {
      return openWithCalls.map((c) => ({ ...c }));
    },
    __clearOpenWith() {
      openWithCalls.length = 0;
    },
    __revealCalls() {
      return revealCalls.slice();
    },
    __watchStandalone() {
      return watchStandalone;
    },

    /* ---- P0-1 测试辅助 ---- */
    __opened() {
      return opened.map((o) => ({ ...o }));
    },
    __clearOpened() {
      opened.length = 0;
    },
    /* ---- P1-4 测试辅助 ---- */
    __orphanCleanPaths() {
      return lastOrphanCleanPaths.slice();
    },
  };
}

/** 供测试断言用：构造一个必然失败的后端 */
export function createFailingBackend(message = '模拟故障'): Backend {
  const fail = () => {
    throw new BackendError('mock_fail', message);
  };
  return {
    kind: 'failing',
    backendReady: async () => fail(),
    appInfo: async () => fail(),
    dialogOpenFolder: async () => fail(),
    dialogOpenFiles: async () => fail(),
    rootAdd: async () => fail(),
    rootRemove: async () => fail(),
    rootList: async () => fail(),
    workspaceList: async () => fail(),
    workspaceSave: async () => fail(),
    workspaceCreate: async () => fail(),
    workspaceSwitch: async () => fail(),
    workspaceDelete: async () => fail(),
    treeList: async () => fail(),
    treeListPath: async () => fail(),
    treeScan: async () => fail(),
    scanCancel: async () => fail(),
    docRead: async () => fail(),
    fileAllowStandalone: async () => fail(),
    fileRevokeStandalone: async () => fail(),
    assetUrl: () => fail(),
    startupPaths: async () => fail(),
    searchQuery: async () => fail(),
    backlinksGet: async () => fail(),
    progressGet: async () => fail(),
    progressPatch: async () => fail(),
    progressAll: async () => fail(),
    recentList: async () => fail(),
    recentPush: async () => fail(),
    recentRemove: async () => fail(),
    recentPin: async () => fail(),
    uiGetAll: async () => fail(),
    uiGet: async () => fail(),
    uiSet: async () => fail(),
    sessionGet: async () => fail(),
    sessionSet: async () => fail(),
    watchStart: async () => fail(),
    watchStop: async () => fail(),
    watchPoll: async () => fail(),
    watchPump: async () => fail(),
    watchNoteSelfWrite: async () => fail(),
    watchStatus: async () => fail(),
    migrateProbe: async () => fail(),
    migrateRun: async () => fail(),
    migrateRunFrom: async () => fail(),
    relinkCandidates: async () => fail(),
    relinkApply: async () => fail(),
    relinkOrphans: async () => fail(),
    relinkOrphanClean: async () => fail(),
    fileAssocStatus: async () => fail(),
    fileAssocRegister: async () => fail(),
    fileAssocUnregister: async () => fail(),
    fileAssocSetDefault: async () => fail(),
    shellContextMenuGet: async () => fail(),
    shellContextMenuSet: async () => fail(),
    shellOpen: async () => fail(),
    shellReveal: async () => fail(),
    shellExtInfo: async () => fail(),
    exportSaveText: async () => fail(),
    exportSaveBinary: async () => fail(),
    exportCopySource: async () => fail(),
    // R7-2：故障后端也要有这两条 —— 「浏览本机」失败时前端应显示可读的错误，
    // 而不是因为方法不存在抛 TypeError。
    fsBrowseRoots: async () => fail(),
    fsBrowseDir: async () => fail(),
    setWindowTheme: async () => fail(),
    // R11 Phase 1：故障后端也要有这三条，否则「置顶失败 / 显示失败」场景
    // 前端拿到的是 TypeError 而不是可读错误。
    setAlwaysOnTop: async () => fail(),
    browseReveal: async () => fail(),
    shellOpenWith: async () => fail(),
    docSave: async () => fail(),
    historyList: async () => fail(),
    historyRead: async () => fail(),
    taskToggle: async () => fail(),
    annList: async () => fail(),
    annAdd: async () => fail(),
    annUpdate: async () => fail(),
    annDelete: async () => fail(),
    annClear: async () => fail(),
    annCounts: async () => fail(),
    annExport: async () => fail(),
    annListAll: async () => fail(),
    fsCreateFile: async () => fail(),
    fsRenameFile: async () => fail(),
    fsTrashFile: async () => fail(),
    docSavePastedImage: async () => fail(),
    draftSave: async () => fail(),
    draftGet: async () => fail(),
    draftDelete: async () => fail(),
    fsCreateDir: async () => fail(),
    on: () => () => undefined,
    onDragDrop: () => () => undefined,
    onCloseRequested: () => () => undefined,
    toggleFullscreen: async () => fail(),
    isFullscreen: async () => fail(),
  };
}

// 让 EOL 常量被使用（避免 lint 报未使用）
export const MOCK_EOL = EOL;
