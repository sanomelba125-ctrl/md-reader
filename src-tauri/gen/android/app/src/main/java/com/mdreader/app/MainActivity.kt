package com.mdreader.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowInsetsControllerCompat

/**
 * 小米 14 阅读优先版的主 Activity。
 *
 * 它只做三件原生侧才有意义的事，其余全在 React 壳子里：
 *  1. 「所有文件访问权限」的检测与跳转（`MANAGE_EXTERNAL_STORAGE` 只能由原生弹）；
 *  2. 把系统栏图标的明暗跟着应用主题切（深色背景要浅色图标，反之亦然）；
 *  3. 拦截返回手势：先问 WebView（`window.__mdHandleBack`）要不要消费 ——
 *     关抽屉、关 Sheet、退一级文档历史都算消费；不消费才走「再按一次退出」。
 *
 * 注入给前端的对象名是 `__MD_ANDROID__`，与 `src/app/platform.ts` 里的
 * `'__MD_ANDROID__' in window` 判定、以及 `src/app/androidBridge.ts` 的包装
 * 必须是同一个名字，否则「是否运行在 Android 壳子里」会判错。
 */
class MainActivity : TauriActivity() {
  private var bridgeAttached = false
  private var lastBackAt = 0L

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    // 注意：`onCreate` 里**不再**注入桥。
    //
    // 原来的写法是 `window.decorView.post { attachBridge() }`（排到下一帧
    // 再沿视图树找 WebView），它有两个真实问题：
    //  1. 竞态：`post` 只是「下一帧」，而 WebView 的创建时机由 Tauri/Rust
    //     侧决定。慢机上第一帧可能还没建出 WebView，`findWebView()` 返回
    //     null，`bridgeAttached` 仍是 false —— 之后只能靠 `onResume` 兜底，
    //     而 `onResume` 在冷启动时**只比 onCreate 晚一点点**，也常常空手而归。
    //     结果是首次启动时 `__MD_ANDROID__` 不存在，前端
    //     `'__MD_ANDROID__' in window` 判成 false → 平台判定回落到 desktop。
    //  2. 更严重的是**时序**：`addJavascriptInterface` 只有在页面开始加载
    //     之前挂上，才能保证页面脚本任何时刻读到的都是同一个对象；靠
    //     `post` 补挂的话，赶上页面已经跑起来，`hasAllFilesAccess()` 在第一
    //     次渲染时就是 undefined → 权限页永远不出现、图片走不到 asset 协议。
    //
    // 改为覆写 `WryActivity.onWebViewCreate(webView)`：这是 wry 在
    // `setWebView()` 里建好 WebView 之后、加载 URL 之前回调的钩子
    // （见 `wry-0.57.2/src/android/kotlin/WryActivity.kt:44` 与 `:76`），
    // 是唯一「一定能拿到 WebView，且一定早于页面加载」的时机。
    installBackHandler()
  }

  /**
   * wry 建好 WebView、加载 URL 之前的回调（`WryActivity.onWebViewCreate`）。
   *
   * 在这里注入 `__MD_ANDROID__` 才没有竞态：页面第一次执行脚本时对象已经在了。
   */
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (!bridgeAttached) {
      webView.addJavascriptInterface(AndroidBridge(), "__MD_ANDROID__")
      bridgeAttached = true
    }
  }

  override fun onResume() {
    super.onResume()
    attachBridge()
    // 授权页回来时 WebView 不会重新加载，通知前端重新探一次权限。
    evaluateJs("window.dispatchEvent(new CustomEvent('md-android-resume'))")
  }

  // ---------------------------------------------------------------- 权限桥

  @JavascriptInterface
  fun hasAllFilesAccess(): Boolean {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      return Environment.isExternalStorageManager()
    }
    return checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) ==
      PackageManager.PERMISSION_GRANTED
  }

  /**
   * 跳到「所有文件访问权限」系统页。
   *
   * 优先带包名的深链（部分 ROM 只认这个），失败再退到总列表页；
   * 两个都失败时给一句 Toast，绝不让按钮点了没反应。
   */
  @JavascriptInterface
  fun requestAllFilesAccess() {
    runOnUiThread {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
        requestPermissions(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE), 1001)
        return@runOnUiThread
      }
      val direct = Intent(
        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
        Uri.parse("package:$packageName"),
      )
      val opened = try {
        startActivity(direct)
        true
      } catch (_: Exception) {
        false
      }
      if (opened) return@runOnUiThread
      val fallback = try {
        startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        true
      } catch (_: Exception) {
        false
      }
      if (!fallback) {
        Toast.makeText(this, "请在系统设置里手动开启「所有文件访问权限」", Toast.LENGTH_LONG).show()
      }
    }
  }

  @JavascriptInterface
  fun isLightContentSupported(): Boolean = true

  /**
   * 系统栏图标明暗。[isLightContent] 为真表示「背景是浅色」→ 图标要变黑。
   */
  @JavascriptInterface
  fun setSystemBarStyle(isLightContent: Boolean) {
    runOnUiThread {
      val c = WindowInsetsControllerCompat(window, window.decorView)
      c.isAppearanceLightStatusBars = isLightContent
      c.isAppearanceLightNavigationBars = isLightContent
    }
  }

  @JavascriptInterface
  fun finishApp() {
    runOnUiThread { finish() }
  }

  // ---------------------------------------------------------------- 返回键

  private fun installBackHandler() {
    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val wv = findWebView()
          if (wv == null) {
            confirmExit()
            return
          }
          // 前端返回 true 表示它消费了这次返回（关了 Sheet / 退了一级历史）；
          // 返回 false 或抛异常才轮到「再按一次退出」。
          wv.evaluateJavascript(
            "(function(){try{return window.__mdHandleBack?window.__mdHandleBack():false}catch(e){return false}})()",
          ) { raw ->
            if (raw?.trim() == "true") return@evaluateJavascript
            confirmExit()
          }
        }
      },
    )
  }

  private fun confirmExit() {
    val now = System.currentTimeMillis()
    if (now - lastBackAt < 2000L) {
      finish()
      return
    }
    lastBackAt = now
    Toast.makeText(this, "再按一次退出 MD 阅读器", Toast.LENGTH_SHORT).show()
  }

  // ---------------------------------------------------------------- 内部工具

  private fun attachBridge() {
    // 兜底路径：正常情况 `onWebViewCreate` 已经注入过。留着是为了那些
    // 极端场景（Activity 重建、Tauri 侧延迟建 WebView 时的 onResume）。
    if (bridgeAttached) return
    val wv = findWebView() ?: return
    wv.addJavascriptInterface(AndroidBridge(), "__MD_ANDROID__")
    bridgeAttached = true
  }

  private fun evaluateJs(script: String) {
    runOnUiThread { findWebView()?.evaluateJavascript(script, null) }
  }

  /** 不依赖 Tauri 内部字段名，直接按视图树找 WebView。 */
  private fun findWebView(): WebView? = findWebView(window.decorView)

  private fun findWebView(v: View): WebView? {
    if (v is WebView) return v
    if (v is ViewGroup) {
      for (i in 0 until v.childCount) {
        findWebView(v.getChildAt(i))?.let { return it }
      }
    }
    return null
  }

  /** 暴露给 JS 的方法都转发回 Activity，`addJavascriptInterface` 需要非私有的成员。 */
  inner class AndroidBridge {
    @JavascriptInterface
    fun hasAllFilesAccess(): Boolean = this@MainActivity.hasAllFilesAccess()

    @JavascriptInterface
    fun requestAllFilesAccess() = this@MainActivity.requestAllFilesAccess()

    @JavascriptInterface
    fun setSystemBarStyle(isLightContent: Boolean) =
      this@MainActivity.setSystemBarStyle(isLightContent)

    @JavascriptInterface
    fun finishApp() = this@MainActivity.finishApp()

    @JavascriptInterface
    fun platform(): String = "android"
  }
}
