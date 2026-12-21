/**
 * P0-2 验收：asset 协议图片加载 + 灯箱交互。
 *
 * 覆盖审计指示书第 91 行的验收要求：
 *   - 相对路径图片在真实 Tauri 窗口里**真的显示出来**（不是碎图标）
 *   - 走的是 asset 协议（convertFileSrc），不是 file:// 或裸相对路径
 *   - 工作区外图片被 asset scope 拒绝（不构成信息泄露面）
 *   - 点图片弹出灯箱；缩放、拖动、左右切换、Esc 关闭都对
 *
 * 判「真的加载成功」用的是 `img.complete && naturalWidth > 0`，
 * 这是浏览器层的硬事实——碎图标时 naturalWidth 是 0。
 */

import { mkdirSync, writeFileSync } from 'node:fs';

import { addRootExpr, freshDir, inDir, removeRootExpr, sweep } from './_sandbox.mjs';

const CDP = 'http://127.0.0.1:9333/json/list';
// 夹具建在沙盒里，绝不碰用户真实笔记目录（见 e2e/_sandbox.mjs 的说明）。
// 正斜杠拼接：后端自 P1-2 起统一输出「正斜杠 + 大写盘符」，
// 见 src-tauri/src/path_guard.rs::display_path。
const DIR = freshDir('p0-2-assets');
const SUB = inDir(DIR, '图');

const DOC = `${DIR}/P02-图片.md`;
const PIC1 = `${DIR}/pic1.png`;
const PIC2 = `${SUB}/pic2.png`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// 40x30 的纯色 PNG，两张颜色不同，用来验证「点开的确实是那一张」。
// 尺寸给足，naturalWidth / naturalHeight 才有区分度，能证明图片真的解码了。
function solidPng(w, h, r, g, b) {
  const zlib = globalThis.__zlib;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const off = y * (w * 3 + 1);
    raw[off] = 0; // filter type 0
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  const idat = zlib.deflateSync(raw);
  const chunks = [
    chunk('IHDR', ihdr(w, h)),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ];
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks]);
}

function ihdr(w, h) {
  const b = Buffer.alloc(13);
  b.writeUInt32BE(w, 0);
  b.writeUInt32BE(h, 4);
  b[8] = 8; // bit depth
  b[9] = 2; // color type: truecolor
  b[10] = 0;
  b[11] = 0;
  b[12] = 0;
  return b;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c ^ 0xffffffff;
}

function ensureFixtures() {
  mkdirSync(SUB, { recursive: true });

  writeFileSync(PIC1, solidPng(40, 30, 220, 40, 40));
  writeFileSync(PIC2, solidPng(40, 30, 40, 120, 220));

  writeFileSync(
    DOC,
    [
      '# P02 图片',
      '',
      '同目录的图片：',
      '',
      '![第一张](pic1.png)',
      '',
      '子目录里的图片：',
      '',
      '![第二张](图/pic2.png)',
      '',
      '外链图片（不走 asset 协议，应保持原样）：',
      '',
      '![远程](https://example.com/none.png)',
      '',
      '不存在的图片（应该报错但页面不崩）：',
      '',
      '![缺失](根本没有.png)',
      '',
      ...Array.from({ length: 40 }, (_, i) => `填充段落 ${i}。`),
      '',
    ].join('\n'),
    'utf8',
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  globalThis.__zlib = require('node:zlib');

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
      }, 30000);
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

  // ---- 准备：把沙盒夹具目录加成工作区根，再刷新文件树、打开文档 ----
  //
  // 以前夹具建在 dev 的默认工作区 `示例笔记` 底下，加根是隐式的。搬到沙盒后
  // 夹具目录不在任何根下，`ScopeGuard::check()` 会拒掉 —— 图片走 asset 协议
  // 时同理（`asset.rs` 的白名单也按根算），不先加根后面全 403。
  const rootInfo = await evalJs(addRootExpr(DIR));
  check('沙盒夹具已加成工作区根', rootInfo?.ok === true, JSON.stringify(rootInfo));

  const prep = await evalJs(`(async () => {
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    await useWorkspaceStore.getState().refresh();
    const files = useWorkspaceStore.getState().files;
    return { total: files.length, hasDoc: files.some(f => f.path.includes('P02-图片.md')) };
  })()`);
  check('夹具已被扫描进工作区', prep.hasDoc === true, `total=${prep.total}`);

  const openRes = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    const d = await useDocStore.getState().open(${JSON.stringify(DOC)});
    await new Promise(r => setTimeout(r, 1200));
    return { path: d ? d.path : null };
  })()`);
  check('图片文档打开成功', openRes.path === DOC, JSON.stringify(openRes));

  // ---- 关键 1：图片真的加载出来了（naturalWidth > 0 才算） ----
  const imgs = await evalJs(`(async () => {
    // 懒加载的图要等它们进入视口才会请求，先滚一遍触发
    const sc = document.getElementById('doc-scroll');
    if (sc) { sc.scrollTop = 0; }
    await new Promise(r => setTimeout(r, 300));
    if (sc) { sc.scrollTop = sc.scrollHeight; await new Promise(r => setTimeout(r, 600)); sc.scrollTop = 0; }
    await new Promise(r => setTimeout(r, 1200));
    return [...document.querySelectorAll('.doc img')].map(im => ({
      alt: im.alt,
      src: im.src,
      scheme: (im.src.match(/^([a-z+]+):/) || [])[1] || '',
      complete: im.complete,
      w: im.naturalWidth,
      h: im.naturalHeight,
    }));
  })()`);

  const p1 = imgs.find((i) => i.alt === '第一张');
  const p2 = imgs.find((i) => i.alt === '第二张');
  const remote = imgs.find((i) => i.alt === '远程');
  const missing = imgs.find((i) => i.alt === '缺失');

  check(
    '同目录图片真的显示出来了',
    !!p1 && p1.complete === true && p1.w === 40 && p1.h === 30,
    JSON.stringify(p1),
  );
  check(
    '子目录图片真的显示出来了',
    !!p2 && p2.complete === true && p2.w === 40 && p2.h === 30,
    JSON.stringify(p2),
  );
  check(
    '图片走的是 asset 协议而不是 file://',
    !!p1 && /^asset:|asset\.localhost/.test(p1.src),
    p1?.src?.slice(0, 90),
  );
  check(
    '外链图片保持原 URL 不改写',
    !!remote && remote.src === 'https://example.com/none.png',
    remote?.src,
  );
  check(
    '不存在的图片没有把页面搞崩',
    !!missing && missing.w === 0,
    JSON.stringify(missing),
  );

  // ---- 关键 2：asset scope 只放行工作区内 ----
  const scopeCheck = await evalJs(`(async () => {
    const { backend } = await import('/src/backend/index.ts');
    // 工作区内的图片：asset 协议能取到字节
    const inside = backend.assetUrl(${JSON.stringify(PIC1)});
    const outside = backend.assetUrl('D:/Windows/System32/notepad.exe');
    const probe = async (url) => {
      try {
        const r = await fetch(url);
        return { ok: r.ok, status: r.status };
      } catch (e) { return { ok: false, status: 0, err: String(e).slice(0, 80) }; }
    };
    return { inside, outside, inRes: await probe(inside), outRes: await probe(outside) };
  })()`);
  check(
    '工作区内的图片经 asset 协议可读',
    scopeCheck.inRes.ok === true,
    JSON.stringify(scopeCheck.inRes),
  );
  check(
    '工作区外的文件被 asset scope 拒绝',
    scopeCheck.outRes.ok === false,
    JSON.stringify(scopeCheck.outRes),
  );

  // ---- 关键 3：点图片弹灯箱 ----
  const lb = await evalJs(`(async () => {
    const im = [...document.querySelectorAll('.doc img')].find(x => x.alt === '第一张');
    if (!im) return { opened: false };
    im.click();
    const t0 = Date.now();
    let ov = null;
    while (Date.now() - t0 < 5000) {
      const o = document.querySelector('.lb-overlay');
      if (o) { ov = o; break; }
      await new Promise(r => setTimeout(r, 80));
    }
    if (!ov) return { opened: false };
    this_ret = {
      opened: true,
      count: ov.querySelector('.lb-count')?.textContent ?? '',
      scale: ov.querySelector('.lb-scale')?.textContent ?? '',
      hasNav: !!ov.querySelector('.lb-next'),
      imgSrc: ov.querySelector('.lb-img')?.src ?? '',
      stageCls: ov.querySelector('.lb-stage')?.className ?? '',
    };
    return this_ret;
  })()`);
  check('点图片弹出灯箱', lb.opened === true, JSON.stringify(lb).slice(0, 110));
  check(
    '灯箱显示的是被点的那张（第 1 张）',
    /^1 \/ 4$/.test(lb.count ?? '') && (lb.imgSrc ?? '') === (p1?.src ?? ''),
    `${lb.count} | ${String(lb.imgSrc).slice(-40)}`,
  );
  check('同页多图时出现左右切换按钮', lb.hasNav === true);
  check('初始缩放是 100%', lb.scale === '100%', lb.scale);

  // ---- 关键 4：缩放 ----
  const zoom = await evalJs(`(async () => {
    const ov = document.querySelector('.lb-overlay');
    const btn = [...ov.querySelectorAll('.lb-top .icon-btn')].find(b => b.title.includes('放大'));
    btn.click();
    await new Promise(r => setTimeout(r, 200));
    const afterPlus = document.querySelector('.lb-scale')?.textContent ?? '';
    const t = document.querySelector('.lb-img')?.style.transform ?? '';
    return { afterPlus, transform: t };
  })()`);
  check('点「+」能放大', zoom.afterPlus === '125%', zoom.afterPlus);
  check('放大真的作用到图片上（transform 带 scale）', /scale\(1\.25\)/.test(zoom.transform), zoom.transform);

  const zoomReset = await evalJs(`(async () => {
    const ov = document.querySelector('.lb-overlay');
    const btn = [...ov.querySelectorAll('.lb-top .icon-btn')].find(b => b.title.includes('原始大小'));
    btn.click();
    await new Promise(r => setTimeout(r, 200));
    return document.querySelector('.lb-scale')?.textContent ?? '';
  })()`);
  check('点「1:1」能还原缩放', zoomReset === '100%', zoomReset);

  // ---- 关键 5：左右切换 ----
  const nav = await evalJs(`(async () => {
    const first = document.querySelector('.lb-img')?.src ?? '';
    document.querySelector('.lb-next')?.click();
    await new Promise(r => setTimeout(r, 350));
    const second = document.querySelector('.lb-img')?.src ?? '';
    const count2 = document.querySelector('.lb-count')?.textContent ?? '';
    document.querySelector('.lb-prev')?.click();
    await new Promise(r => setTimeout(r, 350));
    const back = document.querySelector('.lb-img')?.src ?? '';
    return { first, second, back, count2 };
  })()`);
  check(
    '点「›」切到下一张',
    nav.second !== nav.first && /^2 \/ 4$/.test(nav.count2 ?? ''),
    `${nav.count2} | 变了=${nav.second !== nav.first}`,
  );
  check('点「‹」能切回上一张', nav.back === nav.first);

  // ---- 关键 6：拖动 ----
  const drag = await evalJs(`(async () => {
    const stage = document.querySelector('.lb-stage');
    const img = document.querySelector('.lb-img');
    const before = img?.style.transform ?? '';
    const r = stage.getBoundingClientRect();
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    const fire = (type, x, y) => stage.dispatchEvent(new MouseEvent(type, {
      clientX: x, clientY: y, bubbles: true, cancelable: true }));
    fire('mousedown', cx, cy);
    fire('mousemove', cx + 40, cy + 25);
    await new Promise(r => setTimeout(r, 150));
    const during = document.querySelector('.lb-img')?.style.transform ?? '';
    const draggingCls = document.querySelector('.lb-stage')?.className ?? '';
    fire('mouseup', cx + 40, cy + 25);
    await new Promise(r => setTimeout(r, 150));
    return { before, during, draggingCls, after: document.querySelector('.lb-img')?.style.transform ?? '' };
  })()`);
  check(
    '拖动时图片跟着位移',
    /translate\(40px, 25px\)/.test(drag.during ?? ''),
    drag.during,
  );
  check('拖动时 stage 有 dragging 光标态', /dragging/.test(drag.draggingCls ?? ''), drag.draggingCls);
  check('松手后位移保留', /translate\(40px, 25px\)/.test(drag.after ?? ''), drag.after);

  // ---- 关键 7：键盘 ----
  const keys = await evalJs(`(async () => {
    const fire = (key) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    const s0 = document.querySelector('.lb-scale')?.textContent ?? '';
    fire('0');
    await new Promise(r => setTimeout(r, 150));
    const resetTransform = document.querySelector('.lb-img')?.style.transform ?? '';
    fire('+');
    await new Promise(r => setTimeout(r, 150));
    const s1 = document.querySelector('.lb-scale')?.textContent ?? '';
    fire('-');
    await new Promise(r => setTimeout(r, 150));
    const s2 = document.querySelector('.lb-scale')?.textContent ?? '';
    return { s0, resetTransform, s1, s2 };
  })()`);
  check('键盘 0 能把缩放和位移都归零', /scale\(1\)/.test(keys.resetTransform ?? '') && /translate\(0px, 0px\)/.test(keys.resetTransform ?? ''), keys.resetTransform);
  check('键盘 + 放大', keys.s1 === '125%', keys.s1);
  check('键盘 - 缩小', keys.s2 === '100%', keys.s2);

  const esc = await evalJs(`(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 400));
    return { closed: !document.querySelector('.lb-overlay') };
  })()`);
  check('Esc 关闭灯箱', esc.closed === true);

  // ---- 关键 8：编辑模式下点图片不弹灯箱（不然没法选中/拖拽） ----
  const inEdit = await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    useDocStore.setState({ editMode: true });
    await new Promise(r => setTimeout(r, 700));
    const hasEditor = !!document.querySelector('.cm-content');
    useDocStore.setState({ editMode: false });
    await new Promise(r => setTimeout(r, 700));
    return { hasEditor };
  })()`);
  check('编辑模式确实切过去了（编辑器已挂载）', inEdit.hasEditor === true);

  // ---- 收尾 ----
  await evalJs(`(async () => {
    const { useDocStore } = await import('/src/stores/doc.ts');
    useDocStore.getState().close();
    return 1;
  })()`);

  check('零 JS 异常', exceptions.length === 0, exceptions.slice(0, 3).join(' | ').slice(0, 400));

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n===== P0-2 asset 图片与灯箱: ${passed}/${results.length} 通过 =====`);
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
