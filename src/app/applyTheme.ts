/**
 * 把主题变量与界面偏好同步到 DOM。
 *
 * 单独抽出来是为了可单测：不依赖 React 渲染。
 */

import { THEMES, type ThemeKey } from '@/styles/themes';
import type { UiState } from '@/stores/ui';

/**
 * 让原生窗口标题栏跟着主题走（第七轮 Phase 2）。
 *
 * 三套色板里 `light` 与 `sepia` 都是浅底，`dark` 是深底。不同步的后果很具体：
 * 深色主题下窗口顶部会突兀地挂一条白色系统标题栏，浅色/纸色主题下反过来挂
 * 一条黑的 —— 从上到下都割裂。
 *
 * 这里刻意**不在 `applyTheme` 里同步调用**：`applyTheme` 是纯函数（有单测），
 * 一旦它开始发 IPC 就变成有副作用的、需要 mock 后端才能测的东西。调用方
 * （`src/stores/ui.ts` 的 setTheme）负责在设置完 DOM 之后调这个。
 */
export function syncWindowTheme(theme: ThemeKey): void {
  void import('@/backend')
    .then(({ backend }) => backend.setWindowTheme(theme))
    .catch(() => undefined);
}

/** 把主题的 CSS 变量写到 documentElement 上 */
export function applyTheme(theme: ThemeKey): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const vars = THEMES[theme] ?? THEMES.dark;
  for (const [k, v] of Object.entries(vars)) {
    root.style.setProperty(k, v);
  }
  root.setAttribute('data-theme', theme);
}

/** 应用字号、行宽、行高、字体族、面板宽度、禅模式与面板状态 */
export function applyUiToDom(
  ui: Pick<UiState, 'fontSize' | 'contentWidth' | 'lineHeight'> & {
    zenMode?: boolean;
    fontFamily?: string;
    codeFontFamily?: string;
    sidebarWidth?: number;
    rightWidth?: number;
  },
): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.style.setProperty('--fs', `${ui.fontSize}px`);
  root.style.setProperty('--content-width', `${ui.contentWidth}px`);
  root.style.setProperty('--content-line-height', `${ui.lineHeight}`);

  // P1-7：面板宽度。以前是写死在 global.css 里的 296px / 280px 两个常量，
  // 拖拽调宽根本无从谈起。改成变量后：
  //   1. 拖拽时只改一个变量，不用重建 React 树；
  //   2. `.shell__side.hide` 的 margin-left 能跟着一起走
  //      （calc(-1 * var(--side-w))），不然收起动画会露半截。
  if (ui.sidebarWidth !== undefined) {
    root.style.setProperty('--side-w', `${ui.sidebarWidth}px`);
  }
  if (ui.rightWidth !== undefined) {
    root.style.setProperty('--right-w', `${ui.rightWidth}px`);
  }

  // N06 补全：字体族。空串表示「用内置默认栈」，此时移除自定义变量，
  // 让 CSS 里的 fallback 链生效（不能设成空字符串，那会让 font-family 失效）。
  // 注意变量名是 --font-sans / --font-mono（见 global.css:50,76）。
  if (ui.fontFamily !== undefined) {
    if (ui.fontFamily.trim()) {
      root.style.setProperty('--font-sans', ui.fontFamily.trim());
    } else {
      root.style.removeProperty('--font-sans');
    }
  }
  if (ui.codeFontFamily !== undefined) {
    if (ui.codeFontFamily.trim()) {
      root.style.setProperty('--font-mono', ui.codeFontFamily.trim());
    } else {
      root.style.removeProperty('--font-mono');
    }
  }

  // 禅模式同时在 <html> 和 <body> 上打标记：
  // m8.css 里用的是 body.zen-mode（隐藏 front-matter 卡片等细节），
  // 而 global.css 里用的是 .shell.zen（隐藏侧栏/顶栏）。
  // 两边都要，缺一边就会有元素残留。
  if (ui.zenMode !== undefined) {
    root.classList.toggle('zen-mode', ui.zenMode);
    document.body.classList.toggle('zen-mode', ui.zenMode);
  }
}
