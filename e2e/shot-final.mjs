const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r,j)=>{ws.addEventListener('open',r);ws.addEventListener('error',j)});
let id=0; const pending=new Map();
ws.addEventListener('message', ev=>{const m=JSON.parse(ev.data); if(m.id&&pending.has(m.id)){const{resolve}=pending.get(m.id);pending.delete(m.id);resolve(m.result)}});
const send=(method,params={})=>new Promise(res=>{const i=++id;pending.set(i,{resolve:res});ws.send(JSON.stringify({id:i,method,params}))});
const evalJs=async(e)=>{const r=await send('Runtime.evaluate',{expression:e,returnByValue:true,awaitPromise:true,userGesture:true});return r.exceptionDetails?{__err:r.exceptionDetails.exception?.description}:r.result.value};
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
await new Promise(r => setTimeout(r, 800));

// 准备一个漂亮的演示状态：打开带批注的文件 + 面板
const out = await evalJs(`(async () => {
  // 展开分组
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) tab.click();
  await new Promise(r => setTimeout(r, 300));
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn && document.querySelectorAll('.tree-group.closed').length) { btn.click(); await new Promise(r => setTimeout(r, 400)); }

  // 打开 JVM 讲义（含 15 张图）
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const t = items.find(x => x.textContent.includes('JVM_从零开讲'));
  if (!t) return { ok:false, names: items.slice(0,8).map(x=>x.textContent) };
  t.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 25000) {
    if (document.querySelector('.doc h1') && document.querySelectorAll('.mermaid-host svg').length > 0) break;
    await new Promise(r => setTimeout(r, 200));
  }
  await new Promise(r => setTimeout(r, 2500));
  // 打开大纲
  window.dispatchEvent(new KeyboardEvent('keydown', { key:'o', ctrlKey:true, bubbles:true }));
  await new Promise(r => setTimeout(r, 600));
  return {
    ok: true,
    svgs: document.querySelectorAll('.mermaid-host svg').length,
    outline: document.querySelectorAll('.ol-item, #outlineBody .ol-item').length,
    crumb: (document.querySelector('.topbar__crumbs')||{}).textContent ?? '',
  };
})()`);
console.log(JSON.stringify(out));

const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
const { writeFileSync } = await import('node:fs');
writeFileSync('D:/Projects/md-reader/e2e/shots/m4-final.png', Buffer.from(r.data, 'base64'));
console.log('saved');
ws.close();
process.exit(0);
