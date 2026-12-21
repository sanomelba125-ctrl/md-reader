/** 性能剖析：分别测 markdown-it 解析、渲染、DOMPurify 净化的耗时。 */
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;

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
console.log('源文档长度:', src.length, '字符');

const md = new MarkdownIt({ html: true, linkify: true, breaks: false });

function time(label, fn) {
  const t0 = performance.now();
  const r = fn();
  const dt = performance.now() - t0;
  console.log(`  ${label}: ${dt.toFixed(1)}ms`, typeof r === 'string' ? `(${r.length} 字符)` : '');
  return r;
}

// 预热
md.render('# 预热');

console.log('\n--- 分步耗时 ---');
const tokens = time('parse', () => md.parse(src, {}));
const html = time('render(tokens)', () => md.renderer.render(tokens, md.options, {}));
time('md.render 合并', () => md.render(src));

const pure = DOMPurify(dom.window);
time('DOMPurify.sanitize', () =>
  pure.sanitize(html, {
    USE_PROFILES: { html: true },
    ADD_TAGS: ['input'],
    ALLOW_DATA_ATTR: true,
  }),
);

console.log('\n--- 结论 ---');
console.log(`tokens 数: ${tokens.length}`);
console.log(`html 长度: ${html.length}`);
