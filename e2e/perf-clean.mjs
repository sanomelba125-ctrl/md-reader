/**
 * 干净的渲染性能测量：独立进程，不跑 dev server。
 * 用 markdown-it 真实配置测 70KB 文档。
 */
import MarkdownIt from 'markdown-it';
import taskLists from 'markdown-it-task-lists';
import anchor from 'markdown-it-anchor';

const block = [
  '## 小节标题',
  '',
  '这是一段正文，包含 **加粗**、`行内代码`、[链接](https://example.com)。',
  '',
  '| 列A | 列B | 列C |',
  '|---|---|---|',
  '| 1 | 2 | 3 |',
  '',
  '```java',
  'public class Demo { int x = 1; }',
  '```',
  '',
  '- [ ] 待办项',
  '',
].join('\n');
const src = ('# 大文档\n\n' + block).repeat(500);
console.log('源长度:', src.length);

const md = new MarkdownIt({ html: true, linkify: true, breaks: false });
md.use(taskLists, { enabled: false, label: false });
md.use(anchor, { slugify: () => 'x', level: [1, 2, 3, 4, 5, 6] });

// 预热
for (let i = 0; i < 3; i++) md.render(src);

const times = [];
for (let i = 0; i < 5; i++) {
  const t0 = performance.now();
  const html = md.render(src);
  times.push(performance.now() - t0);
  if (i === 0) console.log('html 长度:', html.length);
}
times.sort((a, b) => a - b);
console.log('渲染耗时(ms):', times.map((t) => t.toFixed(1)).join(', '));
console.log('中位数:', times[2].toFixed(1), 'ms');

// 分步
const tokens = md.parse(src, {});
const t1 = performance.now();
md.renderer.render(tokens, md.options, {});
const renderMs = performance.now() - t1;
console.log('parse+render 分开: renderer', renderMs.toFixed(1), 'ms, tokens', tokens.length);

// 单遍遍历开销
const t2 = performance.now();
let n = 0;
for (const t of tokens) {
  if (t.type === 'inline') n++;
  if (t.type === 'heading_open') n++;
  if (t.type === 'fence') n++;
}
console.log('单遍遍历:', (performance.now() - t2).toFixed(1), 'ms, 命中', n);
