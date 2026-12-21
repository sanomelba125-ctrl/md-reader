/**
 * N07：文件改名/移动后，批注和进度的重新关联。
 *
 * 场景：用户在资源管理器里把 `第01课.md` 改名成 `第01课_面向对象.md`。
 * 新版按完整路径存数据，改名后新路径查不到任何记录——旧批注就成了孤儿，
 * 用户会以为「批注全丢了」。
 *
 * 设计原则：
 * 1. **绝不自动迁移**。改名可能只是巧合（两个文件都叫 `note.md`），
 *    自动合并会把两个不相干文件的批注搅在一起，且难以还原。
 * 2. **只在有候选时打扰**。没有候选就静默，正常打开文件不该有弹窗。
 * 3. **同一路径只问一次**。用户拒绝后不再反复问（记在 ui 偏好里）。
 */

import { backend } from '@/backend';
import type { RelinkCandidate } from '@/backend/types';
import { toast } from '@/components/toast';
import { useProgressStore } from '@/stores/progress';

/** 已经问过的路径集合，避免同一文件反复弹 */
const ASKED_KEY = 'relink.askedPaths';

/** 内存缓存，避免每次打开文件都读一遍偏好 */
let askedCache: Set<string> | null = null;

/**
 * 正在询问中的路径（在途锁）。
 *
 * 打开文件时 `doc.open()` 会触发一次 maybeOfferRelink，
 * 用户快速切换标签、或别处也调了一次，就会出现**两个 toast 指向同一个目标**。
 * 两个 toast 各带一份闭包：第一个把旧记录搬走后，第二个的 `from` 已经不存在，
 * 它会执行一次 0 条迁移，并把「已迁移」的结果覆盖掉——
 * 界面上看起来就是"点了迁移但批注没了"。
 */
const inFlight = new Set<string>();

async function loadAsked(): Promise<Set<string>> {
  if (askedCache) return askedCache;
  try {
    const raw = await backend.uiGet(ASKED_KEY);
    askedCache = new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    askedCache = new Set();
  }
  return askedCache;
}

async function markAsked(path: string): Promise<void> {
  const set = await loadAsked();
  if (set.has(path)) return;
  set.add(path);
  // 只保留最近 200 条，防止无限增长
  const arr = Array.from(set).slice(-200);
  askedCache = new Set(arr);
  void backend.uiSet(ASKED_KEY, arr).catch(() => {});
}

/** 测试用：清掉缓存 */
export function resetRelinkCache(): void {
  askedCache = null;
  inFlight.clear();
}

/** 候选项给用户看的一句话说明 */
function describe(c: RelinkCandidate): string {
  const parts: string[] = [];
  if (c.annCount > 0) parts.push(`${c.annCount} 条批注`);
  if (c.hasProgress && c.ratio > 0) {
    parts.push(`进度 ${Math.round(c.ratio * 100)}%`);
  } else if (c.hasProgress) {
    parts.push('阅读记录');
  }
  return parts.join(' + ') || '旧记录';
}

/**
 * 打开文件后调用。有可迁移的旧记录就问用户。
 *
 * 只问「最可信的那个」——一次弹多个候选会让用户困惑，
 * 而且真正常见的情况就是一对一的改名。
 */
export async function maybeOfferRelink(path: string): Promise<void> {
  if (!path) return;

  const asked = await loadAsked();
  if (asked.has(path)) return;

  // 已经有同一个路径的提示在路上了——不要再弹第二个
  if (inFlight.has(path)) return;
  inFlight.add(path);

  let cands: RelinkCandidate[];
  try {
    cands = await backend.relinkCandidates(path);
  } catch {
    inFlight.delete(path);
    return; // 查候选失败不影响正常阅读
  }
  if (cands.length === 0) {
    inFlight.delete(path);
    return;
  }

  const best = cands[0];
  if (!best) {
    inFlight.delete(path);
    return;
  }

  // 只有文件名相同这一条依据时，可信度偏低——但仍然值得问，
  // 因为改名后文件名往往保留，只是目录变了。
  const why =
    best.reason === 'sameNameAndContent'
      ? '文件名和内容都一致'
      : best.reason === 'sameContent'
        ? '内容完全一致'
        : '文件名相同';

  toast.push(
    `发现「${best.oldName}」的旧记录（${describe(best)}，${why}），要迁移到当前文件吗？`,
    'info',
    {
      label: '迁移',
      run: async () => {
        await applyRelink(best.oldPath, path);
      },
    },
    20000,
    // 释放锁放在这里，而不是只放在动作里（审计 P1-4）。
    // 提示消失有三种原因：用户点了「迁移」、20 秒到了自己淡出、被 clear 批量清掉。
    // 旧写法只在动作里 delete，后两种情况下这个 path 会永久留在 inFlight，
    // 之后再打开同一个文件，`if (inFlight.has(path)) return` 直接短路——
    // 用户明明没拒也永远等不到第二次询问。
    () => inFlight.delete(path),
  );
}

/** 执行迁移并告诉用户结果 */
export async function applyRelink(from: string, to: string): Promise<void> {
  try {
    const r = await backend.relinkApply(from, to);
    await markAsked(to);

    // 迁移完必须重载：批注面板和进度条要立刻反映。
    // 批注走 bindDocAnnotations 而不是 annStore.load()：后者不做令牌校验，
    // 而迁移过程中很可能正好有别的加载在飞（用户刚打开过这个文件）。
    void import('@/features/annotations/bind').then(({ bindDocAnnotations }) =>
      bindDocAnnotations(to).catch(() => undefined),
    );
    void useProgressStore.getState().loadAll();

    const bits: string[] = [];
    if (r.annotationsMoved > 0) bits.push(`${r.annotationsMoved} 条批注`);
    if (r.progressMoved) bits.push('阅读进度');

    if (bits.length === 0) {
      toast.info('没有可迁移的内容');
      return;
    }
    toast.ok(`已迁移 ${bits.join(' 和 ')}`);
  } catch (e) {
    toast.err(`迁移失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 用户选择「不用了」时记下，以后不再问这个路径。
 *
 * toast 的 action 只有一个按钮，所以拒绝是通过「忽略 toast」表达的；
 * 这里暴露给需要显式拒绝的场景（例如设置页的孤儿清理）。
 */
export async function dismissRelink(path: string): Promise<void> {
  await markAsked(path);
}

/**
 * 列出所有孤儿记录（有批注/进度但文件已不在工作区）。
 * 设置页用它提示用户「这些记录可以清理或手动迁移」。
 */
export async function listOrphans(): Promise<{ count: number; items: { path: string; name: string; annCount: number; hasProgress: boolean }[] }> {
  try {
    return await backend.relinkOrphans();
  } catch {
    return { count: 0, items: [] };
  }
}