import { defineConfig, devices } from '@playwright/test';
import process from 'node:process';

/**
 * P1-8 ④：离线 Playwright E2E。
 *
 * 三条硬约束（审计书原文要求）：
 *   1. **离线**：浏览器二进制固定在本机缓存目录，只用已经装好的 chromium，
 *      跑测试时一个字节都不下载。
 *   2. **对接 Mock 后端**：`VITE_BACKEND=mock` 强制走 `src/backend/mock.ts`，
 *      不依赖 Tauri 运行时、不碰用户真实笔记。仓储层是同一套 `Backend`
 *      接口，所以走的仍是生产代码路径。
 *   3. **零跳过、零假断言**：不用 `test.skip`/`test.fixme`/`test.describe.skip`，
 *      不用恒真断言；断言全部落在真实 DOM 与真实可见文本上，凡是「能不能用」
 *      的断言都必须先通过 UI 操作触发。
 *
 * 与 `e2e/*.mjs` 那批 CDP 脚本的分工：那边驱动的是**真实 Tauri 窗口**，
 * 验证 Rust 后端能力（文件系统、编码、冲突、迁移）；这边驱动 Chromium +
 * Mock 后端，验证**前端行为**，且因为是标准 Playwright，可以纳入 CI 与
 * Phase 4 门禁的「0 跳过」检查。
 */


export default defineConfig({
  testDir: './e2e-pw',
  // 本套件是界面行为验证，重试会把「偶发失败」藏起来 —— 一次不过就是不过。
  retries: 0,
  fullyParallel: true,
  workers: 2,
  forbidOnly: true,
  timeout: 45_000,
  expect: { timeout: 8_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    // 注意：`vite preview` 默认只监听 `localhost`（实测 `127.0.0.1` 连不上），
    // 所以这里和 webServer.url 都必须写 localhost，不能写回环 IP 的字面量。
    baseURL: 'http://localhost:4173',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      // v3.2：移动端用例只在 `xiaomi14` project 里跑，桌面这批要显式排除，
      // 否则同一个 `mobile-xiaomi14.spec.ts` 会在 1280px 视口下也跑一遍，
      // 那些「触控热区 ≥44px」「顶栏 y ≥ 40」的断言全都不成立。
      testIgnore: [/perf\.spec\.ts$/, /mobile-.*\.spec\.ts$/],
    },
    {
      // 性能基准单独一个 project：必须串行，且不和界面用例抢 CPU
      name: 'perf',
      use: { ...devices['Desktop Chrome'] },
      testMatch: /perf\.spec\.ts$/,
      fullyParallel: false,
      workers: 1,
    },
    {
      // 小米 14（v3.2）：400×890 CSS 像素、DPR 3（1220×2670 物理像素）。
      //
      // 用例通过 `?platform=android` 进入移动壳子 —— `platform.ts` 把这个查询
      // 参数排在 UA 判定之前，所以浏览器里也能跑到 Android 分支，不用模拟 UA。
      // 安全区（顶挖孔 40px / 底手势条 20px）由 `mobile.css` 里的
      // `--m-safe-top` / `--m-safe-bottom` 兜底，`max(env(...), 24px)` 保证
      // 浏览器（env() 为 0）里也是 24px 而不是 0。
      name: 'xiaomi14',
      use: {
        ...devices['Pixel 7'],
        viewport: { width: 400, height: 890 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        // `Pixel 7` 默认 UA 是 Android Chrome，保留即可（双重保险）
      },
      testMatch: /mobile-.*\.spec\.ts$/,
    },
  ],
  webServer: {
    // 先按 Mock 后端构建，再用 `vite preview` 跑出来：
    // 生产构建的懒加载/分包行为才和用户实际看到的一致（dev server 每模块
    // 单独请求，测不出「首屏有没有多拉 katex」）。
    //
    // **构建产物必须落在 `dist-e2e/`，绝不能写进生产 `dist/`。**
    // 第二轮审计 Blocker-2：这里原来没有 `--outDir`，`vite build` 会写默认的
    // `dist/`，而 `VITE_BACKEND:'mock'` 是**编译期常量替换**，于是 `dist/` 被
    // 构建成 Mock 后端。`src/backend/index.ts:17` 里 `VITE_BACKEND === 'mock'`
    // 的判定优先于 `__TAURI_INTERNALS__`，任何人拿这份 `dist/` 打包，Tauri 壳
    // 都会退化成 Mock 后端 —— 一个真机安装包会「读不到硬盘上的笔记」。
    // 现在 `dist/` 只由 `npm run build`（无 VITE_BACKEND）写入。
    command:
      'npx vite build --outDir dist-e2e --emptyOutDir && npx vite preview --outDir dist-e2e --port 4173 --strictPort',
    url: 'http://localhost:4173',
    reuseExistingServer: false,
    timeout: 300_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      VITE_BACKEND: 'mock',
    },
  },
});
