/**
 * 系统栏图标明暗（v3.2 Android）。
 *
 * 这一行判断在 NO-GO 复核里被认定为**反转**的真缺陷，所以单独抽出来 +
 * 单测覆盖三套主题 —— 它只占一行，放在 `MobileShell` 的 effect 里既看不见
 * 也没法测。
 *
 * 语义对齐（这条链两端必须一致，否则症状是「暗夜模式下状态栏是白底黑字，
 * 时间与信号图标几乎看不见」）：
 *
 * ```
 * MainActivity.setSystemBarStyle(isLightContent)
 *   → WindowInsetsControllerCompat.isAppearanceLightStatusBars = isLightContent
 *   → isLightContent == true 表示「图标用深色（黑）」→ 需要浅色背景
 * ```
 *
 * 于是：
 *  - 亮色系主题（`light` 暖白纸张、`sepia` 护眼羊皮纸）→ **true**（黑图标）
 *  - 暗色系主题（`dark` 暗夜 OLED）               → **false**（白图标）
 *  - `system` 由调用方先解析成具体主题；真解析不出来时按暗色处理，与
 *    `useResolvedTheme` 在没有任何系统信号时的回落一致。
 *
 * @param resolved 已经解析过的具体主题（不是 `'system'`）
 */
export function systemBarIsLightContent(resolved: 'dark' | 'light' | 'sepia'): boolean {
  return resolved === 'light' || resolved === 'sepia';
}
