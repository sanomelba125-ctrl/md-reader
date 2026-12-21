/**
 * 快捷键注册中心（P1-3，架构 §7）。
 *
 * 这里是**唯一真源**：全局键盘监听、命令面板的快捷键提示、`?` 帮助面板
 * 三处都从 `SHORTCUTS` 取，避免以前那种「帮助面板写着 Ctrl Shift O，
 * 实际按下去是大纲；写着 Ctrl O 打开文件，实际按下去还是大纲」的自相矛盾。
 *
 * 为什么不在 `ShortcutsHelp.tsx` / `App.tsx` 里各写一份：
 * 审计（P1-3）里两处冲突正好都是「两份表各说各话」造成的——
 * `App.tsx` 的 Ctrl+O 被大纲抢先 return，后面的打开文件分支成了死代码；
 * 而 `shortcuts.ts` 里却写着 Ctrl Shift O 是大纲（没人监听）。
 */

export interface KeySpec {
  /** `e.key` 的小写形式；特殊键也用这个名字（`tab` / `f5` / `arrowleft`） */
  key: string;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export interface ShortcutDef {
  /** 与命令面板的 `Command.id` 对齐，便于双向校验 */
  id: string;
  group: string;
  desc: string;
  keys: KeySpec;
  /**
   * 同一操作的别名写法（例如 Ctrl + 与 Ctrl Shift + 是同一个「字号增大」），
   * 只参与匹配，不出现在帮助面板里，避免同一句话列两遍。
   */
  hidden?: boolean;
  /**
   * 只在帮助面板里展示，**不参与 `matchShortcut` 匹配**（R11-A8）。
   *
   * 用于阅读区的裸键（`Space` / `j` / `k` / `g g` / `G`）：它们由
   * `useReaderKeys` 自己监听，身上带着 5 道防误触闸门（输入法组字、修饰键、
   * 焦点在输入框/待办项、编辑模式/浮层、无文档）。如果把它们塞进全局
   * 注册表，App 的 onKey 会先无差别匹配一遍 —— 那里没有这些闸门，
   * 用户在输入框里敲 j 也会被当成「翻页」。
   *
   * 帮助面板仍然要展示它们，否则用户不知道有这套键。
   */
  displayOnly?: boolean;
  /**
   * 覆盖自动派生的键位文案（R11-A8）。
   *
   * `keysLabel()` 只能把**一个** `KeySpec` 翻译成文字，而 `g g` 是「连按两次」
   * 这种序列语义，`Space` 想显示成 `Space` 而不是 `SPACE`，`k` 想显示成
   * `k` 而不是 `K`。这些都没法从 KeySpec 推出来，所以允许直接写死。
   */
  label?: string;
}

/** 帮助面板 / 命令面板用的键位文案：优先取手写 label，否则自动派生 */
export function shortcutLabel(d: ShortcutDef): string {
  return d.label ?? keysLabel(d.keys);
}

/** 人看的写法：`{ key: 'o', ctrl: true, shift: true }` → `Ctrl Shift O` */
export function keysLabel(k: KeySpec): string {
  const parts: string[] = [];
  if (k.ctrl) parts.push('Ctrl');
  if (k.shift) parts.push('Shift');
  if (k.alt) parts.push('Alt');
  const special: Record<string, string> = {
    tab: 'Tab',
    f5: 'F5',
    f11: 'F11',
    space: 'Space',
    arrowleft: '←',
    arrowright: '→',
    escape: 'Esc',
    '=': '+',
  };
  parts.push(special[k.key] ?? k.key.toUpperCase());
  return parts.join(' ');
}

/**
 * 全部快捷键。顺序无关（匹配是精确比较，不是 if-else 链）。
 */
export const SHORTCUTS: ShortcutDef[] = [
  // ---------- 文件与导航 ----------
  { id: 'file.open', group: '文件与导航', desc: '打开文件', keys: { key: 'o', ctrl: true } },
  { id: 'file.quickOpen', group: '文件与导航', desc: '快速打开（支持拼音首字母）', keys: { key: 'p', ctrl: true } },
  { id: 'file.reload', group: '文件与导航', desc: '重新载入当前文件', keys: { key: 'f5' } },
  { id: 'tab.close', group: '文件与导航', desc: '关闭当前标签', keys: { key: 'w', ctrl: true } },
  // R11-S4：浏览器级标签 —— `Ctrl+Shift+T` 恢复刚关掉的那个。
  { id: 'tab.reopen', group: '文件与导航', desc: '恢复最近关闭的标签', keys: { key: 't', ctrl: true, shift: true } },
  /*
   * `Ctrl+1..9` 切标签。注册表要求「一个键位只能有一条规则」，
   * 所以第 1 条是可见的主条目，2..9 是它的隐藏别名（desc 相同，
   * 帮助面板只显示一行「Ctrl+1 ~ Ctrl+9」的效果）。
   */
  { id: 'tab.goto', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '1', ctrl: true } },
  { id: 'tab.goto.2', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '2', ctrl: true }, hidden: true },
  { id: 'tab.goto.3', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '3', ctrl: true }, hidden: true },
  { id: 'tab.goto.4', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '4', ctrl: true }, hidden: true },
  { id: 'tab.goto.5', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '5', ctrl: true }, hidden: true },
  { id: 'tab.goto.6', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '6', ctrl: true }, hidden: true },
  { id: 'tab.goto.7', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '7', ctrl: true }, hidden: true },
  { id: 'tab.goto.8', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '8', ctrl: true }, hidden: true },
  { id: 'tab.goto.9', group: '文件与导航', desc: '切换到第 1–9 个标签', keys: { key: '9', ctrl: true }, hidden: true },
  { id: 'tab.next', group: '文件与导航', desc: '下一个标签', keys: { key: 'tab', ctrl: true } },
  { id: 'tab.prev', group: '文件与导航', desc: '上一个标签', keys: { key: 'tab', ctrl: true, shift: true } },
  { id: 'nav.next', group: '文件与导航', desc: '下一篇', keys: { key: 'arrowright' } },
  { id: 'nav.prev', group: '文件与导航', desc: '上一篇', keys: { key: 'arrowleft' } },
  { id: 'nav.forward', group: '文件与导航', desc: '前进（历史）', keys: { key: 'arrowright', alt: true } },
  { id: 'nav.back', group: '文件与导航', desc: '后退（历史）', keys: { key: 'arrowleft', alt: true } },

  // ---------- 阅读 ----------
  { id: 'view.theme.cycle', group: '阅读', desc: '切换主题（深色 / 浅色 / 护眼）', keys: { key: 'j', ctrl: true } },
  { id: 'view.fontUp', group: '阅读', desc: '字号增大', keys: { key: '=', ctrl: true } },
  { id: 'view.fontUp.plus', group: '阅读', desc: '字号增大', keys: { key: '+', ctrl: true }, hidden: true },
  { id: 'view.fontDown', group: '阅读', desc: '字号减小', keys: { key: '-', ctrl: true } },
  // R11-S5：Ctrl+滚轮能一路加到 28px，但「调过头了想回默认」不该靠数次数。
  { id: 'view.fontReset', group: '阅读', desc: '重置字号为默认 (15px)', keys: { key: '0', ctrl: true } },
  { id: 'view.sidebar', group: '阅读', desc: '显示 / 隐藏侧栏', keys: { key: 'b', ctrl: true } },
  { id: 'view.outline', group: '阅读', desc: '大纲面板', keys: { key: 'o', ctrl: true, shift: true } },
  { id: 'view.annPanel', group: '阅读', desc: '批注面板', keys: { key: 'm', ctrl: true } },
  { id: 'view.backlinks', group: '阅读', desc: '反向链接面板', keys: { key: 'b', ctrl: true, shift: true } },
  { id: 'view.zen', group: '阅读', desc: '专注模式（禅模式）', keys: { key: 'z', ctrl: true, shift: true } },
  { id: 'view.fullscreen', group: '阅读', desc: '切换全屏', keys: { key: 'f11' } },
  // R11-S1：写作/查资料时把窗口钉在最上层。Alt 单键系，避开所有 Ctrl 组合。
  { id: 'view.alwaysOnTop', group: '阅读', desc: '窗口置顶 / 取消置顶', keys: { key: 't', alt: true } },
  { id: 'view.zenExit', group: '阅读', desc: '退出专注模式 / 关弹层', keys: { key: 'escape' } },
  { id: 'help.shortcuts', group: '阅读', desc: '打开这个帮助', keys: { key: '?' } },

  // ---------- 阅读：单手翻读（R11-A8，只在帮助面板展示） ----------
  //
  // 这五条**不参与全局匹配**（`displayOnly`），由 `useReaderKeys` 自己监听。
  // 它们在阅读区里是「裸键」，身上带着 5 道防误触闸门；塞进全局注册表
  // 就等于让用户在输入框里敲 j 时正文跳一下。
  {
    id: 'read.pageDown',
    group: '阅读',
    desc: '向下翻一屏',
    keys: { key: 'space' },
    label: 'Space',
    displayOnly: true,
  },
  {
    id: 'read.pageUp',
    group: '阅读',
    desc: '向上翻一屏',
    keys: { key: 'space', shift: true },
    label: 'Shift Space',
    displayOnly: true,
  },
  {
    id: 'read.step',
    group: '阅读',
    desc: '小步滚动（j 下 / k 上）',
    keys: { key: 'j' },
    label: 'j / k',
    displayOnly: true,
  },
  {
    id: 'read.top',
    group: '阅读',
    desc: '回到文首',
    keys: { key: 'g' },
    label: 'g g',
    displayOnly: true,
  },
  {
    id: 'read.bottom',
    group: '阅读',
    desc: '跳到文末',
    keys: { key: 'g', shift: true },
    label: 'G',
    displayOnly: true,
  },
  {
    /**
     * R15-U4：安全单手切篇。
     *
     * 裸 `←`/`→` 能用但容易误触（拖选区、滚长代码行都会被当成切篇），
     * `[` / `]` 是含义唯一、不可能撞车的替代键。它跟上面五条一样由
     * `useReaderKeys` 带着 5 道闸门自己监听，所以是 `displayOnly`。
     */
    id: 'read.flip',
    group: '阅读',
    desc: '安全切换上 / 下一篇',
    keys: { key: '[' },
    label: '[ / ]',
    displayOnly: true,
  },

  // ---------- 搜索 ----------
  { id: 'search.find', group: '搜索', desc: '在正文中查找', keys: { key: 'f', ctrl: true } },
  { id: 'search.focus', group: '搜索', desc: '快速搜索（文件名，回车搜正文）', keys: { key: 'k', ctrl: true } },
  { id: 'search.workspace', group: '搜索', desc: '全库搜索', keys: { key: 'f', ctrl: true, shift: true } },

  // ---------- 编辑与批注 ----------
  { id: 'edit.lock', group: '编辑与批注', desc: '锁定 / 解锁编辑能力', keys: { key: 'l', ctrl: true } },
  { id: 'edit.toggle', group: '编辑与批注', desc: '进入 / 退出编辑模式', keys: { key: 'e', ctrl: true } },
  { id: 'edit.save', group: '编辑与批注', desc: '保存（编辑模式）', keys: { key: 's', ctrl: true } },

  // ---------- 命令 ----------
  { id: 'help.commands', group: '命令', desc: '命令面板（所有操作）', keys: { key: 'p', ctrl: true, shift: true } },
];

/**
 * 判断一个键是不是「必须靠 Shift 才能打出来的符号」。
 *
 * 真实键盘上 `?` 是 Shift + `/`，浏览器给的 `e.key` 已经是 `'?'`，
 * 但 `e.shiftKey` 同时是 `true`。老实现拿 `Boolean(d.keys.shift) !== e.shiftKey`
 * 硬比，于是 `{ key: '?' }` 这条**永远不会命中**——写进注册表也按不出来。
 *
 * 反过来 `{ key: '=', ctrl: true }` 不受影响：Shift 按下时 `e.key` 会变成 `'+'`，
 * 键名本身就不同，不会误命中。
 */
function isShiftedSymbol(key: string): boolean {
  return key.length === 1 && !/[a-z0-9]/i.test(key);
}

/** 精确匹配一个键盘事件；没有命中返回 null。 */
export function matchShortcut(
  e: KeyboardEvent,
  defs: readonly ShortcutDef[] = SHORTCUTS,
): ShortcutDef | null {
  // 必须显式 `=== true`：`e.ctrlKey || e.metaKey` 在 `metaKey` 缺失时
  // 会算成 `undefined`（不是 `false`），而 `Boolean(undefined) !== undefined`
  // 永真，于是每一条规则都被 `continue` 掉、什么也匹配不上。
  // 真实浏览器里三个修饰键字段一定存在，但合成事件（单测、部分 WebView）
  // 只带其中几个，这里不该依赖那个假设。
  const ctrl = e.ctrlKey === true || e.metaKey === true;
  const shift = e.shiftKey === true;
  const alt = e.altKey === true;
  const key = e.key.toLowerCase();
  for (const d of defs) {
    // R11-A8：`displayOnly` 的条目只出现在帮助面板里（阅读区裸键 Space/j/k/g g/G），
    // 匹配阶段一律跳过 —— 它们由 `useReaderKeys` 带着 5 道防误触闸门自己处理，
    // 放到这里匹配就绕过了那些闸门。
    if (d.displayOnly === true) continue;
    if (Boolean(d.keys.ctrl) !== ctrl) continue;
    if (Boolean(d.keys.alt) !== alt) continue;
    // Shift 对「必须按 Shift 才出来的符号」不做要求，理由见 isShiftedSymbol
    if (!isShiftedSymbol(d.keys.key) && Boolean(d.keys.shift) !== shift) continue;
    if (d.keys.key !== key) continue;
    return d;
  }
  return null;
}

/** 按 id 取快捷键写法（命令面板用），找不到返回 undefined。 */
export function keysOf(id: string): string | undefined {
  const d = SHORTCUTS.find((s) => s.id === id && !s.hidden) ?? SHORTCUTS.find((s) => s.id === id);
  return d ? shortcutLabel(d) : undefined;
}

export interface ShortcutGroup {
  group: string;
  items: { keys: string; desc: string }[];
}

/** 帮助面板用的分组视图（从 SHORTCUTS 自动派生，不再手写第二份）。 */
export const SHORTCUT_GROUPS: ShortcutGroup[] = (() => {
  const order = ['文件与导航', '阅读', '搜索', '编辑与批注', '命令'];
  const map = new Map<string, { keys: string; desc: string }[]>();
  for (const d of SHORTCUTS) {
    if (d.hidden) continue;
    const list = map.get(d.group) ?? [];
    list.push({ keys: shortcutLabel(d), desc: d.desc });
    map.set(d.group, list);
  }
  const out: ShortcutGroup[] = [];
  for (const g of order) {
    const items = map.get(g);
    if (items && items.length > 0) out.push({ group: g, items });
  }
  // 保险：万一以后加了新分组忘了写进 order，也不要静默丢掉
  for (const [g, items] of map) {
    if (!order.includes(g) && items.length > 0) out.push({ group: g, items });
  }
  return out;
})();
