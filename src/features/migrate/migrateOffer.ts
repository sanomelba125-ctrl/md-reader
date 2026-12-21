/**
 * 旧版数据导入（N08）。
 *
 * 首次启动时探测旧版 `_tools/state/state.json`。找到了就弹一个带「导入」按钮的
 * toast，而不是模态框——用户可能正急着看笔记，不该被拦下来。
 *
 * 设计要点：
 * 1. **只读**。后端迁移只读旧文件，不修改、不删除。用户随时可以继续用旧 `.bat`。
 * 2. **幂等**。已导入的记录不会被覆盖（新版数据一定更新），重复点也安全。
 * 3. **不打扰**。导入过的机器（数据库里有 `migrated` 标记）不再探测。
 */

import { backend, type MigrateProbe, type MigrateReport } from '@/backend';
import { useToastStore } from '@/components/toast';
import { useProgressStore } from '@/stores/progress';
import { useWorkspaceStore } from '@/stores/workspace';

/** UI 偏好里记录「已经问过用户了」，避免每次启动都弹 */
const ASKED_KEY = 'migrate.oldStateAsked';

/**
 * 启动时调一次。
 *
 * 用 `uiGet` 而不是 `uiGetAll` 读标记——后者只返回一组白名单键，
 * 自定义键写了也读不回来（这个坑踩过一次）。
 */
export async function maybeOfferMigration(): Promise<void> {
  // 已经问过就不再打扰
  try {
    if (await backend.uiGet(ASKED_KEY)) return;
  } catch {
    /* 读不到偏好就当作没问过 */
  }

  let probe: MigrateProbe;
  try {
    probe = await backend.migrateProbe();
  } catch {
    return; // 探测失败静默跳过，不影响使用
  }
  if (!probe.found) return;

  // 没打开工作区时是「在你电脑上翻出来的」，说清楚找的是哪个目录，
  // 用户才敢点导入 —— 万一是别的笔记，导入进去就脏了。
  const where = probe.fromDefaultProbe && probe.root ? `（${probe.root}）` : '';
  const toast = useToastStore.getState();
  toast.push(
    `检测到旧版阅读记录${where}，要导入吗？（不会改动旧文件）`,
    'info',
    {
      label: '导入',
      run: async () => {
        await runMigration();
      },
    },
    20000,
  );
}

/** 把迁移报告变成一句人话 */
function describeReport(rep: MigrateReport): string {
  const bits: string[] = [];
  if (rep.progressImported > 0) bits.push(`${rep.progressImported} 个文件的进度`);
  if (rep.annotationsImported > 0) bits.push(`${rep.annotationsImported} 条批注`);
  if (rep.recentImported > 0) bits.push(`${rep.recentImported} 条最近记录`);
  if (rep.historyFilesCopied > 0) bits.push(`${rep.historyFilesCopied} 份历史备份`);
  return bits.join('、');
}

/** 真正执行导入，并把结果告诉用户。 */
export async function runMigration(): Promise<void> {
  const toast = useToastStore.getState();
  try {
    const rep = await backend.migrateRun();
    await reportAndRefresh(rep, toast);
  } catch (e) {
    toast.err(`导入失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 从用户指定的旧版笔记文件夹导入（设置页的手动入口）。 */
export async function runMigrationFrom(root: string): Promise<boolean> {
  const toast = useToastStore.getState();
  try {
    const rep = await backend.migrateRunFrom(root);
    if (!rep.found) {
      toast.warn('这个文件夹里没有旧版的 _tools/state/state.json');
      return false;
    }
    await reportAndRefresh(rep, toast);
    return true;
  } catch (e) {
    toast.err(`导入失败：${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

async function reportAndRefresh(
  rep: MigrateReport,
  toast: ReturnType<typeof useToastStore.getState>,
): Promise<void> {
  // 无论有没有导入到东西，都记下「问过了」。
  // 否则旧数据已经导完（或文件全被删了）时，每次启动都会再弹一次无用提示。
  void backend.uiSet(ASKED_KEY, true).catch(() => {});

  if (!rep.found) {
    toast.info('没有找到旧版记录');
    return;
  }

  const got = describeReport(rep);
  if (!got) {
    toast.info('旧版数据已经全部导入过了，没有新内容需要导入');
    return;
  }

  // 导入后立刻刷新进度与文件树，让用户马上看到「已读」标记
  void useProgressStore.getState().loadAll();
  void useWorkspaceStore.getState().refresh();

  const skipped =
    rep.progressSkipped + rep.annotationsSkipped > 0
      ? `（另外跳过 ${rep.progressSkipped + rep.annotationsSkipped} 条：文件已不存在或新版已有记录）`
      : '';
  toast.ok(`已导入 ${got}${skipped}`);
}
