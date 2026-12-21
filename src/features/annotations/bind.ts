/**
 * 批注与「当前文档」的绑定（审计 P1-4）。
 *
 * 问题：以前只有 `App.tsx::handleOpenFile` 一处调用 `loadAnns` + `loadAnnCounts`。
 * 而打开文档的入口远不止那一个——切标签、重启恢复会话、打开单个文件、
 * 点最近记录、搜索结果跳转、第二实例转发、反链面板、深链接……
 * 它们全部走 `doc.open()` 或 `tabs.setActive()`，**没有一处加载批注**。
 * 于是这些路径下批注面板永远是空的（用户以为「批注丢了」），
 * 而正文里的高亮却还在（`Reader` 用的是 `useAnnStore.list`，
 * 一旦别处触发过一次加载就又能显示），表现为时有时无。
 *
 * 解法：把「加载批注 + 刷新角标计数」收敛成一个函数，
 * 挂到**统一的生命周期**上：
 *   - `stores/doc.ts::open()`       —— 所有走 open 的入口（绝大多数）
 *   - `stores/tabs.ts::setActive()` —— 直接 `useDocStore.setState` 的旁路
 *   - `stores/tabs.ts::closeTab()`  —— 关掉当前标签后要换成邻居的批注
 *   - `stores/tabs.ts::restore()`   —— 重启恢复会话最后也落到 setActive
 *
 * 幂等性：`load` 只是「查一遍库然后覆盖 store」，重复调用没有副作用，
 * 所以 React.StrictMode 下 effect 双调用、或者 `open()` 与 `setActive()`
 * 都触发一次，都不影响正确性。真正要防的是**乱序**：先打开 A 再立刻打开 B，
 * A 的响应晚到会把 B 的批注盖掉。用自增 token 丢弃过期的响应。
 */

import { backend, toBackendError } from '@/backend';
import { useAnnStore } from '@/stores/annotations';

/**
 * 当前绑定令牌。
 *
 * 每次 `bindDocAnnotations` 自增一次。异步返回后对不上就丢弃——
 * 这样「快速连点两个文件」时，先发出的那次请求即使后到也不会污染列表。
 */
let bindToken = 0;

/**
 * 把批注列表和角标计数切到 `path` 这个文档。
 *
 * @param path 文档绝对路径（正斜杠）。空字符串表示「当前没有文档」，
 *             此时清空列表而不是留着上一篇的批注。
 */
export async function bindDocAnnotations(path: string | null | undefined): Promise<void> {
  const token = ++bindToken;
  const p = (path ?? '').trim();

  if (!p) {
    // 没有文档就把面板清干净。留着上一篇的批注会误导用户，
    // 更糟的是 `Reader` 会拿旧列表去正文里找位置，画出不存在的高亮。
    if (token === bindToken) useAnnStore.setState({ list: [], orphanIds: new Set<string>() });
    return;
  }

  useAnnStore.setState({ loading: true, error: null });

  // 这里**不能**调 `useAnnStore.load()`：它内部会无条件 `set({ list })`，
  // 于是「先开 A、立刻开 B，A 的响应晚到」这种乱序场景下，
  // 过期的 A 依然会把 B 的列表覆盖掉——正是这个函数要防的问题。
  // 所以查询直接走 backend，只有令牌还对得上时才提交。
  const [list] = await Promise.all([
    backend
      .annList(p)
      .catch((e: unknown) => {
        if (token === bindToken) {
          useAnnStore.setState({ loading: false, error: toBackendError(e).message });
        }
        return [];
      }),
    // 角标失败不影响列表：它只是侧栏上的小数字
    useAnnStore
      .getState()
      .loadCounts()
      .catch(() => undefined),
  ]);

  if (token !== bindToken) return; // 已经有更新的文档被打开了，本次结果作废

  useAnnStore.setState({ list, loading: false });
}

/** 测试用：重置令牌 */
export function resetAnnotationBinding(): void {
  bindToken = 0;
}

/**
 * 从后端拿一份「孤儿批注」快照（用于设置页的手动清理入口）。
 *
 * 抽在这里而不是让每个调用方自己 `backend.relinkOrphans()`，
 * 是因为前端已经有一份等价实现（`features/relink/relinkOffer.ts::listOrphans`），
 * 那里的错误处理是「失败就当没有孤儿」，适合提示、不适合清理界面
 * ——清理界面得让用户看到「读失败」而不是「你没有孤儿」。
 */
export async function fetchOrphans(): Promise<{
  count: number;
  items: { path: string; name: string; annCount: number; hasProgress: boolean }[];
  error: string | null;
}> {
  try {
    const r = await backend.relinkOrphans();
    return { count: r.count, items: r.items, error: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { count: 0, items: [], error: msg };
  }
}