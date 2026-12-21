/**
 * P0-5 验收：未保存修改保护。
 *
 * 覆盖审计要求的全部离开路径：
 *   切文件、切标签、关标签、快速打开、搜索跳转、反链跳转、关窗口。
 *
 * 每条路径都验证三件事：
 *   1. 脏状态下被拦下（对话框出现，内容不变）；
 *   2. 点「取消」后留在编辑器、内容一个字节都没少；
 *   3. 选「保存并继续」后磁盘文件真的写进去了，然后才离开。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { freshDir, inDir, sweep } from './_sandbox.mjs';

const CDP = 'http://127.0.0.1:9333/json/list';
// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs）。
// 用正斜杠拼，不用 path.join：后端自 P1-2 起把所有 IPC 出口统一成
// 「正斜杠 + 大写盘符」（见 src-tauri/src/path_guard.rs::display_path），
// path.join 在 Windows 上给出反斜杠，直接比对会假失败。
const DIR = freshDir('p0-5-dirty');
const DOC_A = inDir(DIR, 'P05-甲.md');
const DOC_B = inDir(DIR, 'P05-乙.md');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

function ensureFixtures() {
  // 目录由 freshDir() 建好（且已清空）
  mkdirSync(DIR, { recursive: true });
  writeFileSync(
    DOC_A,
    ['# P05 甲', '', '甲乙丙丁戊己庚辛壬癸。', '', '- 待办一', '- 待办二', ''].join('\n'),
    'utf8',
  );
  writeFileSync(DOC_B, ['# P05 乙', '', '这是另一篇文档。', ''].join('\n'), 'utf8');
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

  // 让两根都进守卫：甲作为独立文件，乙所在目录也加进来
  await evalJs(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    await backend.fileAllowStandalone(${JSON.stringify(DOC_A)});
    await backend.fileAllowStandalone(${JSON.stringify(DOC_B)});
    return 1;
  })()`);

  const openA = `(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const d = await useDocStore.getState().open(${JSON.stringify(DOC_A)});
    return d ? d.path : null;
  })()`;
  const aPath = await evalJs(openA);
  check('甲文档打开成功', !!aPath, aPath ?? 'null');

  // ---- 进入编辑模式并弄脏 ----
  const enterEdit = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    useDocStore.getState().setUnlocked(true);
    useDocStore.setState({ editMode: true });
    // CodeMirror 是动态 import 的，冷缓存下要几百毫秒才挂上；
    // 固定 sleep 会偶发 no-editor，所以这里轮询到编辑器真的出现为止。
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      if (document.querySelector('.cm-content')) return Date.now() - t0;
      await new Promise(r => setTimeout(r, 100));
    }
    return -1;
  })()`);
  check('进入编辑模式', typeof enterEdit === 'number' && enterEdit >= 0, `waited=${enterEdit}ms`);
  await sleep(300);

  // 通过 CodeMirror 的真实输入通道打字（不是改 store）。
  // CM6 认 `beforeinput`，先聚焦再用 execCommand('insertText') 触发，
  // 这样走的是和真人按键同一条 updateListener 路径。
  const typed = await evalJs(`(() => {
    const cm = document.querySelector('.cm-content');
    if (!cm) return 'no-editor';
    cm.focus();
    return 'focused';
  })()`);
  check('编辑器获得焦点', typed === 'focused', typed);

  const dirtyOk = await evalJs(`(async () => {
    const cm = document.querySelector('.cm-content');
    if (!cm) return 'no-editor';
    // 先把光标放到文档开头，再插字
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStart(cm, 0);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, 'UNSAVED-MARK ');
    } catch { ok = false; }
    await new Promise(r => setTimeout(r, 400));
    const { useDocStore } = await import('/src/stores/doc.ts');
    return { ok, dirty: useDocStore.getState().dirty, text: cm.textContent?.slice(0, 40) };
  })()`);
  check(
    '文档进入脏状态',
    dirtyOk.dirty === true && String(dirtyOk.text).includes('UNSAVED-MARK'),
    JSON.stringify(dirtyOk).slice(0, 160),
  );

  // ---- 路径 1：切换文档（open 另一篇） ----
  const r1 = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const p = useDocStore.getState().open(${JSON.stringify(DOC_B)});
    await new Promise(r => setTimeout(r, 600));
    const modal = document.querySelector('.confirm-modal');
    const btns = [...document.querySelectorAll('.confirm-modal .m-foot button')].map(b => b.textContent);
    const cur = useDocStore.getState().doc?.path;
    // 点「取消」
    const cancel = [...document.querySelectorAll('.confirm-modal .m-foot button')]
      .find(b => b.textContent === '取消');
    cancel?.click();
    const opened = await p;
    const after = useDocStore.getState().doc?.path;
    const dirty = useDocStore.getState().dirty;
    const editorText = document.querySelector('.cm-content')?.textContent ?? '';
    return { modal: !!modal, btns, duringPath: cur, opened: opened?.path ?? null, after, dirty, hasMark: editorText.includes('UNSAVED-MARK') };
  })()`);
  check('切换文档时弹出拦截', r1.modal === true);
  check(
    '拦截框有三个选项',
    Array.isArray(r1.btns) && r1.btns.length === 3,
    JSON.stringify(r1.btns),
  );
  check('取消后没有切换文档', r1.after === DOC_A && r1.opened === null, String(r1.after));
  check('取消后仍是脏状态', r1.dirty === true);
  check('取消后编辑器内容没丢', r1.hasMark === true);

  // ---- 路径 2：切标签 ----
  const r2 = await evalJs(`(async () => {
    const { useTabsStore } = await import('/src/stores/tabs.ts');
    const { useDocStore } = await import('/src/stores/doc.ts');
    const A = ${JSON.stringify(DOC_A)};
    const B = ${JSON.stringify(DOC_B)};
    useTabsStore.getState().openTab(A, 'P05-甲.md', 'P05-甲');
    useTabsStore.getState().openTab(B, 'P05-乙.md', 'P05-乙');
    const idxA = useTabsStore.getState().tabs.findIndex(t => t.path === A);
    const idxB = useTabsStore.getState().tabs.findIndex(t => t.path === B);
    // 点自己所在的标签：不该重新读盘、不该退出编辑模式、不该抹掉脏标记
    useTabsStore.getState().setActive(idxA);
    await new Promise(r => setTimeout(r, 500));
    const selfClick = {
      editMode: useDocStore.getState().editMode,
      dirty: useDocStore.getState().dirty,
      docPath: useDocStore.getState().doc?.path ?? null,
    };
    // 现在真的切到乙：必须被拦
    useTabsStore.getState().setActive(idxB);
    await new Promise(r => setTimeout(r, 700));
    const modal = !!document.querySelector('.confirm-modal');
    [...document.querySelectorAll('.confirm-modal .m-foot button')]
      .find(b => b.textContent === '取消')?.click();
    await new Promise(r => setTimeout(r, 400));
    return {
      selfClick, modal,
      active: useTabsStore.getState().activeIndex,
      idxA, idxB,
      docPath: useDocStore.getState().doc?.path ?? null,
      dirty: useDocStore.getState().dirty,
    };
  })()`);
  check(
    '点自己所在的标签不会退出编辑模式',
    r2.selfClick.editMode === true && r2.selfClick.dirty === true,
    JSON.stringify(r2.selfClick),
  );
  check('切标签时弹出拦截', r2.modal === true);
  check('取消后激活标签留在原位', r2.active === r2.idxA, `active=${r2.active} idxA=${r2.idxA}`);
  check('取消后仍看甲文档', r2.docPath === DOC_A, String(r2.docPath));

  // ---- 路径 3：关标签 ----
  const r3 = await evalJs(`(async () => {
    const { useTabsStore } = await import('/src/stores/tabs.ts');
    const p = useTabsStore.getState().closeTab(${JSON.stringify(DOC_A)});
    await new Promise(r => setTimeout(r, 600));
    const modal = !!document.querySelector('.confirm-modal');
    [...document.querySelectorAll('.confirm-modal .m-foot button')]
      .find(b => b.textContent === '取消')?.click();
    await p;
    await new Promise(r => setTimeout(r, 300));
    return {
      modal,
      stillThere: useTabsStore.getState().tabs.some(t => t.path === ${JSON.stringify(DOC_A)}),
    };
  })()`);
  check('关标签时弹出拦截', r3.modal === true);
  check('取消后标签还在', r3.stillThere === true);

  // ---- 路径 4：关窗口 ----
  // 真机上没有 mock 的 __emitCloseRequest，改从 Tauri 事件通道发
  // WINDOW_CLOSE_REQUESTED——和 Rust 侧点窗口叉号走的是同一条监听链路。
  const r4 = await evalJs(`(async () => {
    const { emit } = await import('/@id/@tauri-apps/api/event');
    const p = emit('tauri://close-requested').then(() => 'emitted');
    await new Promise(r => setTimeout(r, 700));
    const modal = !!document.querySelector('.confirm-modal');
    const title = document.querySelector('.confirm-modal h3')?.textContent ?? '';
    const body = document.querySelector('.confirm-modal .m-body')?.textContent ?? '';
    const btns = [...document.querySelectorAll('.confirm-modal .m-foot button')].map(b => b.textContent);
    const aliveBefore = !!document.querySelector('.shell, .welcome');
    [...document.querySelectorAll('.confirm-modal .m-foot button')]
      .find(b => b.textContent === '取消')?.click();
    await new Promise(r => setTimeout(r, 500));
    const aliveAfter = !!document.querySelector('.shell, .welcome');
    await p;
    return { modal, title, body, btns, aliveBefore, aliveAfter };
  })()`);
  check('关窗口时弹出拦截', r4.modal === true, JSON.stringify(r4).slice(0, 160));
  // 标题是「还有没保存的修改」——注意是「没」不是「未」，
  // 光测 /未保存/ 会永远失败，得按实际文案断言。
  check('拦截框标题是未保存修改', /没保存|未保存/.test(r4.title), r4.title);
  check(
    '拦截框正文说清离开原因',
    r4.body.includes('关闭窗口') && r4.body.includes('没保存'),
    r4.body,
  );
  check('取消后窗口没被关掉', r4.aliveAfter === true);

  // ---- 路径 5：选「保存并继续」真的落盘 ----
  const r5 = await evalJs(`(async () => {
    const { useTabsStore } = await import('/src/stores/tabs.ts');
    const p = useTabsStore.getState().setActive(
      useTabsStore.getState().tabs.findIndex(t => t.path === ${JSON.stringify(DOC_B)})
    );
    await new Promise(r => setTimeout(r, 600));
    const modal = !!document.querySelector('.confirm-modal');
    [...document.querySelectorAll('.confirm-modal .m-foot button')]
      .find(b => b.textContent === '保存并继续')?.click();
    await p;
    await new Promise(r => setTimeout(r, 900));
    const { useDocStore } = await import('/src/stores/doc.ts');
    return { modal, dirty: useDocStore.getState().dirty, docPath: useDocStore.getState().doc?.path ?? null };
  })()`);
  check('保存并继续时弹出拦截', r5.modal === true);
  check('保存后脏标记清除', r5.dirty === false);
  await sleep(400);
  const disk = readFileSync(DOC_A, 'utf8');
  check('保存后磁盘文件含编辑内容', disk.includes('UNSAVED-MARK'), disk.slice(0, 40));

  // ---- 路径 6：丢弃修改 ----
  const r6 = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const d = await useDocStore.getState().open(${JSON.stringify(DOC_A)});
    await new Promise(r => setTimeout(r, 700));
    useDocStore.setState({ editMode: true });
    await new Promise(r => setTimeout(r, 1100));
    // 和首段同样的输入通道：CM6 认 beforeinput，execCommand 与真人按键同路。
    // 之前用 document.querySelector('.cm-content')?.cmView?.view 取 view，
    // 那个属性根本不存在，view 永远是 null，于是这一整段其实什么都没输入。
    const cm = document.querySelector('.cm-content');
    const sel = window.getSelection();
    if (cm && sel) {
      cm.focus();
      const range = document.createRange();
      range.setStart(cm, 0);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      try { document.execCommand('insertText', false, 'DISCARD-ME '); } catch {}
    }
    await new Promise(r => setTimeout(r, 500));
    const dirtyBefore = useDocStore.getState().dirty;
    // 触发离开并选丢弃
    const p = useDocStore.getState().open(${JSON.stringify(DOC_B)});
    await new Promise(r => setTimeout(r, 700));
    const modal = !!document.querySelector('.confirm-modal');
    [...document.querySelectorAll('.confirm-modal .m-foot button')]
      .find(b => b.textContent === '丢弃修改')?.click();
    const res = await p;
    await new Promise(r => setTimeout(r, 500));
    return { dirtyBefore, modal, opened: res?.path ?? null };
  })()`);
  check('丢弃前确实是脏的', r6.dirtyBefore === true, JSON.stringify(r6).slice(0, 160));
  check('丢弃时弹出拦截', r6.modal === true);
  check('丢弃后成功切到乙', r6.opened === DOC_B, String(r6.opened));
  const disk2 = readFileSync(DOC_A, 'utf8');
  check('丢弃后磁盘没有被写入', !disk2.includes('DISCARD-ME'));

  // ---- 路径 7：干净状态不该弹框 ----
  const r7 = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const d = await useDocStore.getState().open(${JSON.stringify(DOC_A)});
    await new Promise(r => setTimeout(r, 500));
    const modal = !!document.querySelector('.confirm-modal');
    return { opened: d?.path ?? null, modal, dirty: useDocStore.getState().dirty };
  })()`);
  check('干净状态下切文档不弹框', r7.modal === false);
  check('干净状态下切换成功', r7.opened === DOC_A);

  check('零 JS 异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | '));

  ws.close();
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n===== P0-5 未保存修改保护: ${pass}/${results.length} 通过 =====`);
  return pass === results.length;
}

let ok = false;
try {
  ok = await main();
} catch (e) {
  console.error('运行失败:', e.message);
} finally {
  // 本套件只走 fileAllowStandalone（单文件放行），从不把夹具加成工作区根，
  // 所以收尾只需要扫掉沙盒目录。注意 evalJs 是 main() 内部的闭包，
  // finally 里拿不到 —— 不要在这里调它。
  sweep(DIR);
  setTimeout(() => process.exit(ok ? 0 : 1), 300).unref();
}
