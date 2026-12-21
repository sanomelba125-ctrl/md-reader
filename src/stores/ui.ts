/**
 * UI 偏好 store（架构文档 §4.3 stores/ui）。
 *
 * 只有纯前端的界面偏好；需要持久化的部分通过 backend 的 ui_get/ui_set 同步。
 */

import { create } from 'zustand';

/**
 * 实际色板键（R11-S3）。
 *
 * 这是「真正有颜色的那三套」。`THEMES`、Shiki、Mermaid 只认这三个值 ——
 * 把 `'system'` 漏给它们会直接查表失败拿到 undefined。
 */
export type ResolvedTheme = 'dark' | 'light' | 'sepia';

/**
 * 用户可选的**主题偏好**（R11-S3）。
 *
 * 比 `ResolvedTheme` 多一个 `'system'`：它不是一套配色，而是「跟着操作系统走」
 * 的一个约定。真正画界面之前必须过一遍 {@link resolveTheme} 折算成色板键。
 */
export type ThemeName = ResolvedTheme | 'system';

/**
 * 把偏好折算成实际色板（R11-S3）。
 *
 * `systemDark` 由调用方从 `matchMedia` 里读好传进来，测试就不用去 stub 全局对象。
 * 不传时现场读一次 `prefers-color-scheme`；`window` 不存在（SSR / 单测）时
 * 一律当浅色。
 *
 * 注意 `'sepia'` 之类真实色板会原样返回 —— 这不是「三选一」，只是把
 * 四取值域折成三取值域。
 */
export function resolveTheme(pref: ThemeName, systemDark?: boolean): ResolvedTheme {
  if (pref !== 'system') return pref;
  const dark =
    systemDark ??
    (typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches === true);
  return dark ? 'dark' : 'light';
}

/**
 * 右栏可显示的面板。
 *
 * P1-7 补上 `'history'`：`App.tsx` 的 `rightPanel` state 一直有五个取值，
 * 而这里只有四个 —— 历史面板开着时切到别的标签再切回来，右栏就空了
 * （类型对不上，持久化那边也存不住）。
 */
export type RightPanelKind = 'outline' | 'annotations' | 'backlinks' | 'history' | null;

/**
 * 侧栏文件树排序档位（R11 S8）。
 *
 * 放在 store 里定义而不是 `workspace.ts`，是因为它属于「界面偏好」而不是
 * 「文件树数据结构」——`workspace.ts` 只是接受它当函数参数。
 */
export type TreeSortMode = 'name' | 'mtime' | 'size';

/** 三个档位的界面短标签（侧栏那颗循环按钮上显示） */
export const TREE_SORT_LABEL: Record<TreeSortMode, string> = {
  name: '名',
  mtime: '时',
  size: '大',
};

/** 循环顺序：名称 → 最近修改 → 文件大小 → 名称 */
export const TREE_SORT_ORDER: TreeSortMode[] = ['name', 'mtime', 'size'];

export interface UiState {
  theme: ThemeName;
  /** 字号，架构文档 F08 要求 12–22px */
  fontSize: number;
  /** 阅读区最大宽度 */
  contentWidth: number;
  /** 行高 */
  lineHeight: number;
  /** 代码块全局自动换行 */
  codeWrap: boolean;
  /** 侧栏是否收起 */
  sidebarHidden: boolean;
  /**
   * 侧栏宽度（像素，P1-7）。
   *
   * 以前是 `global.css` 里的硬编码 296px，拖不动也记不住。现在由
   * `usePanelResize`（拖拽时直接写 CSS 变量）在松手时提交到这里，
   * 并且跟其它 UI 偏好一起走 `ui_set` 落库，重启后保持不变。
   */
  sidebarWidth: number;
  /** 右侧面板当前显示哪个 */
  rightPanel: RightPanelKind;
  /** 右侧面板宽度（像素，P1-7；默认 280，收起时不占位） */
  rightWidth: number;
  /** 专注/禅模式 */
  zenMode: boolean;
  /** 自动刷新 */
  autoRefresh: boolean;
  /**
   * 是否允许文档内嵌原始 HTML（N06 设置项 / P0-6）。
   *
   * 关闭时 markdown-it 的 `html: false` 会把作者写的 `<div>` 转义成文本，
   * 但渲染器自己生成的标签（任务列表 checkbox 等）不受影响。
   */
  allowHtml: boolean;
  /** 正文字体族（空串 = 用内置默认） */
  fontFamily: string;
  /** 代码字体族（空串 = 用内置默认） */
  codeFontFamily: string;
  /** 新打开文档是否默认锁定（防误触，F27） */
  defaultLocked: boolean;
  /** 自定义忽略规则（每行一条 glob，交给 ignore crate 处理） */
  ignoreRules: string;
  /**
   * 侧栏文件树排序（R11 S8 / Phase 1 就加进白名单）。
   *
   * 只影响**同一个目录内文件的相对顺序**；目录永远按名称排在文件前面，
   * 否则「最近修改」模式下一堆目录会按 mtime 乱跳，找目录得靠眼扫。
   */
  treeSort: TreeSortMode;
  /** 外部编辑器命令（R11 S6，空串 = 走系统「打开方式」对话框） */
  externalEditor: string;
  /** Frontmatter 卡片是否默认展开（R11 P2；默认折叠，省一次点击） */
  fmDefaultOpen: boolean;
  /**
   * 系统当前是不是深色（R11-S3，**不落库**）。
   *
   * 它不是用户偏好，而是「环境现在长什么样」的镜像：偏好选了「跟随系统」时，
   * 由它决定实际画哪套色板。放在 store 里而不是 App 的 useState，是为了让
   * `Reader` / `EditPane` 也能直接读到 —— 它们现在各自从 store 取主题，
   * 改成一个 hook 就不必给整条组件链新增 prop。
   */
  systemDark: boolean;
  /**
   * R12-P2-1 / R13-P2-3：追底模式（Follow Tail），**不落库**。
   *
   * 场景：盯一份正在被追加写的文件（跑日志、AI 边写边落）。开启后外部更新
   * 一落地就把滚动容器推到底；关闭时保持原位置。
   *
   * 为什么从 App 的 `useState` 搬进 store：`useScrollMemory` 也要知道它 ——
   * 追底开启时，同一篇文档重载**不能**去还原记忆位置，否则它每撑高一次
   * 就把滚动条拉回中间，和追底的「推到底」互相打架，滚动条来回跳。
   * 而 `useScrollMemory` 在 `Reader` 里，拿不到 App 的局部 state。
   *
   * 会话级而不是偏好：它是「我这几分钟在盯日志」的临时姿势，下次开应用
   * 还追底会让人莫名其妙（与 `alwaysOnTop` 同一套理由），所以不进
   * `snapshot()`、不进 `UI_STATE_KEYS`。
   */
  followTail: boolean;

  setTheme: (t: ThemeName) => void;
  cycleTheme: () => void;
  setFontSize: (n: number) => void;
  adjustFontSize: (delta: number) => void;
  /** R11-S5：Ctrl+0 / 点底栏字号，回到 {@link DEFAULT_FONT_SIZE} */
  resetFontSize: () => void;
  setContentWidth: (n: number) => void;
  setLineHeight: (n: number) => void;
  toggleCodeWrap: () => void;
  toggleSidebar: (force?: boolean) => void;
  setSidebarWidth: (n: number) => void;
  setRightPanel: (p: UiState['rightPanel']) => void;
  setRightWidth: (n: number) => void;
  toggleRightPanel: (p: Exclude<UiState['rightPanel'], null>) => void;
  setZenMode: (v: boolean) => void;
  toggleZenMode: () => void;
  toggleAutoRefresh: () => void;
  /** R13-P2-3：显式设定（追底模式需要它，见 `followTail` 注释） */
  setAutoRefresh: (v: boolean) => void;
  /** R13-P2-3：追底模式开关（会话级，不落库） */
  setFollowTail: (v: boolean) => void;
  toggleFollowTail: () => void;
  setAllowHtml: (v: boolean) => void;
  toggleAllowHtml: () => void;
  setFontFamily: (v: string) => void;
  setCodeFontFamily: (v: string) => void;
  setDefaultLocked: (v: boolean) => void;
  setIgnoreRules: (v: string) => void;
  setTreeSort: (v: TreeSortMode) => void;
  setExternalEditor: (v: string) => void;
  setFmDefaultOpen: (v: boolean) => void;
  /** R11-S3：`matchMedia` 变化时把系统明暗镜像写进来（不落库） */
  setSystemDark: (v: boolean) => void;
  /** 从持久化数据恢复 */
  hydrate: (patch: Partial<UiState>) => void;
  /** 导出可持久化的字段 */
  snapshot: () => Record<string, unknown>;
}

/**
 * R11-S3：主题偏好里最后一项是「我不要选」。
 *
 * 导出是为了让设置页与单测都读同一份顺序 —— 以前设置页自己硬写一个三元
 * 数组，加一项就得同步两处，漏一处就是「有个主题点不到」。
 */
export const THEME_ORDER: ThemeName[] = ['dark', 'light', 'sepia', 'system'];

// R7 §5.2：原来的 `THEME_ICON`（🌙/☀️/📜）已经删掉。主题图标现在由
// `src/components/Icon.tsx` 的 `moon`/`sun`/`bookOpen`/`monitor` 四条矢量 path
// 提供，调用点在 `src/App.tsx` 顶栏 —— 那里要按主题名挑图标，用 Icon 比查表干净。
export const THEME_LABEL: Record<ThemeName, string> = {
  dark: '深色',
  light: '浅色',
  sepia: '护眼',
  system: '跟随系统',
};

export const FONT_MIN = 12;
/**
 * 字号上限（R11-S5：22 → 28）。
 *
 * 22 在 4K 屏上仍然偏小，而且 Ctrl+滚轮一旦到了天花板就没反馈，
 * 用户会以为缩放坏了。28 是「一行还能放下二十来个汉字」的上限。
 */
export const FONT_MAX = 28;

/** 重置字号回落到这里（Ctrl+0 / 点底栏字号） */
export const DEFAULT_FONT_SIZE = 15;

/**
 * 面板宽度的上下限（P1-7）。
 *
 * 下限 180 是「还能看清文件名」的底线；上限 640 是「再宽正文就没地方了」。
 * 拖到头时停住而不是让面板继续吃掉阅读区——`global.css` 里
 * `.shell__main` 是 `flex: 1`，面板宽度没有上限的话能把正文压成一条缝。
 */
export const PANEL_MIN = { sidebar: 180, right: 200 } as const;
export const PANEL_MAX = { sidebar: 640, right: 620 } as const;
export const PANEL_DEFAULT = { sidebar: 296, right: 280 } as const;

export const clampPanel = (which: 'sidebar' | 'right', n: number): number =>
  Math.round(Math.max(PANEL_MIN[which], Math.min(PANEL_MAX[which], n)));

const clampFont = (n: number) => Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(n)));

export const useUiStore = create<UiState>((set, get) => ({
  theme: 'dark',
  fontSize: 15,
  contentWidth: 860,
  lineHeight: 1.75,
  codeWrap: false,
  sidebarHidden: false,
  sidebarWidth: PANEL_DEFAULT.sidebar,
  rightPanel: null,
  rightWidth: PANEL_DEFAULT.right,
  zenMode: false,
  autoRefresh: true,
  allowHtml: true,
  fontFamily: '',
  codeFontFamily: '',
  defaultLocked: true,
  ignoreRules: '',
  treeSort: 'name',
  externalEditor: '',
  fmDefaultOpen: false,
  systemDark: false,
  followTail: false,

  setTheme: (t) => set({ theme: t }),
  cycleTheme: () => {
    const cur = THEME_ORDER.indexOf(get().theme);
    const next = THEME_ORDER[(cur + 1) % THEME_ORDER.length] ?? 'dark';
    set({ theme: next });
  },
  setFontSize: (n) => set({ fontSize: clampFont(n) }),
  adjustFontSize: (delta) => set({ fontSize: clampFont(get().fontSize + delta) }),
  resetFontSize: () => set({ fontSize: DEFAULT_FONT_SIZE }),
  setContentWidth: (n) => set({ contentWidth: Math.max(480, Math.min(1400, Math.round(n))) }),
  setLineHeight: (n) => set({ lineHeight: Math.max(1.2, Math.min(2.4, n)) }),
  toggleCodeWrap: () => set({ codeWrap: !get().codeWrap }),
  toggleSidebar: (force) => set({ sidebarHidden: force ?? !get().sidebarHidden }),
  setSidebarWidth: (n) => set({ sidebarWidth: clampPanel('sidebar', n) }),
  setRightPanel: (p) => set({ rightPanel: p }),
  setRightWidth: (n) => set({ rightWidth: clampPanel('right', n) }),
  toggleRightPanel: (p) => set({ rightPanel: get().rightPanel === p ? null : p }),
  setZenMode: (v) => set({ zenMode: v }),
  toggleZenMode: () => set({ zenMode: !get().zenMode }),
  toggleAutoRefresh: () => set({ autoRefresh: !get().autoRefresh }),
  setAutoRefresh: (v) => set({ autoRefresh: v }),
  setFollowTail: (v) => set({ followTail: v }),
  toggleFollowTail: () => set({ followTail: !get().followTail }),
  setAllowHtml: (v) => set({ allowHtml: v }),
  toggleAllowHtml: () => set({ allowHtml: !get().allowHtml }),
  setFontFamily: (v) => set({ fontFamily: v }),
  setCodeFontFamily: (v) => set({ codeFontFamily: v }),
  setDefaultLocked: (v) => set({ defaultLocked: v }),
  setIgnoreRules: (v) => set({ ignoreRules: v }),
  setTreeSort: (v) => set({ treeSort: v }),
  setExternalEditor: (v) => set({ externalEditor: v }),
  setFmDefaultOpen: (v) => set({ fmDefaultOpen: v }),
  setSystemDark: (v) => set({ systemDark: v }),

  hydrate: (patch) => {
    const next: Partial<UiState> = {};
    if (
      patch.theme === 'dark' ||
      patch.theme === 'light' ||
      patch.theme === 'sepia' ||
      patch.theme === 'system'
    ) {
      next.theme = patch.theme;
    }
    if (typeof patch.fontSize === 'number') next.fontSize = clampFont(patch.fontSize);
    if (typeof patch.contentWidth === 'number') next.contentWidth = patch.contentWidth;
    if (typeof patch.lineHeight === 'number') next.lineHeight = patch.lineHeight;
    if (typeof patch.codeWrap === 'boolean') next.codeWrap = patch.codeWrap;
    if (typeof patch.autoRefresh === 'boolean') next.autoRefresh = patch.autoRefresh;
    if (typeof patch.sidebarHidden === 'boolean') next.sidebarHidden = patch.sidebarHidden;
    if (typeof patch.sidebarWidth === 'number') {
      next.sidebarWidth = clampPanel('sidebar', patch.sidebarWidth);
    }
    if (
      patch.rightPanel === null ||
      patch.rightPanel === 'outline' ||
      patch.rightPanel === 'annotations' ||
      patch.rightPanel === 'backlinks' ||
      patch.rightPanel === 'history'
    ) {
      next.rightPanel = patch.rightPanel;
    }
    if (typeof patch.rightWidth === 'number') {
      next.rightWidth = clampPanel('right', patch.rightWidth);
    }
    if (typeof patch.allowHtml === 'boolean') next.allowHtml = patch.allowHtml;
    if (typeof patch.fontFamily === 'string') next.fontFamily = patch.fontFamily;
    if (typeof patch.codeFontFamily === 'string') next.codeFontFamily = patch.codeFontFamily;
    if (typeof patch.defaultLocked === 'boolean') next.defaultLocked = patch.defaultLocked;
    if (typeof patch.ignoreRules === 'string') next.ignoreRules = patch.ignoreRules;
    if (patch.treeSort === 'name' || patch.treeSort === 'mtime' || patch.treeSort === 'size') {
      next.treeSort = patch.treeSort;
    }
    if (typeof patch.externalEditor === 'string') next.externalEditor = patch.externalEditor;
    if (typeof patch.fmDefaultOpen === 'boolean') next.fmDefaultOpen = patch.fmDefaultOpen;
    set(next);
  },

  snapshot: () => {
    const s = get();
    return {
      theme: s.theme,
      fontSize: s.fontSize,
      contentWidth: s.contentWidth,
      lineHeight: s.lineHeight,
      codeWrap: s.codeWrap,
      autoRefresh: s.autoRefresh,
      sidebarHidden: s.sidebarHidden,
      rightPanel: s.rightPanel,
      sidebarWidth: s.sidebarWidth,
      rightWidth: s.rightWidth,
      allowHtml: s.allowHtml,
      fontFamily: s.fontFamily,
      codeFontFamily: s.codeFontFamily,
      defaultLocked: s.defaultLocked,
      ignoreRules: s.ignoreRules,
      // R11 Phase 1：白名单 15 → 18
      treeSort: s.treeSort,
      externalEditor: s.externalEditor,
      fmDefaultOpen: s.fmDefaultOpen,
    };
  },
}));
