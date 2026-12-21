/**
 * 把「主题偏好」折算成「实际色板」的 React 适配层（R11-S3）。
 *
 * 为什么需要它：偏好现在多了一个 `'system'` 取值，而 `applyTheme`、`THEMES`
 * 查表、Shiki 主题名、Mermaid 主题全都不认识它 —— 直接传进去会拿到 undefined
 * 然后静默变成「没有主题」。与其在每个消费点各写一遍 if-else（漏一处就是一个
 * 看不见的 bug），不如让所有消费点都从这里取。
 *
 * 纯函数本体在 `stores/ui.ts::resolveTheme`，这里只负责把 store 里那两个字段
 * 接起来，好让单测可以直接测纯函数、不必起 React。
 */

import { resolveTheme, useUiStore, type ResolvedTheme } from '@/stores/ui';

/**
 * 当前该用哪套色板。
 *
 * 订阅 `theme` 与 `systemDark` 两个字段：前者是用户选的，后者是操作系统的
 * 实时镜像。两个都没变时返回同一个字符串，下游 memo 不会白重算。
 */
export function useResolvedTheme(): ResolvedTheme {
  const theme = useUiStore((s) => s.theme);
  const systemDark = useUiStore((s) => s.systemDark);
  return resolveTheme(theme, systemDark);
}
