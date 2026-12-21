/**
 * 扩展名判定单元测试（审计 P2-1 第 5 项）。
 *
 * 这一份存在的理由：前端原先散着 12 处 `/\.(md|markdown)$/i`，只认两个
 * 扩展名 —— `.mdown` / `.mkd` 在侧栏显示成普通文件、拖进来被当目录、
 * 单实例转发直接丢掉。统一到 `paths.ts` 之后必须有测试守住，
 * 否则下一次「顺手加一处正则」又会散出去。
 */

import { describe, expect, it } from 'vitest';

import { baseName, extOf, isMarkdownPath, isWindowsPath, joinPath, MD_EXTS, stripMdExt } from './paths';

describe('extOf', () => {
  it('取小写扩展名，不含点', () => {
    expect(extOf('a.md')).toBe('md');
    expect(extOf('A.MD')).toBe('md');
    expect(extOf('a.Markdown')).toBe('markdown');
    expect(extOf('dir/sub/b.mkd')).toBe('mkd');
  });

  it('反斜杠路径同样能取到', () => {
    expect(extOf('D:\\notes\\x.mdown')).toBe('mdown');
  });

  it('没有扩展名返回空串', () => {
    expect(extOf('README')).toBe('');
    expect(extOf('D:\\notes\\README')).toBe('');
  });

  it('以点开头的隐藏文件不算扩展名', () => {
    // `.gitignore` 的「扩展名」是 gitignore，但它其实是文件名的第 0 段
    expect(extOf('.gitignore')).toBe('');
    // 这条最要紧：文件名就叫 `.md` 的隐藏文件不能当成 markdown
    expect(extOf('.md')).toBe('');
    expect(extOf('dir/.md')).toBe('');
  });

  it('多点文件名只用最后一段', () => {
    expect(extOf('a.b.c.md')).toBe('md');
    expect(extOf('archive.tar.gz')).toBe('gz');
  });

  it('末尾带点的文件名返回空串', () => {
    expect(extOf('a.')).toBe('');
  });
});

describe('isMarkdownPath', () => {
  it('四个扩展名全部认', () => {
    for (const ext of MD_EXTS) {
      expect(isMarkdownPath(`x.${ext}`)).toBe(true);
    }
    // 与 Rust 侧 `fileassoc::EXTS` 必须一致，数量写死更早暴露漂移
    expect(MD_EXTS.length).toBe(4);
  });

  it('大小写不敏感', () => {
    expect(isMarkdownPath('X.MD')).toBe(true);
    expect(isMarkdownPath('X.MARKDOWN')).toBe(true);
  });

  it('非 markdown 一律 false', () => {
    expect(isMarkdownPath('a.txt')).toBe(false);
    expect(isMarkdownPath('a.mdx')).toBe(false);
    expect(isMarkdownPath('a.md.bak')).toBe(false);
    expect(isMarkdownPath('README')).toBe(false);
    expect(isMarkdownPath('')).toBe(false);
  });

  it('文件名就是 `.md` 的隐藏文件不算 markdown', () => {
    // 这是原先 `MD_PATH_RE = /\.(md|markdown)$/i` 的真缺陷：
    // 正则会把 `.md` 里那个点当成扩展名分隔符。
    expect(isMarkdownPath('.md')).toBe(false);
    expect(isMarkdownPath('dir/.md')).toBe(false);
    expect(isMarkdownPath('dir/.mdx')).toBe(false);
  });
});

describe('stripMdExt', () => {
  it('去掉 markdown 扩展名', () => {
    expect(stripMdExt('a.md')).toBe('a');
    expect(stripMdExt('a.mdown')).toBe('a');
    expect(stripMdExt('A.MARKDOWN')).toBe('A');
  });

  it('路径里只动最后一段', () => {
    expect(stripMdExt('dir.md/inner.md')).toBe('dir.md/inner');
    expect(stripMdExt('D:\\a\\b.mkd')).toBe('D:\\a\\b');
  });

  it('不是 markdown 就原样返回', () => {
    expect(stripMdExt('a.txt')).toBe('a.txt');
    expect(stripMdExt('README')).toBe('README');
    // `.md` 隐藏文件由 isMarkdownPath 挡掉，这里也必须原样
    expect(stripMdExt('.md')).toBe('.md');
  });

  it('多点文件名只削最后一个扩展名', () => {
    expect(stripMdExt('a.b.md')).toBe('a.b');
  });
});

describe('baseName', () => {
  it('正反斜杠都取最后一段', () => {
    expect(baseName('D:\\notes\\a.md')).toBe('a.md');
    expect(baseName('dir/sub/a.md')).toBe('a.md');
    expect(baseName('a.md')).toBe('a.md');
  });

  it('空串与非路径输入不炸', () => {
    expect(baseName('')).toBe('');
    expect(baseName('D:\\')).toBe('');
  });
});

/**
 * v3.2 跨平台移植（Phase 1 §3.3）。
 *
 * `joinPath` 是「按基准目录形态拼子路径」的唯一实现：桌面上根是
 * `D:/notes`，Android 上是 `/storage/emulated/0/notes`。旧代码全仓
 * 写着 `` `${root}\${rel}` `` —— 在 POSIX 上拼出来的
 * `/storage/emulated/0/notes\a.md` 会被当成**一个**带反斜杠的文件名，
 * 文件永远打不开。规格书 §5.3 的第 2 条负向变异就改这里：把
 * `joinPath` 换回硬编码 `\\`，下面这些用例必须变红。
 */
describe('isWindowsPath', () => {
  it('盘符打头才算 Windows', () => {
    expect(isWindowsPath('D:')).toBe(true);
    expect(isWindowsPath('D:/notes')).toBe(true);
    expect(isWindowsPath('d:\\notes')).toBe(true);
    expect(isWindowsPath('c:\\')).toBe(true);
  });

  it('POSIX 绝对路径与相对路径都不是', () => {
    expect(isWindowsPath('/storage/emulated/0')).toBe(false);
    expect(isWindowsPath('/')).toBe(false);
    expect(isWindowsPath('notes')).toBe(false);
    expect(isWindowsPath('')).toBe(false);
    // 单字母冒号之外的不算盘符（`http:` 之类不会被误判）
    expect(isWindowsPath('http://x')).toBe(false);
  });
});

describe('joinPath', () => {
  // 注意：`joinPath` **只决定拼接处那一个分隔符**，不会把基准目录里已有的
  // 分隔符改写掉。仓库里的显示路径统一是 `D:/notes`（`path_guard::display_path`
  // 的产物），拼出来就是 `D:/notes\a.md` —— Win32 完全能解析这种混合形态
  // （`doc.rs` 的 `check_file` 也吃得下），所以这不是缺陷，是刻意的：
  // 重写基准会破坏「路径就是后端给的原样」这条前提。
  it('Windows 基准在拼接处用反斜杠', () => {
    expect(joinPath('D:/notes', 'a.md')).toBe('D:/notes\\a.md');
    expect(joinPath('D:\\notes', 'sub/a.md')).toBe('D:\\notes\\sub\\a.md');
    // 关键判据：拼接处一定是 `\`，不是 `/`
    expect(joinPath('D:/notes', 'a.md')).toContain('\\a.md');
  });

  it('POSIX 基准用正斜杠（Android 上的关键路径）', () => {
    expect(joinPath('/storage/emulated/0/notes', 'a.md')).toBe(
      '/storage/emulated/0/notes/a.md',
    );
    expect(joinPath('/storage/emulated/0/notes', 'sub\\a.md')).toBe(
      '/storage/emulated/0/notes/sub/a.md',
    );
    // 这里如果拼成 `/storage/emulated/0/notes\a.md`，真机上永远读不到文件
    expect(joinPath('/storage/emulated/0', 'notes/a.md')).not.toContain('\\');
  });

  it('吃掉多余的首尾分隔符', () => {
    expect(joinPath('D:/notes/', 'a.md')).toBe('D:/notes\\a.md');
    expect(joinPath('D:/notes', '/a.md')).toBe('D:/notes\\a.md');
    expect(joinPath('/root/', '/a.md')).toBe('/root/a.md');
  });

  it('rel 里的两种分隔符都归一成目标平台的', () => {
    expect(joinPath('D:\\x', 'a/b\\c\\d.md')).toBe('D:\\x\\a\\b\\c\\d.md');
    expect(joinPath('/x', 'a\\b/c\\d.md')).toBe('/x/a/b/c/d.md');
  });

  it('基准为空时直接返回规范化后的 rel', () => {
    expect(joinPath('', 'a/b.md')).toBe('a/b.md');
    expect(joinPath(null, '/a/b.md')).toBe('a/b.md');
    expect(joinPath(undefined, 'a\\b.md')).toBe('a/b.md');
  });

  it('rel 为空时只返回基准（去掉尾分隔符）', () => {
    expect(joinPath('D:/notes', '')).toBe('D:/notes');
    expect(joinPath('D:/notes/', '')).toBe('D:/notes');
    expect(joinPath('/notes', '')).toBe('/notes');
  });
});
