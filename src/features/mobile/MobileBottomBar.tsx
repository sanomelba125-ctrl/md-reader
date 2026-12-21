/**
 * 阅读态底栏（v3.2 Android，规格书 §4.2）。
 *
 * 五个等宽热区，每个 ≥ 48×44px（规格书 §4.3 硬要求），图标 + 10.5px 标签：
 * 目录 / 大纲 / 搜索 / 记录 / 外观。
 *
 * 为什么是这五项而不是「照搬桌面侧栏的四个页签 + 右栏三个面板」：
 * 桌面上这些面板是**常驻分栏**，手机上横向没有空间，必须变成浮层；
 * 而浮层的入口只能有 5 个 —— 再多一行就排不下，超过 5 个拇指也很难分区记忆。
 * 合并规则：
 *  - 「文件 / 本机 / 最近」折进「目录」抽屉（顶部胶囊切换）；
 *  - 「大纲 / 反链 / 批注」折进「大纲」页（大纲是阅读时最常用的那个）；
 *  - 「历史版本 / 全库搜索 / 设置」分散进「搜索」与「记录」；
 *  - 「主题 / 字号 / 行高 / 页边距」独占「外观」。
 *
 * 底栏必须避开底部手势条：`padding-bottom: var(--safe-bottom)` 由 CSS 负责，
 * 这个组件只管结构。
 */

import { Icon, type IconName } from '@/components/Icon';

export type MobileTab = 'tree' | 'outline' | 'search' | 'history' | 'appearance';

interface TabDef {
  id: MobileTab;
  label: string;
  icon: IconName;
}

const TABS: TabDef[] = [
  { id: 'tree', label: '目录', icon: 'folder' },
  { id: 'outline', label: '大纲', icon: 'listTree' },
  { id: 'search', label: '搜索', icon: 'search' },
  { id: 'history', label: '记录', icon: 'history' },
  { id: 'appearance', label: '外观', icon: 'sun' },
];

export interface MobileBottomBarProps {
  active: MobileTab | null;
  hidden: boolean;
  onToggle: (id: MobileTab) => void;
}

export function MobileBottomBar({
  active,
  hidden,
  onToggle,
}: MobileBottomBarProps): React.JSX.Element {
  return (
    <nav className={`m-bottombar${hidden ? ' is-hidden' : ''}`} aria-label="底部工具栏">
      <div className="m-bottombar-row">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            className={`m-tab${active === t.id ? ' on' : ''}`}
            aria-label={t.label}
            aria-current={active === t.id ? 'page' : undefined}
            onClick={() => onToggle(t.id)}
          >
            <span className="m-tab-ico" aria-hidden="true">
              <Icon name={t.icon} size={20} />
            </span>
            <span className="m-tab-label">{t.label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}
