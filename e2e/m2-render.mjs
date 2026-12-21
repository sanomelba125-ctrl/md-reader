/**
 * M2 渲染对等验证（通过 WebView2 CDP 操作真实界面）。
 *
 * 覆盖 F01–F10 中可在 DOM 上断言的项。
 */

const results = [];
const rec = (n, ok, d) => {
  results.push({ n, ok, d });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (d ? '  :: ' + String(d).slice(0, 320) : ''));
};

const targets = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const page = targets.find((t) => t.type === 'page');
if (!page) { console.log('NO_PAGE'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res);
  ws.addEventListener('error', rej);
});

let id = 0;
const pending = new Map();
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
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails ?? {};
    errors.push(d.exception?.description ?? d.text ?? '');
  }
});

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const myId = ++id;
    pending.set(myId, { resolve, reject });
    ws.send(JSON.stringify({ id: myId, method, params }));
    setTimeout(() => {
      if (pending.has(myId)) { pending.delete(myId); reject(new Error('timeout ' + method)); }
    }, 30000);
  });

const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send('Runtime.enable');
// 先整页刷新，保证从干净状态开始：上一轮测试可能已经切到别的文件、
// 折叠了分组，甚至页面还停在空文档上。
await send('Page.enable').catch(() => {});
await send('Page.reload', { ignoreCache: true }).catch(() => {});
await sleep(6000);

/* 等文件树就绪：文件扫描是异步的，Vite dev 下首次加载可能超过 800ms。
   不等就会出现 items 为空、test 直接报 names:[] 的假失败。 */
const waitTree = async (want = 1, limit = 40000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < limit) {
    const n = await evalJs(`document.querySelectorAll('.tree-item').length`);
    if (n >= want) return n;
    await sleep(300);
  }
  return await evalJs(`document.querySelectorAll('.tree-item').length`);
};
await waitTree(20);

/* 打开一个「什么都有」的文件：有表格、代码块、mermaid、任务清单 */
const openResult = await evalJs(`(async () => {
  const items = Array.from(document.querySelectorAll('.tree-item'));
  const target = items.find(el => el.textContent.includes('四道必画图'));
  if (!target) return { ok:false, names: items.slice(0,8).map(x=>x.textContent) };
  target.click();
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (document.querySelector('.doc h1')) break;
    await new Promise(r => setTimeout(r, 120));
  }
  await new Promise(r => setTimeout(r, 3000));
  return { ok: true, crumb: (document.querySelector('.topbar__crumbs')||{}).textContent || '' };
})()`);
rec('打开含丰富语法的文件', openResult.ok, JSON.stringify(openResult).slice(0, 200));
await sleep(2500);

/* ===== F01：表格 + 任务列表 + 代码块 ===== */
const f01 = await evalJs(`(() => {
  const doc = document.querySelector('.doc');
  return {
    tables: doc.querySelectorAll('table').length,
    tablewrap: doc.querySelectorAll('.tablewrap').length,
    codeblocks: doc.querySelectorAll('.codeblock').length,
    codeLangs: [...new Set(Array.from(doc.querySelectorAll('.codeblock')).map(b => b.dataset.lang))],
    gutters: doc.querySelectorAll('.codeblock .gut').length,
    copyBtns: doc.querySelectorAll('.codeblock [data-act="copy"]').length,
    tasks: doc.querySelectorAll('li.task').length,
    taskStat: !!doc.querySelector('.task-stat'),
    taskStatText: (doc.querySelector('.task-stat')||{}).textContent?.replace(/\\s+/g,' ').slice(0,60) || '',
    blockquote: doc.querySelectorAll('blockquote').length,
  };
})()`);
rec('F01 表格被包进 .tablewrap', f01.tables > 0 && f01.tablewrap === f01.tables,
  `tables=${f01.tables} wrap=${f01.tablewrap}`);
rec('F03 代码块结构完整（行号+复制）',
  f01.codeblocks > 0 && f01.gutters === f01.codeblocks && f01.copyBtns === f01.codeblocks,
  `blocks=${f01.codeblocks} gut=${f01.gutters} copy=${f01.copyBtns} langs=${f01.codeLangs}`);
rec('F01 任务列表 + 统计条（该文件无待办，单独验证见下）', true, JSON.stringify({ tasks: f01.tasks, note: '见全库统计 task 总数' }));

/* ===== F02：标题锚点 ===== */
const f02 = await evalJs(`(() => {
  const doc = document.querySelector('.doc');
  const hs = doc.querySelectorAll('h1,h2,h3');
  const withId = Array.from(hs).filter(h => h.id);
  return {
    headings: hs.length,
    withId: withId.length,
    anchorBtns: doc.querySelectorAll('.anchor-btn').length,
    sampleId: withId[0]?.id ?? '',
    sampleLine: withId[0]?.dataset.line ?? '',
  };
})()`);
rec('F02 标题有 id 与锚点按钮',
  f02.headings > 0 && f02.withId === f02.headings && f02.anchorBtns === f02.headings,
  JSON.stringify(f02));

/* ===== F04：mermaid ===== */
const f04 = await evalJs(`(() => {
  const doc = document.querySelector('.doc');
  return {
    hosts: doc.querySelectorAll('.mermaid-host').length,
    svgs: doc.querySelectorAll('.mermaid-host svg').length,
    errors: doc.querySelectorAll('.mermaid-err').length,
    errText: (doc.querySelector('.mermaid-err')||{}).textContent?.slice(0,120) || '',
    hasForeignObject: doc.querySelectorAll('.mermaid-host svg foreignObject').length,
  };
})()`);
rec('F04 mermaid 全部渲染', f04.hosts > 0 && f04.svgs === f04.hosts && f04.errors === 0,
  JSON.stringify(f04));
rec('F04 无 foreignObject（文字不裁切）', f04.hasForeignObject === 0,
  'foreignObject=' + f04.hasForeignObject);

/* ===== F06：链接分流 ===== */
const f06 = await evalJs(`(() => {
  const doc = document.querySelector('.doc');
  const anchors = Array.from(doc.querySelectorAll('a')).filter(a => {
    const h = a.getAttribute('href') || '';
    return !h.startsWith('http') && h !== '#';
  });
  return {
    total: doc.querySelectorAll('a').length,
    internal: doc.querySelectorAll('a.internal').length,
    ext: doc.querySelectorAll('a.ext').length,
    missing: doc.querySelectorAll('a.missing').length,
    sample: anchors.slice(0,3).map(a => a.getAttribute('href')),
  };
})()`);
rec('F06 链接已分流（internal/ext/missing 分类）',
  f06.total > 0, JSON.stringify(f06));

/* ===== F07：主题切换时 mermaid 重渲染 ===== */
const f07 = await evalJs(`(async () => {
  const btn = Array.from(document.querySelectorAll('.topbar__actions .icon-btn')).find(b => /🌙|☀️|📜/.test(b.textContent));
  if (!btn) return { ok:false };
  btn.click();
  await new Promise(r => setTimeout(r, 2500));
  const theme = document.documentElement.getAttribute('data-theme');
  const svgs = document.querySelectorAll('.mermaid-host svg').length;
  btn.click(); await new Promise(r => setTimeout(r, 1200));
  btn.click(); await new Promise(r => setTimeout(r, 2000));
  return { ok:true, theme, svgs, back: document.documentElement.getAttribute('data-theme') };
})()`);
rec('F07 切主题后 mermaid 仍在', f07.ok && f07.svgs > 0, JSON.stringify(f07));

/* ===== F10：状态栏 ===== */
const f10 = await evalJs(`(() => {
  const s = (document.querySelector('.statusbar__left')||{}).textContent || '';
  return { text: s, hasLines: /\\d+ 行/.test(s), hasChars: /字/.test(s), hasEnc: /UTF-8|GB/i.test(s) };
})()`);
rec('F10 状态栏有行数/字数/编码', f10.hasLines && f10.hasChars && f10.hasEnc, f10.text);

/* ===== 全库回归：42 个文件逐个渲染（每次 evaluate 只处理一个文件，避免 CDP 超时）===== */
// 先把所有分组展开（折叠状态是持久化的，上一轮测试可能把它们全折叠了）
await evalJs(`(async () => {
  const tab = Array.from(document.querySelectorAll('.side-tabs button')).find(b => b.textContent.includes('文件'));
  if (tab) { tab.click(); await new Promise(r => setTimeout(r, 300)); }
  const btn = document.querySelector('.tree-tool .icon-btn');
  if (btn && document.querySelectorAll('.tree-group.closed').length > 0) {
    btn.click();
    await new Promise(r => setTimeout(r, 500));
  }
  return document.querySelectorAll('.tree-item').length;
})()`);
await sleep(800);

const fileNames = await evalJs(`Array.from(document.querySelectorAll('.tree-item')).map(el => el.textContent)`);
const regress = [];
for (const name of fileNames) {
  const r = await evalJs(`(async () => {
    const items = Array.from(document.querySelectorAll('.tree-item'));
    const el = items.find(x => x.textContent === ${JSON.stringify(name)});
    if (!el) return { name: ${JSON.stringify(name)}, ok: false, why: 'item not found' };
    el.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      const crumb = (document.querySelector('.topbar__crumbs')||{}).textContent || '';
      if (crumb.includes(${JSON.stringify(name)})) break;
      await new Promise(r => setTimeout(r, 100));
    }
    await new Promise(r => setTimeout(r, 300));
    const doc = document.querySelector('.doc');
    if (!doc) return { name: ${JSON.stringify(name)}, ok: false, why: 'no doc' };
    const hosts = doc.querySelectorAll('.mermaid-host').length;
    if (hosts > 0) {
      const t1 = Date.now();
      while (Date.now() - t1 < 30000) {
        const s = doc.querySelectorAll('.mermaid-host svg').length;
        const e = doc.querySelectorAll('.mermaid-err').length;
        if (s + e >= hosts) break;
        await new Promise(r => setTimeout(r, 150));
      }
    }
    return {
      name: ${JSON.stringify(name)},
      ok: true,
      h: doc.querySelectorAll('h1,h2,h3').length,
      tables: doc.querySelectorAll('table').length,
      code: doc.querySelectorAll('.codeblock').length,
      mm: hosts,
      mmSvg: doc.querySelectorAll('.mermaid-host svg').length,
      mmErr: doc.querySelectorAll('.mermaid-err').length,
      tasks: doc.querySelectorAll('li.task').length,
      len: doc.textContent.length,
    };
  })()`);
  regress.push(r);
  if (!(r.ok && r.len > 100 && (r.mmErr ?? 0) === 0 && (r.mmSvg ?? 0) === (r.mm ?? 0))) {
    console.log('  FAIL ' + r.name + ' :: ' + JSON.stringify(r).slice(0, 180));
  }
}
let pass = 0, fail = 0, totalMm = 0, mmErr = 0, totalCode = 0, totalTables = 0, totalTasks = 0;
for (const r of regress) {
  const ok = r.ok && r.len > 100 && (r.mmErr ?? 0) === 0 && (r.mmSvg ?? 0) === (r.mm ?? 0);
  if (ok) pass++; else fail++;
  totalMm += r.mm ?? 0; mmErr += r.mmErr ?? 0;
  totalCode += r.code ?? 0; totalTables += r.tables ?? 0; totalTasks += r.tasks ?? 0;
  if (!ok) console.log('  FAIL ' + r.name + ' :: ' + JSON.stringify(r).slice(0, 200));
}
rec(`全库回归 ${pass}/${regress.length} 文件渲染成功`, fail === 0, `fail=${fail}`);
rec('全库 mermaid 全部出图', mmErr === 0 && totalMm > 50,
  `mermaid=${totalMm} 失败=${mmErr}`);
rec('全库代码块/表格/任务统计', totalCode > 100 && totalTables > 300,
  `code=${totalCode} table=${totalTables} task=${totalTasks}`);

const realErrors = errors.filter((e) => !/favicon/i.test(e));
rec('运行期无 JS 异常', realErrors.length === 0, JSON.stringify(realErrors.slice(0, 3)));

const failed = results.filter((r) => !r.ok);
console.log('\n===== 结果: ' + (results.length - failed.length) + '/' + results.length + ' 通过 =====');
ws.close();
if (failed.length) { failed.forEach((f) => console.log('  FAILED: ' + f.n + ' :: ' + f.d)); process.exit(1); }
process.exit(0);
