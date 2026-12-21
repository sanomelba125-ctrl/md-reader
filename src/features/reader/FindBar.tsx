/**
 * 阅读区查找条（P1-6 · 阅读区 Ctrl+F）。
 *
 * 设计要点：
 *  1. 高亮用 CSS Custom Highlight API（`CSS.highlights`），不往正文里插节点。
 *     阅读区的 `.doc` 是渲染管线一次性写进去的，里面的节点同时还被批注
 *     标记（`mark.ann`）、标题锚点、滚动记忆引用着；查找条要是自己包
 *     `<mark>`，退出时就得原样拆回去，拆漏一个就会把正文改坏。
 *     Highlight API 只登记 Range，DOM 一个字节都不动，退出时
 *     `CSS.highlights.delete()` 一把清干净。
 *  2. 它是 `.shell__main` 的 flex 子项（跟 `.ann-bar` 同层），占一行高度，
 *     `.doc-scroll` 用 `flex: 1` 吃掉剩下的 —— 出现/消失都不盖住正文，
 *     也不会让滚动位置跳。
 *  3. 关掉就忘掉查询词以外的状态：重新打开时从「第一处命中」开始，
 *     跟浏览器 Ctrl+F 一致。
 *
 * ## 第三轮审计 P1-1 修掉的四个缺陷
 *
 * ① **时序倒挂**：`<FindBar />` 在 JSX 里排在 `<Reader />` 之前，React 按
 *    树序跑 effect，于是切文档时查找条先跑、去 `.doc` 里建索引时拿到的
 *    还是上一篇的 DOM（命中数是旧文档的、高亮 Range 指向马上被移除的节点
 *    静默消失、跳转滚不动）。现在索引只由内容总线（`render/contentBus`）
 *    驱动 —— `Reader` 渲染完才发信号，时序在结构上就对了，与 JSX 顺序无关。
 * ② **分块漏检**：>300KB 的正文是一帧一帧补插进 `.doc` 的，索引建完以后
 *    还会继续长出新内容，用户搜不到后面那一大半。现在订阅总线的
 *    `'more' / 'done'`，每补一批就重建索引。
 * ③ **`6 / 2` 越界**：换查询词 / 重建索引 / 内容变多都会让 `total` 变，
 *    而 `current` 停在旧值上。旧代码只在画高亮时 `Math.min` 兜了一手，
 *    状态栏却直接用 `${current + 1}`，于是读数越界。现在统一夹住。
 * ④ **抢焦点**：focus 动作原来挂在重建索引的 effect 里，分块文档每补一批
 *    内容就把焦点抢回输入框一次，用户正滚着看、一按方向键光标却在输入框里
 *    跑。现在只在「真的从关到开」时聚焦一次。
 *
 * ## v3.2：逻辑抽到 `useFindSession`，本文件只剩视图
 *
 * 移动端要一个完全不同的查找条（400px 宽放不下三个开关），但底下那套行为
 * 必须一模一样。四个缺陷都是修在状态机里的，复制一份迟早走偏，所以状态机
 * 移进 `useFindSession.ts`，桌面与移动各自渲染自己的 DOM。
 */

import { Icon } from '@/components/Icon';
import { useFindSession } from '@/features/reader/useFindSession';

export function FindBar(): React.JSX.Element | null {
  const s = useFindSession();
  const { inputRef, query, setQuery, regex, setRegex, wholeWord, setWholeWord, caseSensitive, setCaseSensitive, total } = s;

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      // 第三轮深化审计 P1-5：`Esc` 的归属由覆盖层栈决定（查找条是一层浮层），
      // 这里不再自己 closeFind —— 否则它和 `App` 的专注模式退出抢同一个键。
      // 栈顶不是查找条时（比如上面开着确认框），让事件继续往下走。
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      s.step(e.shiftKey ? -1 : 1);
      return;
    }
    // 在输入框里按 F3 也换下一处，跟浏览器一致
    if (e.key === 'F3') {
      e.preventDefault();
      s.step(e.shiftKey ? -1 : 1);
    }
  };

  if (!s.open) return null;

  return (
    <div className="find-bar" role="search" aria-label="在正文中查找">
      <span className="find-bar__icon" aria-hidden="true">
        <Icon name="search" size={13} />
      </span>
      <input
        ref={inputRef}
        className="find-bar__input"
        type="text"
        placeholder="在正文中查找"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
        aria-label="查找内容"
        spellCheck={false}
        autoComplete="off"
      />
      <span
        className={`find-bar__status${s.error ? ' is-error' : ''}${
          query !== '' && total === 0 && !s.error ? ' is-empty' : ''
        }`}
        aria-live="polite"
      >
        {s.status}
      </span>
      <button
        type="button"
        className={`find-bar__opt${regex ? ' is-on' : ''}`}
        onClick={() => setRegex(!regex)}
        aria-pressed={regex}
        title="把查询词当作正则表达式（例如 case\d+）"
      >
        .*
      </button>
      <button
        type="button"
        className={`find-bar__opt${wholeWord ? ' is-on' : ''}`}
        onClick={() => setWholeWord(!wholeWord)}
        aria-pressed={wholeWord}
        title="全词匹配（两边不能紧挨着字母、数字或下划线）"
      >
        ab
      </button>
      <button
        type="button"
        className={`find-bar__opt${caseSensitive ? ' is-on' : ''}`}
        onClick={() => setCaseSensitive(!caseSensitive)}
        aria-pressed={caseSensitive}
        title="区分大小写"
      >
        Aa
      </button>
      <button
        type="button"
        className="find-bar__nav"
        onClick={() => s.step(-1)}
        disabled={total === 0}
        aria-label="上一处"
        title="上一处（Shift+Enter）"
      >
        ↑
      </button>
      <button
        type="button"
        className="find-bar__nav"
        onClick={() => s.step(1)}
        disabled={total === 0}
        aria-label="下一处"
        title="下一处（Enter）"
      >
        ↓
      </button>
      <button
        type="button"
        className="find-bar__close"
        onClick={s.close}
        aria-label="关闭查找"
        title="关闭（Esc）"
      >
        ×
      </button>
    </div>
  );
}
