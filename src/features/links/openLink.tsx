/**
 * 系统打开 / 链接分流（P0-1，架构文档 §F06）。
 *
 * 这一层解决三件事：
 *   1. **危险扩展名二次确认**：后端在 `confirmed != true` 时会拒绝并返回
 *      `needs_confirm`，前端必须先弹一个红字警告框，用户确认后再带
 *      `confirmed=true` 重试。判定以后端为准（`src-tauri/src/shell.rs`
 *      的 `DANGEROUS_EXTS` 才是权威名单），前端只用 `shellExtInfo` 决定
 *      文案要不要吓人一点。
 *   2. **统一错误提示**：所有打开动作都走 `runOpen`，失败给 toast。
 *   3. **目录链接**：不做系统打开，而是列出该目录下的 md 供跳转。
 */

import { joinPath } from '@/app/paths';
import { backend, toBackendError } from '@/backend';
import { toast } from '@/components/toast';
import { confirm } from '@/components/confirm';

/**
 * 把后端的相对路径拼成绝对路径（目录链接分流要用）。
 *
 * v3.2：分隔符必须跟着基准目录走 —— Android 的基准是
 * `/storage/emulated/0/notes`，写死 `\` 会拼出一个名字里带反斜杠的
 * 目录项，链接点了打不开。判据与实现收敛到 `paths.joinPath`。
 */
function joinAbs(dirAbs: string, rel: string): string {
  return joinPath(dirAbs, rel);
}

/** 从 Fe 侧拿到的「相对于根」的目录 rel，拼回绝对路径 */
export function absFromRel(rel: string, rootPath: string | null): string {
  if (!rootPath) return rel;
  return joinAbs(rootPath, rel);
}

/**
 * 打开一个本地文件（非 md）。危险扩展名会先弹红字警告。
 *
 * @returns 成功与否（取消也算 false）
 */
export async function openLocalFile(absPath: string): Promise<boolean> {
  // 先问后端这个扩展名危险不危险 —— 名单只在 Rust 侧维护一份
  let dangerous = false;
  try {
    const info = await backend.shellExtInfo(absPath);
    dangerous = info.dangerous;
  } catch {
    /* 后端不可用时不阻塞，直接尝试打开（后端仍会二次校验） */
  }

  try {
    if (!dangerous) {
      await backend.shellOpen(absPath);
      return true;
    }

    const name = absPath.split(/[\\/]/).pop() ?? absPath;
    const ok = await confirm({
      title: '这是一个可执行文件',
      danger: true,
      okLabel: '我确认，用默认程序打开',
      cancelLabel: '取消',
      body: (
        <div className="danger-note">
          <p>
            <b>{name}</b> 属于可执行/脚本类文件（
            {(/\.[^./\\]+$/.exec(name)?.[0] ?? '').toLowerCase() || '未知扩展名'}）。
          </p>
          <p>运行它可能会修改文件或执行任意命令。<b>只有在你完全信任这个文件的来源时才继续。</b></p>
          <p className="danger-path">{absPath}</p>
        </div>
      ),
    });
    if (!ok) return false;

    await backend.shellOpen(absPath, true);
    return true;
  } catch (e) {
    const err = toBackendError(e);
    // 后端认定危险但前端没弹框（名单不同步）时，补一次确认
    if (err.kind === 'dangerousFile') {
      const ok = await confirm({
        title: '这是一个可执行文件',
        danger: true,
        okLabel: '我确认，用默认程序打开',
        body: (
          <div className="danger-note">
            <p>运行它可能会修改文件或执行任意命令。</p>
            <p className="danger-path">{absPath}</p>
          </div>
        ),
      });
      if (!ok) return false;
      try {
        await backend.shellOpen(absPath, true);
        return true;
      } catch (e2) {
        toast.err(toBackendError(e2).message);
        return false;
      }
    }
    toast.err(err.message);
    return false;
  }
}

/** 用系统浏览器打开外链 / .html */
export async function openExternalUrl(href: string): Promise<boolean> {
  try {
    await backend.shellOpen(href);
    return true;
  } catch (e) {
    toast.err(toBackendError(e).message);
    return false;
  }
}

/** 在资源管理器中显示 */
export async function revealInFolder(absPath: string): Promise<boolean> {
  try {
    await backend.shellReveal(absPath);
    return true;
  } catch (e) {
    toast.err(toBackendError(e).message);
    return false;
  }
}

export interface DirEntry {
  path: string;
  rel: string;
  name: string;
  title: string;
}

/**
 * 列出某个目录下的 md（目录链接分流用）。
 *
 * 传绝对路径；后端 `tree_list_path` 会做 ScopeGuard 校验。
 */
export async function listDirMarkdown(dirAbs: string): Promise<DirEntry[]> {
  const r = await backend.treeListPath(dirAbs, 'md');
  return r.files
    .filter((f) => f.isMd)
    .map((f) => ({ path: f.path, rel: f.rel, name: f.name, title: f.title }));
}