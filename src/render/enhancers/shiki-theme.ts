/**
 * 「下一次高亮应该用什么主题」的意图记录（零依赖）。
 *
 * ## 为什么需要单独一个模块
 *
 * P1-6 ④ 修过一个真缺陷：切到浅色主题再打开新文档，代码块仍然是深色配色，
 * 因为 `shiki-lite` 的 `currentTheme` 是模块级变量，只有「已经创建过高亮器」
 * 那条路径会更新它。当时的修法是在 `pipeline.ts` 里每次渲染都
 *
 * ```ts
 * void import('@/render/enhancers/shiki-lite').then((m) => m.setHighlightTheme(opts.theme));
 * ```
 *
 * 但那带来一个**比它修掉的问题更严重的副作用**：`shiki-lite` 静态 import 了
 * `shiki-bundle`，后者又静态 import 了 `shiki/core` 与三个主题包。于是
 * **每打开一篇文档都会拉 `shiki-core` 712.7 kB + 三个主题 ~35 kB**，
 * 哪怕那篇文档一个代码围栏都没有。P1-8 ②「首屏零 preloading、按需加载」
 * 就此失效 —— 这正是第三轮审计用 `performance.getEntriesByType('resource')`
 * 抓出来的。
 *
 * 现在把「意图」和「实现」分开：
 * - 本文件：只有几个字节的模块级变量，**没有 import**，进哪个 chunk 都无所谓；
 * - `shiki-lite`：真正要用的时候才读这里，并且它的 `shiki-bundle` 依赖也改成
 *   动态 import（见 `shiki-lite.ts`）。
 *
 * 于是 `pipeline.ts` 只调 `setDesiredShikiTheme()`，一行动态 import 都不需要。
 */

export type ShikiThemeName = 'dark' | 'light' | 'sepia';

let desired: ShikiThemeName = 'dark';

/** 记下「下一次高亮该用哪套配色」。不加载任何东西。 */
export function setDesiredShikiTheme(theme: ShikiThemeName): void {
  desired = theme;
}

/** 读上一次记下的意图（`shiki-lite` 创建高亮器时用）。 */
export function desiredShikiTheme(): ShikiThemeName {
  return desired;
}
