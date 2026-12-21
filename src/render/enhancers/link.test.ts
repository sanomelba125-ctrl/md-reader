/**
 * 链接分流规则测试（架构文档 §10「链接分流判定表」）。
 *
 * 这些用例直接对应旧版 `fixAnchor` 的行为，是 F06 的验收依据。
 */

import { describe, expect, it } from 'vitest';

import {
  classifyLink,
  extOf,
  isDangerous,
  isImage,
  resolveImageSrc,
  resolveRel,
  safeDecode,
} from '@/render/enhancers/link';

const CUR = 'notes/a.md';

describe('resolveRel', () => {
  it('同目录', () => {
    expect(resolveRel('notes/', 'b.md')).toBe('notes/b.md');
  });
  it('上一级', () => {
    expect(resolveRel('notes/', '../c.md')).toBe('c.md');
  });
  it('根目录文档', () => {
    expect(resolveRel('', 'x.md')).toBe('x.md');
  });
  it('多点与多余斜杠', () => {
    expect(resolveRel('a/b/', './c/../d.md')).toBe('a/b/d.md');
  });
  it('反斜杠归一', () => {
    expect(resolveRel('notes/', 'sub\\b.md')).toBe('notes/sub/b.md');
  });
});

describe('safeDecode', () => {
  it('解码中文', () => {
    expect(safeDecode('%E4%B8%AD%E6%96%87.md')).toBe('中文.md');
  });
  it('非法编码原样返回', () => {
    expect(safeDecode('%E4%B8')).toBe('%E4%B8');
  });
});

describe('classifyLink 判定表', () => {
  it('页内锚点', () => {
    const r = classifyLink('#section', { currentPath: CUR });
    expect(r.kind).toBe('anchor');
    expect(r.anchor).toBe('section');
  });

  it('锚点也要解码', () => {
    const r = classifyLink('#%E4%B8%AD%E6%96%87', { currentPath: CUR });
    expect(r.anchor).toBe('中文');
  });

  it('其他 md（同目录）', () => {
    const r = classifyLink('b.md', { currentPath: CUR, knownMd: new Set(['notes/b.md']) });
    expect(r.kind).toBe('md');
    expect(r.path).toBe('notes/b.md');
  });

  it('md 带锚点', () => {
    const r = classifyLink('b.md#sec', { currentPath: CUR, knownMd: new Set(['notes/b.md']) });
    expect(r.kind).toBe('md');
    expect(r.path).toBe('notes/b.md');
    expect(r.anchor).toBe('sec');
  });

  it('URL 编码的中文 md 路径', () => {
    const r = classifyLink('%E4%B8%AD%E6%96%87.md', {
      currentPath: CUR,
      knownMd: new Set(['notes/中文.md']),
    });
    expect(r.kind).toBe('md');
    expect(r.path).toBe('notes/中文.md');
  });

  it('不存在的 md → md-missing', () => {
    const r = classifyLink('nope.md', { currentPath: CUR, knownMd: new Set(['notes/b.md']) });
    expect(r.kind).toBe('md-missing');
  });

  it('不给 knownMd 时不判缺失', () => {
    const r = classifyLink('nope.md', { currentPath: CUR });
    expect(r.kind).toBe('md');
  });

  it('目录链接', () => {
    const r = classifyLink('_补强', { currentPath: CUR });
    expect(r.kind).toBe('dir');
    expect(r.path).toBe('notes/_补强');
  });

  it('目录链接带编码', () => {
    const r = classifyLink('_%E8%A1%A5%E5%BC%BA', { currentPath: CUR });
    expect(r.kind).toBe('dir');
    expect(r.path).toBe('notes/_补强');
  });

  it('html 用系统浏览器', () => {
    const r = classifyLink('../../_实验课/today.html', { currentPath: CUR });
    expect(r.kind).toBe('html');
    expect(r.path).toBe('_实验课/today.html');
  });

  it('htm 也算 html', () => {
    expect(classifyLink('a.htm', { currentPath: CUR }).kind).toBe('html');
  });

  it('外链 http', () => {
    expect(classifyLink('https://example.com/x', { currentPath: CUR }).kind).toBe('external');
  });

  it('外链协议相对 //', () => {
    expect(classifyLink('//cdn.example.com/x', { currentPath: CUR }).kind).toBe('external');
  });

  it('mailto 算 external', () => {
    expect(classifyLink('mailto:a@b.c', { currentPath: CUR }).kind).toBe('external');
  });

  it('javascript: 直接忽略', () => {
    expect(classifyLink('javascript:alert(1)', { currentPath: CUR }).kind).toBe('ignore');
  });

  it('带查询串的 md', () => {
    const r = classifyLink('b.md?v=2', { currentPath: CUR, knownMd: new Set(['notes/b.md']) });
    expect(r.kind).toBe('md');
    expect(r.path).toBe('notes/b.md');
  });

  it('bat 文件归为 file', () => {
    const r = classifyLink('run.bat', { currentPath: CUR });
    expect(r.kind).toBe('file');
    expect(r.path).toBe('notes/run.bat');
  });

  it('空 href 忽略', () => {
    expect(classifyLink('', { currentPath: CUR }).kind).toBe('ignore');
    expect(classifyLink('   ', { currentPath: CUR }).kind).toBe('ignore');
  });

  it('根目录文档里的相对链接不越界', () => {
    const r = classifyLink('sub/b.md', { currentPath: 'a.md', knownMd: new Set(['sub/b.md']) });
    expect(r.path).toBe('sub/b.md');
  });

  /**
   * 第三轮审计 P2-1：`../` 越界在两种模式下行为不同。
   *
   * 工作区模式下夹到根（否则 `../../_实验课/x.html` 变死链）；
   * 单文件模式（无参照系）必须保留，否则「上一级目录的图」被算成
   * 「同目录的图」，表现为图片静默不显示。
   */
  it('P2-1 工作区模式：越界 ../ 夹到根', () => {
    const r = classifyLink('../../_实验课/today.html', { currentPath: CUR });
    expect(r.path).toBe('_实验课/today.html');
  });

  it('P2-1 单文件模式：越界 ../ 保留', () => {
    const r = classifyLink('../图.png', { currentPath: '' });
    expect(r.path).toBe('../图.png');
  });

  it('P2-1 单文件模式：普通相对路径不受影响', () => {
    const r = classifyLink('图.png', { currentPath: '' });
    expect(r.path).toBe('图.png');
  });
});

describe('图片路径解析（第三轮审计 P2-1）', () => {
  const toUrl = (rel: string) => `asset://localhost/${rel}`;

  it('剥掉 ?query', () => {
    const got = resolveImageSrc('图.png?v=2', 'notes/a.md', toUrl);
    expect(got).toBe('asset://localhost/notes/图.png');
  });

  it('剥掉 #fragment', () => {
    const got = resolveImageSrc('图.png#top', 'notes/a.md', toUrl);
    expect(got).toBe('asset://localhost/notes/图.png');
  });

  it('同时有 ? 和 # 时都剥掉', () => {
    const got = resolveImageSrc('图.png?v=2#top', 'notes/a.md', toUrl);
    expect(got).toBe('asset://localhost/notes/图.png');
  });

  it('相对路径 + ../ 正常解析', () => {
    const got = resolveImageSrc('../图片/a.png', 'notes/deep/b.md', toUrl);
    expect(got).toBe('asset://localhost/notes/图片/a.png');
  });

  it('绝对 URL 原样返回', () => {
    expect(resolveImageSrc('https://x/y.png', 'a.md', toUrl)).toBe('https://x/y.png');
    expect(resolveImageSrc('data:image/png;base64,AAA', 'a.md', toUrl)).toBe(
      'data:image/png;base64,AAA',
    );
  });

  it('asset:/tauri: 协议原样返回', () => {
    expect(resolveImageSrc('asset://localhost/x.png', 'a.md', toUrl)).toBe(
      'asset://localhost/x.png',
    );
  });

  it('file:// 与盘符绝对路径不当作相对路径拼接', () => {
    // 返回 null = 「这是绝对路径，我处理不了」；调用方保留原 src
    expect(resolveImageSrc('file:///C:/Users/x/图.png', 'notes/a.md', toUrl)).toBeNull();
    expect(resolveImageSrc('C:/Users/x/图.png', 'notes/a.md', toUrl)).toBeNull();
    expect(resolveImageSrc('C:\\Users\\x\\图.png', 'notes/a.md', toUrl)).toBeNull();
  });

  it('空 src 返回 null', () => {
    expect(resolveImageSrc('', 'a.md', toUrl)).toBeNull();
    expect(resolveImageSrc('   ', 'a.md', toUrl)).toBeNull();
  });
});

describe('扩展名与危险判定', () => {
  it('extOf', () => {
    expect(extOf('a/b.MD')).toBe('md');
    expect(extOf('a/b')).toBe('');
    expect(extOf('C:\\x\\y.tar.gz')).toBe('gz');
  });

  it('危险扩展名覆盖架构文档列表', () => {
    for (const e of ['bat', 'cmd', 'ps1', 'exe', 'vbs', 'msi', 'com', 'scr', 'jar']) {
      expect(isDangerous(`x.${e}`)).toBe(true);
    }
    expect(isDangerous('x.md')).toBe(false);
    expect(isDangerous('x.BAT')).toBe(true);
  });

  it('isImage', () => {
    expect(isImage('a.png')).toBe(true);
    expect(isImage('a.SVG')).toBe(true);
    expect(isImage('a.md')).toBe(false);
  });
});

describe('resolveImageSrc', () => {
  const toUrl = (rel: string) => `asset://localhost/${rel}`;

  it('相对路径转绝对', () => {
    expect(resolveImageSrc('img/a.png', CUR, toUrl)).toBe('asset://localhost/notes/img/a.png');
  });

  it('上一级', () => {
    expect(resolveImageSrc('../img/a.png', CUR, toUrl)).toBe('asset://localhost/img/a.png');
  });

  it('http 外链原样保留', () => {
    expect(resolveImageSrc('https://x/a.png', CUR, toUrl)).toBe('https://x/a.png');
  });

  it('data URI 原样保留', () => {
    expect(resolveImageSrc('data:image/png;base64,AAA', CUR, toUrl)).toBe(
      'data:image/png;base64,AAA',
    );
  });

  it('空 src 返回 null', () => {
    expect(resolveImageSrc('', CUR, toUrl)).toBeNull();
  });
});
