/**
 * 打开外部送进来的路径（第二轮审计 Blocker-1 + 追加优化 1/2）。
 *
 * 为什么要有这个模块：命令行参数、双击关联、单实例转发、拖放、文件选择框
 * 五个入口都要做同一套判断，而它们以前各写一遍，于是每一处都漏了点什么：
 *
 *   - 启动时（`App.tsx` 的 `startupPaths` 循环）判断了 `restored`，
 *     只要上次留过标签就**完全不打开**命令行指定的文件/目录 ——
 *     用户双击 `.md` 冷启动，看到的是上次那篇文章，双击等于没反应（Blocker-1）。
 *   - 单实例转发（`on('open-request')`）用 `for` + `break`，多选十个文件只开第一个。
 *   - 拖放（`useDragDrop`）只取 `e.paths[0]`。
 *   - 文件选择框（`dialogOpenFiles`）只取 `paths[0]`。
 *   - 加目录时**没有**大目录阈值确认，误拖一个 `D:\` 就把应用卡死；
 *     而「打开文件夹」按钮走 `addFolder()` → `rootAdd(confirm=false)` 是会弹三选一的。
 *
 * 这里把这些收敛到一处：分派类型、逐个打开、统一大目录确认、统一拒收。
 *
 * **怎么判断「这是目录」而不用新增 IPC**：
 * 加根这件事本身就是最好的探测 —— `rootAdd` 对文件返回
 * `NotFound("…（这不是一个文件夹）")`。所以非 Markdown 的路径直接送去加根，
 * 加成功了是目录；报「不是文件夹」就是拒收。这比猜扩展名可靠得多
 * （`笔记.v2` 这种目录名很常见，`foo.txt` 也可能是个目录）。
 */

import { backend, toBackendError } from '@/backend';
import { toast } from '@/components/toast';
import { isMarkdownPath } from '@/app/paths';
import { useDocStore } from '@/stores/doc';
import { useProgressStore } from '@/stores/progress';
import { useWorkspaceStore } from '@/stores/workspace';

/** 把一批路径按「Markdown 文件 / 其它」切开，保留原顺序并去重 */
export interface SplitPaths {
  files: string[];
  others: string[];
}

export function splitExternalPaths(paths: string[]): SplitPaths {
  const files: string[] = [];
  const others: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const p = raw.trim();
    if (!p) continue;
    // 同一个路径重复送进来（例如命令行里写了两遍）只处理一次
    const dedupe = p.replace(/\\/g, '/').toLowerCase();
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    if (isMarkdownPath(p)) files.push(p);
    else others.push(p);
  }
  return { files, others };
}

/**
 * 加一个目录的结果。
 *
 * `not-a-dir` 单独区分：那是「用户拖错了东西」，要给「不支持这个文件类型」
 * 的提示，而不是「加目录失败」。
 */
export type AddFolderOutcome = 'added' | 'cancelled' | 'not-a-dir' | 'failed';

export interface OpenExternalDeps {
  /**
   * 加一个目录进工作区（含大目录三选一确认）。
   * 由 `App.tsx` 传入，与「打开文件夹」按钮共用同一套逻辑。
   */
  addFolder: (path: string) => Promise<AddFolderOutcome>;
  /** 每打开一个文件回调一次（记导航历史、同步 URL） */
  onOpened?: (path: string) => void;
  /**
   * 只传了目录、没有传文件时，是否顺手打开该目录的第一篇文档。
   *
   * 启动/单实例传目录（例如通过启动脚本传参）必须为真 —— 用户期望
   * 看到的是「笔记打开了」而不是「侧栏多了个根、正文还是空的」。
   * 拖放目录时为假：用户此刻正在读某篇文档，不该被顶掉。
   */
  openFirstOfFolder?: boolean;
  /**
   * `openFirstOfFolder` 是否连「已经有一篇在读」也照样顶掉。
   *
   * 第二轮审计 Blocker-1 的验收条件写的是「带有效文件或目录入参时
   * **无条件**激活并打开」。默认的 `!doc` 判据是为拖放设计的（拖个目录进来
   * 不该换掉正文），但冷启动时 `doc` 往往**不是空的** —— `restoreTabs()`
   * 刚把上次的文档恢复出来，于是「传文件夹」这条参数会被静默吞掉：
   * 根加进去了、焦点也切过去了，但正文还停在上次那篇。
   * 实测就是这么发现的（`qa-drive2.cjs` 1.4c：传 `_qa4b` 后正文仍是
   * `_qa4` 的 `01-basic.md`）。
   *
   * 所以「带参启动」这一路要把它设成真：用户明确指定了目录，就该看到
   * 那个目录里的东西。单实例转发保持默认（假），那里用户正在读，
   * 转发一个目录过来只加根不换正文。
   */
  forceFirstOfFolder?: boolean;
  /**
   * 打开文件成功后是否弹「已打开 xxx」。
   *
   * 拖放为真：用户松手之后窗口里发生了什么需要一个确认，尤其是拖进来一堆
   * 文件时（只有最后一个显示在正文里，其余进了标签栏）。
   * 启动 / 单实例转发为假：那是用户主动发起的「打开这个」，弹提示是噪音。
   */
  announceOpened?: boolean;
}

export interface OpenExternalResult {
  opened: number;
  addedFolders: number;
  rejected: number;
  /**
   * 用户在未保存确认框里点了「取消」，批处理被提前中止（P1-7）。
   *
   * 调用方拿到它就不该再弹「打开失败」之类的错误 —— 用户是主动取消的。
   */
  cancelled: boolean;
}

function baseNameOf(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

/**
 * 打开一批外部路径：Markdown 逐个开成标签，目录逐个加进工作区，其余拒收。
 *
 * **加目录的顺序**：先把目录都加完、再开文件。反过来的话，先打开的文件
 * 会让 `resolveRel` 拿不到它所在的根（`relPath` 变 null，标签名退化成
 * 绝对路径尾段），而后面加根时才补得上 —— 但那时 `open()` 已经跑完了。
 *
 * **激活哪个**：最后打开的那个文件成为当前文档。用户多选一批文件时，
 * 期望看到的是「全都开好了」，而窗口只能显示一个，显示最后一个是
 * 文件管理器多选打开时的通行做法。
 */
export async function openExternalPaths(
  paths: string[],
  deps: OpenExternalDeps,
): Promise<OpenExternalResult> {
  const { files, others } = splitExternalPaths(paths);

  let addedFolders = 0;
  const notADir: string[] = [];
  for (const p of others) {
    const outcome = await deps.addFolder(p);
    if (outcome === 'added') {
      addedFolders++;
    } else if (outcome === 'not-a-dir') {
      notADir.push(p);
    }
    // `cancelled`（用户在三选一里点了取消）与 `failed`（已经 toast 过）
    // 都不计数、不重复提示。
  }

  // 拒收的统一提示一次，不要一条弹一个 toast（拖十个非 md 文件会刷屏）
  if (notADir.length > 0) {
    const first = notADir[0] ?? '';
    toast.warn(
      notADir.length === 1
        ? `只支持 Markdown 文件（.md/.markdown/.mdown/.mkd）和文件夹，收到：${baseNameOf(first)}`
        : `${notADir.length} 个文件被跳过：只支持 Markdown 文件和文件夹，例如 ${baseNameOf(first)}`,
    );
  }

  let opened = 0;
  let cancelled = false;
  for (const p of files) {
    try {
      // 单个文件先加入 standalone 白名单（它可能不在任何根里），
      // 再打开；`doc.open()` 内部会做未保存拦截。
      const canon = await backend.fileAllowStandalone(p);
      const r = await useDocStore.getState().open(canon);
      // P1-7：用户点了「取消」就**立刻静默中止整批**。
      // 以前这里把 `null` 一律当失败：弹一条「打开失败」红条，然后
      // 继续为剩下每个文件各弹一次确认框 —— 用户点一次取消要关十个框。
      if (r.status === 'cancelled') {
        cancelled = true;
        break;
      }
      if (r.status === 'failed') {
        toast.err(r.error ?? `打开失败：${baseNameOf(p)}`);
        continue;
      }
      const d = r.doc;
      if (!d) continue;
      opened++;
      void useProgressStore.getState().markVisited(d.path);
      void useProgressStore.getState().pushRecent('file', d.path);
      deps.onOpened?.(d.path);
      if (deps.announceOpened) toast.ok(`已打开 ${baseNameOf(d.path)}`);
    } catch (e) {
      toast.err(toBackendError(e).message);
    }
  }

  // 只拖/只传了目录：要不要顺手开一篇？
  //
  // 判据是「一个文件都没开成」且「当前没有文档」 —— 已经有一篇在读时
  // 不该顶掉它（拖一个目录进来顺手换掉正文是最烦人的行为）。
  //
  // `forceFirstOfFolder` 例外：带参启动时用户明确指定了目录，恢复出来的
  // 那篇必须让位（见接口注释里 1.4c 的实测经过）。
  if (
    !cancelled &&
    opened === 0 &&
    deps.openFirstOfFolder &&
    addedFolders > 0 &&
    (deps.forceFirstOfFolder || !useDocStore.getState().doc)
  ) {
    const first = useWorkspaceStore.getState().files[0];
    if (first) {
      const r = await useDocStore.getState().open(first.path);
      const d = r.doc;
      if (d) {
        opened++;
        void useProgressStore.getState().markVisited(d.path);
        void useProgressStore.getState().pushRecent('file', d.path);
        deps.onOpened?.(d.path);
      }
    }
  }

  return { opened, addedFolders, rejected: notADir.length, cancelled };
}
