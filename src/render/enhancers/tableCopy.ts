/**
 * 表格 → 纯文本（TSV / Markdown）序列化（R11-A6）。
 *
 * 单独成一个零依赖模块是为了能单测：表格复制的正确性全在这两个函数里，
 * 和 DOM 事件、剪贴板、toast 都没关系。
 *
 * 两条硬规则：
 *  1. **单元格里的换行与制表符必须压成空格**，否则 TSV 粘到 Excel 里会
 *     一行变两行、一列变两列 —— 用户看到的是「表格粘贴进去全乱了」。
 *  2. Markdown 输出里的 `|` 要转义成 `\|`，否则表格直接被切成多列。
 */

/** 单元格文本：压平换行/制表符，去掉首尾空白 */
function cellText(el: Element | undefined): string {
  if (!el) return '';
  const raw = el.textContent ?? '';
  return raw.replace(/\s*\n\s*/g, ' ').replace(/\t/g, ' ').trim();
}

/** 遍历所有行（按 thead → tbody → tfoot 的 DOM 顺序，`rows` 本身就是这样） */
function matrix(table: HTMLTableElement): string[][] {
  return Array.from(table.rows).map((row) =>
    Array.from(row.cells).map((c) => cellText(c)),
  );
}

/**
 * 制表符分隔值。
 *
 * 各行列数取最大值补空串：`rowspan`/`colspan` 会让某些行少几格，补齐后
 * 粘到表格软件里才不会整列左移。
 */
export function tableToTsv(table: HTMLTableElement): string {
  const rows = matrix(table);
  if (rows.length === 0) return '';
  const width = rows.reduce((max, r) => Math.max(max, r.length), 0);
  return rows
    .map((r) => {
      const cells = r.slice();
      while (cells.length < width) cells.push('');
      return cells.join('\t');
    })
    .join('\n');
}

/** Markdown 管道表：首行表头 + `| --- |` 分隔行 + 其余行 */
export function tableToMarkdown(table: HTMLTableElement): string {
  const rows = matrix(table);
  if (rows.length === 0) return '';
  const width = rows.reduce((max, r) => Math.max(max, r.length), 0);
  const esc = (s: string): string => s.replace(/\|/g, '\\|');

  const pad = (r: string[]): string[] => {
    const cells = r.map(esc);
    while (cells.length < width) cells.push('');
    return cells;
  };

  const head = pad(rows[0] ?? []);
  const sep = new Array(width).fill('---');
  const body = rows.slice(1).map(pad);

  return [`| ${head.join(' | ')} |`, `| ${sep.join(' | ')} |`, ...body.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}
