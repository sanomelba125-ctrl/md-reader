/**
 * 外观浮层（v3.2 Android，规格书 §4.2）。
 *
 * 桌面把这些塞在「设置」页里（`SettingsPanel`），手机上要一步到位 ——
 * 阅读时调字号是最高频的动作，藏在两层菜单后面等于没有。
 *
 * 四项，全部即时生效：
 *  1. **三套主题色卡**：直接给色块预览，比桌面的下拉框直观 —— 手机屏幕小，
 *     「深色/浅色/护眼」三个字看不出实际观感。
 *  2. **字号** `A- / 当前 / A+`，范围沿用 `ui.ts` 的 `FONT_MIN=12`..`FONT_MAX=28`。
 *  3. **行高三档**：紧凑 1.55 / 标准 1.75 / 宽松 1.95。桌面上是滑块，
 *     手机上滑块很难精确拖动，三档足够。
 *  4. **页边距**：窄 12px / 标准 18px / 宽 26px。手机上这是最影响「一屏能
 *     看多少字」的参数。
 *
 * 主题 / 字号 / 行高都写进 `useUiStore`（与桌面共用同一份设置，切回桌面
 * 看到的是同样的排版偏好）。**页边距是本轮新加的移动端专属项**，故意
 * 不进 `ui.ts` —— 它只对手机有意义，塞进桌面共用的 UI 快照里会让
 * `UI_STATE_KEYS` 白名单多一个永远为默认值的键。
 *
 * 「跟随系统」也不放进来：手机上切主题是即时的手动动作，跟随系统会在
 * 傍晚自动变暗，读长文时整屏跳变比省电更烦。桌面保留这个选项。
 */

import { Icon } from '@/components/Icon';
import { MobileSheet } from '@/features/mobile/MobileSheet';
import { FONT_MAX, FONT_MIN, THEME_LABEL, useUiStore, type ResolvedTheme } from '@/stores/ui';

/** 三档行高（桌面是连续滑块） */
const LINE_STEPS: Array<{ key: 'tight' | 'normal' | 'loose'; label: string; value: number }> = [
  { key: 'tight', label: '紧凑', value: 1.55 },
  { key: 'normal', label: '标准', value: 1.75 },
  { key: 'loose', label: '宽松', value: 1.95 },
];

/** 三档页边距（px，作用在正文左右 padding 上） */
const PAD_STEPS: Array<{ label: string; value: number }> = [
  { label: '窄', value: 12 },
  { label: '标准', value: 18 },
  { label: '宽', value: 26 },
];

const THEMES: ResolvedTheme[] = ['dark', 'light', 'sepia'];

/** 主题色卡里的预览色（规格书 §4.1 的三套精确色值） */
const SWATCH: Record<ResolvedTheme, { bg: string; fg: string }> = {
  dark: { bg: '#111318', fg: '#D8DEE9' },
  light: { bg: '#FAF8F5', fg: '#23262B' },
  sepia: { bg: '#F3EAD7', fg: '#3A2F23' },
};

export interface MobileAppearanceSheetProps {
  onClose: () => void;
  /** 当前页边距（px），由 `MobileShell` 持有 */
  pad: number;
  onPadChange: (px: number) => void;
}

export function MobileAppearanceSheet({
  onClose,
  pad,
  onPadChange,
}: MobileAppearanceSheetProps): React.JSX.Element {
  const theme = useUiStore((s) => s.theme);
  const fontSize = useUiStore((s) => s.fontSize);
  const lineHeight = useUiStore((s) => s.lineHeight);
  const setTheme = useUiStore((s) => s.setTheme);
  const setFontSize = useUiStore((s) => s.setFontSize);
  const setLineHeight = useUiStore((s) => s.setLineHeight);

  // 主题偏好可能是 `system`（从桌面同步过来的），色卡只认最终渲染出来的那套
  const shown: ResolvedTheme = theme === 'system' ? 'dark' : theme;
  const lineKey = LINE_STEPS.find((s) => Math.abs(s.value - lineHeight) < 0.06)?.key ?? 'normal';

  return (
    <MobileSheet title="外观" variant="sheet" onClose={onClose}>
      <section className="m-sec" aria-label="主题">
        <h3 className="m-sec-h">主题</h3>
        <div className="m-theme-cards" role="radiogroup" aria-label="主题">
          {THEMES.map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={shown === t}
              aria-label={THEME_LABEL[t]}
              className={`m-theme-card${shown === t ? ' on' : ''}`}
              onClick={() => setTheme(t)}
            >
              <span
                className="m-theme-swatch"
                style={{ background: SWATCH[t].bg, color: SWATCH[t].fg }}
                aria-hidden="true"
              >
                Aa
              </span>
              <span className="m-theme-name">{THEME_LABEL[t]}</span>
              {shown === t && (
                <span className="m-theme-check" aria-hidden="true">
                  <Icon name="check" size={12} />
                </span>
              )}
            </button>
          ))}
        </div>
      </section>

      <section className="m-sec" aria-label="字号">
        <h3 className="m-sec-h">字号</h3>
        <div className="m-stepper" role="group" aria-label="字号">
          <button
            type="button"
            className="m-step-btn"
            aria-label="减小字号"
            disabled={fontSize <= FONT_MIN}
            onClick={() => setFontSize(fontSize - 1)}
          >
            A-
          </button>
          <span className="m-step-value" aria-live="polite">
            {fontSize}px
          </span>
          <button
            type="button"
            className="m-step-btn"
            aria-label="增大字号"
            disabled={fontSize >= FONT_MAX}
            onClick={() => setFontSize(fontSize + 1)}
          >
            A+
          </button>
        </div>
      </section>

      <section className="m-sec" aria-label="行高">
        <h3 className="m-sec-h">行高</h3>
        <div className="m-seg" role="radiogroup" aria-label="行高">
          {LINE_STEPS.map((s) => (
            <button
              key={s.key}
              type="button"
              role="radio"
              aria-checked={lineKey === s.key}
              className={`m-seg-btn${lineKey === s.key ? ' on' : ''}`}
              onClick={() => setLineHeight(s.value)}
            >
              {s.label}
            </button>
          ))}
        </div>
      </section>

      <section className="m-sec" aria-label="页边距">
        <h3 className="m-sec-h">页边距</h3>
        <div className="m-seg" role="radiogroup" aria-label="页边距">
          {PAD_STEPS.map((s) => (
            <button
              key={s.label}
              type="button"
              role="radio"
              aria-checked={pad === s.value}
              className={`m-seg-btn${pad === s.value ? ' on' : ''}`}
              onClick={() => onPadChange(s.value)}
            >
              {s.label}
            </button>
          ))}
        </div>
      </section>
    </MobileSheet>
  );
}
