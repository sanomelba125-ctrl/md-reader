/**
 * 截图脚本：编辑模式（M5）界面留档。
 *
 * 夹具写在沙盒里（`D:/sample/_e2e/shot-m5`），绝不碰用户真实笔记目录 ——
 * 这个脚本原先直接在 `D:\sample\notes` 里建 `_测试_M5截图.md`
 * 再删掉，虽然只是临时文件，但用户目录里凭空多一个文件、mtime 也会被改动。
 */
import { writeFileSync, unlinkSync, existsSync } from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

const DIR = freshDir('shot-m5');
const TEST = inDir(DIR, 'M5截图夹具.md');

// 必须手写正斜杠：后端自 P1-2 起把所有 IPC 出口统一成「正斜杠 + 大写盘符」。
const DOC = TEST.replace(/\\/g, '/');

writeFileSync(
  TEST,
  '# JVM 内存结构\n\n## 堆 Heap\n\n存对象实例，GC 主战场。\n\n```java\npublic class Demo {\n    int x = 1;\n}\n```\n\n- [ ] 待办一\n- [x] 待办二\n\n| 区域 | 共享 |\n|---|---|\n| 堆 | 是 |\n| 栈 | 否 |\n',
  'utf8',
);

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => {
  ws.addEventListener('open', r);
  ws.addEventListener('error', j);
});
let id = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve } = pending.get(m.id);
    pending.delete(m.id);
    resolve(m.result);
  }
});
const send = (method, params = {}) =>
  new Promise((res) => {
    const i = ++id;
    pending.set(i, { resolve: res });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
const evalJs = async (e) => {
  const r = await send('Runtime.evaluate', {
    expression: e,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  return r.exceptionDetails ? { __err: r.exceptionDetails.exception?.description } : r.result.value;
};
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1400,
  height: 900,
  deviceScaleFactor: 1,
  mobile: false,
});
await send('Page.reload', { ignoreCache: true });
await new Promise((r) => setTimeout(r, 6000));

const out = await evalJs(`(async () => {
  // 夹具不在 dev 默认工作区里，先显式加根再点文件树
  const roots = ${addRootExpr(DIR)};
  await new Promise((r) => setTimeout(r, 1200));
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) { tab.click(); await new Promise(r => setTimeout(r, 300)); }
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn && document.querySelectorAll('.tree-group.closed').length) { btn.click(); await new Promise(r => setTimeout(r, 500)); }
  const t0 = Date.now();
  let el = null;
  while (Date.now() - t0 < 10000) {
    el = Array.from(document.querySelectorAll('.tree-item')).find(x => x.textContent.includes('M5截图夹具'));
    if (el) break;
    await new Promise(r => setTimeout(r, 400));
  }
  if (!el) return { ok: false, roots };
  el.click();
  await new Promise(r => setTimeout(r, 2500));
  // 解锁
  const lock = document.querySelector('.lock-btn');
  if (lock && lock.className.includes('locked')) { lock.click(); await new Promise(r => setTimeout(r, 400)); }
  // 进编辑
  const editBtn = Array.from(document.querySelectorAll('.topbar__actions .icon-btn')).find(b => b.textContent.includes('✏️'));
  if (editBtn) editBtn.click();
  const t1 = Date.now();
  while (Date.now() - t1 < 20000) {
    if (document.querySelector('.cm-editor')) break;
    await new Promise(r => setTimeout(r, 200));
  }
  await new Promise(r => setTimeout(r, 2500));
  return { ok: true, hasEditor: !!document.querySelector('.cm-editor') };
})()`);
console.log(JSON.stringify(out));

const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
writeFileSync('D:/Projects/md-reader/e2e/shots/m5-edit.png', Buffer.from(r.data, 'base64'));
console.log('saved');

await evalJs(removeRootExpr(DIR)).catch(() => undefined);
if (existsSync(TEST)) unlinkSync(TEST);
sweep(DIR);
ws.close();
process.exit(0);
