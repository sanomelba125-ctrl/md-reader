import { describe, expect, it } from 'vitest';
import {
  SHORTCUTS,
  SHORTCUT_GROUPS,
  keysLabel,
  keysOf,
  matchShortcut,
  shortcutLabel,
  type KeySpec,
} from './shortcuts';

/** 造一个键盘事件（只需要 key / ctrlKey / shiftKey / altKey 四个字段）。 */
function ev(key: string, mods: Partial<KeySpec> = {}): KeyboardEvent {
  return {
    key,
    ctrlKey: mods.ctrl === true,
    shiftKey: mods.shift === true,
    altKey: mods.alt === true,
  } as KeyboardEvent;
}

/** 把 KeySpec 归一成可比较的字符串（用于查重）。 */
function sig(k: KeySpec): string {
  return `${k.ctrl === true ? 'C' : ''}${k.shift === true ? 'S' : ''}${k.alt === true ? 'A' : ''}:${k.key.toLowerCase()}`;
}

describe('P1-3 快捷键注册中心', () => {
  /*
   * 这条最重要：审计点名的 bug 就是「Ctrl+O 同时是大纲和打开文件」，
   * 老实现靠 if-else 顺序决定谁赢，后来的那条成了永远跑不到的死代码。
   * 现在注册表里只要出现两个相同键位，这条断言就会在 CI 里直接红。
   */
  it('同一个键位不会被两条规则占用', () => {
    const seen = new Map<string, string>();
    const dupes: string[] = [];
    for (const d of SHORTCUTS) {
      const k = sig(d.keys);
      const prev = seen.get(k);
      if (prev !== undefined) dupes.push(`${keysLabel(d.keys)}: ${prev} / ${d.id}`);
      else seen.set(k, d.id);
    }
    expect(dupes).toEqual([]);
  });

  it('id 不重复', () => {
    const ids = SHORTCUTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('每个条目都有非空 group / desc / key', () => {
    for (const d of SHORTCUTS) {
      expect(d.group.length).toBeGreaterThan(0);
      expect(d.desc.length).toBeGreaterThan(0);
      expect(d.keys.key.length).toBeGreaterThan(0);
    }
  });

  it('Ctrl+O 现在归「打开文件」，大纲改用 Ctrl+Shift+O', () => {
    expect(keysOf('file.open')).toBe('Ctrl O');
    expect(keysOf('view.outline')).toBe('Ctrl Shift O');
    expect(matchShortcut(ev('o', { ctrl: true }))?.id).toBe('file.open');
    expect(matchShortcut(ev('O', { ctrl: true, shift: true }))?.id).toBe('view.outline');
  });

  it('F11 与 Esc 都已注册（禅模式进出）', () => {
    expect(matchShortcut(ev('F11'))?.id).toBe('view.fullscreen');
    expect(matchShortcut(ev('Escape'))?.id).toBe('view.zenExit');
  });

  it('大小写不敏感：大写 O 与 shift 同按也能命中', () => {
    expect(matchShortcut(ev('o', { ctrl: true, shift: true }))?.id).toBe('view.outline');
    expect(matchShortcut(ev('O', { ctrl: true }))?.id).toBe('file.open');
  });

  it('多按一个修饰键不该误命中', () => {
    // Ctrl+Shift+P 是命令面板，不该被 Ctrl+P 快速打开吃掉
    expect(matchShortcut(ev('p', { ctrl: true, shift: true }))?.id).toBe('help.commands');
    expect(matchShortcut(ev('p', { ctrl: true }))?.id).toBe('file.quickOpen');
    // Ctrl+Alt+O 没注册
    expect(matchShortcut(ev('o', { ctrl: true, alt: true }))).toBeNull();
  });

  it('没注册过的键返回 null', () => {
    expect(matchShortcut(ev('k', { ctrl: true, shift: true }))).toBeNull();
    expect(matchShortcut(ev('z'))).toBeNull();
  });

  it('keysLabel 把特殊键翻译成人话', () => {
    expect(keysLabel({ key: 'tab', ctrl: true })).toBe('Ctrl Tab');
    expect(keysLabel({ key: 'arrowleft', alt: true })).toBe('Alt ←');
    expect(keysLabel({ key: 'escape' })).toBe('Esc');
    expect(keysLabel({ key: '=' , ctrl: true })).toBe('Ctrl +');
    expect(keysLabel({ key: 'f5' })).toBe('F5');
  });

  /*
   * 帮助面板是自动派生的，派生一旦出错用户看到的键位就跟实际不符——
   * 这正是老版本「写着 Ctrl Shift O 是大纲，按下去却是打开文件」的成因。
   */
  it('帮助面板由注册表派生，键位文案与 keysOf 一致', () => {
    const fromGroups = new Map<string, string>();
    for (const g of SHORTCUT_GROUPS) {
      for (const it of g.items) fromGroups.set(it.desc, it.keys);
    }
    for (const d of SHORTCUTS) {
      if (d.hidden === true) continue;
      expect(fromGroups.get(d.desc)).toBe(shortcutLabel(d));
    }
  });

  it('隐藏条目是同一操作的别名，不额外占一行', () => {
    const hidden = SHORTCUTS.filter((d) => d.hidden === true);
    expect(hidden.length).toBeGreaterThan(0);
    for (const d of hidden) {
      // 别名必须指向一个可见的、同 desc 的条目（Ctrl + 与 Ctrl = 都是「字号增大」）
      const base = SHORTCUTS.find((s) => s.id === d.id.slice(0, d.id.lastIndexOf('.')));
      expect(base, `${d.id} 没有对应的可见条目`).toBeDefined();
      expect(base?.desc).toBe(d.desc);
      expect(base?.hidden).not.toBe(true);
    }
    // 帮助面板的行数 == 可见条目数（隐藏的那些一行都不占）
    const listed = SHORTCUT_GROUPS.reduce((n, g) => n + g.items.length, 0);
    expect(listed).toBe(SHORTCUTS.filter((d) => d.hidden !== true).length);
  });

  it('帮助面板里没有重复的「键位 + 说明」行', () => {
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const g of SHORTCUT_GROUPS) {
      for (const it of g.items) {
        const k = `${it.keys}|${it.desc}`;
        if (seen.has(k)) dupes.push(`${g.group}: ${k}`);
        else seen.add(k);
      }
    }
    expect(dupes).toEqual([]);
  });

  it('分组顺序按固定表，没有条目被漏掉', () => {
    const order = ['文件与导航', '阅读', '搜索', '编辑与批注', '命令'];
    const groups = SHORTCUT_GROUPS.map((g) => g.group);
    // 前 5 组必须是 order 的顺序
    expect(groups.slice(0, order.length)).toEqual(order);
    const visible = SHORTCUTS.filter((d) => d.hidden !== true).length;
    const listed = SHORTCUT_GROUPS.reduce((n, g) => n + g.items.length, 0);
    expect(listed).toBe(visible);
  });

  /*
   * R11-A8：单手翻读的裸键（Space / j / k / g g / G）。
   *
   * 它们必须**只出现在帮助面板里、绝不被 matchShortcut 命中** —— 全局
   * onKey 没有「输入法组字」「焦点在输入框/待办项」这些闸门，一旦命中，
   * 用户在输入框里敲 j 就会把正文翻一屏。
   */
  describe('单手翻读的裸键只在帮助面板出现', () => {
    const bare = SHORTCUTS.filter((d) => d.displayOnly === true);

    it('六条裸键都已登记且有手写键位文案', () => {
      // R15-U4：新增 `[ / ]` 安全切篇（裸方向键加了三道防误切守卫，
      // 这两个键含义唯一，用来「想切的时候一定切得到」）
      expect(bare.map((d) => d.label)).toEqual([
        'Space',
        'Shift Space',
        'j / k',
        'g g',
        'G',
        '[ / ]',
      ]);
      for (const d of bare) {
        expect(d.group).toBe('阅读');
        expect(d.hidden).not.toBe(true);
      }
    });

    it('裸键绝不被 matchShortcut 命中（否则会绕过防误触闸门）', () => {
      expect(matchShortcut(ev(' '))).toBeNull();
      expect(matchShortcut(ev('j'))).toBeNull();
      expect(matchShortcut(ev('k'))).toBeNull();
      expect(matchShortcut(ev('g'))).toBeNull();
      expect(matchShortcut(ev('G', { shift: true }))).toBeNull();
      // R15-U4：`[` / `]` 也必须走 useReaderKeys 的闸门，不能被全局注册表抢走
      expect(matchShortcut(ev('['))).toBeNull();
      expect(matchShortcut(ev(']'))).toBeNull();
    });

    it('帮助面板里能看到裸键，且用的是手写文案', () => {
      const readGroup = SHORTCUT_GROUPS.find((g) => g.group === '阅读');
      expect(readGroup).toBeDefined();
      const labels = readGroup?.items.map((i) => i.keys) ?? [];
      expect(labels).toContain('Space');
      expect(labels).toContain('Shift Space');
      expect(labels).toContain('j / k');
      expect(labels).toContain('g g');
      expect(labels).toContain('G');
      expect(labels).toContain('[ / ]');
    });

    it('shortcutLabel 优先用手写 label', () => {
      const space = bare.find((d) => d.id === 'read.pageDown');
      expect(space && shortcutLabel(space)).toBe('Space');
      // 没有 label 的条目仍然自动派生
      expect(keysOf('file.open')).toBe('Ctrl O');
    });
  });
});
