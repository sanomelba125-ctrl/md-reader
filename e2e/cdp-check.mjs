/** 连接 WebView2 的 CDP，读页面状态与控制台错误。 */
const listUrl = 'http://127.0.0.1:9333/json/list';

const targets = await (await fetch(listUrl)).json();
const page = targets.find((t) => t.type === 'page');
if (!page) {
  console.log('NO_PAGE');
  process.exit(1);
}
console.log('target:', page.title, page.url);

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res);
  ws.addEventListener('error', rej);
});

let id = 0;
const pending = new Map();
const logs = [];
const errors = [];

ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error)));
    else resolve(m.result);
    return;
  }
  if (m.method === 'Runtime.consoleAPICalled') {
    logs.push({
      type: m.params.type,
      text: (m.params.args ?? [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description ?? a.type ?? ''))
        .join(' '),
    });
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails ?? {};
    errors.push((d.exception?.description ?? d.text ?? '') + ' @' + (d.url ?? ''));
  }
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
    errors.push('[log] ' + m.params.entry.text + ' ' + (m.params.entry.url ?? ''));
  }
});

function send(method, params = {}) {
  const myId = ++id;
  return new Promise((resolve, reject) => {
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params }));
    setTimeout(() => {
      if (pending.has(myId)) {
        pending.delete(myId);
        reject(new Error('timeout ' + method));
      }
    }, 20000);
  });
}

async function evalJs(expr) {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    return { __err: r.exceptionDetails.exception?.description ?? r.exceptionDetails.text };
  }
  return r.result.value;
}

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');

// 重新加载，捕获完整的启动过程
await send('Page.reload', { ignoreCache: true });
await new Promise((r) => setTimeout(r, 5000));

console.log('\n--- 页面基本信息 ---');
console.log(
  JSON.stringify(
    await evalJs(`(() => ({
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      rootLen: (document.getElementById('root')||{}).innerHTML?.length ?? -1,
      rootHead: (document.getElementById('root')||{}).innerHTML?.slice(0, 200) ?? '',
      bodyBg: getComputedStyle(document.body).backgroundColor,
      hasTauri: '__TAURI_INTERNALS__' in window,
      shellExists: !!document.querySelector('.shell'),
      welcomeExists: !!document.querySelector('.welcome'),
    }))()`),
    null,
    1,
  ),
);

console.log('\n--- 控制台日志 ---');
for (const l of logs.slice(0, 30)) console.log(`  [${l.type}] ${l.text.slice(0, 300)}`);

console.log('\n--- 页面错误 ---');
if (errors.length === 0) console.log('  （无）');
for (const e of errors.slice(0, 15)) console.log('  ! ' + e.slice(0, 400));

ws.close();
process.exit(0);
