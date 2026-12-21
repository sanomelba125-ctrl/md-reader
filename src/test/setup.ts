import '@testing-library/jest-dom/vitest';
import { afterEach, vi } from 'vitest';

// Tauri 环境下才有 window.__TAURI_INTERNALS__；测试里默认当作浏览器，
// 这样 backend 会自动落到 mock。
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

// jsdom 没实现 matchMedia
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}
