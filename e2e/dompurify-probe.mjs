/** 直接调试 DOMPurify 对 javascript: 链接的处理。 */
import { JSDOM } from 'jsdom';
import createDOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
const DOMPurify = createDOMPurify(dom.window);

const md = new MarkdownIt({ html: true, linkify: true });
const raw = md.render('[点我](javascript:alert(1))');
console.log('markdown-it 原始输出:', JSON.stringify(raw));

const SAFE_URI_RE = /^(?:(?:https?|ftp|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i;

console.log('\n--- 默认 sanitize ---');
console.log(JSON.stringify(DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } })));

console.log('\n--- 带 ALLOWED_URI_REGEXP ---');
console.log(
  JSON.stringify(
    DOMPurify.sanitize(raw, {
      USE_PROFILES: { html: true },
      ALLOWED_URI_REGEXP: SAFE_URI_RE,
    }),
  ),
);

console.log('\n--- 不带 USE_PROFILES ---');
console.log(JSON.stringify(DOMPurify.sanitize(raw)));

console.log('\n--- 完全默认 ---');
console.log(JSON.stringify(DOMPurify.sanitize('<a href="javascript:alert(1)">x</a>')));
