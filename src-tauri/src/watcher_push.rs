//! 后台推送线程（P0-3）：`fs-changed` 事件的**真正来源**。
//!
//! 在此之前后端只会被动响应：`commands::watch_pump` 要等前端每 400ms 主动
//! invoke 一次才把攒下的事件 emit 出去。那本质上还是轮询——前端一忙（大文件
//! 渲染、表格滚动、WebView2 自己 GC）就会漏推，表现为「改了文件界面不刷新，
//! 切个标签页才突然刷出来」。审计要求后端自己推。
//!
//! 这里在 `.setup()` 里起**一个**常驻线程，被 watcher 的条件唤醒信号叫醒，
//! 取批、去重、驱动搜索索引、`emit("fs-changed")`。前端不再需要驱动推送。
//!
//! 第三轮审计 P1-4 ③ 修了两个问题：
//!
//! 1. **emit 失败不再丢整批。** 旧代码 `next_batch` 已经把事件从 channel 里
//!    `try_recv` 走了，emit 一旦失败（窗口正在销毁、WebView2 正在挂起重载），
//!    这批变化就永久消失 —— 前端再也不会知道那些文件变了。现在失败的批次被
//!    塞回 `pending`，下一拍先重发，成功才丢。
//! 2. **400ms 定时轮询改成条件唤醒。** 没有文件变化时线程一直睡在 `Condvar`
//!    上（不耗 CPU），有事件时被 debouncer 的回调直接叫醒；同时保留一个
//!    [`FALLBACK_INTERVAL`] 兜底超时，防止信号因为任何原因丢失后线程永久睡死。
//!
//! 另外在这里**驱动搜索索引**（P1-4 ④）：新增/修改 → `upsert_file`，
//! 删除 → `remove_file`，否则用户新建的文件要等 30s TTL 才搜得到。
//!
//! `commands::watch_pump` / `commands::watch_poll` **保留**为兜底：事件通道在
//! 窗口最小化 / WebView2 挂起时仍可能丢事件，前端可以拉一次补上。

use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

use crate::state::AppState;
use crate::watcher::{dedupe, FsChange, FsChangeBatch, WatchSignal};

/// 事件名，与前端 `listen("fs-changed")` 对齐（架构 §4.4）。
pub const FS_CHANGED_EVENT: &str = "fs-changed";

/// 推送节拍的下限：作为「两次 emit 之间至少隔多久」的软保护。
///
/// 比 watcher 的 350ms 防抖窗口略长：保证一个防抖窗口内的事件已经攒齐，
/// 不会把同一个文件的连续两轮写盘推成两条通知。
const PUSH_INTERVAL: Duration = Duration::from_millis(400);

/// 兜底超时（P1-4 ③）：条件唤醒万一丢信号（debouncer 线程崩了、handler
/// 没被调用），线程最多睡这么久就自己醒一次去取批，避免永久睡死。
///
/// 取 1s：正常情况下这条路径一次都不会走到（有事件就被叫醒了），
/// 只有异常路径才靠它，所以不需要和 [`PUSH_INTERVAL`] 一样短。
const FALLBACK_INTERVAL: Duration = Duration::from_secs(1);

/// 启动后台推送线程。
///
/// 只应在 `.setup()` 里调用一次——重复调用会起多个线程，同一条变化被推多次。
pub fn spawn(app: AppHandle) {
    // 先拿到唤醒信号。拿不到（状态还没建好）就退回固定节拍轮询，
    // 功能不受影响，只是没变化时也会白醒一次。
    let signal = app
        .try_state::<AppState>()
        .map(|s| s.with_watcher(|w| w.signal()));

    if let Err(e) = std::thread::Builder::new()
        .name("mdreader-fs-push".into())
        .spawn(move || push_loop(app, signal))
    {
        // 起不了线程也不能让应用起不来：前端还有 `watch_pump` 兜底轮询。
        log::warn!("启动文件变化推送线程失败，退回前端轮询：{e}");
    }
}

/// 推送线程的待发队列（P1-4 ③）。
///
/// 单独抽出来是为了可测：`emit` 与线程节拍都不方便在单测里驱动，
/// 「失败了怎么办」这个决策全在 [`Pending::take`] / [`Pending::commit`] 里。
#[derive(Debug, Default)]
pub struct Pending {
    /// 已经取出来但还没推送成功的一批
    batch: Option<FsChangeBatch>,
}

impl Pending {
    pub fn new() -> Self {
        Self::default()
    }

    /// 取下一批要推的变化。
    ///
    /// **优先返回上次没推成功的那批**（这是 P1-4 ③ 的核心：不丢批），
    /// 没有积压才去 watcher 取新的。
    pub fn take(&mut self, state: &AppState) -> Option<FsChangeBatch> {
        if let Some(b) = self.batch.take() {
            return Some(b);
        }
        next_batch(state)
    }

    /// 推送成功：丢掉这批。
    pub fn commit(&mut self) {
        self.batch = None;
    }

    /// 推送失败：把批次留在这里，下一拍先重发（P1-4 ③）。
    ///
    /// 如果失败时队列里已经又攒了一批（理论上不会，因为 `take` 之后立即
    /// 要么 commit 要么 requeue），做一次合并而不是覆盖：宁可重复通知，
    /// 也绝不静默丢事件。
    pub fn requeue(&mut self, batch: FsChangeBatch) {
        match self.batch.take() {
            Some(old) => self.batch = Some(merge_batches(old, batch)),
            None => self.batch = Some(batch),
        }
    }

    /// 当前是否有积压（测试与调试用）
    pub fn has_backlog(&self) -> bool {
        self.batch.is_some()
    }
}

/// 线程主体：等唤醒 → 取批 → 驱动索引 → emit。
fn push_loop(app: AppHandle, signal: Option<Arc<WatchSignal>>) {
    let mut pending = Pending::new();
    loop {
        // P1-4 ③：有信号就等信号（最多兜底超时），没信号（拿不到 AppState）
        // 就退回固定节拍。
        match &signal {
            Some(sig) => {
                sig.wait_timeout(FALLBACK_INTERVAL);
            }
            None => std::thread::sleep(PUSH_INTERVAL),
        }

        // 应用正在退出时 `AppState` 已被回收，这时候要主动结束，
        // 否则会留下一个永远睡醒一次、永远取不到东西的野线程。
        let Some(state) = app.try_state::<AppState>() else {
            log::debug!("状态已回收，文件变化推送线程退出");
            return;
        };

        let Some(batch) = pending.take(&state) else {
            continue;
        };

        // P1-4 ④：先把搜索索引跟上，再通知前端。顺序反过来的话，前端收到
        // 事件后立刻发起搜索，可能搜到的是还没更新的索引（新文件搜不到）。
        sync_search_index(&state, &batch);

        let n = batch.total();
        match app.emit(FS_CHANGED_EVENT, &batch) {
            Ok(()) => {
                pending.commit();
                log::debug!("推送 {FS_CHANGED_EVENT}：{n} 条");
            }
            Err(e) => {
                // P1-4 ③：不丢批 —— 留到下一拍重发。
                log::warn!("推送 {FS_CHANGED_EVENT} 失败（{n} 条留待重发）：{e}");
                pending.requeue(batch);
            }
        }
    }
}

/// 把一批文件变化同步进搜索索引（P1-4 ④）。
///
/// 三类分别处理：
/// * `created` / `modified` / `renamed` → 重新读文件进索引（`upsert_file`）；
/// * `removed` → 从索引移除（`remove_file`）。
///
/// 重命名在 `FsChangeBatch` 里只有「新路径」（notify 给的 Rename 事件带的
/// 是目标路径），旧路径由 `removed` 事件补上，所以按 created 处理即可。
///
/// 抽成独立函数是为了可测：线程主体里拿不到 `AppHandle` 之外的注入点。
fn sync_search_index(state: &AppState, batch: &FsChangeBatch) {
    for c in batch
        .created
        .iter()
        .chain(&batch.modified)
        .chain(&batch.renamed)
    {
        path_of(c).map(|p| state.index_touch_path(&p));
    }
    for c in &batch.removed {
        path_of(c).map(|p| state.index_forget_path(&p));
    }
}

/// `FsChange.path` 是 `display_path`（正斜杠）字符串，转回 `PathBuf`。
///
/// 空路径（理论上不会出现，`dedupe` 里留了兜底）直接忽略，避免拿空路径
/// 去 `root_of` 反而匹配到某个根。
fn path_of(c: &FsChange) -> Option<std::path::PathBuf> {
    if c.path.is_empty() {
        return None;
    }
    Some(std::path::PathBuf::from(&c.path))
}

/// 从 watcher 取一批**已经去过重、且非空**的变化。
///
/// 抽成独立函数是为了可测：线程主体只负责节拍与 emit，
/// 「怎么取、要不要去重、空批算不算有变化」这些判断都在这里。
fn next_batch(state: &AppState) -> Option<FsChangeBatch> {
    state
        .with_watcher(|w| w.try_recv())
        .map(dedupe)
        .filter(|b| !b.is_empty())
}

/// 合并两批变化（失败重发时用）。
fn merge_batches(mut a: FsChangeBatch, b: FsChangeBatch) -> FsChangeBatch {
    a.created.extend(b.created);
    a.modified.extend(b.modified);
    a.removed.extend(b.removed);
    a.renamed.extend(b.renamed);
    // 合并后再去重一次：同一个文件可能在两批里各出现一次
    dedupe(a)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watcher::FsChange;

    fn change(kind: &str, rel: &str) -> FsChange {
        FsChange {
            kind: kind.to_string(),
            rel: rel.to_string(),
            path: format!("D:/ws/{rel}"),
        }
    }

    fn batch_with(created: &[&str]) -> FsChangeBatch {
        let mut b = FsChangeBatch::default();
        for rel in created {
            b.created.push(change("created", rel));
        }
        b
    }

    #[test]
    fn event_name_matches_frontend_contract() {
        // 前端 `listen("fs-changed")` 是硬编码字符串，改名会让实时同步静默失效。
        assert_eq!(FS_CHANGED_EVENT, "fs-changed");
    }

    #[test]
    fn push_interval_is_slightly_longer_than_debounce() {
        // 节拍短于 watcher 的防抖窗口会把一次写盘推成两条通知。
        assert!(PUSH_INTERVAL >= crate::watcher::DEBOUNCE);
        assert!(PUSH_INTERVAL <= Duration::from_secs(1));
    }

    #[test]
    fn fallback_interval_bounds_the_sleep() {
        // P1-4 ③：兜底超时不能太长（丢了信号要等太久），也不能短到退化成轮询。
        assert!(FALLBACK_INTERVAL >= PUSH_INTERVAL);
        assert!(
            FALLBACK_INTERVAL <= Duration::from_secs(5),
            "兜底超时太长，丢了唤醒信号就会明显延迟"
        );
    }

    #[test]
    fn next_batch_is_none_when_nothing_changed() {
        // 没有监听、没有事件 → 必须返回 None（不能推空批，前端会白刷一次）。
        let state = AppState::new();
        assert!(next_batch(&state).is_none());
    }

    #[test]
    fn next_batch_drops_empty_batch() {
        // try_recv 在「收到了事件但全被过滤掉」时返回 None，
        // 这里确认这一层不会凭空造出一个空批。
        let state = AppState::new();
        for _ in 0..3 {
            assert!(next_batch(&state).is_none());
        }
    }

    /* --------------- P1-4 ③：失败的批次不丢 --------------- */

    /// 核心回归测试：推送失败后，下一拍必须还能拿到**同一批**变化。
    ///
    /// 旧实现在这里会返回 None —— 事件被 `try_recv` 取走后 emit 失败，
    /// 就永久消失了。
    #[test]
    fn failed_batch_survives_to_next_tick() {
        let state = AppState::new();
        let mut pending = Pending::new();

        // 模拟「取到一批 → emit 失败 → 塞回队列」
        let lost = batch_with(&["a.md", "b.md"]);
        assert_eq!(lost.total(), 2);
        pending.requeue(lost);

        assert!(pending.has_backlog(), "失败后必须有积压");
        let retried = pending
            .take(&state)
            .expect("下一拍必须能取回同一批（旧实现会永久丢掉）");
        assert_eq!(retried.total(), 2, "重发的必须是完整的两条");
        assert_eq!(retried.created[0].rel, "a.md");
        assert_eq!(retried.created[1].rel, "b.md");

        // 取过之后队列清空，再取（没有新事件）就是 None
        assert!(!pending.has_backlog());
        assert!(pending.take(&state).is_none());

        // 成功推送后 commit，不该再有任何残留
        pending.commit();
        assert!(!pending.has_backlog());
    }

    /// 重发成功（commit）之后，积压必须真的清掉，否则会无限重复推送。
    #[test]
    fn committed_batch_is_not_retried_forever() {
        let state = AppState::new();
        let mut pending = Pending::new();

        pending.requeue(batch_with(&["x.md"]));
        let b = pending.take(&state).expect("拿到积压");
        assert_eq!(b.total(), 1);
        pending.commit();

        assert!(!pending.has_backlog());
        assert!(pending.take(&state).is_none(), "成功推过就不该再推");
    }

    /// 两次失败要合并而不是互相覆盖：宁可重复通知，绝不静默丢事件。
    #[test]
    fn requeue_merges_instead_of_overwriting() {
        let state = AppState::new();
        let mut pending = Pending::new();

        pending.requeue(batch_with(&["first.md"]));
        pending.requeue(batch_with(&["second.md"]));

        let merged = pending.take(&state).expect("应有合并后的一批");
        let rels: Vec<&str> = merged.created.iter().map(|c| c.rel.as_str()).collect();
        assert!(rels.contains(&"first.md"), "第一批不能被覆盖掉：{rels:?}");
        assert!(rels.contains(&"second.md"), "第二批也要在：{rels:?}");
        assert_eq!(merged.total(), 2, "合并后是两条：{rels:?}");
    }

    /// 同一文件在两批里各出现一次，合并后只留一条（去重仍然生效）。
    #[test]
    fn requeue_merges_and_dedupes_same_file() {
        let state = AppState::new();
        let mut pending = Pending::new();

        pending.requeue(batch_with(&["same.md"]));
        pending.requeue(batch_with(&["same.md"]));

        let merged = pending.take(&state).expect("应有合并后的一批");
        assert_eq!(merged.total(), 1, "同一个文件不该推两条");
    }

    /* --------------- P1-4 ④：推送路径驱动索引 --------------- */

    /// 推送路径必须把新增/删除同步到搜索索引（否则新文件要等 30s TTL）。
    ///
    /// 这条断言的是**搜索可见性**，不是内部计数器 —— 用真实的临时目录、
    /// 真实的 `AppState`，走的是 `push_loop` 里同一条代码路径。
    #[test]
    fn sync_search_index_makes_new_file_searchable_at_once() {
        use crate::search::SearchScope;

        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("推送新增.md");
        std::fs::write(&file, "# 推送新增\n\n提到了 pangolin 这个词。\n").expect("write");

        let state = AppState::new();
        let root = crate::workspace::Root::new(dir.path().to_path_buf());
        state.with_workspace_mut(|ws, _g| {
            ws.add_root(root.clone());
        });
        // 先建一份索引，模拟「用户搜过一次」
        state
            .ensure_index(&root, SearchScope::Root)
            .expect("ensure_index");

        let mut batch = FsChangeBatch::default();
        batch.created.push(FsChange {
            kind: "created".into(),
            rel: "推送新增.md".into(),
            path: crate::path_guard::display_path(&file),
        });
        sync_search_index(&state, &batch);

        let hits = state.with_index_of(&root.id, |i| {
            i.query("pangolin", &Default::default(), SearchScope::Root, None)
                .files
                .len()
        });
        assert_eq!(hits, 1, "推送线程必须让新文件立刻可搜");

        // 删除事件 → 索引里也要消失
        std::fs::remove_file(&file).expect("remove");
        let mut gone = FsChangeBatch::default();
        gone.removed.push(FsChange {
            kind: "removed".into(),
            rel: "推送新增.md".into(),
            path: crate::path_guard::display_path(&file),
        });
        sync_search_index(&state, &gone);
        assert_eq!(
            state.with_index_of(&root.id, |i| i.len()),
            0,
            "删除事件要把文件从索引里摘掉"
        );
    }

    /// 空路径的变化不能拿去 `root_of`（否则可能匹配到某个根，误删/误加）。
    #[test]
    fn empty_path_change_is_ignored() {
        assert!(path_of(&FsChange {
            kind: "created".into(),
            rel: "a.md".into(),
            path: String::new(),
        })
        .is_none());

        // 正常路径要能转回来
        let p = path_of(&change("created", "a.md")).expect("应有路径");
        assert_eq!(p.to_string_lossy(), "D:/ws/a.md");
    }

    /* --------------- 条件唤醒信号 --------------- */

    /// 没有事件时，等待必须真的等到超时（返回 false）。
    #[test]
    fn signal_returns_false_on_timeout() {
        let sig = WatchSignal::new();
        let t0 = std::time::Instant::now();
        let woken = sig.wait_timeout(Duration::from_millis(40));
        assert!(!woken, "没人 notify 应当返回 false");
        assert!(
            t0.elapsed() >= Duration::from_millis(35),
            "应当真的等过超时时间"
        );
    }

    /// 有事件时必须**立刻**被唤醒，而不是睡满兜底超时（P1-4 ③ 的性能要求）。
    #[test]
    fn signal_wakes_immediately_on_notify() {
        let sig = Arc::new(WatchSignal::new());
        let waiter = {
            let sig = sig.clone();
            std::thread::spawn(move || {
                let t0 = std::time::Instant::now();
                let woken = sig.wait_timeout(Duration::from_secs(5));
                (woken, t0.elapsed())
            })
        };
        // 给等待者一点时间进入等待
        std::thread::sleep(Duration::from_millis(30));
        sig.notify();

        let (woken, elapsed) = waiter.join().expect("线程不该 panic");
        assert!(woken, "收到 notify 应返回 true");
        assert!(
            elapsed < Duration::from_millis(500),
            "必须立刻醒（实测 {elapsed:?}，若接近 5s 说明退化成轮询了）"
        );
    }

    /// 进入等待**之前**就发生的事件不能丢（经典 lost wakeup）。
    #[test]
    fn signal_does_not_lose_early_notify() {
        let sig = WatchSignal::new();
        sig.notify();
        // 标志已在 → 立刻返回 true，不会卡满超时
        let t0 = std::time::Instant::now();
        assert!(sig.wait_timeout(Duration::from_secs(5)), "早到的事件不能丢");
        assert!(t0.elapsed() < Duration::from_millis(100), "应当立刻返回");
    }
}
