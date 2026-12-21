/**
 * 统一单色 SVG 图标库（第七轮 Phase 4）。
 *
 * 为什么手写而不是拉一个图标包：审计第四条铁律是**零新增依赖**，
 * 而这里需要的 39 个图标全是「线条简单到可以自己画」的类型。
 * 一个 `lucide-react` 会带进来整包 tree-shaking 边界与版本升级成本，
 * 换 39 条 path 字符串，不划算。
 *
 * 统一规格（改任何一个都要整表一致，否则粗细节奏会乱）：
 *  16×16 网格 / `fill="none"` / `stroke="currentColor"` / `strokeWidth=1.45`
 *  / `strokeLinecap="round"` / `strokeLinejoin="round"` / `aria-hidden="true"`。
 *
 * `stroke="currentColor"` 是关键：图标不写死颜色，跟着父元素的 `color` 走，
 * 于是亮/暗/羊皮纸三套主题、悬停态、禁用态全都不需要额外样式。
 */

export type IconName =
  | 'sidebar'
  | 'folder'
  | 'folderOpen'
  | 'folderPlus'
  | 'folderMinus'
  | 'fileText'
  | 'filePlus'
  | 'hardDrive'
  | 'home'
  | 'arrowUp'
  | 'chevronRight'
  | 'chevronDown'
  | 'search'
  | 'clock'
  | 'sun'
  | 'moon'
  | 'bookOpen'
  | 'listTree'
  | 'highlighter'
  | 'link2'
  | 'pencil'
  | 'history'
  | 'download'
  | 'settings'
  | 'moreHorizontal'
  | 'lock'
  | 'unlock'
  | 'layers'
  | 'x'
  | 'plus'
  | 'minus'
  | 'refresh'
  | 'check'
  | 'alertTriangle'
  | 'pin'
  | 'pinFilled'
  | 'keyboard'
  | 'command'
  | 'chevronsUpDown'
  // 第十一轮（R11 §2）
  | 'chevronLeft'
  | 'copy'
  | 'rotateCw'
  | 'arrowUpDown'
  | 'monitor'
  | 'externalLink'
  | 'arrowUpToLine'
  // 第十五轮（R15 §2）
  | 'locate'
  | 'columns'
  | 'star'
  | 'starFilled'
  | 'trash';

export interface IconProps {
  name: IconName;
  size?: number;
  className?: string;
}

const PATHS: Record<IconName, string> = {
  sidebar: 'M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1ZM6 3.5v9',
  folder:
    'M2 4.5a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7.5Z',
  folderOpen:
    'M2 5a1 1 0 0 1 1-1h3l1.3 1.5H13a1 1 0 0 1 1 1v1H2V5Zm0 2.5h12l-1 5a1 1 0 0 1-1 .8H4a1 1 0 0 1-1-.8l-1-5Z',
  folderPlus:
    'M2 4.5a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7.5ZM8 7.5v3.5M6.25 9.25h3.5',
  folderMinus:
    'M2 4.5a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-7.5ZM6.25 9.25h3.5',
  fileText:
    'M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1ZM9.5 2.5V6H13M5.5 8.5h5M5.5 11h3.5',
  filePlus:
    'M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1ZM9.5 2.5V6H13M8 8v3.5M6.25 9.75h3.5',
  hardDrive:
    'M2.5 9.5h11v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3Zm0 0 1.6-5.2A1 1 0 0 1 5.05 3.5h5.9a1 1 0 0 1 .95.8L13.5 9.5M10.8 11.5h.01',
  home: 'M2.5 7.5 8 3l5.5 4.5M4 6.5V13h3v-3.5h2V13h3V6.5',
  arrowUp: 'M8 13V3.5M4 7l4-4 4 4',
  chevronRight: 'M6 3.5 10.5 8 6 12.5',
  chevronDown: 'M3.5 6 8 10.5 12.5 6',
  search: 'M7.25 12.25a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM13.5 13.5l-2.7-2.7',
  clock: 'M8 13.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11ZM8 5v3.2l2.2 1.3',
  sun: 'M8 10.75a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM8 2v1.2M8 12.8V14M2 8h1.2M12.8 8H14M3.75 3.75l.85.85M11.4 11.4l.85.85M12.25 3.75l-.85.85M4.6 11.4l-.85.85',
  moon: 'M12.8 9.9A5.2 5.2 0 0 1 6.1 3.2a5.5 5.5 0 1 0 6.7 6.7Z',
  bookOpen:
    'M8 4.2C6.8 3.3 4.8 3 2.5 3.4v8.8c2.3-.4 4.3-.1 5.5.8m0-8.8c1.2-.9 3.2-1.2 5.5-.8v8.8c-2.3-.4-4.3-.1-5.5.8m0-8.8V13',
  listTree: 'M2.5 4h11M2.5 8h8M2.5 12h9.5',
  highlighter: 'M9.8 3.2 12.8 6.2 6.5 12.5 3 13l.5-3.5 6.3-6.3ZM3 14h10',
  link2: 'M6.5 10.5H4.8a2.5 2.5 0 0 1 0-5h1.7m3 0h1.7a2.5 2.5 0 0 1 0 5H9.5M5.5 8h5',
  pencil: 'M11 2.5 13.5 5 6 12.5H3.5V10L11 2.5Z',
  history: 'M3 4.5v3h3M3.3 7.5A5 5 0 1 1 4.5 11.4M8 5.5V8l2 1.2',
  download: 'M8 2.5v7.5M5 7.5 8 10.5 11 7.5M3 13h10',
  settings:
    'M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9',
  moreHorizontal: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  lock: 'M4.5 7.5h7a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1ZM5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2',
  unlock:
    'M4.5 7.5h7a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1ZM5.5 7.5V5.5a2.5 2.5 0 0 1 4.8-1',
  layers: 'M8 2.5 13.5 5.5 8 8.5 2.5 5.5 8 2.5ZM2.5 8.2 8 11.2l5.5-3M2.5 10.8 8 13.8l5.5-3',
  x: 'M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8',
  plus: 'M8 3.5v9M3.5 8h9',
  minus: 'M3.5 8h9',
  refresh: 'M13 4.5v3h-3M12.7 7.5a5 5 0 1 0-1.1 3.9',
  check: 'M3.5 8.5 6.5 11.5 12.5 4.5',
  alertTriangle: 'M8 2.8 14 13H2L8 2.8ZM8 6.5v3M8 11.2h.01',
  pin: 'M9.8 2.8 13.2 6.2l-1.5 1.5-.8-.4-2.1 2.1.3 1.4-1.2 1.2-2.2-2.2L3 12.5l2.7-2.7-2.2-2.2 1.2-1.2 1.4.3 2.1-2.1-.4-.8 1.5-1.5Z',
  pinFilled:
    'M9.8 2.8 13.2 6.2l-1.5 1.5-.8-.4-2.1 2.1.3 1.4-1.2 1.2-2.2-2.2L3 12.5l2.7-2.7-2.2-2.2 1.2-1.2 1.4.3 2.1-2.1-.4-.8 1.5-1.5Z',
  keyboard:
    'M2.5 4.5h11a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1ZM4.5 7h.01M7 7h.01M9.5 7h.01M11.5 7h.01M5 9.5h6',
  command:
    'M4.5 6.5h7v3h-7v-3ZM4.5 6.5a1.5 1.5 0 1 1 1.5-1.5v1.5H4.5Zm7 0a1.5 1.5 0 1 0-1.5-1.5v1.5h1.5Zm-7 3a1.5 1.5 0 1 0 1.5 1.5V9.5H4.5Zm7 0a1.5 1.5 0 1 1-1.5 1.5V9.5h1.5Z',
  chevronsUpDown: 'M5 6 8 3 11 6M5 10l3 3 3-3',
  // 第十一轮（R11 §2）：七条新 path 原样来自规格书，严禁改 `viewBox`/`strokeWidth`。
  chevronLeft: 'M10 3.5 5.5 8 10 12.5',
  copy: 'M5.5 5.5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1ZM3.5 10.5H3a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v.5',
  rotateCw: 'M13 3.5v3.5H9.5M12.7 7A5 5 0 1 0 12 10.5',
  arrowUpDown: 'M5.5 3.5v9M3.5 5.5l2-2 2 2M10.5 12.5v-9M8.5 10.5l2 2 2-2',
  monitor: 'M2.5 3.5h11a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1ZM6 14h4M8 12v2',
  externalLink: 'M9.5 2.5h4v4M13.5 2.5 8 8M12 9v3.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H7',
  arrowUpToLine: 'M3.5 3h9M8 13.5V5.5M4.8 8.5 8 5.3l3.2 3.2',
  // 第十五轮（R15 §2）：靶心=定位当前文档；双栏=分屏；星=收藏；垃圾桶=移入回收站
  locate: 'M8 2v2M8 12v2M2 8h2M12 8h2M8 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM8 8h.01',
  columns: 'M2.5 3.5h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1ZM8 3.5v9',
  star: 'M8 2.4 9.75 5.95l3.9.57-2.82 2.75.67 3.88L8 11.32l-3.5 1.83.67-3.88L2.35 6.52l3.9-.57L8 2.4Z',
  starFilled: 'M8 2.4 9.75 5.95l3.9.57-2.82 2.75.67 3.88L8 11.32l-3.5 1.83.67-3.88L2.35 6.52l3.9-.57L8 2.4Z',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.2',
};

export function Icon({ name, size = 15, className }: IconProps): React.JSX.Element {
  // `moreHorizontal` 是三个 0.01 长的点，靠 round linecap 画成圆点；
  // 用 1.45 的细笔画会几乎看不见，所以单独加粗。
  const isDot = name === 'moreHorizontal';
  return (
    <svg
      className={className ? `ui-ico ${className}` : 'ui-ico'}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill={name === 'pinFilled' || name === 'starFilled' ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={isDot ? 2.2 : 1.45}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
