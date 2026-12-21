/**
 * 平台判定的**唯一真源**（v3.2 跨平台移植）。
 *
 * 为什么要有这个文件：整轮 Android 移植里，凡是「该不该走移动壳子」的判断
 * 都必须问这里，绝不允许各处自己 `navigator.userAgent.includes('Android')`。
 * 理由是可测性 —— Playwright 桌面用例必须能强制成桌面，移动用例必须能在
 * Windows 上强制成手机，两边都不能依赖真实 UA。
 *
 * 判定顺序（先命中先返回）：
 *   1. `import.meta.env.VITE_PLATFORM === 'android'` —— 构建期定死（打 Android 包时设）
 *   2. `?platform=android|desktop` 查询参数 —— E2E 用，优先级高于 UA
 *   3. `'__MD_ANDROID__' in window` —— 原生 `addJavascriptInterface` 注入的桥
 *   4. `navigator.userAgent` 含 `Android`
 *   5. 兜底 `'desktop'`
 *
 * 注意顺序里 2 在 3 之前：小米 14 真机上两个都会命中（结果一样），
 * 但浏览器里手敲 `?platform=android` 也必须能进移动壳子做视觉自审。
 */
export type PlatformMode = 'desktop' | 'android';

/** 判定平台。纯函数（除了读 location / env / window，不写任何状态）。 */
export function detectPlatform(): PlatformMode {
  const fromEnv = import.meta.env.VITE_PLATFORM;
  if (fromEnv === 'android' || fromEnv === 'desktop') return fromEnv;

  if (typeof location !== 'undefined') {
    const q = new URLSearchParams(location.search).get('platform');
    if (q === 'android' || q === 'desktop') return q;
  }

  if (typeof window !== 'undefined' && '__MD_ANDROID__' in window) return 'android';

  if (typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)) {
    return 'android';
  }
  return 'desktop';
}

let cached: PlatformMode | null = null;

/**
 * 取当前平台（带缓存）。
 *
 * 缓存是刻意的：`data-platform` 一旦写进 `<html>` 就不该再变 —— 运行期从
 * 桌面切到手机没有任何语义（布局、IPC 能力、可用功能全不一样），中途翻转
 * 只会让页面进入半桌面半移动的错乱态。要改就在启动前用 env / 查询参数。
 */
export function getPlatformMode(): PlatformMode {
  if (cached === null) cached = detectPlatform();
  return cached;
}

export function isAndroid(): boolean {
  return getPlatformMode() === 'android';
}

/**
 * 把平台写进 `document.documentElement.dataset.platform`。
 *
 * 这是 CSS 作用域的唯一入口：`src/styles/mobile.css` 的每一条规则都挂在
 * `html[data-platform="android"]` 下，因此**桌面端哪怕视口缩到 320px 宽，
 * 也绝不可能命中移动样式**（规格书 §1.3 的硬规则）。
 */
export function applyPlatformAttr(): PlatformMode {
  const mode = getPlatformMode();
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.platform = mode;
  }
  return mode;
}

/** 仅测试用：清掉缓存，让下一次 `getPlatformMode()` 重新判定。 */
export function __resetPlatformForTest(): void {
  cached = null;
}
