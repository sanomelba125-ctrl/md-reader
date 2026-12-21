import { writeFileSync } from 'node:fs';
const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r,j)=>{ws.addEventListener('open',r);ws.addEventListener('error',j)});
let id=0; const pending=new Map();
ws.addEventListener('message', ev=>{const m=JSON.parse(ev.data); if(m.id&&pending.has(m.id)){const{resolve}=pending.get(m.id);pending.delete(m.id);resolve(m.result)}});
const send=(method,params={})=>new Promise(res=>{const i=++id;pending.set(i,{resolve:res});ws.send(JSON.stringify({id:i,method,params}))});

await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
await new Promise(r => setTimeout(r, 1200));
const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
writeFileSync('D:/Projects/md-reader/e2e/shots/m4-tasks-ann.png', Buffer.from(r.data, 'base64'));
console.log('saved');
ws.close();
process.exit(0);
