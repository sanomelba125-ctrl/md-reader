/**
 * 三套主题的 CSS 变量（第七轮 Phase 4：编辑部级色板）。
 *
 * 设计北极星：Typora + iA Writer + Bear + Linear 的克制、静谧、以文字为主角。
 * 与上一版的差别不是「换个色号」，而是三处结构性调整：
 *
 *  1. **暗色的底色不再是纯蓝灰**。`#0d1117` 是 GitHub 的蓝调黑，长时间看
 *     会有轻微偏色；`#141517` 是中性微暖的黑，纸感更足。
 *  2. **线条全部改成带透明度的 rgba**。实色 `#30363d` 在深色上显得像硬边框
 *     （审计点名的「粗硬 1px 网格边框笼子」），`rgba(255,255,255,0.08)` 才是
 *     那种「只在需要时隐约出现」的分隔。
 *  3. **亮色与羊皮纸的 `--bg3` 与 `--bg` 同值或极近**，这样弹层/卡片落在
 *     正文上没有灰度台阶，靠 `--shadow` 而不是底色区分层次。
 *
 * 变量名一个字都不能改 —— `src/styles/*.css` 有几百处引用，改名等于全站样式失效。
 */

export const THEMES = {
  dark: {
    '--bg': '#141517',
    '--bg2': '#101113',
    '--bg3': '#1c1e22',
    '--bg4': '#23262b',
    '--bg5': '#2c3037',
    '--code-bg': '#181a1e',
    '--line': 'rgba(255, 255, 255, 0.08)',
    '--line2': 'rgba(255, 255, 255, 0.045)',
    '--fg': '#e8e9ec',
    '--fg2': '#c5c8cf',
    '--dim': '#8b909a',
    '--dim2': '#5d626c',
    '--blue': '#60a5fa',
    '--green': '#4ade80',
    '--amber': '#e5a93c',
    '--red': '#f87171',
    '--purple': '#a78bfa',
    '--cyan': '#38bdf8',
    '--sel': '96,165,250',
    '--shadow': '0 12px 32px rgba(0, 0, 0, 0.52), 0 0 0 1px rgba(255, 255, 255, 0.06)',
  },
  light: {
    '--bg': '#ffffff',
    '--bg2': '#f7f7f5',
    '--bg3': '#ffffff',
    '--bg4': '#efefec',
    '--bg5': '#e6e6e1',
    '--code-bg': '#f6f6f3',
    '--line': 'rgba(15, 23, 42, 0.08)',
    '--line2': 'rgba(15, 23, 42, 0.048)',
    '--fg': '#1c1917',
    '--fg2': '#44403c',
    '--dim': '#78716c',
    '--dim2': '#a8a29e',
    '--blue': '#2563eb',
    '--green': '#15803d',
    '--amber': '#b45309',
    '--red': '#dc2626',
    '--purple': '#6d28d9',
    '--cyan': '#0e7490',
    '--sel': '37,99,235',
    '--shadow': '0 6px 24px rgba(15, 23, 42, 0.09), 0 1px 3px rgba(15, 23, 42, 0.05)',
  },
  sepia: {
    '--bg': '#f6f1e7',
    '--bg2': '#efe9dc',
    '--bg3': '#faf6ee',
    '--bg4': '#e7dfd0',
    '--bg5': '#ddd3c0',
    '--code-bg': '#eee7d9',
    '--line': 'rgba(68, 52, 34, 0.11)',
    '--line2': 'rgba(68, 52, 34, 0.06)',
    '--fg': '#2f261c',
    '--fg2': '#4c3f30',
    '--dim': '#7b6b58',
    '--dim2': '#a0907b',
    '--blue': '#2b5b84',
    '--green': '#3f6212',
    '--amber': '#925c14',
    '--red': '#b43b30',
    '--purple': '#6b4c9a',
    '--cyan': '#1d6b70',
    '--sel': '43,91,132',
    '--shadow': '0 8px 24px rgba(78, 58, 32, 0.12), 0 1px 3px rgba(78, 58, 32, 0.06)',
  },
} as const;

export type ThemeKey = keyof typeof THEMES;

/** 把主题变量写成内联 style 对象（挂在 <html> 上） */
export function themeVars(theme: ThemeKey): Record<string, string> {
  return { ...THEMES[theme] };
}
