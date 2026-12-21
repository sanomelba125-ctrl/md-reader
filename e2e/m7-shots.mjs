/**
 * M7 截图：命令面板 / 设置 / 快捷键 / 导出 / 灯箱 / 标签栏。
 */

import { writeFileSync, mkdirSync } from 'node:fs';

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
let id = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { const { resolve } = pending.get(m.id); pending.delete(m.id); resolve(m.result); } });
const send = (m, p = {}) => new Promise((res) => { const i = ++id; pending.set(i, { resolve: res }); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true, userGesture: true }); return r.exceptionDetails ? { __err: String(r.exceptionDetails.exception?.description ?? '').slice(0, 200) } : r.result.value; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

mkdirSync('e2e/shots', { recursive: true });
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

async function shot(name) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(`e2e/shots/m7-${name}.png`, Buffer.from(r.data, 'base64'));
  console.log('shot:', `m7-${name}.png`);
}

// 准备：打开几个文件形成多标签
await ev(`(async () => {
  const items = Array.from(document.querySelectorAll('.tree-item')).filter(x => x.textContent.includes('.md'));
  for (const it of items.slice(0, 3)) { it.click(); await new Promise(r => setTimeout(r, 2200)); }
  return document.querySelectorAll('.tab').length;
})()`);
await sleep(1500);
await shot('tabs');

// 命令面板
await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true, bubbles: true }))`);
await sleep(900);
await shot('palette');
await ev(`(async () => { const i = document.querySelector('.cmd-input'); i?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise(r=>setTimeout(r,400)); return true; })()`);

// 设置
await ev(`(async () => { Array.from(document.querySelectorAll('.icon-btn')).find(b => b.title === '设置')?.click(); await new Promise(r=>setTimeout(r,700)); return true; })()`);
await sleep(800);
await shot('settings');
await ev(`(async () => { Array.from(document.querySelectorAll('.settings-modal .mini-btn')).find(b => b.textContent.includes('完成'))?.click(); await new Promise(r=>setTimeout(r,400)); return true; })()`);

// 快捷键
await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', bubbles: true }))`);
await sleep(900);
await shot('shortcuts');
await ev(`(async () => { Array.from(document.querySelectorAll('.shortcuts-modal .mini-btn')).find(b => b.textContent.includes('知道'))?.click(); await new Promise(r=>setTimeout(r,400)); return true; })()`);

// 导出
await ev(`(async () => { Array.from(document.querySelectorAll('.icon-btn')).find(b => b.title === '导出')?.click(); await new Promise(r=>setTimeout(r,700)); return true; })()`);
await sleep(800);
await shot('export');
await ev(`(async () => { Array.from(document.querySelectorAll('.export-modal .mini-btn')).find(b => b.textContent.trim() === '取消')?.click(); await new Promise(r=>setTimeout(r,400)); return true; })()`);

// 灯箱
const lbOpened = await ev(`(async () => {
  // 先清掉可能残留的遮罩
  document.querySelectorAll('.lb-test-img').forEach(n => n.remove());
  if (document.querySelector('.lb-overlay')) {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => setTimeout(r, 500));
  }
  const doc = document.querySelector('.doc');
  if (!doc) return { err: 'no doc' };
  const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="260"><rect width="400" height="260" fill="#2d6cdf"/><circle cx="200" cy="120" r="66" fill="#ffd166"/><text x="200" y="212" text-anchor="middle" font-size="24" fill="#fff">Lightbox Preview</text></svg>';
  const svg = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgMarkup);
  const img = document.createElement('img'); img.src = svg; img.className = 'lb-test-img'; doc.appendChild(img);
  await new Promise(r => setTimeout(r, 500));
  img.click();
  await new Promise(r => setTimeout(r, 1200));
  return { overlay: !!document.querySelector('.lb-overlay'), lbImg: !!document.querySelector('.lb-img') };
})()`);
console.log('lightbox open:', JSON.stringify(lbOpened));
await sleep(1000);
await shot('lightbox');
await ev(`(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await new Promise(r=>setTimeout(r,500));
  document.querySelectorAll('.lb-test-img').forEach(n => n.remove());
  return true;
})()`);

// 专注模式
await ev(`(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true })); await new Promise(r=>setTimeout(r,900)); return document.querySelector('.shell').className; })()`);
await sleep(700);
await shot('zen');
await ev(`(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true })); await new Promise(r=>setTimeout(r,700)); return true; })()`);

ws.close();
process.exit(0);
