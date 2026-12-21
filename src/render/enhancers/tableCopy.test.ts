import { describe, expect, it } from 'vitest';

import { tableToMarkdown, tableToTsv } from './tableCopy';

/**
 * R11-A6：表格复制序列化。
 *
 * 这两个函数的输出会被直接粘进 Excel / 飞书 / GitHub 评论框里，
 * 出错的形态很有特征：
 *  - TSV 里漏了压换行 → 粘进 Excel 一行变三行；
 *  - 行数不齐 → 整列左移；
 *  - Markdown 里没转义 `|` → 表格被切成多余列。
 * 所以断言不看「大概对不对」，而是逐字符比。
 */

function makeTable(html: string): HTMLTableElement {
  const doc = document.implementation.createHTMLDocument('t');
  const wrap = doc.createElement('div');
  wrap.innerHTML = html;
  return wrap.querySelector('table') as HTMLTableElement;
}

describe('R11-A6 · tableToTsv', () => {
  it('基本表格逐格用制表符、逐行用换行', () => {
    const t = makeTable(
      '<table><thead><tr><th>所属</th><th>类型</th></tr></thead>' +
        '<tbody><tr><td>InnoDB</td><td>物理</td></tr>' +
        '<tr><td>MySQL Server</td><td>逻辑</td></tr></tbody></table>',
    );
    expect(tableToTsv(t)).toBe('所属\t类型\nInnoDB\t物理\nMySQL Server\t逻辑');
  });

  it('单元格里的换行与制表符被压成空格', () => {
    const t = makeTable(
      '<table><tr><td>第一行\n第二行</td><td>a\tb</td></tr></table>',
    );
    // 不压平的话，粘贴进 Excel 会一行变三行
    expect(tableToTsv(t)).toBe('第一行 第二行\ta b');
  });

  it('列数不齐时补空串，避免粘进表格软件整列左移', () => {
    const t = makeTable(
      '<table><tr><td>a</td><td>b</td><td>c</td></tr>' +
        '<tr><td>d</td></tr></table>',
    );
    expect(tableToTsv(t)).toBe('a\tb\tc\nd\t\t');
  });

  it('空表格返回空串', () => {
    const t = makeTable('<table></table>');
    expect(tableToTsv(t)).toBe('');
  });
});

describe('R11-A6 · tableToMarkdown', () => {
  it('首行当表头，第二行自动生成分隔行', () => {
    const t = makeTable(
      '<table><thead><tr><th>作用</th><th>写入时机</th></tr></thead>' +
        '<tbody><tr><td>持久性</td><td>事务执行中</td></tr></tbody></table>',
    );
    expect(tableToMarkdown(t)).toBe(
      '| 作用 | 写入时机 |\n| --- | --- |\n| 持久性 | 事务执行中 |',
    );
  });

  it('单元格里的竖线被转义，否则会被切成多列', () => {
    const t = makeTable(
      '<table><tr><td>a|b</td><td>c</td></tr><tr><td>d</td><td>e</td></tr></table>',
    );
    expect(tableToMarkdown(t)).toBe('| a\\|b | c |\n| --- | --- |\n| d | e |');
  });

  it('列数不齐时补空串，分隔行列数与表头一致', () => {
    const t = makeTable(
      '<table><tr><td>a</td><td>b</td><td>c</td></tr>' +
        '<tr><td>d</td></tr></table>',
    );
    expect(tableToMarkdown(t)).toBe(
      '| a | b | c |\n| --- | --- | --- |\n| d |  |  |',
    );
  });

  it('只有表头一行时也带分隔行（否则 Markdown 不认它是表格）', () => {
    const t = makeTable('<table><tr><td>only</td></tr></table>');
    expect(tableToMarkdown(t)).toBe('| only |\n| --- |');
  });
});
