/**
 * Android 原生桥的前端包装（v3.2）。
 *
 * 原生侧（`src-tauri/gen/android/app/src/main/java/com/mdreader/app/MainActivity.kt`）
 * 用 `addJavascriptInterface(AndroidBridge(), "__MD_ANDROID__")` 注入，所以
 * 这里访问的就是 `window.__MD_ANDROID__`。**全局对象名与 Kotlin 侧的字符串
 * 必须一致**，同时它也是 `src/app/platform.ts` 判定安卓的第三个来源。
 *
 * 三个设计约束：
 *  1. 所有方法都可能不存在（桌面 / 浏览器里跑），调用方不该写 `if`；
 *  2. 原生方法在 JS 线程外执行，异常不会跨桥传过来，因此全部 try/catch 吞掉；
 *  3. 返回一律给「安全的默认值」（权限当没有、请求当失败），让调用方总能
 *     继续走「降级提示」分支，而不是崩在一个 undefined 上。
 */

interface AndroidBridgeApi {
  hasAllFilesAccess?: () => boolean;
  requestAllFilesAccess?: () => void;
  setSystemBarStyle?: (isLightContent: boolean) => void;
  finishApp?: () => void;
  platform?: () => string;
}

function bridge(): AndroidBridgeApi | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __MD_ANDROID__?: AndroidBridgeApi };
  return w.__MD_ANDROID__ ?? null;
}

/** 是否运行在 Android 原生壳子里（有桥才算，光有 UA 不算）。 */
export function hasAndroidBridge(): boolean {
  return bridge() !== null;
}

/** 是否已拿到「所有文件访问权限」。桌面/浏览器下一律 `true`（不需要这个权限）。 */
export function hasAllFilesAccess(): boolean {
  const b = bridge();
  if (!b) return true;
  try {
    return b.hasAllFilesAccess?.() === true;
  } catch {
    return false;
  }
}

/** 跳到系统授权页。返回是否成功发起（不代表用户已同意）。 */
export function requestAllFilesAccess(): boolean {
  const b = bridge();
  if (!b) return false;
  try {
    b.requestAllFilesAccess?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * 切系统栏图标明暗。
 *
 * 参数名跟着原生侧走（Kotlin 里叫 `isLightContent`，内部直接赋给
 * `WindowInsetsController.isAppearanceLightStatusBars`），语义是
 * **「系统栏底下是浅色背景，所以图标要变深色」**。
 *
 * 三套主题里 `light`（暖白纸张）与 `sepia`（护眼羊皮纸）都是浅底，
 * 都要 `true`；只有 `dark`（暗夜 OLED）是深底，取 `false` 用浅色图标。
 * 判断本身在 `src/features/mobile/systemBar.ts` 的
 * `systemBarIsLightContent()` 里，此处只负责把布尔值送过桥。
 */
export function setSystemBarStyle(isLightContent: boolean): void {
  const b = bridge();
  if (!b) return;
  try {
    b.setSystemBarStyle?.(isLightContent);
  } catch {
    /* 原生侧异常不外传，忽略 */
  }
}

/** 原生侧「直接退出应用」（设置页里的退出入口用）。 */
export function finishApp(): void {
  const b = bridge();
  if (!b) return;
  try {
    b.finishApp?.();
  } catch {
    /* 同上 */
  }
}
