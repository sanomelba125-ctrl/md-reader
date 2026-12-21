/**
 * Shiki 薄封装：语言按需加载。
 *
 * 架构文档 §1.1 要求「语言按需懒加载」，审计 P1-8 点名过两处浪费：
 *   1. `main.tsx` 静态 import 了 `katex/dist/katex.min.css`（已改到 `math.ts`）；
 *   2. 15 个语言包静态 import，全打进 `shiki-core`（2,343.68 kB）。
 *
 * 现在的加载链路：
 *   `code.ts` 发现有 ```lang → `highlightCode(code, lang)`
 *   → 查 `LANG_ALIAS` 归一 → 查 `LANG_LOADERS` 有没有这个语言
 *   → 有则 `import('shiki/langs/lang.mjs')`（**一种语言一个 chunk**）
 *   → `hl.loadLanguage(mod)` 注册进高亮器 → `hl.codeToHtml(...)`
 *
 * 白名单就是 `LANG_LOADERS` 的键（见 `shiki-bundle.ts`）；不在表里的语言
 * 返回 null，调用方保留纯文本，不做无谓的网络/磁盘读取。
 *
 * ## 本模块对 `shiki-bundle` 只能**动态**引用（第三轮审计 P1-8 ②）
 *
 * `shiki-bundle` 静态 import 了 `shiki/core`（712.7 kB）+ 3 个主题（~35 kB）。
 * 只要本文件静态 import 它，任何 `import('./shiki-lite')` 都会把那 748 kB
 * 一起拖下来 —— 而 `code.ts` 里那句 `import('./shiki-lite')` 是**每个代码块
 * 都会跑**的。看起来是「有代码块才加载」，实际上和首屏静态 import 没区别。
 *
 * 所以这里所有对 `shiki-bundle` 的访问都走 `bundle()` 这一个懒加载函数。
 * `LANG_ALIAS`/`LANG_LOADERS` 也一并从它取，模块顶层不留任何静态引用。
 */

import type { HighlighterCore } from 'shiki/core';
import { desiredShikiTheme, type ShikiThemeName } from './shiki-theme';

type Bundle = typeof import('./shiki-bundle');

/** `shiki-bundle` 的模块级缓存（含正在加载中的 promise） */
let bundlePromise: Promise<Bundle> | null = null;

function bundle(): Promise<Bundle> {
  bundlePromise ??= import('./shiki-bundle');
  return bundlePromise;
}

export function shikiThemeFor(theme: ShikiThemeName): string {
  if (theme === 'dark') return 'github-dark';
  if (theme === 'sepia') return 'vitesse-light';
  return 'github-light';
}

let highlighterPromise: Promise<HighlighterCore | null> | null = null;
/** 最近一次成功创建高亮器时用的主题名（Shiki 认 `github-dark` 这种，不认 `dark`） */
let currentTheme = 'github-dark';
/** 已经 loadLanguage 过的语言（重复 load 会有开销，也会打重复注册的警告） */
const loadedLangs = new Set<string>();
/** 同一语言并发请求时共用一个加载 Promise，避免重复 import */
const pendingLangs = new Map<string, Promise<void>>();

async function getHighlighter(): Promise<HighlighterCore | null> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      try {
        const mod = await bundle();
        // 主题取「意图」而不是本模块的 `currentTheme`：`pipeline.ts` 每次渲染
        // 都会 `setDesiredShikiTheme()`，但那时并没有加载 shiki（那是重点）。
        currentTheme = shikiThemeFor(desiredShikiTheme());
        return await mod.createReaderHighlighter(currentTheme);
      } catch {
        return null;
      }
    })();
  }
  const hl = await highlighterPromise;
  // 高亮器已经存在、但期间用户切过主题（而且那篇文档没有代码块，
  // 所以 `refreshHighlight` 只记了意图没真的切）：在这里补上。
  // 不补的话「浅色主题下打开一篇有代码的笔记」会拿到上一次的深色配色。
  if (hl) syncTheme(hl);
  return hl;
}

/** 把已建好的高亮器对齐到「意图」主题；不需要动就什么都不做 */
function syncTheme(hl: HighlighterCore): void {
  const want = shikiThemeFor(desiredShikiTheme());
  if (want === currentTheme) return;
  currentTheme = want;
  try {
    hl.setTheme(want);
  } catch {
    /* 主题不存在时忽略 */
  }
}

/** 切换高亮主题（不重载语言包） */
export async function setHighlightTheme(theme: ShikiThemeName): Promise<void> {
  const name = shikiThemeFor(theme);
  if (name === currentTheme) return;
  currentTheme = name;
  const hl = await getHighlighter();
  try {
    hl?.setTheme(name);
  } catch {
    /* 主题不存在时忽略 */
  }
}

/** 确保某种语言已注册到高亮器；失败返回 false（调用方保留纯文本） */
async function ensureLanguage(hl: HighlighterCore, lang: string): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;
  const cached = pendingLangs.get(lang);
  if (cached) {
    await cached;
    return loadedLangs.has(lang);
  }
  const { LANG_LOADERS } = await bundle();
  const loader = LANG_LOADERS[lang];
  if (!loader) return false;
  const job = (async () => {
    const mod = (await loader()) as { default?: unknown };
    await hl.loadLanguage(mod.default as never);
    loadedLangs.add(lang);
  })();
  pendingLangs.set(lang, job);
  try {
    await job;
    return true;
  } catch {
    return false;
  } finally {
    pendingLangs.delete(lang);
  }
}

/**
 * 高亮一段代码，返回 HTML。
 * 语言不在白名单或加载失败时返回 null，调用方保留纯文本。
 */
export async function highlightCode(code: string, lang: string): Promise<string | null> {
  const raw = lang.toLowerCase();
  // 别名与白名单都在 shiki-bundle 里，取它们就得先把那 748 kB 拉下来。
  // 这一步放在语言判定之前是对的：调用方只在真的有 ```lang 时才进来，
  // 而一旦进来就必然要用 shiki 本体。
  let alias: Record<string, string>;
  let loaders: Record<string, () => Promise<unknown>>;
  try {
    const mod = await bundle();
    alias = mod.LANG_ALIAS;
    loaders = mod.LANG_LOADERS;
  } catch {
    return null;
  }
  const l = alias[raw] ?? raw;
  if (!l || !(l in loaders)) return null;

  const hl = await getHighlighter();
  if (!hl) return null;

  try {
    if (!(await ensureLanguage(hl, l))) return null;
    return hl.codeToHtml(code, { lang: l, theme: currentTheme });
  } catch {
    return null;
  }
}

/** 测试用：重置 */
export function __resetShiki(): void {
  highlighterPromise = null;
  bundlePromise = null;
  currentTheme = 'github-dark';
  loadedLangs.clear();
  pendingLangs.clear();
}

/** 已支持的语言列表（调试用）。**会触发 bundle 加载**，别在热路径上调用。 */
export async function supportedLanguages(): Promise<string[]> {
  try {
    return Object.keys((await bundle()).LANG_LOADERS);
  } catch {
    return [];
  }
}
