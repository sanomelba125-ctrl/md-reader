/**
 * `renderInto` + `refreshLinks` 测试（第三轮审计 P1-3）。
 *
 * ## 这条测试要钉住什么
 *
 * `knownMd` 决定 md 链接是「能跳」还是「灰掉（missing）」。
 * 它由工作区文件列表派生，而那个列表**每次刷新都会换引用** ——
 * 以前它是主渲染 effect 的依赖，于是工作区里增删任意一个文件都会
 * 整篇正文重建：滚动位置丢、选区丢、FindBar 的 CSS.highlights 静默消失。
 *
 * 现在改成 `refreshLinks` 原地翻 class。这条测试保证：
 *   1. 翻转真的发生（该灰的灰、该亮的亮）；
 *   2. 翻转后**点击行为跟着变**（这是最容易出错的地方 —— 如果两个方向
 *      各绑一个监听器，翻转后旧监听器还在，就会出现「灰着的链接能点开」
 *      或「亮着的链接点不动」）；
 *   3. wiki 链接的存在性不被普通 md 渠道覆盖；
 *   4. 非 md 链接（外链、目录、危险扩展名）完全不受影响。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderInto } from '@/render/pipeline';

/** 造一个最小可用的容器。`renderInto` 会 `replaceChildren`，所以要挂进文档 */
function makeHost(): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  return host;
}

/** 每个用例后清掉容器，避免 DOM 累积影响后续断言 */
function cleanup(host: HTMLElement): void {
  host.remove();
}

const DOC = 'notes/a.md';

describe('refreshLinks（第三轮审计 P1-3）', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('工作区有目标文件时链接是 internal，没有时变 missing', () => {
    const host = makeHost();
    const r = renderInto(host, '[有](./b.md) [无](./c.md)', {
      docPath: DOC,
      theme: 'light' as const,
      knownMd: new Set(['notes/b.md']),
      tasksInteractive: false,
    });

    const links = Array.from(host.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links.length).toBe(2);
    expect(links[0]?.classList.contains('internal')).toBe(true);
    expect(links[0]?.classList.contains('missing')).toBe(false);
    expect(links[1]?.classList.contains('missing')).toBe(true);

    // 反向：两个文件都在工作区了 → c.md 该亮起来
    r.refreshLinks(new Set(['notes/b.md', 'notes/c.md']));
    expect(links[0]?.classList.contains('missing')).toBe(false);
    expect(links[1]?.classList.contains('missing')).toBe(false);

    cleanup(host);
  });

  it('文件被删出工作区后链接会变回 missing', () => {
    const host = makeHost();
    const r = renderInto(host, '[链接](./b.md)', {
      docPath: DOC,
      theme: 'light' as const,
      knownMd: new Set(['notes/b.md']),
      tasksInteractive: false,
    });
    const a = host.querySelector<HTMLAnchorElement>('a');
    expect(a?.classList.contains('missing')).toBe(false);

    r.refreshLinks(new Set());
    expect(a?.classList.contains('missing')).toBe(true);
    expect(a?.title).toContain('不在工作区');

    cleanup(host);
  });

  it('翻转后点击行为跟着变：变 missing 就点不动，变回来就能点', () => {
    const host = makeHost();
    const onOpenDoc = vi.fn();
    const r = renderInto(host, '[链接](./b.md)', {
      docPath: DOC,
      theme: 'light' as const,
      knownMd: new Set(['notes/b.md']),
      tasksInteractive: false,
      onOpenDoc,
    });
    const a = host.querySelector<HTMLAnchorElement>('a');
    expect(a).not.toBeNull();
    if (!a) return;

    // 一开始能点
    a.click();
    expect(onOpenDoc).toHaveBeenCalledTimes(1);
    // R15-F2：第三参是 Alt 键透传。普通单击必须是 `altKey: false` ——
    // 若这里变成 true，每次点链接都会跑去右侧分栏打开。
    expect(onOpenDoc).toHaveBeenLastCalledWith('notes/b.md', '', { altKey: false });

    // 文件从工作区消失 → 链接灰掉 → 点不动
    r.refreshLinks(new Set());
    a.click();
    expect(onOpenDoc).toHaveBeenCalledTimes(1);

    // 文件回来了 → 又能点
    r.refreshLinks(new Set(['notes/b.md']));
    a.click();
    expect(onOpenDoc).toHaveBeenCalledTimes(2);

    cleanup(host);
  });

  it('wiki 链接的缺失状态不被普通 md 渠道覆盖', () => {
    const host = makeHost();
    const r = renderInto(host, '[[不存在的笔记]]', {
      docPath: DOC,
      theme: 'light' as const,
      knownMd: new Set(),
      tasksInteractive: false,
    });
    const a = host.querySelector<HTMLAnchorElement>('a.wikilink');
    expect(a).not.toBeNull();
    expect(a?.classList.contains('missing')).toBe(true);
    expect(a?.dataset.wikiMissing).toBe('不存在的笔记');

    // 即便把整个工作区文件都塞进来，这条 wikilink 仍应保持缺失
    // （它引用的名字根本不存在，不是「暂时没加载」）
    r.refreshLinks(new Set(['notes/b.md']));
    expect(a?.classList.contains('missing')).toBe(true);

    cleanup(host);
  });

  it('非 md 链接完全不受影响', () => {
    const host = makeHost();
    const r = renderInto(
      host,
      '[外链](https://example.com) [目录](./子目录/) [脚本](./run.bat) [图片](./a.png)',
      {
        docPath: DOC,
        theme: 'light' as const,
        knownMd: new Set(),
        tasksInteractive: false,
      },
    );
    const before = Array.from(host.querySelectorAll('a')).map((a) => ({
      cls: a.className,
      href: a.getAttribute('href'),
    }));

    r.refreshLinks(new Set(['notes/b.md', 'notes/run.bat', 'notes/a.png']));

    const after = Array.from(host.querySelectorAll('a')).map((a) => ({
      cls: a.className,
      href: a.getAttribute('href'),
    }));
    expect(after).toEqual(before);

    cleanup(host);
  });

  it('knownMd 变 undefined（单文件模式）时把灰掉的链接还原', () => {
    const host = makeHost();
    const r = renderInto(host, '[链接](./b.md)', {
      docPath: DOC,
      theme: 'light' as const,
      knownMd: new Set(), // 空集合 = 「工作区里没有 md」→ 判缺失
      tasksInteractive: false,
    });
    const a = host.querySelector<HTMLAnchorElement>('a');
    expect(a?.classList.contains('missing')).toBe(true);

    // undefined = 无从判断（拖进来的单文件），不该再标缺失
    r.refreshLinks(undefined);
    expect(a?.classList.contains('missing')).toBe(false);

    cleanup(host);
  });
});
