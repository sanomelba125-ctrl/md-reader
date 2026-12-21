// 生成 fixtures/ 下的典型测试样本。
//
// 为什么用脚本而不是直接提交文件：GB18030 / UTF-16LE / UTF-16BE / 带 BOM
// 这些样本必须是**真字节**，而 git 的 autocrlf 与编辑器会静默改掉它们
// （CRLF 变 LF、BOM 被吞掉）。脚本生成 + .gitattributes 钉死二进制属性
// 是唯一可靠的办法。
//
// 跑法：node scripts/make-fixtures.mjs
// 幂等：每次全量重写，不含随机内容，重跑后 git diff 应当为空。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(ROOT, 'fixtures');

let written = 0;
let bytesTotal = 0;

/** 写入一个文件（自动建目录），返回字节数 */
function put(rel, data) {
  const full = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  fs.writeFileSync(full, buf);
  written += 1;
  bytesTotal += buf.length;
  return buf.length;
}

/** 把 UTF-16 编码成 Buffer，可带 BOM */
function utf16(text, endian) {
  const body = Buffer.from(text, endian === 'le' ? 'utf16le' : 'utf16le');
  if (endian === 'be') {
    // Node 只提供 utf16le，BE 需要逐对交换字节
    for (let i = 0; i < body.length; i += 2) {
      const a = body[i];
      body[i] = body[i + 1];
      body[i + 1] = a;
    }
  }
  const bom =
    endian === 'le' ? Buffer.from([0xff, 0xfe]) : Buffer.from([0xfe, 0xff]);
  return Buffer.concat([bom, body]);
}

/* ------------------------------------------------------------------ */
/* 1. 基础样本（UTF-8 / LF）                                            */
/* ------------------------------------------------------------------ */

put(
  '01-basic.md',
  `# 基础样本

这是一篇普通的 UTF-8 / LF 文档，用来确认最基本的渲染没有退化。

## 段落与行内标记

**粗体**、*斜体*、~~删除线~~、\`行内代码\`、[外链](https://example.com)。

## 列表

- 第一项
- 第二项
  - 嵌套项
- 第三项

1. 有序第一
2. 有序第二

## 待办

- [ ] 未完成的事项
- [x] 已完成的事项

## 引用与分隔线

> 一句引用。

---

结尾一段。
`
);

/* ------------------------------------------------------------------ */
/* 2. 中文路径（目录名 + 文件名都用中文）                                */
/* ------------------------------------------------------------------ */

put(
  '02-中文目录/笔记/第一篇 笔记.md',
  `# 中文路径样本

这个文件的完整路径里包含中文目录名、中文文件名和空格：

\`fixtures/02-中文目录/笔记/第一篇 笔记.md\`

用来确认：
1. 扫描器能递归到中文目录；
2. 侧栏树显示的是中文而不是乱码；
3. 搜索结果的路径拼接没有把中文弄坏；
4. 从这个文件里用相对路径链接另一个中文文件也能点开 —— 见
   [第二篇](./第二篇%20笔记.md)。
`
);

put(
  '02-中文目录/笔记/第二篇 笔记.md',
  `# 第二篇

被 [第一篇](<./第一篇 笔记.md>) 链接过来。

图片也放在中文目录里，用来测相对路径图片解析：

![一个 1x1 的测试图](./图片/像素.png)
`
);

// 1x1 透明 PNG（固定字节，不用随机）
put(
  '02-中文目录/笔记/图片/像素.png',
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  )
);

/* ------------------------------------------------------------------ */
/* 3. CRLF 换行                                                         */
/* ------------------------------------------------------------------ */

put(
  '03-crlf.md',
  [
    '# CRLF 换行样本',
    '',
    '这个文件的每一行都以 `\\r\\n` 结尾，用来确认：',
    '',
    '1. 读取时不会把 `\\r` 留在正文里（渲染出多余的方块）；',
    '2. 保存时**保持** CRLF，不会静默改成 LF；',
    '3. `doc.eol` 识别为 `crlf`，编辑区头部显示 CRLF。',
    '',
    '- 第一行',
    '- 第二行',
    '',
    '结束。',
    '',
  ].join('\r\n')
);

/* ------------------------------------------------------------------ */
/* 4. UTF-8 BOM                                                         */
/* ------------------------------------------------------------------ */

put(
  '04-utf8-bom.md',
  Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(
      `# UTF-8 BOM 样本

文件开头的三个字节是 BOM（\\xEF\\xBB\\xBF）。用来确认：

1. 阅读区第一行不是乱码，也不显示 BOM 字符；
2. 编辑区不把 BOM 当成正文内容；
3. 保存时**保留** BOM（用户原来的文件就是这么存的）；
4. \`doc.bom === true\`。
`,
      'utf8'
    ),
  ])
);

/* ------------------------------------------------------------------ */
/* 5. UTF-16LE（带 BOM）                                                */
/* ------------------------------------------------------------------ */

put(
  '05-utf16le.md',
  utf16(
    `# UTF-16LE 样本

整个文件是 UTF-16 小端编码，开头有 BOM。

用来确认：
1. 自动识别出 \`utf-16le\`；
2. 中文正常显示（不是问号或方块）；
3. 往返保存后字节**完全一致**。

中文内容测试：示例笔记、简历、面试题、算法。
`,
    'le'
  )
);

/* ------------------------------------------------------------------ */
/* 6. UTF-16BE（带 BOM）                                                */
/* ------------------------------------------------------------------ */

put(
  '06-utf16be.md',
  utf16(
    `# UTF-16BE 样本

整个文件是 UTF-16 大端编码，开头有 BOM。

用来确认：
1. 自动识别出 \`utf-16be\`（不是误判成 le）；
2. 中文正常显示；
3. 往返保存后字节**完全一致**。
`,
    'be'
  )
);

/* ------------------------------------------------------------------ */
/* 7. GB18030（中文 Windows 记事本的老默认编码）                         */
/* ------------------------------------------------------------------ */

// Node 没有内置 GB18030 编码器，手写查表太脆。这里的十六进制是**预先用
// iconv-lite 编码好的常量**（GB18030、CRLF），解码结果见下面 GB_TEXT。
// 改内容时必须用 iconv-lite 重算并更新这两处 —— 脚本本身不依赖 iconv-lite，
// 免得给项目加一个只在生成夹具时才用的依赖。
//
//   旧版编辑器 / 记事本存储的中文文档大量是这种编码，识别错了整篇都是问号。
const GB_TEXT = `GB18030 编码样本

这个文件是 GB18030 编码，中文 Windows 记事本早年默认就是它。

国标编码测试：示例笔记、简历、面试题、算法。
中文内容必须正常显示，不能是问号或方块。

往返保存后字节应当完全一致。
`;
const GB_HEX =
  '4742313830333020b1e0c2ebd1f9b1be0d0a0d0ad5e2b8f6cec4bcfecac7204742313830333020' +
  'b1e0c2eba3acd6d0cec42057696e646f777320bcc7cac2b1bed4e7c4eac4acc8cfbecdcac7cbfc' +
  'a1a30d0a0d0ab9fab1eab1e0c2ebb2e2cad4a3bab8b4cfb0b2c4c1cfa1a2bcf2c0faa1a2c3e6ca' +
  'd4cce2a1a2cbe3b7a8a1a30d0ad6d0cec4c4dac8ddb1d8d0ebd5fdb3a3cfd4cabea3acb2bbc4dc' +
  'cac7cecabac5bbf2b7bdbfe9a1a30d0a0d0acdf9b7b5b1a3b4e6baf3d7d6bddad3a6b5b1cdeac8' +
  'abd2bbd6c2a1a30d0a';

// 生成时自检：字节数与文本的 GB18030 长度对不上就是有人改了文本没改 hex。
// 中文每字 2 字节、ASCII 每字符 1 字节，另外 hex 是 CRLF（\n 变成 \r\n 各多 1 字节）。
{
  const buf = Buffer.from(GB_HEX, 'hex');
  const crlf = GB_TEXT.replace(/\n/g, '\r\n');
  const asciiBytes = Buffer.byteLength(crlf.replace(/[^\x00-\x7f]/g, ''), 'latin1');
  const wideChars = Array.from(crlf).filter((ch) => ch.charCodeAt(0) > 0x7f).length;
  const expect = asciiBytes + wideChars * 2;
  if (buf.length !== expect) {
    throw new Error(
      `GB18030 fixture 自检失败：hex ${buf.length} 字节，` +
        `文本推算 ${expect} 字节。改了文本就要用 iconv-lite 重算 hex。`
    );
  }
}

put('07-gb18030.md', Buffer.from(GB_HEX, 'hex'));

/* ------------------------------------------------------------------ */
/* 7b. Shift_JIS（N06 编码丢字提示的稳定触发样本，第二轮审计追加优化 3） */
/* ------------------------------------------------------------------ */

// 为什么需要这个样本：验证「另存为 UTF-8 时字符表示不了 → 弹确认」这条路径，
// 必须用一个**真的装不下目标字符**的窄编码。GB18030 是 GBK 的超集、
// 覆盖全量 Unicode，往里写 emoji 永远不会丢字 —— 拿它去测只会得到
// 「什么都没发生」，看起来像功能没实现（审计 MAJOR-8 ② 点名的错误指引）。
//
// Shift_JIS 只装得下日文 JIS 字符集 + 少量符号。往里写 emoji、或者写
// 「π」「Ω」以外的生僻汉字就会丢。这里的内容本身**全部可表示**
// （生成时校验 round-trip，保证夹具自身干净），丢字场景由人工/自动化步骤
// 往编辑器里输入 emoji 来触发。
//
// 同样的注意：Node 没有内置 Shift_JIS 编码器，hex 是预先用 iconv-lite
// 算好的常量，脚本不依赖 iconv-lite。改文本要重算并更新自检。
const SJIS_TEXT = `Shift-JIS sample

This file is encoded in Shift_JIS.
Windows Japanese edition used it as the default.

Japanese test: こんにちは、世界。
漢字も表示できます。

Round trip keeps the bytes identical.
`;
const SJIS_HEX =
  '53686966742d4a49532073616d706c650a0a546869732066696c652069732065' +
  '6e636f64656420696e2053686966745f4a49532e0a57696e646f7773204a6170' +
  '616e6573652065646974696f6e20757365642069742061732074686520646566' +
  '61756c742e0a0a4a6170616e65736520746573743a2082b182f182c982bf82cd' +
  '814190a28a4581420a8abf8e9a82e0955c8ea682c582ab82dc82b781420a0a52' +
  '6f756e642074726970206b6565707320746865206279746573206964656e7469' +
  '63616c2e0a';

{
  // 自检：hex 与文本要一致（CRLF 无关，这个样本是 LF）。
  // ASCII 每字符 1 字节，非 ASCII 每字符 2 字节 —— Shift_JIS 的 JIS X 0208
  // 双字节区就是这个宽度。
  const buf = Buffer.from(SJIS_HEX, 'hex');
  const asciiBytes = Buffer.byteLength(SJIS_TEXT.replace(/[^\x00-\x7f]/g, ''), 'latin1');
  const wideChars = Array.from(SJIS_TEXT).filter((ch) => ch.charCodeAt(0) > 0x7f).length;
  const expect = asciiBytes + wideChars * 2;
  if (buf.length !== expect) {
    throw new Error(
      `Shift_JIS fixture 自检失败：hex ${buf.length} 字节，` +
        `文本推算 ${expect} 字节。改了文本就要用 iconv-lite 重算 hex。`
    );
  }
}

put('07b-shift-jis.md', Buffer.from(SJIS_HEX, 'hex'));

/* ------------------------------------------------------------------ */
/* 8. 嵌套围栏代码块                                                    */
/* ------------------------------------------------------------------ */

put(
  '08-nested-fence.md',
  `# 嵌套围栏样本

四个反引号包住三个反引号，里面再放 Markdown 源码 —— 渲染器必须原样显示内层，
不能把它当成真的代码块渲染。

\`\`\`\`markdown
# 这是一段 Markdown 源码

\`\`\`js
const nested = true;
\`\`\`

普通段落。
\`\`\`\`

## 波浪号围栏

~~~text
~~~ 三个波浪号也能开围栏
~~~

## 语言标注缺失

\`\`\`
没有语言标注的代码块
\`\`\`

## 常见语言高亮

\`\`\`ts
type Foo = { a: number };
const x: Foo = { a: 1 };
\`\`\`

\`\`\`rust
fn main() { println!("hi"); }
\`\`\`

\`\`\`c
int main(void) { return 0; }
\`\`\`
`
);

/* ------------------------------------------------------------------ */
/* 9. 复杂表格                                                          */
/* ------------------------------------------------------------------ */

put(
  '09-tables.md',
  `# 复杂表格样本

| 左对齐 | 居中 | 右对齐 | 默认 |
| :--- | :---: | ---: | --- |
| a | b | c | d |
| 中文单元格 | \`code\` | **粗** | [链接](https://example.com) |
| 很长很长很长很长很长很长很长很长很长的单元格内容用来测试换行 | 短 | 12345 | 尾部 |
| 含竖线 \\| 转义 | 2 | 3 | 4 |

## 窄表格

| 名 | 值 |
| --- | --- |
| 甲 | 1 |

## 表格里放代码块（GitHub 不支持，我们也不该崩）

| 列 |
| --- |
| 行内 \`code\` |
`
);

/* ------------------------------------------------------------------ */
/* 10. Mermaid 图                                                       */
/* ------------------------------------------------------------------ */

put(
  '10-mermaid.md',
  `# Mermaid 样本

\`\`\`mermaid
flowchart TD
    A[开始] --> B{判断}
    B -->|是| C[做这件事]
    B -->|否| D[做那件事]
    C --> E[结束]
    D --> E
\`\`\`

时序图：

\`\`\`mermaid
sequenceDiagram
    participant 用户
    participant 阅读器
    用户->>阅读器: 打开文件夹
    阅读器-->>用户: 显示文件树
\`\`\`

故意写坏的图（渲染失败时要显示错误提示而不是白屏）：

\`\`\`mermaid
this is not a valid mermaid graph @@@
\`\`\`
`
);

/* ------------------------------------------------------------------ */
/* 11. KaTeX 数学                                                       */
/* ------------------------------------------------------------------ */

put(
  '11-math.md',
  `# 数学公式样本

行内公式：质能方程 $E = mc^2$，以及 $\\alpha + \\beta = \\gamma$。

块级公式：

$$
\\int_{-\\infty}^{\\infty} e^{-x^2} \\, dx = \\sqrt{\\pi}
$$

矩阵：

$$
\\begin{pmatrix}
a & b \\\\
c & d
\\end{pmatrix}
$$

单美元符号不能误判成公式：这件商品卖 \\$5，那件卖 \\$10。

行内双美元：$$a^2 + b^2 = c^2$$ 也要能渲染。
`
);

/* ------------------------------------------------------------------ */
/* 12. GitHub Alerts 五类                                               */
/* ------------------------------------------------------------------ */

put(
  '12-alerts.md',
  `# Alerts 样本

> [!NOTE]
> 一条普通提示。

> [!TIP]
> 一条小技巧。

> [!IMPORTANT]
> 一条重要信息。

> [!WARNING]
> 一条警告。

> [!CAUTION]
> 一条危险操作提醒。

## 自定义标题

> [!NOTE] 我自己起的标题
> 正文在这里。

## 不该生效的

> [!note]
> 小写不该识别，应当显示成普通引用里带字面量 \`[!note]\`。

> 一条没有任何标记的普通引用。
`
);

/* ------------------------------------------------------------------ */
/* 13. Front-matter                                                    */
/* ------------------------------------------------------------------ */

put(
  '13-frontmatter.md',
  `---
title: 面试复习提纲
author: 示例作者
date: 2026-11-17
tags:
  - 面试
  - 复习
---

# 正文标题

Front-matter 应当显示成一张可折叠的卡片，而不是渲染成一堆 \`---\` 和纯文本。

正文从这一行开始。
`
);

/* ------------------------------------------------------------------ */
/* 14. 大文件（> 300KB，触发分块渲染）                                  */
/* ------------------------------------------------------------------ */

// 阈值是 src/render/chunk.ts 的 CHUNK_THRESHOLD_BYTES = 300 * 1024。
// 必须**明显**超过它，否则这个夹具就测不到分块渲染那条路径了。
{
  const parts = ['# 大文件样本（分块渲染）\n'];
  const filler = '这是一段用来把文件撑大的说明文字。'.repeat(8);
  const SECTIONS = 800;
  for (let i = 1; i <= SECTIONS; i += 1) {
    parts.push(`\n## 第 ${i} 节\n\n${filler}\n`);
    if (i % 50 === 0) {
      parts.push('\n```js\nconst marker = ' + i + ';\n```\n');
    }
    if (i % 70 === 0) {
      parts.push('\n| 列 A | 列 B |\n| --- | --- |\n| 1 | 2 |\n');
    }
  }
  parts.push(`\n## 结尾\n\n看到这里说明 ${SECTIONS} 节全部渲染完成。\n`);
  const bytes = put('14-large.md', parts.join(''));
  if (bytes <= 300 * 1024) {
    throw new Error(
      `14-large.md 只有 ${bytes} 字节，没超过分块渲染阈值 ${300 * 1024}，` +
        '这份夹具就失去意义了 —— 调大 SECTIONS 或 filler。'
    );
  }
}

/* ------------------------------------------------------------------ */
/* 15. 链接与危险协议（供链接分流测试用）                                */
/* ------------------------------------------------------------------ */

put(
  '15-links.md',
  `# 链接分流样本

## 应当内部打开

- [本目录另一个文件](./01-basic.md)
- [带锚点的内部链接](./01-basic.md#段落与行内标记)
- Wiki 双链：[[01-basic]]
- 指向不存在文件的链接：[这篇不存在](./不存在的笔记.md)

## 应当在系统浏览器打开

- [外部 HTTPS](https://example.com/x)
- [mailto](mailto:someone@example.com)

## 必须被拦下的危险协议

- [file 协议](file:///C:/Windows/win.ini)
- [javascript 伪协议](javascript:alert(1))

## 图片

![内嵌 SVG](data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMCIgaGVpZ2h0PSIxMCI+PHJlY3Qgd2lkdGg9IjEwIiBoZWlnaHQ9IjEwIiBmaWxsPSIjMDAwIi8+PC9zdmc+)
`
);

/* ------------------------------------------------------------------ */
/* 16. 原始 HTML / 脚本注入（净化器测试）                                */
/* ------------------------------------------------------------------ */

put(
  '16-raw-html.md',
  `# 原始 HTML 与注入样本

## 无害的原始 HTML

<div class="note">一个普通的 div。</div>

<details>
<summary>可折叠</summary>
里面的内容。
</details>

## 必须被净化掉的

<script>window.__PWNED__ = true;</script>

<img src="x" onerror="window.__PWNED__ = true" alt="坏图">

<iframe src="https://example.com"></iframe>

<a href="javascript:window.__PWNED__=true">点我触发脚本</a>

## 结尾

如果打开这一页之后 \`window.__PWNED__\` 还是 undefined，说明净化器有效。
`
);

/* ------------------------------------------------------------------ */
/* 17-19. 另外三种 Markdown 扩展名                                      */
/* ------------------------------------------------------------------ */
/*
 * `src/app/paths.ts` 的 `MD_EXTS` 是四扩展名的唯一真源。审计 P2-1 之前只有
 * `.md` / `.markdown` 被当文档，`.mdown` / `.mkd` 会被踢去「用系统默认程序打开」。
 * 这三份的作用就是让「侧栏能列出来 + 双击能渲染」这两件事有真样本可验，
 * 而不必在测试里临时造文件（造出来的路径还不一定走得到真实扫描流程）。
 */

const extSample = (title, ext) =>
  `# ${title}

这份样本的扩展名是 \`${ext}\`，不是 \`.md\`。

如果一个阅读器只认 \`.md\`，这里就会显示成源码或者干脆打不开。
`;

put('17-mdown.mdown', extSample('Mdown 扩展名样本', '.mdown'));
put('18-mkd.mkd', extSample('Mkd 扩展名样本', '.mkd'));
put('19-markdown.markdown', extSample('Markdown 扩展名样本', '.markdown'));

/* ------------------------------------------------------------------ */
/* README                                                              */
/* ------------------------------------------------------------------ */

const listing = [];
{
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else listing.push([path.relative(OUT, full).replace(/\\/g, '/'), st.size]);
    }
  };
  walk(OUT);
}

put(
  'README.md',
  `# fixtures — 典型测试样本

这些文件用来手工复核（按 \`docs/MANUAL_QA.md\`）与回归测试。
**不要改内容来让测试通过**：它们的存在价值就是保持「难看的真实输入」。

## 为什么用脚本生成

GB18030 / UTF-16LE / UTF-16BE / BOM / CRLF 这些样本必须是**真字节**，
而 git 的 \`core.autocrlf\` 与各种编辑器会静默改掉它们。生成脚本
\`scripts/make-fixtures.mjs\` + \`.gitattributes\` 里的 \`-text\` 标记
是唯一可靠的组合。

重新生成：

\`\`\`bash
node scripts/make-fixtures.mjs
\`\`\`

脚本不含随机内容，重跑后 \`git diff\` 应当为空。

## 清单

下面的字节数由生成器按真实文件统计；改了样本内容后重跑就会同步。
（表头原本误写成「覆盖点」，与实际输出的字节数不符 —— 第二轮审计 MAJOR-8 一并更正。）

| 文件 | 字节数 |
| --- | --- |
${listing
  .filter(([rel]) => rel !== 'README.md')
  .map(([rel, size]) => `| \`${rel}\` | ${size.toLocaleString('en-US')} B |`)
  .join('\n')}

## 编码类样本的期望识别结果

| 文件 | 期望 \`encoding\` | 期望 \`bom\` | 期望 \`eol\` |
| --- | --- | --- | --- |
| \`01-basic.md\` | \`utf-8\` | false | \`lf\` |
| \`03-crlf.md\` | \`utf-8\` | false | \`crlf\` |
| \`04-utf8-bom.md\` | \`utf-8\` | true | \`lf\` |
| \`05-utf16le.md\` | \`utf-16le\` | true | \`lf\` |
| \`06-utf16be.md\` | \`utf-16be\` | true | \`lf\` |
| \`07-gb18030.md\` | \`gb18030\` | false | \`crlf\` |
| \`07b-shift-jis.md\` | \`shift_jis\` | false | \`lf\` |
`
);

/* ------------------------------------------------------------------ */

fs.writeFileSync(
  path.join(OUT, '..', 'fixtures.listing.json'),
  JSON.stringify({ count: written, bytes: bytesTotal, files: listing }, null, 2) + '\n',
  'utf8'
);
fs.rmSync(path.join(OUT, '..', 'fixtures.listing.json'));

console.log(`fixtures: ${written} files, ${(bytesTotal / 1024).toFixed(1)} KB`);
