/**
 * 内容总线测试（第三轮审计 P1-1 / 架构主线 ②）。
 *
 * 这条测试钉的是**信号语义**，不是渲染细节：
 *  - `Reader` 渲染完挂上总线后，订阅者能立刻拿到 `'new'`；
 *  - 分块文档补插内容时，订阅者能收到 `'more'`，全部插完能收到 `'done'`；
 *  - 摘除只对自己那份生效（快速切文档时旧渲染的清理不能抹掉新的）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clearActiveContent, getActiveContent, setActiveContent, subscribeContent } from '@/render/contentBus';
import type { RenderedDoc } from '@/render/pipeline';

/** 造一个只实现总线用到的两个方法的假 RenderedDoc */
function fakeRendered(complete = true): {
  rendered: RenderedDoc;
  fire: (phase: 'first' | 'more') => void;
  setComplete: (v: boolean) => void;
} {
  const subs = new Set<(p: 'first' | 'more') => void>();
  let isComplete = complete;
  const rendered = {
    contentComplete: () => isComplete,
    onContent: (cb: (p: 'first' | 'more') => void) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  } as unknown as RenderedDoc;
  return {
    rendered,
    fire: (phase) => {
      for (const cb of subs) cb(phase);
    },
    setComplete: (v) => {
      isComplete = v;
    },
  };
}

describe('内容总线（第三轮审计 P1-1）', () => {
  beforeEach(() => {
    // 每个用例从空总线开始
    const cur = getActiveContent();
    if (cur) clearActiveContent(cur.rendered);
  });

  it('挂上之后立刻通知一次 new，订阅者能读到快照', () => {
    const { rendered } = fakeRendered(true);
    const seen: string[] = [];
    subscribeContent((snap, phase) => {
      seen.push(`${phase}:${snap.docPath}:${String(snap.complete)}`);
    });

    setActiveContent('/notes/a.md', rendered);

    expect(seen).toEqual(['new:/notes/a.md:true']);
    expect(getActiveContent()?.docPath).toBe('/notes/a.md');
  });

  it('分块补插会发出 more，全部插完发 done', () => {
    const { rendered, fire, setComplete } = fakeRendered(false);
    const phases: string[] = [];
    setActiveContent('/notes/a.md', rendered);
    subscribeContent((_snap, phase) => {
      phases.push(phase);
    });

    fire('first');
    expect(phases).toEqual(['more']); // complete 仍是 false

    fire('more');
    expect(phases).toEqual(['more', 'more']);

    setComplete(true);
    fire('more');
    expect(phases).toEqual(['more', 'more', 'done']);
  });

  it('换一份渲染时旧订阅自动断开', () => {
    const a = fakeRendered(false);
    const b = fakeRendered(true);
    const phases: string[] = [];
    setActiveContent('/notes/a.md', a.rendered);
    subscribeContent((_snap, phase) => {
      phases.push(phase);
    });
    phases.length = 0;

    setActiveContent('/notes/b.md', b.rendered);
    expect(phases).toEqual(['new']);

    // 旧渲染再报内容变化，不该再有人听见（它的订阅已被摘掉）
    a.fire('more');
    expect(phases).toEqual(['new']);
  });

  it('摘除只对自己那份生效：旧渲染的清理不会抹掉新挂上的', () => {
    const a = fakeRendered(true);
    const b = fakeRendered(true);
    setActiveContent('/notes/a.md', a.rendered);
    setActiveContent('/notes/b.md', b.rendered);

    // 旧渲染的 cleanup 迟到了（快速切文档时会发生）
    clearActiveContent(a.rendered);

    expect(getActiveContent()?.docPath).toBe('/notes/b.md');
  });

  it('摘除后不再有快照，订阅者收不到后续信号', () => {
    const { rendered } = fakeRendered(true);
    setActiveContent('/notes/a.md', rendered);
    const cb = vi.fn();
    subscribeContent(cb);
    cb.mockClear();

    clearActiveContent(rendered);
    expect(getActiveContent()).toBeNull();
    expect(cb).not.toHaveBeenCalled();
  });

  it('订阅者抛异常不会打断其它订阅者', () => {
    const { rendered } = fakeRendered(true);
    const good = vi.fn();
    subscribeContent(() => {
      throw new Error('订阅者自己的 bug');
    });
    subscribeContent(good);

    expect(() => setActiveContent('/notes/a.md', rendered)).not.toThrow();
    expect(good).toHaveBeenCalledTimes(1);
  });
});
