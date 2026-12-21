/**
 * 移动端正文查找条（v3.2 Android，规格书 §4.2）。
 *
 * 贴在顶栏下方（`MobileTopBar` 的兄弟节点），不是底部 —— 手机上一弹键盘
 * 下半屏就被键盘盖住了，查找条放底部等于看不见自己输的字。
 *
 * 和桌面 `<FindBar />` 的差别只有排版，**行为完全共用 `useFindSession`**：
 *  - 桌面上三颗开关（正则 / 全词 / 区分大小写）在这里去掉 —— 400px 宽塞
 *    八个按钮，每个只有 44px，手指必然点错。手机上查找九成是「找那个词在
 *    哪」，不是写正则。
 *  - 计数与按钮改成两行：第一行输入框 + 计数 + ✕，第二行 ↑ ↓ 两个大按钮。
 *  - 所有可点元素 ≥ 44×40px（规格书 §4.3）。
 *
 * 高亮、折叠章节自动展开、分块文档重建索引、`current` 越界夹住、`Esc` 交给
 * 覆盖层栈 —— 这些都在 `useFindSession` 里，与桌面那份是同一份代码。
 */

import { Icon } from '@/components/Icon';
import { useFindSession } from '@/features/reader/useFindSession';

export function MobileFindBar(): React.JSX.Element | null {
  const s = useFindSession();
  const { inputRef, query, setQuery, total } = s;

  if (!s.open) return null;

  return (
    <div className="m-find" role="search" aria-label="在正文中查找">
      <div className="m-find-row">
        <span className="m-find-ico" aria-hidden="true">
          <Icon name="search" size={15} />
        </span>
        <input
          ref={inputRef}
          className="m-find-input"
          type="text"
          inputMode="search"
          placeholder="在正文中查找"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              s.step(e.shiftKey ? -1 : 1);
            }
            // Esc 交给覆盖层栈（`useFindSession` 已经 pushOverlay），
            // 这里不再自己关 —— 否则和 App 的专注模式退出抢同一个键
          }}
          aria-label="查找内容"
          spellCheck={false}
          autoComplete="off"
        />
        <span
          className={`m-find-status${s.error ? ' is-error' : ''}${
            query !== '' && total === 0 && !s.error ? ' is-empty' : ''
          }`}
          aria-live="polite"
        >
          {s.status}
        </span>
        <button type="button" className="m-icon-btn" onClick={s.close} aria-label="关闭查找">
          <Icon name="x" size={17} />
        </button>
      </div>
      <div className="m-find-row m-find-nav">
        <button
          type="button"
          className="m-find-btn"
          onClick={() => s.step(-1)}
          disabled={total === 0}
          aria-label="上一处"
        >
          ↑ 上一处
        </button>
        <button
          type="button"
          className="m-find-btn"
          onClick={() => s.step(1)}
          disabled={total === 0}
          aria-label="下一处"
        >
          ↓ 下一处
        </button>
      </div>
    </div>
  );
}
