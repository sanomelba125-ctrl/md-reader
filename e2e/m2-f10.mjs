/**
 * F10 状态栏验收。
 *
 * 架构文档要求：字数、预计阅读时间（420 字/分钟）、滚动百分比、
 * 编码、换行符风格；顶部有加载进度条。
 *
 * 验证策略：造一个字数已知的文件，精确校验每个字段的数值，
 * 而不是"状态栏里有字"这种没意义的断言。
 */
import fs from 'node:fs';
import http from 'node:http';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 路径一律正斜杠：`path_guard.rs::display_path` 让 IPC 出口统一成 `D:/...`，
// 用 node 的 `path.join` 拼出来的是 `D:\...`，与后端返回值永不相等（会假失败）。
const DIR = freshDir('m2-f10');
const DOC = inDir(DIR, '状态栏测试.md');

function httpGet(p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: 9333, path: p, timeout: 5000 }, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => resolve(d));
      })
      .on('error', reject);
  });
}

let pass = 0;
let fail = 0;
const failures = [];
function ok(name, cond, info = '') {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL ${name}  --- ${typeof info === 'string' ? info : JSON.stringify(info)}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 目录由 freshDir() 建好，这里不用再 mkdir

  // 精心构造：
  //  * 足够长，保证必须滚动才能看完（否则"内容不足一屏=100%"的规则会干扰断言）
  //  * 字数可控，便于精确校验阅读时长
  const line = '一二三四五六七八九十'; // 每行 10 个非空白字符
  const lines = [];
  lines.push('# 状态栏测试');
  for (let i = 0; i < 400; i++) lines.push(line);
  // 标题去空白后 5 字 + 400 行 × 10 字 = 4005 字 → 4005/420 ≈ 9.5 → 约 10 分钟
  const content = lines.join('\n') + '\n';
  fs.writeFileSync(DOC, content, 'utf8');

  const expectedChars = content.replace(/\s/g, '').length;

  const list = JSON.parse(await httpGet('/json/list'));
  const page = list.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
  if (!page) throw new Error('找不到页面');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let id = 0;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id).resolve(m.result);
      pending.delete(m.id);
    }
    if (m.method === 'Runtime.exceptionThrown') {
      exceptions.push(String(m.params?.exceptionDetails?.exception?.description ?? ''));
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const i = ++id;
      pending.set(i, { resolve, reject });
      ws.send(JSON.stringify({ id: i, method, params }));
      setTimeout(() => {
        if (pending.has(i)) {
          pending.delete(i);
          reject(new Error(`${method} 超时`));
        }
      }, 40000);
    });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result?.value;
  };

  await send('Runtime.enable');
  console.log('\n=== F10 状态栏 E2E ===\n');
  console.log(`  夹具：${expectedChars} 个非空白字符（预期 ${Math.round(expectedChars / 420)} 分钟）`);

  // 打开文档：沙盒目录必须先加成工作区根，否则 ScopeGuard 会拒绝 doc_read
  const rootInfo = await ev(addRootExpr(DIR));
  ok('沙盒夹具目录已成为工作区根', rootInfo?.ok === true, rootInfo);

  await ev(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(DOC)});
    return true;
  })()`);
  await sleep(2000);

  // ---------- 1. 状态栏文本 ----------
  const bar = await ev(`(async () => {
    const el = document.querySelector('.statusbar');
    if (!el) return null;
    const left = el.querySelector('.statusbar__left');
    return {
      full: el.textContent ?? '',
      left: left?.textContent ?? '',
      spans: Array.from(el.querySelectorAll('span')).map((s) => s.textContent),
    };
  })()`);
  ok('状态栏存在', bar !== null, bar);

  // ---------- 2. 行数 ----------
  const expectedLines = content.split('\n').length;
  ok(
    `行数正确（${expectedLines} 行）`,
    (bar?.left ?? '').includes(`${expectedLines} 行`),
    bar?.left,
  );

  // ---------- 3. 字数 ----------
  const charText = expectedChars.toLocaleString();
  ok(`字数正确（${charText} 字）`, (bar?.left ?? '').includes(`${charText} 字`), bar?.left);

  // ---------- 4. 阅读时长（420 字/分钟）----------
  const expectMin = expectedChars / 420;
  const timeOk =
    expectMin < 1
      ? (bar?.left ?? '').includes('不到 1 分钟')
      : (bar?.left ?? '').includes(`约 ${Math.round(expectMin)} 分钟`);
  ok(
    `阅读时长正确（约 ${Math.round(expectMin)} 分钟）`,
    timeOk,
    bar?.left,
  );

  // ---------- 5. 编码与换行 ----------
  ok('显示了编码', /UTF-8/i.test(bar?.left ?? ''), bar?.left);
  ok('显示了换行符风格', /LF|CRLF/i.test(bar?.left ?? ''), bar?.left);

  // ---------- 6. 滚动百分比 ----------
  const pct0 = await ev(`(async () => {
    const el = document.querySelector('.statusbar');
    const spans = Array.from(el.querySelectorAll('span')).map((s) => s.textContent);
    const hit = spans.find((t) => /^\\d+%$/.test(t ?? ''));
    return hit ?? null;
  })()`);
  ok('状态栏有滚动百分比', pct0 !== null, pct0);

  // 滚到底部，百分比应该变成 100%
  const afterScroll = await ev(`(async () => {
    const el = document.getElementById('doc-scroll');
    if (!el) return { err: 'no scroll container' };
    el.scrollTop = el.scrollHeight;
    await new Promise((r) => setTimeout(r, 400));
    const bar = document.querySelector('.statusbar');
    const spans = Array.from(bar.querySelectorAll('span')).map((s) => s.textContent);
    return {
      pct: spans.find((t) => /^\\d+%$/.test(t ?? '')) ?? null,
      max: el.scrollHeight - el.clientHeight,
      scrollTop: el.scrollTop,
    };
  })()`);
  ok('滚到底部时百分比到 100%', afterScroll?.pct === '100%', afterScroll);

  // 滚回顶部，应该变回 0%
  const afterTop = await ev(`(async () => {
    const el = document.getElementById('doc-scroll');
    el.scrollTop = 0;
    // 显式派发一次 scroll：某些情况下把 scrollTop 设成当前值不会触发事件
    el.dispatchEvent(new Event('scroll'));
    await new Promise((r) => setTimeout(r, 600));
    const bar = document.querySelector('.statusbar');
    const spans = Array.from(bar.querySelectorAll('span')).map((s) => s.textContent);
    return { pct: spans.find((t) => /^\\d+%$/.test(t ?? '')) ?? null, top: el.scrollTop };
  })()`);
  ok('滚回顶部时百分比到 0%', afterTop?.pct === '0%', afterTop);

  // ---------- 7. 顶部加载进度条存在 ----------
  const hasProgress = await ev(`!!document.querySelector('.progressbar, .progress-bar, [class*="progress"]')`);
  ok('顶部有进度条元素', hasProgress === true, hasProgress);

  ok('全程无 JS 异常', exceptions.length === 0, exceptions.slice(0, 3));

  // 收尾：先摘根再删目录，否则下次启动会把它记成 missingRoot
  try {
    await ev(removeRootExpr(DIR));
  } catch {
    /* 页面已经崩了也不能留下沙盒残留 */
  }
  sweep(DIR);

  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===\n`);
  if (fail > 0) {
    console.log('失败项：');
    for (const f of failures) console.log('  -', f);
    process.exitCode = 1;
  }
  ws.close();
}

main()
  .catch((e) => {
    console.error('E2E 崩溃：', e);
    process.exitCode = 2;
  })
  .finally(() => {
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
