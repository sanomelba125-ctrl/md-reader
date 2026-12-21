/**
 * R11 Phase 2：主题解析、字号边界与偏好快照。
 *
 * 这三块都容易在「看起来没坏」的情况下坏掉：
 *   - `resolveTheme` 判错，界面上不会有任何报错，只是颜色不对；
 *   - 字号上下界写偏一，Ctrl+滚轮滚到 29 或者掉到 11 也没人喊；
 *   - `snapshot()` 与后端 `UI_STATE_KEYS` 对不上，偏好会静默丢失（重启复原）。
 *
 * 后端的对应断言在 `src-tauri/src/commands.rs::ui_state_keys_match_frontend_snapshot`，
 * 这里守前端这一半。
 */

import { beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_FONT_SIZE,
  FONT_MAX,
  FONT_MIN,
  THEME_LABEL,
  THEME_ORDER,
  resolveTheme,
  useUiStore,
} from './ui';

beforeEach(() => {
  useUiStore.setState({
    fontSize: DEFAULT_FONT_SIZE,
    theme: 'dark',
    systemDark: false,
    treeSort: 'name',
    externalEditor: '',
    fmDefaultOpen: false,
  });
});

describe('resolveTheme', () => {
  it('明确选定的三套色板原样返回，不看系统设置', () => {
    expect(resolveTheme('dark', false)).toBe('dark');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('sepia', true)).toBe('sepia');
  });

  it("'system' 跟着系统深浅色走", () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
  });

  it("'system' 在没有传入 systemDark 时会去问 matchMedia", () => {
    // jsdom 没有真正的配色偏好；这里直接换掉 matchMedia 看它是否被调用。
    const original = window.matchMedia;
    let asked = '';
    window.matchMedia = ((q: string) => {
      asked = q;
      return { matches: true } as MediaQueryList;
    }) as typeof window.matchMedia;
    try {
      expect(resolveTheme('system')).toBe('dark');
      expect(asked).toBe('(prefers-color-scheme: dark)');
    } finally {
      window.matchMedia = original;
    }
  });
});

describe('字号', () => {
  it('adjustFontSize 在上下界处夹住，不会越界', () => {
    useUiStore.setState({ fontSize: FONT_MAX });
    useUiStore.getState().adjustFontSize(1);
    expect(useUiStore.getState().fontSize).toBe(FONT_MAX);

    useUiStore.setState({ fontSize: FONT_MIN });
    useUiStore.getState().adjustFontSize(-1);
    expect(useUiStore.getState().fontSize).toBe(FONT_MIN);
  });

  it('setFontSize 也夹在同一边界内', () => {
    useUiStore.getState().setFontSize(999);
    expect(useUiStore.getState().fontSize).toBe(FONT_MAX);
    useUiStore.getState().setFontSize(-5);
    expect(useUiStore.getState().fontSize).toBe(FONT_MIN);
  });

  it('上限确实放宽到了 28（Ctrl+滚轮能突破旧上限 22）', () => {
    useUiStore.setState({ fontSize: 22 });
    useUiStore.getState().adjustFontSize(2);
    expect(useUiStore.getState().fontSize).toBe(24);
    expect(FONT_MAX).toBe(28);
  });

  it('resetFontSize 一步回到默认值', () => {
    useUiStore.setState({ fontSize: 27 });
    useUiStore.getState().resetFontSize();
    expect(useUiStore.getState().fontSize).toBe(DEFAULT_FONT_SIZE);
    expect(DEFAULT_FONT_SIZE).toBe(15);
  });
});

describe('偏好快照', () => {
  it('system 主题与三项新偏好都在快照里，且不含 systemDark', () => {
    useUiStore.setState({
      theme: 'system',
      systemDark: true,
      treeSort: 'mtime',
      externalEditor: 'D:\\Tools\\typora.exe',
      fmDefaultOpen: true,
    });
    const snap = useUiStore.getState().snapshot();
    expect(snap.theme).toBe('system');
    expect(snap.treeSort).toBe('mtime');
    expect(snap.externalEditor).toBe('D:\\Tools\\typora.exe');
    expect(snap.fmDefaultOpen).toBe(true);
    // systemDark 是环境镜像，不是偏好 —— 写进库下次启动会读到过期值。
    expect('systemDark' in snap).toBe(false);
  });

  it('主题顺序与文案覆盖全部四种偏好', () => {
    expect([...THEME_ORDER]).toEqual(['dark', 'light', 'sepia', 'system']);
    for (const t of THEME_ORDER) {
      expect(THEME_LABEL[t]).toBeTruthy();
    }
    expect(THEME_LABEL.system).toBe('跟随系统');
  });
});
