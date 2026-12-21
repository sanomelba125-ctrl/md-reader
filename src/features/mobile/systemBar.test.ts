import { describe, expect, it } from 'vitest';

import { systemBarIsLightContent } from '@/features/mobile/systemBar';

/**
 * v3.2 NO-GO P0-3 的回归网。
 *
 * 原来的实现是 `setSystemBarStyle(resolved !== 'light' && resolved !== 'sepia')`，
 * 也就是「亮色主题 → false → 白色图标」。而 `MainActivity` 的语义是
 * `isLightContent == true` 表示「背景浅 → 图标要黑」，于是浅色主题下变成
 * 白底白图标、暗夜主题下变成黑底黑图标 —— **两端语义正好接反**。
 *
 * 这三条用例逐主题钉死映射；把 `systemBar.ts` 改回那个表达式时，
 * `light` 与 `sepia` 两条必红，`dark` 那条仍绿 —— 这正是预期的区分度。
 */
describe('systemBarIsLightContent', () => {
  it('暗夜 OLED：深色底要浅色图标（false）', () => {
    expect(systemBarIsLightContent('dark')).toBe(false);
  });

  it('暖白纸张：浅色底要深色图标（true）', () => {
    expect(systemBarIsLightContent('light')).toBe(true);
  });

  it('护眼羊皮纸：浅色底要深色图标（true）', () => {
    expect(systemBarIsLightContent('sepia')).toBe(true);
  });

  it('三套主题的取值必须互不自相矛盾（亮色系一致为 true）', () => {
    const light = [systemBarIsLightContent('light'), systemBarIsLightContent('sepia')];
    const dark = systemBarIsLightContent('dark');
    expect(light).toEqual([true, true]);
    expect(dark).toBe(false);
    // 「亮色系」与「暗色系」不能同真同假 —— 那意味着某个主题没被覆盖
    expect(light.every((v) => v === dark)).toBe(false);
  });
});
