/**
 * 小体量的展示层格式化工具。
 *
 * 为什么要单独抽出来：`sizeText` 已经在 `LocalBrowser.tsx` 里存在一份了，
 * R11-P8 又要给底栏加一份「12.4 KB」。两份实现迟早会走偏（一份四舍五入、
 * 一份保留一位小数，用户会以为两个地方显示的不是同一个文件），所以合并成
 * 唯一真源。
 */

/**
 * 把字节数格式化成给人看的体积。
 *
 * 取舍说明：
 * - 小于 1 KB 按字节显示 —— 一个 `3 B` 的空文件写成 `0.0 KB` 反而费解；
 * - KB/MB 保留合适精度：KB 用整数（`498 KB`），MB 保留一位（`12.4 MB`），
 *   因为 MB 级文件差几十 KB 时整数会全部显示成同一个值；
 * - GB 只在超大文件出现，保留两位。文档场景基本用不到，但不写就会显示
 *   `10240.0 MB` 这种没人能读的数字。
 *
 * 非正数（含 `NaN`）统一按 `0 B`：宁可显示零也不要把 `NaN B` 摆到界面上。
 */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/**
 * 把「草稿最后一次写入的时间」格式化成给人看的样子（R16-5）。
 *
 * 为什么不复用 `history.rs` 那套 `YYYY-MM-DD HH:MM:SS`：草稿提示条说的是
 * 「多久以前」，用户关心的是「5 分钟前 / 昨天」，一串绝对时间还得自己心算。
 * 但太久以前（超过 1 天）就必须给绝对日期了 —— 「8 天前」没法判断是不是
 * 同一个工作周期里的稿子。
 *
 * 入参是 Unix 毫秒（与 `store.rs` 的 `drafts.updated_at` 同单位）。
 * 时间戳缺失（0 或非法）时返回空串，调用方据此省略括号。
 */
export function formatDraftTime(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diff = now - ms;
  if (diff < 0) return '刚刚';
  const min = Math.floor(diff / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
