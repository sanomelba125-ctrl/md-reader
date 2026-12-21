/**
 * Shiki 高亮器装配（语言按需加载）。
 *
 * 架构文档 §1.1 要求「语言按需懒加载」，审计 P1-8 点名
 * 「`shiki-bundle.ts:17-28` 将 12 种语言合打进 1.44MB chunk」。
 *
 * 三条走过的路，前两条都不行：
 *   1. 15 个**静态** `import java from 'shiki/langs/java.mjs'`：打包器只能看到
 *      静态依赖图，于是所有语言 + 它们的嵌套依赖全进同一个 chunk。实测
 *      `shiki-core` 2,343.68 kB —— 一篇只贴了段 Java 的笔记也要先把 C++ 的
 *      474 kB 语法下下来。
 *   2. 运行时拼路径 `import('shiki/langs/' + name)`：`shiki` 的 exports 是
 *      `./dist/*` 通配，打包器无法静态求值，只能把 316 个语言包全打包
 *      （实测 8.85MB）；加 `@vite-ignore` 则运行时读不到 node_modules。
 *   3. **本方案**：手写一张 `Record<语言, () => import(...)>` 的字面量映射表。
 *      每一项都是**独立的字面量动态 import**，打包器能静态求值 → 一种语言
 *      一个 chunk，只有真的出现该语言的代码围栏才会请求它。
 *
 * 代价是新增语言要手工加一行，但换来的是「读 Java 笔记不下载 C++ 语法」。
 */

import { createHighlighterCore } from 'shiki/core';
import { createOnigurumaEngine } from 'shiki/engine/oniguruma';

// 主题（只有 3 个，各 ~13KB，合在一起也不值得再拆）
import githubDark from 'shiki/themes/github-dark.mjs';
import githubLight from 'shiki/themes/github-light.mjs';
import vitesseLight from 'shiki/themes/vitesse-light.mjs';

const THEMES = [githubDark, githubLight, vitesseLight];

/**
 * 语言 id → 加载器。
 *
 * **每一项都必须是字面量路径**（`import('shiki/langs/java.mjs')` 而不是
 * `import(`shiki/langs/${x}.mjs`)`），否则打包器无法静态分析，又会退化成
 * 把 316 个语言包全打进来。
 *
 * 挑的是示例笔记里真实出现过的：java / bash / sql / markdown / js / c / xml。
 * 其余常用语言（typescript / json / yaml / python / css / diff / cpp / csharp）
 * 一起列上，反正不出现就不下载。
 */
export const LANG_LOADERS: Record<string, () => Promise<unknown>> = {
  java: () => import('shiki/langs/java.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  // P2-2：`fixtures/08-nested-fence.md` 里有一段 ```rust，而示例笔记里的
  // 系统编程笔记也常贴 Rust —— 之前没列在这张表里，`highlightCode` 直接
  // `return null`，代码块是纯灰字。仍然是一个字面量动态 import，不出现
  // 就不下载。
  rust: () => import('shiki/langs/rust.mjs'),
};

/** md 里常见的别名 → 上面的规范 id */
export const LANG_ALIAS: Record<string, string> = {
  js: 'javascript',
  ts: 'typescript',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  py: 'python',
  yml: 'yaml',
  'c++': 'cpp',
  'c#': 'csharp',
  cs: 'csharp',
  rs: 'rust',
  html: 'xml',
  htm: 'xml',
  text: '',
  plaintext: '',
  plain: '',
};

let cached: Awaited<ReturnType<typeof createHighlighterCore>> | null = null;

/** 创建（或复用）高亮器。**不预装任何语言**，用到哪个再 load 哪个。 */
export async function createReaderHighlighter(initialTheme: string) {
  if (cached) return cached;
  cached = await createHighlighterCore({
    themes: THEMES,
    langs: [],
    engine: createOnigurumaEngine(import('shiki/wasm')),
    // 少数语言需要嵌套语法，这里按需补
    langAlias: {
      js: 'javascript',
      ts: 'typescript',
      sh: 'bash',
      shell: 'bash',
      yml: 'yaml',
      html: 'xml',
      py: 'python',
      'c++': 'cpp',
      'c#': 'csharp',
      cs: 'csharp',
      rs: 'rust',
    },
  });
  try {
    cached.setTheme(initialTheme);
  } catch {
    /* 主题名不对时保持默认 */
  }
  return cached;
}

/** 测试用 */
export function __resetHighlighter(): void {
  cached = null;
}
