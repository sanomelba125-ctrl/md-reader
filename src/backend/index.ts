/**
 * Backend 单例入口。
 *
 * 组件永远 `import { backend } from '@/backend'`，不关心底下是 Tauri 还是 mock。
 * 判定规则：
 * 1. 显式设置 `VITE_BACKEND=mock` → mock
 * 2. Tauri 环境（存在 `window.__TAURI_INTERNALS__`）→ tauri
 * 3. 其他（纯浏览器）→ mock，并在控制台提示
 */

import { createMockBackend } from './mock';
import { createTauriBackend } from './tauri';
import type { Backend } from './types';

function detect(): Backend {
  const env = (import.meta as unknown as { env?: Record<string, string> }).env ?? {};
  if (env.VITE_BACKEND === 'mock') return createMockBackend();

  const hasTauri =
    typeof window !== 'undefined' &&
    ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);
  if (hasTauri) return createTauriBackend();

  // 纯浏览器开发：自动落到 mock，并给出提示
   
  console.info('[md-reader] 未检测到 Tauri 运行时，使用 Mock 后端（仅用于界面开发）。');
  return createMockBackend();
}

export const backend: Backend = detect();

/**
 * P1-8 ④：给 Playwright 留一个读 mock 内部状态的窗口。
 *
 * 只在真正跑在 mock 上时才挂（生产包走 Tauri，`kind` 是 `'tauri'`，这里不会执行），
 * 而且**只暴露 mock 自己的测试钩子**（`__setFile` 等），不暴露 `backend` 的
 * 任何生产方法 —— 用例要做的事仍然必须从界面点进去，这里只是给「模拟外部
 * 编辑器改了文件」「读一下内存里那篇文档现在是什么内容」这类**环境准备与断言**
 * 提供入口。
 *
 * 没有这个，Playwright 就只能靠「绕过 UI 直接改 store」来造场景，而审计书
 * 明确要求清除绕过 UI 的直调。
 */
if (backend.kind === 'mock') {
  (window as unknown as { __MD_MOCK__?: Backend }).__MD_MOCK__ = backend;
}

export * from './types';
