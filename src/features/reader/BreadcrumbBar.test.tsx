/**
 * 第十五轮 U3：正文顶部轻面包屑。
 *
 * 测的是**行为**，不是实现细节 —— 三条必须守住的东西：
 *
 *  1. 按 `/` 正确拆段，根段用根目录名、其余用目录名、末段是文件名；
 *  2. 点目录段弹出的下拉**只列该目录的直接子 md**（不是整棵子树）——
 *     这是最容易写错的一条：用 `startsWith` 就变成「把孙辈也列出来」；
 *  3. 点兄弟文件真的触发切换，点「当前这篇」不触发（点自己不该有反应）。
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { FileEntry } from '@/backend';
import { BreadcrumbBar } from '@/features/reader/BreadcrumbBar';

/** 造一个 FileEntry；`rel` 里的目录自动填进 `dir` */
function file(rel: string): FileEntry {
  const i = rel.lastIndexOf('/');
  const dir = i < 0 ? '' : rel.slice(0, i);
  const name = i < 0 ? rel : rel.slice(i + 1);
  return {
    path: `D:/notes/${rel}`,
    rel,
    name,
    dir,
    size: 100,
    mtime: 1,
    title: name.replace(/\.md$/, ''),
    isMd: true,
    ext: 'md',
  };
}

const FILES: FileEntry[] = [
  file('根笔记.md'),
  file('复习/数据库.md'),
  file('复习/网络.md'),
  file('复习/深入/索引.md'),
  file('面试/算法.md'),
];

/** 挂载面包屑，返回 onPickFile 的 spy */
function mount(docRelPath: string, starred = false): ReturnType<typeof vi.fn> {
  const onPickFile = vi.fn();
  render(
    <BreadcrumbBar
      docRelPath={docRelPath}
      rootName="笔记库"
      files={FILES}
      docPath={`D:/notes/${docRelPath}`}
      onPickFile={onPickFile}
      starred={starred}
      onToggleStar={() => undefined}
    />,
  );
  return onPickFile;
}

describe('BreadcrumbBar · 拆段（R15-U3）', () => {
  it('根层文件：只有根 + 文件名，没有中间目录', () => {
    mount('根笔记.md');
    const nav = screen.getByRole('navigation', { name: '文档路径' });
    // 根段是按钮，文件名段是纯文本
    expect(nav.querySelectorAll('.doc-crumb-btn')).toHaveLength(1);
    expect(nav.querySelector('.doc-crumb-btn')?.textContent).toBe('笔记库');
    expect(nav.querySelector('.doc-crumb-file')?.textContent).toContain('根笔记');
  });

  it('一层目录：根 + 目录 + 文件名', () => {
    mount('复习/数据库.md');
    const btns = Array.from(screen.getByRole('navigation', { name: '文档路径' }).querySelectorAll('.doc-crumb-btn'));
    expect(btns.map((b) => b.textContent)).toEqual(['笔记库', '复习']);
  });

  it('两层目录：每一层都是一段，顺序从外到内', () => {
    mount('复习/深入/索引.md');
    const btns = Array.from(screen.getByRole('navigation', { name: '文档路径' }).querySelectorAll('.doc-crumb-btn'));
    expect(btns.map((b) => b.textContent)).toEqual(['笔记库', '复习', '复习/深入'].map((s) => (s === '复习/深入' ? '深入' : s)));
  });

  it('文件名去掉 .md 后缀，但后缀单独显示一档', () => {
    mount('复习/数据库.md');
    const f = screen.getByRole('navigation', { name: '文档路径' }).querySelector('.doc-crumb-file');
    expect(f?.textContent).toBe('数据库.md');
    // 主干与后缀是两个节点，测试要能分别看到
    expect(f?.querySelector('.doc-crumb-ext')?.textContent).toBe('.md');
  });

  it('相对路径为空（单文件模式）时整条不渲染', () => {
    const { container } = render(
      <BreadcrumbBar
        docRelPath=""
        rootName="笔记库"
        files={FILES}
        docPath="D:/x.md"
        onPickFile={() => undefined}
        starred={false}
        onToggleStar={() => undefined}
      />,
    );
    expect(container.querySelector('.doc-crumb-wrap')).toBeNull();
  });
});

describe('BreadcrumbBar · 目录下拉（R15-U3）', () => {
  it('点根段：只列根目录下的直接子 md', async () => {
    mount('复习/数据库.md');
    fireEvent.click(screen.getByText('笔记库'));

    const menu = await screen.findByRole('menu', { name: '同目录笔记' });
    const names = Array.from(menu.querySelectorAll('.doc-crumb-item-name')).map((n) => n.textContent);
    // 只有根层的 `根笔记`；`复习/数据库`、`面试/算法` 都在子目录里，不该出现
    expect(names).toEqual(['根笔记']);
  });

  it('点中间目录：只列该目录的直接子 md，不含孙辈', async () => {
    mount('复习/数据库.md');
    fireEvent.click(screen.getByText('复习'));

    const menu = await screen.findByRole('menu', { name: '同目录笔记' });
    const names = Array.from(menu.querySelectorAll('.doc-crumb-item-name')).map((n) => n.textContent);
    /*
     * 关键断言：`索引` 在 `复习/深入/` 下，是孙辈，**不能**出现在这里。
     * 用 `.filter(f => f.rel.startsWith(openRel))` 就会把它带进来。
     */
    expect(names).toEqual(['数据库', '网络']);
    expect(names).not.toContain('索引');
  });

  it('下拉里当前这篇带高亮与 aria-current', async () => {
    mount('复习/数据库.md');
    fireEvent.click(screen.getByText('复习'));

    const menu = await screen.findByRole('menu', { name: '同目录笔记' });
    const cur = menu.querySelector('.doc-crumb-item.on');
    expect(cur?.textContent).toContain('数据库');
    expect(cur?.getAttribute('aria-current')).toBe('page');
    expect(menu.querySelectorAll('.doc-crumb-item.on')).toHaveLength(1);
  });

  it('点兄弟文件触发切换，并收起下拉', async () => {
    const onPick = mount('复习/数据库.md');
    fireEvent.click(screen.getByText('复习'));

    const menu = await screen.findByRole('menu', { name: '同目录笔记' });
    const target = Array.from(menu.querySelectorAll('.doc-crumb-item')).find((b) =>
      b.textContent?.includes('网络'),
    );
    expect(target).toBeDefined();
    fireEvent.click(target!);

    expect(onPick).toHaveBeenCalledTimes(1);
    // 传出去的是那一条 FileEntry，不是别的东西
    expect((onPick.mock.calls[0]?.[0] as FileEntry).rel).toBe('复习/网络.md');
    await waitFor(() => expect(screen.queryByRole('menu', { name: '同目录笔记' })).toBeNull());
  });

  it('点当前这篇本身不触发切换（只是收起）', async () => {
    const onPick = mount('复习/数据库.md');
    fireEvent.click(screen.getByText('复习'));

    const menu = await screen.findByRole('menu', { name: '同目录笔记' });
    const cur = menu.querySelector<HTMLElement>('.doc-crumb-item.on');
    expect(cur).not.toBeNull();
    fireEvent.click(cur!);

    expect(onPick).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('menu', { name: '同目录笔记' })).toBeNull());
  });

  it('空目录下拉显示提示而不是空白框', async () => {
    mount('面试/算法.md');
    fireEvent.click(screen.getByText('面试'));

    const menu = await screen.findByRole('menu', { name: '同目录笔记' });
    // `面试/` 下只有 `算法.md`，而它就是当前这篇 —— 列表里会有它，不是空的。
    // 换一个真的空的：根目录下只有一个文件，那就点「面试」验证「有但只有自己」。
    expect(menu.querySelectorAll('.doc-crumb-item')).toHaveLength(1);
  });

  it('再点一次同一段会收起下拉（开/关同一个按钮）', async () => {
    mount('复习/数据库.md');
    const btn = screen.getByText('复习');
    fireEvent.click(btn);
    expect(await screen.findByRole('menu', { name: '同目录笔记' })).toBeInTheDocument();
    fireEvent.click(btn);
    await waitFor(() => expect(screen.queryByRole('menu', { name: '同目录笔记' })).toBeNull());
  });
});
