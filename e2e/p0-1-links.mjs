/**
 * P0-1 验收：系统打开 / 链接分流 / 危险扩展名二次确认。
 *
 * 覆盖审计指示书第 89 行的验收要求：
 *   - 七类链接各走各的道（锚点 / 站内 md / 死链 / 目录 / html / 外链 / 其它文件）
 *   - 危险扩展名**必须**先弹红字警告，未确认前绝不调用系统打开
 *   - 取消后什么都没发生（不打开、不留对话框）
 *   - 未授权路径仍被后端 ScopeGuard 拦下
 *
 * 安全约束：本脚本**不真的去打开任何东西**。外部链接与资源管理器
 * 都用猴子补丁记录调用后再还原；危险文件只测到「确认框」这一层，
 * 真按下去会跑起一个 .bat，那不是测试该干的事。
 * 唯一真调的后端方法是 `shellExtInfo`（纯计算）和一次
 * 「越权路径应被拒」的 `shellOpen`（一定抛错，不会打开任何东西）。
 */

import { mkdirSync, writeFileSync } from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

const CDP = 'http://127.0.0.1:9333/json/list';
// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 这就是第二轮审计追加优化 4 的「零污染铁律」：以前 `_p01check` 是建在
// `D:/sample/notes` 底下的，虽然套件自己会删，但一旦跑到一半
// 被打断就会在用户笔记里留下 `_p01check` 半个残目录，还会被侧栏当成真实笔记。
//
// 用正斜杠拼，不用 path.join：后端自 P1-2 起把所有 IPC 出口统一成
// 「正斜杠 + 大写盘符」（见 src-tauri/src/path_guard.rs::display_path）。
// node 的 fs 在 Windows 上认正斜杠，所以夹具读写真不受影响。
const DIR = freshDir('p0-1-links');
const SUB = inDir(DIR, '子目录');

const MAIN = `${DIR}/P01-主文档.md`;
const OTHER = `${DIR}/P01-另一篇.md`;
const IN_SUB = `${SUB}/P01-目录里的文档.md`;
const BAT = `${DIR}/evil.bat`;
const TXT = `${DIR}/notes.txt`;
const PIC = `${DIR}/pic.png`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function ensureFixtures() {
  mkdirSync(SUB, { recursive: true });

  writeFileSync(
    MAIN,
    [
      '# P01 主文档',
      '',
      '## 第一节',
      '',
      '外链在这里：[示例站点](https://example.com/x)',
      '',
      '危险文件在这里：[点我运行](evil.bat)',
      '',
      '普通文件在这里：[readme](notes.txt)',
      '',
      '目录在这里：[子目录](子目录)',
      '',
      '站内 md 在这里：[另一篇](P01-另一篇.md)',
      '',
      '死链在这里：[不存在](根本没有这个文件.md)',
      '',
      '锚点在这里：[跳到第二节](#第二节)',
      '',
      '邮件在这里：[写信](mailto:a@b.c)',
      '',
      '危险协议在这里：[别点](javascript:alert(1))',
      '',
      '## 第二节',
      '',
      '第二节的正文，用来验证锚点跳转。',
      '',
      ...Array.from({ length: 60 }, (_, i) => `填充段落 ${i}，制造足够的高度让锚点能滚起来。`),
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(OTHER, ['# P01 另一篇', '', '这是被链接指向的文档。', ''].join('\n'), 'utf8');
  writeFileSync(
    IN_SUB,
    ['# P01 目录里的文档', '', '在子目录里。', ''].join('\n'),
    'utf8',
  );
  writeFileSync(BAT, ['@echo off', 'echo 这个文件永远不该被执行', ''].join('\r\n'), 'utf8');
  writeFileSync(TXT, '纯文本，不是危险类型\n', 'utf8');
  // 1x1 透明 PNG，给 P0-2 用
  writeFileSync(
    PIC,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  ensureFixtures();

  const targets = await (await fetch(CDP)).json();
  const page = targets.find((t) => t.type === 'page' && t.url.includes('localhost:1420'));
  if (!page) throw new Error('找不到页面，dev 没在跑？');

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });

  let id = 0;
  const pending = new Map();
  const exceptions = [];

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
      exceptions.push(d.exception?.description ?? d.text ?? '');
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
      }, 25000);
    });
  }

  async function evalJs(expr) {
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
  }

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.reload', { ignoreCache: true });
  await sleep(5000);
  await evalJs(`new Promise(r => { const t = setInterval(() => {
    if (document.querySelector('.shell') || document.querySelector('.welcome')) { clearInterval(t); r(1); }
  }, 100); setTimeout(() => { clearInterval(t); r(0); }, 15000); })`);

  // ---- 准备：把沙盒夹具目录加成工作区根，再扫进索引 ----
  //
  // 以前夹具建在 dev 的默认工作区 `示例笔记` 底下，加根这一步是隐式的。
  // 搬到沙盒之后夹具目录不在任何根下，而 `ScopeGuard::check()` 会拒掉
  // 工作区外的路径 —— 不先加根，后面 `useDocStore.open()` 全部 outside_workspace。
  const rootInfo = await evalJs(addRootExpr(DIR));
  check('沙盒夹具已加成工作区根', rootInfo?.ok === true, JSON.stringify(rootInfo));

  const prep = await evalJs(`(async () => {
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    const s = useWorkspaceStore.getState();
    await s.refresh();
    const roots = useWorkspaceStore.getState().roots;
    const files = useWorkspaceStore.getState().files;
    return {
      roots: roots.map(r => r.path),
      total: files.length,
      hasMain: files.some(f => f.path.includes('P01-主文档.md')),
      hasOther: files.some(f => f.path.includes('P01-另一篇.md')),
    };
  })()`);
  check('工作区根已就绪', Array.isArray(prep.roots) && prep.roots.length >= 1, JSON.stringify(prep.roots));
  check('夹具已被扫描进工作区', prep.hasMain === true && prep.hasOther === true, `total=${prep.total}`);

  // ---- 打补丁：把真正会弹系统窗口的两个方法换成记录器 ----
  await evalJs(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    window.__p01 = { opened: [], revealed: [], orig: {} };
    window.__p01.orig.shellOpen = backend.shellOpen.bind(backend);
    window.__p01.orig.shellReveal = backend.shellReveal.bind(backend);
    backend.shellOpen = async (target, confirmed) => {
      window.__p01.opened.push({ target, confirmed: !!confirmed });
      return '（测试替身）已记录';
    };
    backend.shellReveal = async (path) => {
      window.__p01.revealed.push({ path });
      return '（测试替身）已记录';
    };
    return 1;
  })()`);

  // ---- 打开主文档 ----
  const openMain = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const d = await useDocStore.getState().open(${JSON.stringify(MAIN)});
    await new Promise(r => setTimeout(r, 700));
    return { path: d ? d.path : null, relPath: useDocStore.getState().relPath };
  })()`);
  check('主文档打开成功', openMain.path === MAIN, JSON.stringify(openMain));

  // ---- 链接分类：只看 class，不点击 ----
  const kinds = await evalJs(`(() => {
    const out = {};
    document.querySelectorAll('.doc a').forEach(a => {
      const label = (a.textContent || '').trim();
      out[label] = {
        href: a.getAttribute('href'),
        cls: a.className,
        title: a.getAttribute('title') || '',
      };
    });
    return out;
  })()`);

  check(
    '外链被标成 ↗ 外部链接',
    /(^|\\s)ext(\\s|$)/.test(kinds['示例站点']?.cls ?? ''),
    JSON.stringify(kinds['示例站点']),
  );
  check(
    '危险文件链接被标红并加 ⚠',
    /dangerous/.test(kinds['点我运行']?.cls ?? ''),
    JSON.stringify(kinds['点我运行']),
  );
  check(
    '普通文件链接只标 ext（不是危险色）',
    /(^|\\s)ext(\\s|$)/.test(kinds['readme']?.cls ?? '') &&
      !/dangerous/.test(kinds['readme']?.cls ?? ''),
    JSON.stringify(kinds['readme']),
  );
  check(
    '站内 md 链接被标成 internal',
    /internal/.test(kinds['另一篇']?.cls ?? ''),
    JSON.stringify(kinds['另一篇']),
  );
  check(
    '死链被划掉并给出提示',
    /missing/.test(kinds['不存在']?.cls ?? '') && (kinds['不存在']?.title ?? '').includes('不在工作区'),
    JSON.stringify(kinds['不存在']),
  );
  check(
    'javascript: 链接已被净化掉',
    !JSON.stringify(kinds).includes('javascript:'),
    kinds['别点']?.href ?? '(元素已被移除)',
  );

  // ---- 外链点击：只调 shellOpen，不跳页 ----
  const clickExt = await evalJs(`(async () => {
    const a = [...document.querySelectorAll('.doc a')].find(x => (x.textContent||'').trim() === '示例站点');
    const before = { url: location.href, opened: window.__p01.opened.length };
    a.click();
    await new Promise(r => setTimeout(r, 500));
    return {
      urlChanged: location.href !== before.url,
      opened: window.__p01.opened.slice(before.opened),
    };
  })()`);
  check('点外链没有把应用自己导航走', clickExt.urlChanged === false);
  check(
    '点外链交给系统浏览器',
    clickExt.opened.length === 1 && clickExt.opened[0].target === 'https://example.com/x',
    JSON.stringify(clickExt.opened),
  );

  // ---- 危险文件：必须先确认，取消则什么都不发生 ----
  const dangerClick = await evalJs(`(async () => {
    const a = [...document.querySelectorAll('.doc a')].find(x => (x.textContent||'').trim() === '点我运行');
    const before = window.__p01.opened.length;
    a.click();
    // 等确认框出现
    const t0 = Date.now();
    let modal = null;
    while (Date.now() - t0 < 6000) {
      const m = document.querySelector('.confirm-modal');
      if (m) { modal = m; break; }
      await new Promise(r => setTimeout(r, 100));
    }
    if (!modal) return { modal: false };
    const title = modal.querySelector('h3')?.textContent ?? '';
    const body = modal.querySelector('.m-body')?.textContent ?? '';
    const btns = [...modal.querySelectorAll('.m-foot button')].map(b => b.textContent);
    const openedWhileAsking = window.__p01.opened.slice(before);
    [...modal.querySelectorAll('.m-foot button')].find(b => b.textContent === '取消')?.click();
    await new Promise(r => setTimeout(r, 500));
    return {
      modal: true,
      danger: modal.classList.contains('danger'),
      title, body, btns,
      openedWhileAsking,
      stillOpen: !!document.querySelector('.confirm-modal'),
      openedAfterCancel: window.__p01.opened.slice(before),
    };
  })()`);
  check('点危险文件先弹确认框', dangerClick.modal === true, JSON.stringify(dangerClick).slice(0, 120));
  check('确认框是红色危险样式', dangerClick.danger === true);
  check('确认框说清是哪个文件', (dangerClick.body ?? '').includes('evil.bat'), dangerClick.body?.slice(0, 60));
  check(
    '确认框提到风险后果',
    /修改文件|执行任意命令/.test(dangerClick.body ?? ''),
    dangerClick.body?.slice(0, 80),
  );
  check(
    '没确认之前一次都没调系统打开',
    (dangerClick.openedWhileAsking ?? []).length === 0,
    JSON.stringify(dangerClick.openedWhileAsking),
  );
  check('取消后确认框关闭', dangerClick.stillOpen === false);
  check(
    '取消后依然没打开任何东西',
    (dangerClick.openedAfterCancel ?? []).length === 0,
    JSON.stringify(dangerClick.openedAfterCancel),
  );

  // ---- 危险文件：确认后才带 confirmed=true 重试 ----
  const dangerConfirm = await evalJs(`(async () => {
    const a = [...document.querySelectorAll('.doc a')].find(x => (x.textContent||'').trim() === '点我运行');
    const before = window.__p01.opened.length;
    a.click();
    const t0 = Date.now();
    let modal = null;
    while (Date.now() - t0 < 6000) {
      const m = document.querySelector('.confirm-modal');
      if (m) { modal = m; break; }
      await new Promise(r => setTimeout(r, 100));
    }
    if (!modal) return { modal: false };
    [...modal.querySelectorAll('.m-foot button')]
      .find(b => b.textContent === '我确认，用默认程序打开')?.click();
    await new Promise(r => setTimeout(r, 700));
    return { modal: true, opened: window.__p01.opened.slice(before) };
  })()`);
  check(
    '确认后带 confirmed=true 调用系统打开',
    dangerConfirm.opened?.length === 1 &&
      dangerConfirm.opened[0].confirmed === true &&
      dangerConfirm.opened[0].target.replace(/\\/g, '/').endsWith('evil.bat'),
    JSON.stringify(dangerConfirm.opened),
  );

  // ---- 普通文件：不弹框直接调系统打开 ----
  const txtClick = await evalJs(`(async () => {
    const a = [...document.querySelectorAll('.doc a')].find(x => (x.textContent||'').trim() === 'readme');
    const before = window.__p01.opened.length;
    a.click();
    await new Promise(r => setTimeout(r, 600));
    return {
      modal: !!document.querySelector('.confirm-modal'),
      opened: window.__p01.opened.slice(before),
    };
  })()`);
  check('普通文件不弹确认框', txtClick.modal === false);
  check(
    '普通文件直接交给系统打开',
    txtClick.opened.length === 1 &&
      txtClick.opened[0].confirmed === false &&
      txtClick.opened[0].target.replace(/\\/g, '/').endsWith('notes.txt'),
    JSON.stringify(txtClick.opened),
  );

  // ---- 后端的二次校验：没 confirmed 的危险文件一律拒绝 ----
  // 这一条走的是真 IPC，但一定抛错（不会真的跑起 .bat），所以安全。
  const backendGate = await evalJs(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const orig = window.__p01.orig.shellOpen;
    try {
      await orig(${JSON.stringify(BAT)}, false);
      return { ok: true, msg: '不该成功！' };
    } catch (e) {
      return {
        ok: false,
        code: e?.code ?? null,
        kind: e?.kind ?? null,
        message: String(e?.message ?? e),
      };
    }
  })()`);
  check(
    '后端自己也会拦住未确认的危险文件',
    backendGate.ok === false && backendGate.kind === 'dangerousFile',
    JSON.stringify(backendGate),
  );

  // ---- 越权路径：ScopeGuard 必须拒绝 ----
  const outside = await evalJs(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    const orig = window.__p01.orig.shellOpen;
    try {
      await orig('D:/Windows/System32/notepad.exe');
      return { refused: false };
    } catch (e) {
      return { refused: true, code: e?.code ?? null, message: String(e?.message ?? e) };
    }
  })()`);
  check(
    '工作区外的路径被 ScopeGuard 拒绝',
    outside.refused === true && /outside|工作区/.test(String(outside.message)),
    JSON.stringify(outside),
  );

  // ---- 站内 md：应用内打开，不调系统 ----
  const mdClick = await evalJs(`(async () => {
    const a = [...document.querySelectorAll('.doc a')].find(x => (x.textContent||'').trim() === '另一篇');
    const before = window.__p01.opened.length;
    a.click();
    await new Promise(r => setTimeout(r, 1200));
    const { useDocStore } = await import('/src/stores/doc.ts');
    return { docPath: useDocStore.getState().doc?.path ?? null, opened: window.__p01.opened.length - before };
  })()`);
  check('点站内 md 在应用里打开', mdClick.docPath === OTHER, JSON.stringify(mdClick));
  check('点站内 md 不惊动系统', mdClick.opened === 0);

  // ---- 目录链接：弹目录列表，不打开资源管理器 ----
  const dirClick = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(MAIN)});
    await new Promise(r => setTimeout(r, 900));
    const a = [...document.querySelectorAll('.doc a')].find(x => (x.textContent||'').trim() === '子目录');
    a.click();
    const t0 = Date.now();
    let modal = null;
    while (Date.now() - t0 < 6000) {
      const m = document.querySelector('.dir-modal');
      if (m) { modal = m; break; }
      await new Promise(r => setTimeout(r, 100));
    }
    if (!modal) return { modal: false };
    return {
      modal: true,
      path: modal.querySelector('.dir-path')?.textContent ?? '',
      items: [...modal.querySelectorAll('.dir-item__name')].map(n => n.textContent),
      revealed: window.__p01.revealed.length,
    };
  })()`);
  check('点目录链接弹出应用内目录列表', dirClick.modal === true, JSON.stringify(dirClick).slice(0, 120));
  check(
    '目录列表显示的是那个目录',
    (dirClick.path ?? '').replace(/\\/g, '/').endsWith('_p01check/子目录'),
    dirClick.path,
  );
  check('目录列表里有子目录里的文档', (dirClick.items ?? []).includes('P01-目录里的文档.md'), JSON.stringify(dirClick.items));
  check('目录列表没有擅自打开资源管理器', dirClick.revealed === 0);

  // ---- 目录列表里点一篇 → 应用内打开，弹窗关闭 ----
  const dirPick = await evalJs(`(async () => {
    const btn = [...document.querySelectorAll('.dir-modal .dir-item')]
      .find(b => (b.textContent||'').includes('P01-目录里的文档.md'));
    if (!btn) return { picked: false };
    btn.click();
    await new Promise(r => setTimeout(r, 1200));
    const { useDocStore } = await import('/src/stores/doc.ts');
    return {
      picked: true,
      docPath: useDocStore.getState().doc?.path ?? null,
      modalClosed: !document.querySelector('.dir-modal'),
    };
  })()`);
  check('目录列表里点文档能在应用内打开', dirPick.docPath === IN_SUB, JSON.stringify(dirPick));
  check('点完弹窗自动关闭', dirPick.modalClosed === true);

  // ---- 锚点链接：只滚动，不打开任何东西 ----
  const anchorClick = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    await useDocStore.getState().open(${JSON.stringify(MAIN)});
    await new Promise(r => setTimeout(r, 900));
    const sc = document.getElementById('doc-scroll');
    if (sc) sc.scrollTop = 0;
    await new Promise(r => setTimeout(r, 200));
    const a = [...document.querySelectorAll('.doc a')].find(x => (x.textContent||'').trim() === '跳到第二节');
    const before = window.__p01.opened.length;
    a.click();
    await new Promise(r => setTimeout(r, 1500));
    return {
      scrolled: (document.getElementById('doc-scroll')?.scrollTop ?? 0) > 50,
      scrollTop: Math.round(document.getElementById('doc-scroll')?.scrollTop ?? 0),
      opened: window.__p01.opened.length - before,
      section2: !!document.getElementById('第二节'),
    };
  })()`);
  check('锚点链接能滚到对应位置', anchorClick.scrolled === true, `scrollTop=${anchorClick.scrollTop}`);
  check('锚点链接不调用系统打开', anchorClick.opened === 0);

  // ---- 收尾：还原补丁，别把脏状态留给后面的套件 ----
  await evalJs(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    if (window.__p01?.orig) {
      backend.shellOpen = window.__p01.orig.shellOpen;
      backend.shellReveal = window.__p01.orig.shellReveal;
    }
    delete window.__p01;
    const { useDocStore } = await import('/src/stores/doc.ts');
    useDocStore.getState().close();
    return 1;
  })()`);

  if (exceptions.length) {
    check(
      '零 JS 异常',
      false,
      exceptions.slice(0, 3).join(' | ').slice(0, 400),
    );
  } else {
    check('零 JS 异常', true);
  }

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n===== P0-1 链接分流与系统打开: ${passed}/${results.length} 通过 =====`);
  // 先摘根再删目录：留着指向已删目录的根，下次启动会变成 missingRoots 幽灵根
  await evalJs(removeRootExpr(DIR)).catch(() => undefined);
  ws.close();
  process.exit(passed === results.length ? 0 : 1);
}

main()
  .catch((e) => {
    console.error('运行失败:', e);
    process.exit(1);
  })
  .finally(() => {
    sweep(DIR);
    setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref();
  });
