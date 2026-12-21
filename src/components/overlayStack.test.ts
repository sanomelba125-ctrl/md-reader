import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  overlayDepth,
  overlayTopId,
  popTopOverlay,
  pushOverlay,
  resetOverlays,
} from './overlayStack';

/**
 * 派发一个 `keydown`。
 *
 * 目标必须是 `window` 的**后代**（这里用 `document.body`），否则测不出捕获阶段
 * 的语义 —— 目标是 `window` 本身时，window 上的捕获与冒泡监听器一起在「目标
 * 阶段」按注册顺序执行，`stopPropagation()` 就拦不住冒泡的那一个了。
 */
function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  document.body.dispatchEvent(e);
  return e;
}

beforeEach(() => {
  resetOverlays();
});

describe('覆盖层栈（第三轮审计 P1-5）', () => {
  it('Esc 只触发栈顶那一层', () => {
    const a = vi.fn();
    const b = vi.fn();
    pushOverlay({ id: 'a', onEscape: a });
    pushOverlay({ id: 'b', onEscape: b });

    press('Escape');
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).not.toHaveBeenCalled();

    // 栈顶已经出栈，下一次才轮到下面那层
    press('Escape');
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledTimes(1);

    // 栈空了，再按不报错
    press('Escape');
    expect(a).toHaveBeenCalledTimes(1);
  });

  it('Esc 在捕获阶段就被吞掉，window 上的冒泡监听器收不到', () => {
    const onBubble = vi.fn();
    window.addEventListener('keydown', onBubble);
    const top = vi.fn();
    pushOverlay({ id: 'top', onEscape: top });

    const e = press('Escape');
    expect(top).toHaveBeenCalledTimes(1);
    // 这是 P1-5 的核心：旧实现靠 stopPropagation 挡不住同目标的其它监听器
    expect(onBubble).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);

    window.removeEventListener('keydown', onBubble);
    resetOverlays();
  });

  it('栈空时不吞 Esc —— 专注模式/编辑模式要靠它退出', () => {
    const onBubble = vi.fn();
    window.addEventListener('keydown', onBubble);

    const e = press('Escape');
    expect(e.defaultPrevented).toBe(false);
    expect(onBubble).toHaveBeenCalledTimes(1);

    window.removeEventListener('keydown', onBubble);
  });

  it('出栈函数幂等：清理函数被调两次也只弹一次', () => {
    const a = vi.fn();
    const b = vi.fn();
    pushOverlay({ id: 'a', onEscape: a });
    const popB = pushOverlay({ id: 'b', onEscape: b });

    popB();
    popB();
    popB();
    expect(overlayDepth()).toBe(1);

    press('Escape');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it('非栈顶出栈后，Esc 仍然归栈顶', () => {
    const a = vi.fn();
    const b = vi.fn();
    const popA = pushOverlay({ id: 'a', onEscape: a });
    pushOverlay({ id: 'b', onEscape: b });

    popA();
    expect(overlayDepth()).toBe(1);
    expect(overlayTopId()).toBe('b');

    press('Escape');
    expect(b).toHaveBeenCalledTimes(1);
    expect(a).not.toHaveBeenCalled();
  });

  it('onEscape 抛错不会让栈卡住', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    pushOverlay({
      id: 'boom',
      onEscape: () => {
        throw new Error('炸了');
      },
    });
    press('Escape');
    expect(overlayDepth()).toBe(0);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('Tab 圈定在浮层内部，首尾环绕', () => {
    const box = document.createElement('div');
    const first = document.createElement('button');
    const middle = document.createElement('button');
    const last = document.createElement('button');
    box.append(first, middle, last);
    document.body.append(box);

    pushOverlay({ id: 'trap', onEscape: () => undefined, container: () => box });

    middle.focus();
    const mid = press('Tab');
    expect(mid.defaultPrevented).toBe(false);

    last.focus();
    const wrap = press('Tab');
    expect(wrap.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);

    first.focus();
    const back = press('Tab', { shiftKey: true });
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);

    box.remove();
    resetOverlays();
  });

  it('焦点跑到浮层外时 Tab 会拉回浮层内', () => {
    const box = document.createElement('div');
    const inside = document.createElement('button');
    box.append(inside);
    const outside = document.createElement('button');
    document.body.append(box, outside);

    pushOverlay({ id: 'trap', onEscape: () => undefined, container: () => box });

    outside.focus();
    const e = press('Tab');
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(inside);

    box.remove();
    outside.remove();
    resetOverlays();
  });

  it('出栈时把焦点还给入栈前的元素', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();

    const pop = pushOverlay({ id: 'dlg', onEscape: () => undefined });
    const dialogBtn = document.createElement('button');
    document.body.append(dialogBtn);
    dialogBtn.focus();

    pop();
    expect(document.activeElement).toBe(opener);

    opener.remove();
    dialogBtn.remove();
  });

  it('入栈前聚焦的元素已经移出文档时，出栈不报错也不乱给焦点', () => {
    const gone = document.createElement('button');
    document.body.append(gone);
    gone.focus();

    const pop = pushOverlay({ id: 'dlg', onEscape: () => undefined });
    gone.remove();

    expect(() => pop()).not.toThrow();
    expect(document.activeElement).toBe(document.body);
  });

  it('StrictMode 双跑：push 两次 pop 两次后栈恢复原状', () => {
    const a = vi.fn();
    pushOverlay({ id: 'outer', onEscape: a });

    // 模拟 React 18 StrictMode 的挂载 → 卸载 → 再挂载
    const pop1 = pushOverlay({ id: 'inner', onEscape: () => undefined });
    pop1();
    const pop2 = pushOverlay({ id: 'inner', onEscape: () => undefined });
    expect(overlayDepth()).toBe(2);
    expect(overlayTopId()).toBe('inner');

    pop2();
    expect(overlayDepth()).toBe(1);
    expect(overlayTopId()).toBe('outer');
  });

  /**
   * v3.2 NO-GO P1-6：安卓返回键必须**真的关掉**栈顶浮层。
   *
   * 这一组测的是 `popTopOverlay()` 与键盘 `Esc` 行为等价 —— 光有
   * `overlayDepth() > 0` 那种「只看不关」的写法，返回键按下去界面纹丝不动，
   * 用户以为键坏了（这就是复核抓出来的原始缺陷）。
   */
  describe('安卓返回键：popTopOverlay（v3.2 NO-GO P1-6）', () => {
    it('栈空时返回 false，什么都不做', () => {
      expect(popTopOverlay()).toBe(false);
      expect(overlayDepth()).toBe(0);
    });

    it('弹掉栈顶并调用它的 onEscape，与键盘 Esc 同一条路径', () => {
      const a = vi.fn();
      const b = vi.fn();
      pushOverlay({ id: 'a', onEscape: a });
      pushOverlay({ id: 'b', onEscape: b });

      expect(popTopOverlay()).toBe(true);
      expect(b).toHaveBeenCalledTimes(1);
      expect(a).not.toHaveBeenCalled();
      expect(overlayDepth()).toBe(1);
      expect(overlayTopId()).toBe('a');

      expect(popTopOverlay()).toBe(true);
      expect(a).toHaveBeenCalledTimes(1);
      expect(overlayDepth()).toBe(0);

      // 第三次已经空了 —— 必须返回 false，好让调用方继续往下走
      // （移动壳子靠它区分「关掉了一层」还是「该退文档历史了」）。
      expect(popTopOverlay()).toBe(false);
    });

    it('onEscape 抛错也照样出栈，不把栈卡死', () => {
      pushOverlay({
        id: 'boom',
        onEscape: () => {
          throw new Error('故意抛的');
        },
      });
      expect(popTopOverlay()).toBe(true);
      expect(overlayDepth()).toBe(0);
    });

    it('已经卸载的层的清理函数不会再把它从栈里多弹一次', () => {
      const a = vi.fn();
      pushOverlay({ id: 'a', onEscape: a });
      const popB = pushOverlay({ id: 'b', onEscape: () => undefined });

      // 返回键先弹掉 b（b 的组件随即卸载，清理函数会再调一次 popB）
      expect(popTopOverlay()).toBe(true);
      popB();
      popB();

      expect(overlayDepth()).toBe(1);
      expect(overlayTopId()).toBe('a');
      expect(a).not.toHaveBeenCalled();
    });
  });
});
