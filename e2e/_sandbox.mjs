/**
 * E2E 沙盒工具 —— 零污染铁律的唯一入口。
 *
 * 为什么需要它：
 *   2026-11-17 18:00:39，`e2e/m4-tasks-ann.mjs` 直接打开用户真实笔记
 *   `D:\sample\notes\学习路线_从零到面试_20261113.md`，
 *   勾选了里面一个待办。虽然随即还原了内容，但 mtime 被改、
 *   还留下了备份文件。第二轮审计因此定了铁律：
 *   **会写盘的测试只允许在临时沙盒目录（复制样本）与独立临时用户数据目录里跑**，
 *   严禁对 `D:/sample/notes` 做任何写测试。
 *
 * 于是所有会写盘的 E2E 一律走这里：夹具建在 `D:/sample/_e2e/<名字>`，
 * 与用户笔记目录毫无关系，跑完整棵目录删掉。
 *
 * 路径约定（踩过多次，别改成 `node:path` 的 join）：
 *   `src-tauri/src/path_guard.rs::display_path` 让所有 IPC 出口统一成
 *   「正斜杠 + 大写盘符」的 `D:/...`。node 的 `path.join` 在 Windows 上给出
 *   反斜杠，拿去和后端返回值比较永远不相等 —— 表现为「夹具明明在，
 *   断言却全 FAIL」。本文件里所有路径一律手写正斜杠。
 *
 * 用法：
 *   import { freshDir, inDir, sweep, addRootExpr, removeRootExpr } from './_sandbox.mjs';
 *   const DIR = freshDir('m5');              // D:/sample/_e2e/m5
 *   const FILE = inDir(DIR, '用例.md');      // D:/sample/_e2e/m5/用例.md
 *   await ev(addRootExpr(DIR));              // 把沙盒目录加成工作区根（脚本会自己删）
 *   ...
 *   await ev(removeRootExpr(DIR));           // 先把根摘掉
 *   sweep(DIR);                              // 再删目录
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

/** 沙盒根：与用户笔记目录 `D:/sample/notes` 完全无关 */
export const SANDBOX_ROOT = 'D:/sample/_e2e';

/**
 * 准备一个干净的沙盒子目录，返回绝对路径（正斜杠）。
 *
 * 每次都先删再建：上一次跑到一半被打断会留下半残目录，
 * 残留的短文件会被别的全库回归脚本当成「渲染不完整」的坏样本。
 */
export function freshDir(name) {
  const dir = `${SANDBOX_ROOT}/${name}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 沙盒子目录里的路径，正斜杠拼接 */
export function inDir(dir, rel) {
  const clean = String(rel ?? '').replace(/^[\\/]+/, '');
  return `${dir}/${clean}`;
}

/**
 * 把真实文件复制进沙盒（**只读源，绝不写源**）。
 *
 * 需要「一份看起来像真实笔记的样本」时用这个，不要拿真笔记当夹具：
 * 真笔记被写一次就是事故。
 */
export function copyFrom(realPath, destDir, destName) {
  const name = destName ?? String(realPath).split(/[\\/]/).pop();
  const dest = inDir(destDir, name);
  mkdirSync(destDir, { recursive: true });
  writeFileSync(dest, readFileSync(realPath), 'utf8');
  return dest;
}

/** 往沙盒里写一个 utf8 文本夹具，返回路径 */
export function writeFixture(path, text) {
  writeFileSync(path, text, 'utf8');
  return path;
}

/** 删掉沙盒目录（目录被 WebView 短暂占用时忽略，下次开跑会先清一遍） */
export function sweep(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 占用/权限问题不该影响测试结论：下次 freshDir 会再来一次 */
  }
}

/**
 * 页面内代码共用的路径归一（反斜杠用 fromCharCode 拼，避开多层模板转义）。
 *
 * 这整段会被塞进 `Runtime.evaluate` 的表达式里，`\\\\` 这种写法
 * 经过「JS 模板 → 字符串 → 页面源码」三层后极易数错反斜杠个数，
 * 之前 m8-n04 就因为反斜杠数错把 `$$` 变成了空匹配。
 */
const PAGE_NORM = `const BACKSLASH = String.fromCharCode(92);
    const normPath = (s) => {
      let t = String(s ?? '').split(BACKSLASH).join('/');
      while (t.length > 1 && t.endsWith('/')) t = t.slice(0, -1);
      return t.toLowerCase();
    };`;

/**
 * 生成「把沙盒目录加成工作区根并刷新」的页面内表达式。
 *
 * 为什么必须加根：这些套件要么靠文件树点开夹具、要么让后端 `doc_read`
 * 通过 ScopeGuard，两者都要求夹具在某个根目录下（或先
 * `file_allow_standalone`）。沙盒目录是个真实存在的目录，加根完全合法。
 *
 * 传 `confirm = true` 是为了跳过「大目录三选一」——
 * 沙盒里只有几个夹具文件，不需要那层防护。
 */
export function addRootExpr(dir) {
  return `(async () => {
    ${PAGE_NORM}
    const want = ${JSON.stringify(dir)};
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    const st = useWorkspaceStore.getState();
    const had = st.roots.some((r) => normPath(r.path) === normPath(want));
    let err = null;
    if (!had) {
      try {
        await st.addRootByPath(want, true);
      } catch (e) {
        err = String(e && e.message ? e.message : e);
      }
    }
    await useWorkspaceStore.getState().refresh();
    const s2 = useWorkspaceStore.getState();
    return {
      ok: s2.roots.some((r) => normPath(r.path) === normPath(want)),
      added: !had,
      err,
      roots: s2.roots.map((r) => r.path),
      activePath: s2.roots.find((r) => r.id === s2.activeRootId)?.path ?? null,
      files: s2.files.length,
    };
  })()`;
}

/**
 * 生成「把沙盒目录的根摘掉」的页面内表达式。
 *
 * 必须在 `sweep()` 之前调用：留着指向已删目录的根，下次启动
 * `init()` 会把它记成 missingRoots，界面上还会出现幽灵根。
 */
export function removeRootExpr(dir) {
  return `(async () => {
    ${PAGE_NORM}
    const want = ${JSON.stringify(dir)};
    const { useWorkspaceStore } = await import('/src/stores/workspace.ts');
    const { backend } = await import('/src/backend/index.ts');
    const roots = await backend.rootList();
    const doomed = roots.filter((r) => normPath(r.path) === normPath(want));
    for (const r of doomed) {
      try {
        await backend.rootRemove(r.id);
      } catch {
        /* 已经不在列表里了就无所谓 */
      }
    }
    await useWorkspaceStore.getState().init();
    const left = await backend.rootList();
    return { removed: doomed.length, roots: left.map((r) => r.path) };
  })()`;
}
