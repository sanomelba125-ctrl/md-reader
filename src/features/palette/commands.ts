/**
 * 命令注册表（N03）。
 *
 * 把 App 里的所有可执行操作集中成一份列表，
 * 命令面板和快捷键帮助都从这里取，避免两边不一致。
 */

import type { Command } from '@/features/palette/CommandPalette';
import { keysOf } from '@/features/help/shortcuts';

export interface CommandDeps {
  // 主题排版
  cycleTheme: () => void;
  setTheme: (t: 'dark' | 'light' | 'sepia') => void;
  adjustFontSize: (d: number) => void;
  toggleSidebar: () => void;
  toggleZen: () => void;
  /** R11-S1：窗口置顶（Alt+T）。当前状态决定命令标题是「置顶」还是「取消置顶」。 */
  alwaysOnTop: boolean;
  toggleAlwaysOnTop: () => void;

  // 文件
  openFileDialog: () => void;
  addFolder: () => void;
  openQuickOpen: () => void;
  /** P1-7：顶栏快速搜索（F17）—— 先文件名，没结果再搜正文 */
  openQuickSearch: () => void;
  openCommandPalette: () => void;
  reload: () => void;

  /* ---------------- P1-6：扫描模式 + 命名工作区 ---------------- */
  /** 当前是否「全部文件」模式（决定命令面板那一条是「切到全部」还是「切回 md」） */
  scanAll: boolean;
  /** 切换「仅 Markdown / 全部文件」 */
  toggleScanMode: () => void;
  /** 打开侧栏的命名工作区菜单（保存 / 切换 / 删除都在那个菜单里） */
  openWorkspaceMenu: () => void;
  /** 直接保存当前工作区（不改名） */
  saveWorkspace: () => void;
  /** 当前根目录个数：0 个根时「保存工作区」没有意义，置灰 */
  rootCount: number;

  // 面板
  togglePanel: (p: 'outline' | 'annotations' | 'history') => void;
  openSettings: () => void;
  openHelp: () => void;
  // P1-6：阅读区正文查找条（跟全库搜索是两回事）
  openFind: () => void;

  // 编辑
  unlocked: boolean;
  toggleLock: () => void;
  editMode: boolean;
  toggleEdit: () => void;
  hasDoc: boolean;

  // 批注
  hasAnns: boolean;

  // 导出
  exportAs: (k: 'html' | 'md' | 'pdf') => void;
  copyHtml: () => void;

  // 标签
  tabCount: number;
  closeTab: () => void;
  nextTab: () => void;
  prevTab: () => void;
  closeOtherTabs: () => void;
  /** R11-S4：关闭全部（固定标签会被留下） */
  closeAllTabs: () => void;
  /** R11-S4：恢复最近关闭的标签 */
  reopenClosedTab: () => void;
  /** R11-S4：固定 / 取消固定当前标签 */
  togglePinTab: () => void;
  /** 当前标签是否已固定（决定命令标题写「固定」还是「取消固定」） */
  activePinned: boolean;
}

export function buildCommands(d: CommandDeps): Command[] {
  return [
    // ---------- 文件 ----------
    {
      id: 'file.open',
      title: '打开文件…',
      group: '文件',
      keys: keysOf('file.open'),
      run: d.openFileDialog,
    },
    {
      id: 'file.addFolder',
      title: '打开文件夹加入工作区…',
      group: '文件',
      run: d.addFolder,
    },
    {
      // P1-6：审计点名的「后端/Store 已写好但零入口」之一。
      // 标题跟着当前状态变 —— 静态标题会让人以为只能单向切。
      id: 'workspace.scanMode',
      title: d.scanAll ? '只看 Markdown 文件' : '显示全部文件（含图片/附件）',
      group: '文件',
      run: d.toggleScanMode,
    },
    {
      id: 'workspace.menu',
      title: '工作区：保存 / 切换 / 删除…',
      group: '文件',
      run: d.openWorkspaceMenu,
    },
    {
      id: 'workspace.save',
      title: '保存当前工作区',
      group: '文件',
      run: d.saveWorkspace,
      enabled: d.rootCount > 0,
    },
    {
      id: 'file.quickOpen',
      title: '快速打开（按文件名/拼音）',
      group: '文件',
      keys: keysOf('file.quickOpen'),
      run: d.openQuickOpen,
    },
    {
      // P1-7：和上面那条是同一个面板，区别是没匹配到文件名时会去搜正文（F17）
      id: 'search.quick',
      title: '快速搜索（文件名 + 正文）',
      group: '搜索',
      keys: keysOf('search.focus'),
      run: d.openQuickSearch,
    },
    {
      id: 'file.reload',
      title: '重新载入当前文件',
      group: '文件',
      keys: keysOf('file.reload'),
      run: d.reload,
      enabled: d.hasDoc,
    },
    {
      id: 'tab.close',
      title: '关闭当前标签',
      group: '标签',
      keys: keysOf('tab.close'),
      run: d.closeTab,
      enabled: d.tabCount > 0,
    },
    {
      id: 'tab.next',
      title: '切换到下一个标签',
      group: '标签',
      keys: keysOf('tab.next'),
      run: d.nextTab,
      enabled: d.tabCount > 1,
    },
    {
      id: 'tab.prev',
      title: '切换到上一个标签',
      group: '标签',
      keys: keysOf('tab.prev'),
      run: d.prevTab,
      enabled: d.tabCount > 1,
    },
    {
      id: 'tab.closeOthers',
      title: '关闭其他标签',
      group: '标签',
      run: d.closeOtherTabs,
      enabled: d.tabCount > 1,
    },
    {
      id: 'tab.closeAll',
      title: '关闭所有标签（保留固定标签）',
      group: '标签',
      run: d.closeAllTabs,
      enabled: d.tabCount > 0,
    },
    {
      // R11-S4：浏览器语义 —— 关错了能退回来
      id: 'tab.reopen',
      title: '恢复最近关闭的标签',
      group: '标签',
      keys: keysOf('tab.reopen'),
      run: d.reopenClosedTab,
    },
    {
      id: 'tab.pin',
      title: d.activePinned ? '取消固定当前标签' : '固定当前标签',
      group: '标签',
      run: d.togglePinTab,
      enabled: d.tabCount > 0,
    },

    // ---------- 视图 ----------
    {
      id: 'view.theme.cycle',
      title: '切换主题',
      group: '视图',
      keys: keysOf('view.theme.cycle'),
      run: d.cycleTheme,
    },
    {
      id: 'view.theme.dark',
      title: '主题：深色',
      group: '视图',
      run: () => d.setTheme('dark'),
    },
    {
      id: 'view.theme.light',
      title: '主题：浅色',
      group: '视图',
      run: () => d.setTheme('light'),
    },
    {
      id: 'view.theme.sepia',
      title: '主题：护眼',
      group: '视图',
      run: () => d.setTheme('sepia'),
    },
    {
      id: 'view.fontUp',
      title: '字号增大',
      group: '视图',
      keys: keysOf('view.fontUp'),
      run: () => d.adjustFontSize(1),
    },
    {
      id: 'view.fontDown',
      title: '字号减小',
      group: '视图',
      keys: keysOf('view.fontDown'),
      run: () => d.adjustFontSize(-1),
    },
    {
      id: 'view.sidebar',
      title: '显示 / 隐藏侧栏',
      group: '视图',
      keys: keysOf('view.sidebar'),
      run: d.toggleSidebar,
    },
    {
      id: 'view.zen',
      title: '专注模式（隐藏侧栏与顶栏）',
      group: '视图',
      keys: keysOf('view.zen'),
      run: d.toggleZen,
    },
    {
      // R11-S1：Alt+T。标题跟着状态走，否则用户点完不知道现在是开还是关。
      id: 'view.alwaysOnTop',
      title: d.alwaysOnTop ? '取消窗口置顶' : '窗口置顶',
      group: '视图',
      keys: keysOf('view.alwaysOnTop'),
      run: d.toggleAlwaysOnTop,
    },
    {
      id: 'view.outline',
      title: '大纲面板',
      group: '视图',
      keys: keysOf('view.outline'),
      run: () => d.togglePanel('outline'),
      enabled: d.hasDoc,
    },
    {
      id: 'view.annPanel',
      title: '批注面板',
      group: '视图',
      keys: keysOf('view.annPanel'),
      run: () => d.togglePanel('annotations'),
      enabled: d.hasDoc,
    },
    {
      // P1-6：在正文里找一段字（浏览器式的查找条），不是全库搜索
      id: 'view.find',
      title: '在正文中查找',
      group: '视图',
      keys: keysOf('search.find'),
      run: d.openFind,
      enabled: d.hasDoc,
    },
    {
      id: 'view.history',
      title: '历史版本',
      group: '视图',
      run: () => d.togglePanel('history'),
      enabled: d.hasDoc && d.unlocked,
    },
    {
      id: 'view.settings',
      title: '设置…',
      group: '视图',
      run: d.openSettings,
    },

    // ---------- 编辑 ----------
    {
      id: 'edit.lock',
      title: d.unlocked ? '锁定为只读（防误触）' : '解锁编辑能力',
      group: '编辑',
      keys: keysOf('edit.lock'),
      run: d.toggleLock,
    },
    {
      id: 'edit.toggle',
      title: d.editMode ? '退出编辑模式' : '进入编辑模式（分屏预览）',
      group: '编辑',
      keys: keysOf('edit.toggle'),
      run: d.toggleEdit,
      enabled: d.unlocked && d.hasDoc,
    },

    // ---------- 导出 ----------
    {
      id: 'export.html',
      title: '导出为独立 HTML',
      group: '导出',
      run: () => d.exportAs('html'),
      enabled: d.hasDoc,
    },
    {
      id: 'export.md',
      title: '导出 Markdown 原文',
      group: '导出',
      run: () => d.exportAs('md'),
      enabled: d.hasDoc,
    },
    {
      id: 'export.pdf',
      title: '打印 / 另存为 PDF',
      group: '导出',
      run: () => d.exportAs('pdf'),
      enabled: d.hasDoc,
    },
    {
      id: 'export.clipboard',
      title: '复制正文（含格式）',
      group: '导出',
      run: d.copyHtml,
      enabled: d.hasDoc,
    },

    // ---------- 帮助 ----------
    {
      id: 'help.shortcuts',
      title: '快捷键速查',
      group: '帮助',
      keys: keysOf('help.shortcuts'),
      run: d.openHelp,
    },
    {
      id: 'help.commands',
      title: '命令面板',
      group: '帮助',
      keys: keysOf('help.commands'),
      run: d.openCommandPalette,
    },
  ];
}
