/**
 * M1 交互验证（通过 WebView2 的 CDP 操作真实界面）。
 *
 * 覆盖架构文档 §9 M1 验收：
 *   - 能选任意文件夹并显示文件树
 *   - 能打开文件并读到内容
 *   - 编码 / EOL 信息正确
 */

const listUrl = 'http://127.0.0.1:9333/json/list';
const results = [];
const rec = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail ? '  :: ' + String(detail).slice(0, 300) : ''));
};

const targets = await (await fetch(listUrl)).json();
const page = targets.find((t) => t.type === 'page');
if (!page) {
  console.log('NO_PAGE (dev 没在跑？)');
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res);
  ws.addEventListener('error', rej);
});

let id = 0;
const pending = new Map();
const errors = [];
const logs = [];

ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(JSON.stringify(m.error)));
    else resolve(m.result);
    return;
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails ?? {};
    errors.push(d.exception?.description ?? d.text ?? '');
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    logs.push((m.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' '));
  }
});

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const myId = ++id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params }));
    setTimeout(() => {
      if (pending.has(myId)) {
        pending.delete(myId);
        reject(new Error('timeout ' + method));
      }
    }, 25000);
  });

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  }
  return r.result.value;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');
await send('Page.enable');
await sleep(1500);

/* ===== 1. 界面骨架 ===== */
const shell = await evalJs(`(() => ({
  hasShell: !!document.querySelector('.shell'),
  hasSidebar: !!document.querySelector('.shell__side'),
  hasTree: !!document.querySelector('.tree'),
  treeItems: document.querySelectorAll('.tree-item').length,
  treeGroups: document.querySelectorAll('.tree-group').length,
  rootSelect: !!document.querySelector('.side-root-select'),
  rootName: (document.querySelector('.side-root-select option')||{}).textContent || '',
  sideFoot: (document.querySelector('.side-foot')||{}).textContent || '',
  status: (document.querySelector('.statusbar__left')||{}).textContent || '',
}))()`);
rec('界面骨架渲染', shell.hasShell && shell.hasSidebar, JSON.stringify(shell));
rec('文件树有条目', shell.treeItems > 0, `items=${shell.treeItems} groups=${shell.treeGroups}`);
rec('根目录选择器可用', shell.rootSelect && shell.rootName.length > 0, shell.rootName);
rec('侧栏底部显示路径', shell.sideFoot.includes('示例笔记'), shell.sideFoot);

/* ===== 2. 文件树数量与分组 ===== */
const total = await evalJs(`document.querySelectorAll('.tree-item').length`);
rec('文件树条目数 > 20', total > 20, `实际 ${total}`);

/* ===== 3. 点击一个文件 → 阅读区显示内容 ===== */
const opened = await evalJs(`(async () => {
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const target = items.find(el => el.textContent.includes('Week1'));
  if (!target) return { ok:false, why:'no Week1', names: items.slice(0,5).map(x=>x.textContent) };
  target.click();
  // 等阅读区出现
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    if (document.querySelector('.doc')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  await new Promise(r => setTimeout(r, 600));
  const doc = document.querySelector('.doc');
  return {
    ok: true,
    hasDoc: !!doc,
    textLen: doc ? doc.textContent.length : 0,
    head: doc ? doc.textContent.slice(0, 120) : '',
    crumbs: (document.querySelector('.topbar__crumbs')||{}).textContent || '',
    status: (document.querySelector('.statusbar__left')||{}).textContent || '',
    activeItem: document.querySelectorAll('.tree-item.on').length,
  };
})()`);
rec('点击文件能打开', opened.ok && opened.hasDoc, JSON.stringify(opened).slice(0, 260));
rec('阅读区有真实内容', opened.textLen > 500, `len=${opened.textLen}`);
rec('面包屑显示文件名', String(opened.crumbs).includes('Week1'), opened.crumbs);
rec('状态栏显示行数/字数/编码', /行.*字.*UTF-8/i.test(String(opened.status)), opened.status);
rec('文件树高亮当前项', opened.activeItem === 1, `on=${opened.activeItem}`);

/* ===== 4. 切换另一个文件（验证竞态与替换） ===== */
const switched = await evalJs(`(async () => {
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const target = items.find(el => el.textContent.includes('Week2_MySQL'));
  if (!target) return { ok:false };
  target.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const c = (document.querySelector('.topbar__crumbs')||{}).textContent || '';
    if (c.includes('Week2_MySQL')) break;
    await new Promise(r => setTimeout(r, 100));
  }
  await new Promise(r => setTimeout(r, 500));
  return {
    ok: true,
    crumbs: (document.querySelector('.topbar__crumbs')||{}).textContent || '',
    textLen: (document.querySelector('.doc')||{}).textContent?.length ?? 0,
  };
})()`);
rec('切换文件正常', switched.ok && String(switched.crumbs).includes('Week2_MySQL'),
  JSON.stringify(switched));

/* ===== 5. 分组折叠 ===== */
const collapse = await evalJs(`(async () => {
  const groups = Array.from(document.querySelectorAll('.tree-group'));
  const before = document.querySelectorAll('.tree-item').length;
  const g = groups.find(x => x.textContent.includes('_补强')) || groups[1];
  if (!g) return { ok:false };
  g.click();
  await new Promise(r => setTimeout(r, 400));
  const after = document.querySelectorAll('.tree-item').length;
  const closed = g.classList.contains('closed');
  g.click();
  await new Promise(r => setTimeout(r, 400));
  const restored = document.querySelectorAll('.tree-item').length;
  return { ok:true, before, after, closed, restored };
})()`);
rec('分组折叠生效且可恢复',
  collapse.ok && collapse.after < collapse.before && collapse.closed && collapse.restored === collapse.before,
  JSON.stringify(collapse));

/* ===== 6. 文件名过滤 ===== */
const filterTest = await evalJs(`(async () => {
  const input = document.querySelector('.tree-filter');
  if (!input) return { ok:false };
  const before = document.querySelectorAll('.tree-item').length;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, 'Redis');
  input.dispatchEvent(new Event('input', { bubbles:true }));
  await new Promise(r => setTimeout(r, 500));
  const after = document.querySelectorAll('.tree-item').length;
  const names = Array.from(document.querySelectorAll('.tree-item')).map(x=>x.textContent);
  setter.call(input, '');
  input.dispatchEvent(new Event('input', { bubbles:true }));
  await new Promise(r => setTimeout(r, 400));
  const restored = document.querySelectorAll('.tree-item').length;
  return { ok:true, before, after, names, restored };
})()`);
rec('文件名过滤生效',
  filterTest.ok && filterTest.after > 0 && filterTest.after < filterTest.before
    && filterTest.names.every((n) => /Redis/i.test(n)),
  JSON.stringify(filterTest).slice(0, 260));
rec('清空过滤后恢复', filterTest.restored === filterTest.before,
  `${filterTest.restored}/${filterTest.before}`);

/* ===== 7. 主题切换 ===== */
const themeTest = await evalJs(`(async () => {
  const seq = [];
  const btn = Array.from(document.querySelectorAll('.topbar__actions .icon-btn'))
    .find(b => /🌙|☀️|📜/.test(b.textContent));
  if (!btn) return { ok:false };
  for (let i = 0; i < 3; i++) {
    btn.click();
    await new Promise(r => setTimeout(r, 350));
    seq.push(document.documentElement.getAttribute('data-theme'));
  }
  return { ok:true, seq };
})()`);
rec('三主题切换', themeTest.ok && new Set(themeTest.seq).size === 3, JSON.stringify(themeTest.seq));

/* ===== 8. 最终无错误 ===== */
const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('运行期无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 3)));

const failed = results.filter((r) => !r.ok);
console.log('\n===== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
ws.close();
if (failed.length) {
  failed.forEach((f) => console.log('  FAILED: ' + f.name + ' :: ' + f.detail));
  process.exit(1);
}
process.exit(0);
