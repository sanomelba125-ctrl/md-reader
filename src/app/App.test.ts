/**
 * M0 冒烟测试：后端适配层（mock）与 UI store。
 */

import { describe, expect, it } from 'vitest';

import { createMockBackend, createFailingBackend } from '@/backend/mock';
import { toBackendError, BackendError } from '@/backend/types';
import { useUiStore } from '@/stores/ui';
import { applyTheme } from '@/app/applyTheme';

describe('mock backend', () => {
  it('backendReady 返回 true', async () => {
    const b = createMockBackend();
    await expect(b.backendReady()).resolves.toBe(true);
  });

  it('appInfo 带中文名与版本', async () => {
    const b = createMockBackend();
    const info = await b.appInfo();
    expect(info.name).toContain('MD 阅读器');
    expect(info.version).toMatch(/^3\./);
    expect(info.dataDir.length).toBeGreaterThan(0);
  });

  it('dialogOpenFolder 返回模拟根目录', async () => {
    const b = createMockBackend({ root: 'D:\\x' });
    await expect(b.dialogOpenFolder()).resolves.toBe('D:\\x');
  });

  it('dialogOpenFiles 返回文件列表', async () => {
    const b = createMockBackend({ root: 'D:\\x' });
    const files = await b.dialogOpenFiles();
    expect(files.length).toBeGreaterThan(0);
    expect(files[0]).toContain('D:\\x');
  });

  it('事件订阅与取消', () => {
    const b = createMockBackend();
    const got: unknown[] = [];
    const off = b.on('fs-changed', (p) => got.push(p));
    b.__setFile('README.md', '# 改了\n');
    expect(got.length).toBe(1);
    off();
    b.__setFile('README.md', '# 又改了\n');
    expect(got.length).toBe(1);
  });
});

describe('错误收敛', () => {
  it('BackendError 原样返回', () => {
    const e = new BackendError('conflict', '文件被改过');
    expect(toBackendError(e).code).toBe('conflict');
  });

  it('把普通对象收敛成 BackendError', () => {
    const e = toBackendError({ code: 'not_found', message: '找不到' });
    expect(e.code).toBe('not_found');
    expect(e.message).toBe('找不到');
  });

  it('把 Error 收敛成 unknown', () => {
    const e = toBackendError(new Error('炸了'));
    expect(e.code).toBe('unknown');
    expect(e.message).toBe('炸了');
  });

  it('失败后端会抛出中文错误', async () => {
    const b = createFailingBackend('模拟故障');
    await expect(b.backendReady()).rejects.toThrow('模拟故障');
  });
});

describe('UI store', () => {
  // R11-S3：主题循环从三档变四档，「跟随系统」排在最后。
  // 顺序的意义是「先把具体色板枚举完，再给一个有主见的自动档」——
  // 把 system 放第一个会让每次点主题按钮都在明暗之间跳，看起来像没生效。
  it('主题按 dark → light → sepia → system 循环', () => {
    const s = useUiStore.getState();
    useUiStore.setState({ theme: 'dark' });
    s.cycleTheme();
    expect(useUiStore.getState().theme).toBe('light');
    useUiStore.getState().cycleTheme();
    expect(useUiStore.getState().theme).toBe('sepia');
    useUiStore.getState().cycleTheme();
    expect(useUiStore.getState().theme).toBe('system');
    useUiStore.getState().cycleTheme();
    expect(useUiStore.getState().theme).toBe('dark');
  });

  // R11-S5：上限从 22 放到 28（Ctrl+滚轮能一路加到 28）。
  it('字号被夹在 12–28', () => {
    useUiStore.setState({ fontSize: 15 });
    const s = useUiStore.getState();
    s.setFontSize(100);
    expect(useUiStore.getState().fontSize).toBe(28);
    useUiStore.getState().setFontSize(1);
    expect(useUiStore.getState().fontSize).toBe(12);
  });

  it('toggleRightPanel 互斥', () => {
    useUiStore.setState({ rightPanel: null });
    useUiStore.getState().toggleRightPanel('outline');
    expect(useUiStore.getState().rightPanel).toBe('outline');
    useUiStore.getState().toggleRightPanel('annotations');
    expect(useUiStore.getState().rightPanel).toBe('annotations');
    useUiStore.getState().toggleRightPanel('annotations');
    expect(useUiStore.getState().rightPanel).toBeNull();
  });

  it('hydrate 忽略非法主题', () => {
    useUiStore.setState({ theme: 'dark' });
    useUiStore.getState().hydrate({ theme: 'rainbow' as never });
    expect(useUiStore.getState().theme).toBe('dark');
  });
});

describe('applyTheme', () => {
  it('写入 data-theme 与 CSS 变量', () => {
    applyTheme('sepia');
    expect(document.documentElement.getAttribute('data-theme')).toBe('sepia');
    // R7 §5.3：护眼底色从 #f5efe2 调成 #f6f1e7（降低一点黄，纸感更中性）
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#f6f1e7');
  });
});
