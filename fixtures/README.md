# fixtures — 典型测试样本

这些文件用来手工复核（按 `docs/MANUAL_QA.md`）与回归测试。
**不要改内容来让测试通过**：它们的存在价值就是保持「难看的真实输入」。

## 为什么用脚本生成

GB18030 / UTF-16LE / UTF-16BE / BOM / CRLF 这些样本必须是**真字节**，
而 git 的 `core.autocrlf` 与各种编辑器会静默改掉它们。生成脚本
`scripts/make-fixtures.mjs` + `.gitattributes` 里的 `-text` 标记
是唯一可靠的组合。

重新生成：

```bash
node scripts/make-fixtures.mjs
```

脚本不含随机内容，重跑后 `git diff` 应当为空。

## 清单

下面的字节数由生成器按真实文件统计；改了样本内容后重跑就会同步。
（表头原本误写成「覆盖点」，与实际输出的字节数不符 —— 第二轮审计 MAJOR-8 一并更正。）

| 文件 | 字节数 |
| --- | --- |
| `01-basic.md` | 442 B |
| `02-中文目录/笔记/图片/像素.png` | 70 B |
| `02-中文目录/笔记/第一篇 笔记.md` | 450 B |
| `02-中文目录/笔记/第二篇 笔记.md` | 190 B |
| `03-crlf.md` | 326 B |
| `04-utf8-bom.md` | 303 B |
| `05-utf16le.md` | 270 B |
| `06-utf16be.md` | 224 B |
| `07-gb18030.md` | 204 B |
| `07b-shift-jis.md` | 197 B |
| `08-nested-fence.md` | 574 B |
| `09-tables.md` | 498 B |
| `10-mermaid.md` | 478 B |
| `11-math.md` | 376 B |
| `12-alerts.md` | 428 B |
| `13-frontmatter.md` | 242 B |
| `14-large.md` | 341,756 B |
| `15-links.md` | 705 B |
| `16-raw-html.md` | 519 B |
| `17-mdown.mdown` | 169 B |
| `18-mkd.mkd` | 165 B |
| `19-markdown.markdown` | 175 B |

## 编码类样本的期望识别结果

| 文件 | 期望 `encoding` | 期望 `bom` | 期望 `eol` |
| --- | --- | --- | --- |
| `01-basic.md` | `utf-8` | false | `lf` |
| `03-crlf.md` | `utf-8` | false | `crlf` |
| `04-utf8-bom.md` | `utf-8` | true | `lf` |
| `05-utf16le.md` | `utf-16le` | true | `lf` |
| `06-utf16be.md` | `utf-16be` | true | `lf` |
| `07-gb18030.md` | `gb18030` | false | `crlf` |
| `07b-shift-jis.md` | `shift_jis` | false | `lf` |
