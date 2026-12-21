//! 文件监听（M6，F25）。
//!
//! 用 `notify` + `notify-debouncer-full` 监听工作区根目录，取代旧版的 2 秒轮询。
//!
//! 两个关键设计：
//! 1. **回声抑制**：我们自己保存/勾选待办时也会触发文件事件。
//!    写盘前把「路径 + 新的 mtime/hash」记进 `recent_writes`，
//!    watcher 收到事件时如果匹配就丢弃，避免"自己保存却被提示文件被外部修改"。
//! 2. **防抖**：编辑器/资源管理器常常一次操作触发多个事件，用 debouncer 合并。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use notify::{RecursiveMode, Watcher};
use notify_debouncer_full::{new_debouncer, DebounceEventResult, Debouncer, FileIdMap};
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::path_guard::path_starts_with;

/// 防抖时长：编辑器保存常常在 300ms 内触发多次事件
pub(crate) const DEBOUNCE: Duration = Duration::from_millis(350);

/// 回声抑制窗口：写入后这段时间内、且 mtime 匹配的事件视为"自己写的"
const ECHO_WINDOW: Duration = Duration::from_secs(3);

/// 变动的条件唤醒信号（第三轮审计 P1-4 ③）。
///
/// 推送线程原来每 400ms `sleep` 一次去 `try_recv`，纯轮询：没有文件变化时
/// 也白醒一次，有变化时又最多要等 400ms 才被看见。这里让 debouncer 的
/// 事件回调顺手打一下这个信号，推送线程改成「等信号，最多等到兜底超时」——
/// 有事件立刻醒，没事件就一直在 `Condvar` 上睡着。
///
/// 用 `Mutex<bool>` 而不是 `AtomicBool`：需要「设标志 + 通知」原子地发生，
/// 否则可能通知先发、等待者后进入等待，那一拍事件就丢了（经典的 lost wakeup）。
#[derive(Debug, Default)]
pub struct WatchSignal {
    flag: Mutex<bool>,
    cvar: Condvar,
}

impl WatchSignal {
    pub fn new() -> Self {
        Self::default()
    }

    /// 有事件了：置标志并唤醒所有等待者。
    pub fn notify(&self) {
        let mut f = match self.flag.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *f = true;
        drop(f);
        self.cvar.notify_all();
    }

    /// 等到有事件或超时。
    ///
    /// 返回 `true` 表示是**被事件唤醒**的（此时标志已消费），`false` 表示等到超时。
    /// 若在进入等待之前就已经有事件，立刻返回 `true`，不会卡满整个超时时间。
    pub fn wait_timeout(&self, dur: Duration) -> bool {
        let mut f = match self.flag.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if *f {
            *f = false;
            return true;
        }
        let (mut f, _timeout) = match self.cvar.wait_timeout(f, dur) {
            Ok(pair) => pair,
            Err(poisoned) => poisoned.into_inner(),
        };
        let woken = *f;
        *f = false;
        woken
    }
}

/// 一条文件变化
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsChange {
    /// `created` | `modified` | `removed` | `renamed`
    pub kind: String,
    /// 相对根目录的路径（/ 分隔）
    pub rel: String,
    /// 绝对路径
    pub path: String,
}

/// 推给前端的一批变化
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FsChangeBatch {
    pub created: Vec<FsChange>,
    pub modified: Vec<FsChange>,
    pub removed: Vec<FsChange>,
    pub renamed: Vec<FsChange>,
}

impl FsChangeBatch {
    pub fn is_empty(&self) -> bool {
        self.created.is_empty()
            && self.modified.is_empty()
            && self.removed.is_empty()
            && self.renamed.is_empty()
    }

    pub fn total(&self) -> usize {
        self.created.len() + self.modified.len() + self.removed.len() + self.renamed.len()
    }
}

/// 记录"我们自己刚写了这个文件"
///
/// P1-2：光有「路径 + 时间」还不够。真实场景里**别的程序**也可能在这个窗口内
/// 改同一个文件（git checkout、Typora、另一台机器的同步盘）。只看时间会把
/// 别人的修改当成自己的回声丢掉，用户就再也看不到「文件已在外部更新」。
/// 所以额外记下写入后的指纹（大小 + mtime + 内容哈希）：
/// 事件到达时先看路径在不在窗口内，再看磁盘上现在的指纹**是否仍等于**我们写的那一刻。
/// 相等 → 确实是自己的写；不等 → 别人改过，照常上报。
#[derive(Debug, Clone)]
struct WriteEcho {
    at: Instant,
    /// 写入后立刻读到的指纹；`None` 表示当时没读成功（退化成纯时间窗口判断）
    stamp: Option<FileStamp>,
}

/// 一次写入落盘后的指纹
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileStamp {
    size: u64,
    /// mtime，毫秒
    mtime_ms: i64,
    /// xxh3 内容哈希（小写十六进制）
    hash: String,
}

impl FileStamp {
    /// 读一次磁盘上的指纹；读不到返回 None
    fn of(path: &Path) -> Option<FileStamp> {
        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() {
            return None;
        }
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        // 文件太大时不算哈希（几十 MB 的图片每 3 秒算一次不值当），
        // 只用 size + mtime 判断——对图片来说这两项已经足够可靠。
        const HASH_LIMIT: u64 = 4 * 1024 * 1024;
        let hash = if meta.len() <= HASH_LIMIT {
            crate::relink::fingerprint_file(path)
        } else {
            String::new()
        };
        Some(FileStamp {
            size: meta.len(),
            mtime_ms,
            hash,
        })
    }
}

/// 文件监听器
pub struct WatcherState {
    /// 当前持有的 debouncer（换根目录时要重建）
    debouncer: Option<Debouncer<notify::RecommendedWatcher, FileIdMap>>,
    /// 当前监听的所有根（P1-2：多根；用于算相对路径时找所属根）
    roots: Vec<PathBuf>,
    /// 单独打开的文件（第十一轮 `P7-BE`，不在任何根里）。
    ///
    /// 为什么需要：用户从「本机」页签点开一篇工作区外的笔记，或者双击一个
    /// `.md` 把应用拉起来 —— 这篇文档在磁盘上被别人改了，界面应当照样跟着变。
    /// 以前只监听根目录，这类文档的「实时同步」是**彻底失效**的，而且失效得
    /// 毫无提示（`autoRefresh` 开着，用户以为在同步）。
    ///
    /// 监听方式不是「监听这个文件」而是「非递归监听它的父目录」，收到事件后
    /// **逐条比对**（见 [`WatcherState::try_recv`]）：Windows 上监听单个文件
    /// 会在文件被原子替换（编辑器保存的常见写法）后丢掉句柄，等到下一次保存
    /// 才发现自己什么也收不到。
    standalone_files: Vec<PathBuf>,
    /// 自己写入的回声。
    ///
    /// 键必须是[规范化的路径字符串](crate::store::path_key)而不是裸 `PathBuf`
    /// （P0-3）：`D:\X\a.md` 与 `d:\x\a.md` 在 `PathBuf` 上是两个不同的键，
    /// 于是「我刚写完、盘符大小写不同」的那次事件查不到回声记录，被当成别人的
    /// 修改抛给前端，触发一次多余的重载（大文档下肉眼可见地闪一下）。
    echoes: Arc<Mutex<HashMap<String, WriteEcho>>>,
    /// 事件接收端
    rx: Option<Receiver<DebounceEventResult>>,
    /// 条件唤醒信号（P1-4 ③）：推送线程睡在这上面，有事件才醒。
    ///
    /// 用 `Arc` 是因为它要和 debouncer 的事件回调共享 —— 回调在 notify
    /// 自己的线程上跑，拿不到 `&WatcherState`，只能持有一个 `Arc`。
    signal: Arc<WatchSignal>,
}

impl std::fmt::Debug for WatcherState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WatcherState")
            .field("roots", &self.roots)
            .field("standalone_files", &self.standalone_files)
            .field("watching", &self.debouncer.is_some())
            .finish()
    }
}

impl Default for WatcherState {
    fn default() -> Self {
        Self::new()
    }
}

impl WatcherState {
    pub fn new() -> Self {
        Self {
            debouncer: None,
            roots: Vec::new(),
            standalone_files: Vec::new(),
            echoes: Arc::new(Mutex::new(HashMap::new())),
            rx: None,
            signal: Arc::new(WatchSignal::new()),
        }
    }

    /// 条件唤醒信号（P1-4 ③）：推送线程拿着这个 `Arc` 睡在上面。
    pub fn signal(&self) -> Arc<WatchSignal> {
        self.signal.clone()
    }

    /// 开始监听**一组**根目录（会替换旧的监听）。
    ///
    /// P1-2：审计原文「升级 `watcher` 支持多根目录监听」。
    /// 多根工作区下只监听当前激活根，用户切到另一个根再改文件就收不到事件，
    /// 界面上表现为「实时同步时好时坏」。
    ///
    /// 单个根监听失败（U 盘拔了、网络盘掉线）**不中断其它根**：
    /// 全部失败才报错，部分失败只记 warn —— 能监听到的总比一个都监听不到好。
    pub fn watch_roots(&mut self, roots: &[PathBuf]) -> AppResult<()> {
        self.watch_targets(roots, &[])
    }

    /// 开始监听一组根目录 + 一组单独打开的文件（第十一轮 `P7-BE`）。
    ///
    /// 单独文件已被某个根覆盖时**跳过** —— 递归监听父目录就够了，
    /// 再挂一个非递归监听只会让同一事件到两次。
    pub fn watch_targets(
        &mut self,
        roots: &[PathBuf],
        standalone_files: &[PathBuf],
    ) -> AppResult<()> {
        self.stop();
        if roots.is_empty() && standalone_files.is_empty() {
            return Ok(());
        }
        let (tx, rx) = channel();
        // P1-4 ③：debouncer 的 handler 用闭包而不是裸 `Sender` —— 它实现的
        // `DebounceEventHandler` 允许我们「转发事件 + 打条件唤醒信号」两件事
        // 在一个回调里做完。信号必须在 `send` 之后打，否则推送线程被唤醒
        // 去 `try_recv` 时事件可能还没进通道。
        let signal = self.signal.clone();
        let handler = move |res: DebounceEventResult| {
            let _ = tx.send(res);
            signal.notify();
        };
        let mut debouncer = new_debouncer(DEBOUNCE, None, handler)
            .map_err(|e| AppError::Other(format!("文件监听启动失败：{e}")))?;

        let mut ok: Vec<PathBuf> = Vec::new();
        let mut last_err: Option<String> = None;
        for root in roots {
            if !root.is_dir() {
                continue;
            }
            // notify-debouncer-full 0.3 的 watch 挂在内部的 watcher 上
            match debouncer.watcher().watch(root, RecursiveMode::Recursive) {
                Ok(()) => ok.push(root.clone()),
                Err(e) => {
                    log::warn!("无法监听这个目录（跳过）：{} — {e}", root.display());
                    last_err = Some(format!("{}", e));
                }
            }
        }

        // 单独文件：退一步监听父目录（非递归），收到事件后在 `try_recv` 里
        // 按完整路径逐条比对，只放行命中清单的那些。
        let mut files_ok: Vec<PathBuf> = Vec::new();
        let mut dirs_watched: Vec<PathBuf> = ok.clone();
        for file in standalone_files {
            let mut covered = false;
            for root in &ok {
                if path_starts_with(file, root) {
                    covered = true;
                    break;
                }
            }
            if covered {
                continue;
            }
            let Some(parent) = file.parent() else {
                continue;
            };
            if parent.as_os_str().is_empty() || !parent.is_dir() {
                log::warn!("单独文件的父目录不可用，跳过监听：{}", file.display());
                continue;
            }
            // 同一目录下有两个单独文件时只挂一次 watch
            let already = dirs_watched.iter().any(|d| echo_key(d) == echo_key(parent));
            if !already {
                match debouncer
                    .watcher()
                    .watch(parent, RecursiveMode::NonRecursive)
                {
                    Ok(()) => dirs_watched.push(parent.to_path_buf()),
                    Err(e) => {
                        log::warn!("无法监听这个目录（跳过）：{} — {e}", parent.display());
                        last_err = Some(format!("{}", e));
                        continue;
                    }
                }
            }
            files_ok.push(file.clone());
        }

        if dirs_watched.is_empty() {
            let msg = last_err.unwrap_or_else(|| "没有可监听的目录".into());
            return Err(AppError::Other(format!("无法监听这个目录：{msg}")));
        }

        self.debouncer = Some(debouncer);
        self.roots = ok;
        self.standalone_files = files_ok;
        self.rx = Some(rx);
        Ok(())
    }

    /// 开始监听单个根目录（保留旧接口，内部走多根实现）
    pub fn watch(&mut self, root: &Path) -> AppResult<()> {
        self.watch_roots(&[root.to_path_buf()])
    }

    pub fn stop(&mut self) {
        self.debouncer = None;
        self.roots.clear();
        self.standalone_files.clear();
        self.rx = None;
    }

    pub fn is_watching(&self) -> bool {
        self.debouncer.is_some()
    }

    /// 当前监听的所有根（P1-2：多根）
    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    /// 当前单独监听的文件（第十一轮 `P7-BE`）
    pub fn standalone_files(&self) -> &[PathBuf] {
        &self.standalone_files
    }

    /// 当前监听的首个根（兼容单根调用点 / 调试展示）
    pub fn root(&self) -> Option<&Path> {
        self.roots.first().map(|p| p.as_path())
    }

    /// 登记一次"自己写入"，供回声抑制使用
    ///
    /// 必须在**写盘之后**调用（这样读到的才是自己写的那份指纹）。
    /// 调用方若在写盘前就调，指纹会是旧的，随后的真实事件会被当成「别人的修改」上报。
    pub fn note_self_write(&self, path: &Path) {
        let key = echo_key(path);
        let mut map = match self.echoes.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        // 清理过期的
        map.retain(|_, v| v.at.elapsed() < ECHO_WINDOW);
        map.insert(
            key,
            WriteEcho {
                at: Instant::now(),
                stamp: FileStamp::of(path),
            },
        );
    }

    /// 判断某个路径的事件是不是自己写的
    ///
    /// 两步判断（P1-2）：
    /// 1. 时间窗口内登记过？没登记就一定不是自己。
    /// 2. 登记过还要看磁盘现状**是否仍等于**我们写的那一刻——别人在这 3 秒里
    ///    又改了一次，指纹就变了，那这次修改应该照常上报。
    fn is_self_echo(&self, path: &Path) -> bool {
        let map = match self.echoes.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let Some(echo) = map.get(&echo_key(path)) else {
            return false;
        };
        if echo.at.elapsed() >= ECHO_WINDOW {
            return false;
        }
        match &echo.stamp {
            // 登记时没读到指纹：退化成纯时间窗口
            None => true,
            Some(written) => match FileStamp::of(path) {
                // 文件已经不在了（被我们写完又删？）→ 当作自己的动作
                None => true,
                // 指纹一致 → 确实是我们写的那一版
                Some(now) => &now == written,
            },
        }
    }

    /// 非阻塞取一批变化；没有事件返回 None
    pub fn try_recv(&self) -> Option<FsChangeBatch> {
        let rx = self.rx.as_ref()?;
        // R11-P7：以前只要 `roots` 为空就直接返回 —— 于是「单独打开一篇工作区
        // 外的笔记」时，父目录上挂的那次 watch 收到的事件全被这行吃掉。
        if self.roots.is_empty() && self.standalone_files.is_empty() {
            return None;
        }
        let roots = self.roots.clone();
        let mut batch = FsChangeBatch::default();
        let mut got_any = false;

        // 把当前所有可用事件都收掉
        loop {
            match rx.try_recv() {
                Ok(Ok(events)) => {
                    got_any = true;
                    for ev in events {
                        for path in &ev.paths {
                            // P1-2：多根下要先判断这条路径属于哪个根，
                            // 相对路径必须相对**它自己的根**算，否则会得到 ../../xxx。
                            //
                            // 第三轮审计 P1-4 ②：这里原来是 `roots.iter().find(..)`，
                            // 即「插入序第一个匹配」。当根是嵌套关系（`D:\笔记` 与
                            // `D:\笔记\子目录` 同时被添加）时，结果取决于用户先加哪个根，
                            // 于是 rel 会算成 `子目录/x.md` 或 `x.md` 两种形态，
                            // 侧栏刷新刷错根、反链归属也跟着错。
                            // 改走 `deepest_root`：归属**最深**的那个根。
                            if let Some(i) = crate::path_guard::deepest_root(path, &roots) {
                                self.classify(&roots[i], path, &ev.kind, &mut batch);
                                continue;
                            }
                            // R11-P7：不在任何根里 → 看是不是单独打开的那些文件。
                            //
                            // **必须逐条精确比对完整路径**：父目录是非递归监听的，
                            // 同目录下别的文件（包括别的 .md）改一下也会进这个分支，
                            // 那些改动跟当前文档毫无关系，推给前端只会让侧栏白刷新
                            // 一次、甚至让用户以为自己看的那篇被改了。
                            if let Some(file) = self.match_standalone(path) {
                                // rel 用**文件名**：单独打开的文件没有根，
                                // 前端只需要一个可读的标识，不参与路径拼接。
                                let name = file
                                    .file_name()
                                    .map(|s| s.to_string_lossy().to_string())
                                    .unwrap_or_default();
                                self.classify_named(&name, &file, &ev.kind, &mut batch);
                            }
                        }
                    }
                }
                Ok(Err(errors)) => {
                    // R6-6：notify 的 `Err` 是**单条路径**的监听失败（句柄被外部
                    // 程序占用、路径被删、权限被改），不是「整个 watcher 挂了」。
                    // 以前这里直接丢掉，用户看到的现象是「文件改了侧栏不刷新」，
                    // 日志里一个字都没有，完全无法排查。
                    //
                    // 只 warn 不打 error：这类失败通常是暂时的（编辑器正在
                    // 原子替换文件时 Windows 会短暂锁住句柄），下一次事件就恢复。
                    // `got_any` 仍置真 —— 确实有事件发生过，调用方据此决定
                    // 要不要推一次 `fs-changed`（哪怕 batch 是空的，侧栏也该
                    // 重新拉一次，因为「看不出来发生了什么」本身就是要刷新）。
                    got_any = true;
                    for e in errors {
                        log::warn!("文件监听异常：{e}");
                    }
                }
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => break,
            }
        }

        if !got_any || batch.is_empty() {
            None
        } else {
            Some(batch)
        }
    }

    /// 这个事件路径是不是清单里某个单独打开的文件（规范化后精确相等）。
    fn match_standalone(&self, path: &Path) -> Option<PathBuf> {
        let key = echo_key(path);
        self.standalone_files
            .iter()
            .find(|f| echo_key(f) == key)
            .cloned()
    }

    fn classify(
        &self,
        root: &Path,
        path: &Path,
        kind: &notify::EventKind,
        batch: &mut FsChangeBatch,
    ) {
        // 必须在根目录内
        if !path_starts_with(path, root) {
            return;
        }
        self.classify_inner(&crate::scanner::rel_slash(root, path), path, kind, batch)
    }

    /// 单独文件的分支：`rel` 用文件名而不是相对根路径。
    fn classify_named(
        &self,
        rel: &str,
        path: &Path,
        kind: &notify::EventKind,
        batch: &mut FsChangeBatch,
    ) {
        self.classify_inner(rel, path, kind, batch)
    }

    fn classify_inner(
        &self,
        rel: &str,
        path: &Path,
        kind: &notify::EventKind,
        batch: &mut FsChangeBatch,
    ) {
        use notify::EventKind;

        // 只关心 md 与图片（其它文件不影响阅读）
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let is_md = {
            let lower = name.to_lowercase();
            lower.ends_with(".md")
                || lower.ends_with(".markdown")
                || lower.ends_with(".mdown")
                || lower.ends_with(".mkd")
        };
        let is_img = {
            let lower = name.to_lowercase();
            [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp"]
                .iter()
                .any(|e| lower.ends_with(e))
        };
        if !is_md && !is_img {
            return;
        }
        // 跳过临时文件
        if name.contains("mdreader-tmp") || name.ends_with(".tmp") {
            return;
        }
        // 回声抑制
        if self.is_self_echo(path) {
            return;
        }

        let change = FsChange {
            kind: String::new(),
            rel: rel.to_string(),
            // P0-3：不能让前端拿到混合分隔符。`notify` 给的路径来自
            // `canonicalize()`（反斜杠），而前端拼出来的键是正斜杠，
            // 两边对不上就会出现「事件收到了但界面没刷新」。
            path: crate::path_guard::display_path(path),
        };

        match kind {
            EventKind::Create(_) => {
                batch.created.push(FsChange {
                    kind: "created".into(),
                    ..change
                });
            }
            EventKind::Remove(_) => {
                batch.removed.push(FsChange {
                    kind: "removed".into(),
                    ..change
                });
            }
            EventKind::Modify(notify::event::ModifyKind::Name(_)) => {
                batch.renamed.push(FsChange {
                    kind: "renamed".into(),
                    ..change
                });
            }
            EventKind::Modify(_) => {
                batch.modified.push(FsChange {
                    kind: "modified".into(),
                    ..change
                });
            }
            _ => {}
        }
    }
}

/// 回声表的键：规范化的路径字符串（正斜杠 + 大写盘符 + **全小写**）。
///
/// 为什么不用 `PathBuf` 当键：`PathBuf` 的 `Hash`/`Eq` 是逐字节比较，
/// `D:\X\a.md` 和 `d:\x\a.md` 会落到两个桶里。而这两个字符串在 Windows 上
/// 指的是同一个文件——于是 `note_self_write` 用哪个写法登记，就得保证事件
/// 回来时也是同一个写法，这在实际调用链里根本保证不了（一处走
/// `canonicalize()` 得到反斜杠，另一处是前端传来的正斜杠）。
///
/// 第三轮审计 P1-4 ①：这里原来只有 `store::path_key`，它统一分隔符 +
/// 大写盘符但**不做整串小写**（它的注释明确说"不做整串小写"，
/// 因为 SQLite 里存的是原始大小写）。于是 `D:\Notes\A.md` 与 `d:/notes/a.md`
/// 会得到两个不同的键：自写登记一个、notify 回来另一个，`is_self_echo`
/// 认不出是自己的回声，把用户刚保存的文档当成"外部修改"再刷一遍
/// （前端表现为保存后侧栏抖动、编辑器可能被强制重新载入）。
///
/// 现在与 [`dedupe_key`] 用同一套规范化：`display_path` + `to_lowercase()`。
/// 两者必须保持一致，否则"去重认为同一个文件、回声认为两个文件"，
/// 症状极难排查。
pub(crate) fn echo_key(path: &Path) -> String {
    crate::path_guard::display_path(path).to_lowercase()
}

/// 把一批变化去重（同一路径只保留一次，优先级：removed > created > renamed > modified）
///
/// 去重键是「根 + 相对路径」而不是只有相对路径（P0-3）：多根工作区里
/// `README.md` 在 A 根和 B 根下都存在，只按 `rel` 去重会把其中一条吃掉，
/// 表现为「改了 B 根的 README，列表里 A 根那个也刷新了 / B 根这个没刷新」。
pub fn dedupe(batch: FsChangeBatch) -> FsChangeBatch {
    use std::collections::HashSet;
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = FsChangeBatch::default();

    for c in batch.removed {
        if seen.insert(dedupe_key(&c)) {
            out.removed.push(c);
        }
    }
    for c in batch.created {
        if seen.insert(dedupe_key(&c)) {
            out.created.push(c);
        }
    }
    for c in batch.renamed {
        if seen.insert(dedupe_key(&c)) {
            out.renamed.push(c);
        }
    }
    for c in batch.modified {
        if seen.insert(dedupe_key(&c)) {
            out.modified.push(c);
        }
    }
    out
}

/// 去重用的键：绝对路径（已规范化）+ 相对路径。
///
/// 用绝对路径当主键而不是只有 `rel`，是因为绝对路径本身就唯一、且已经包含
/// 根的信息；`rel` 一起带上只是为了让键在没有绝对路径时仍然可用。
///
/// 绝对路径要过一遍 [`crate::path_guard::display_path`] 再**小写**：
/// 分隔符/盘符写法不同但实际是同一个文件的变化必须能合并（Windows 不区分
/// 大小写），而不同根下的同名文件因为绝对路径不同则保持独立。
fn dedupe_key(c: &FsChange) -> String {
    if c.path.is_empty() {
        return c.rel.to_lowercase();
    }
    let norm = crate::path_guard::display_path(Path::new(&c.path)).to_lowercase();
    format!("{norm}\u{1}{}", c.rel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn batch_empty_and_total() {
        let b = FsChangeBatch::default();
        assert!(b.is_empty());
        assert_eq!(b.total(), 0);
    }

    #[test]
    fn batch_counts_all_kinds() {
        let mut b = FsChangeBatch::default();
        b.created.push(FsChange {
            kind: "created".into(),
            rel: "a.md".into(),
            path: "D:\\ws\\a.md".into(),
        });
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "b.md".into(),
            path: "D:\\ws\\b.md".into(),
        });
        assert!(!b.is_empty());
        assert_eq!(b.total(), 2);
    }

    #[test]
    fn dedupe_keeps_highest_priority() {
        let mut b = FsChangeBatch::default();
        // 同一文件既有 modified 又有 removed
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "x.md".into(),
            path: "D:\\ws\\x.md".into(),
        });
        b.removed.push(FsChange {
            kind: "removed".into(),
            rel: "x.md".into(),
            path: "D:\\ws\\x.md".into(),
        });
        let out = dedupe(b);
        assert_eq!(out.removed.len(), 1, "removed 优先");
        assert_eq!(out.modified.len(), 0);
    }

    #[test]
    fn dedupe_keeps_distinct_paths() {
        let mut b = FsChangeBatch::default();
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "a.md".into(),
            path: "D:\\ws\\a.md".into(),
        });
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "b.md".into(),
            path: "D:\\ws\\b.md".into(),
        });
        let out = dedupe(b);
        assert_eq!(out.modified.len(), 2);
    }

    #[test]
    fn echo_registration_and_expiry() {
        let w = WatcherState::new();
        let p = Path::new(r"D:\ws\a.md");
        w.note_self_write(p);
        assert!(w.is_self_echo(p), "刚登记应算回声");
        assert!(
            !w.is_self_echo(Path::new(r"D:\ws\other.md")),
            "别的文件不算"
        );
    }

    #[test]
    fn watch_and_stop_lifecycle() {
        let tmp = tempfile::tempdir().expect("tmp");
        let mut w = WatcherState::new();
        assert!(!w.is_watching());
        w.watch(tmp.path()).expect("watch");
        assert!(w.is_watching());
        assert_eq!(w.root(), Some(tmp.path()));
        w.stop();
        assert!(!w.is_watching());
        assert!(w.root().is_none());
    }

    #[test]
    fn watch_detects_new_md_file() {
        let tmp = tempfile::tempdir().expect("tmp");
        let mut w = WatcherState::new();
        w.watch(tmp.path()).expect("watch");

        std::thread::sleep(Duration::from_millis(300));
        let f = tmp.path().join("new.md");
        std::fs::write(&f, "# hi\n").expect("w");

        // 等 debounce（350ms）+ 余量
        let mut got = None;
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(100));
            if let Some(b) = w.try_recv() {
                got = Some(b);
                break;
            }
        }
        let batch = got.expect("应检测到新文件");
        let all: Vec<String> = batch
            .created
            .iter()
            .chain(batch.modified.iter())
            .map(|c| c.rel.clone())
            .collect();
        assert!(
            all.iter().any(|r| r == "new.md"),
            "应报告 new.md，实际 {all:?}"
        );
    }

    #[test]
    fn echo_suppresses_own_write() {
        let tmp = tempfile::tempdir().expect("tmp");
        let mut w = WatcherState::new();
        w.watch(tmp.path()).expect("watch");
        std::thread::sleep(Duration::from_millis(300));

        let f = tmp.path().join("own.md");
        // 先登记回声，再写盘
        w.note_self_write(&f);
        std::fs::write(&f, "# own\n").expect("w");

        // 等同样长时间，不应收到事件
        let mut received = false;
        for _ in 0..25 {
            std::thread::sleep(Duration::from_millis(100));
            if w.try_recv().is_some() {
                received = true;
                break;
            }
        }
        assert!(!received, "自己写入的事件应被抑制");
    }

    #[test]
    fn non_md_files_ignored() {
        let tmp = tempfile::tempdir().expect("tmp");
        let mut w = WatcherState::new();
        w.watch(tmp.path()).expect("watch");
        std::thread::sleep(Duration::from_millis(300));

        std::fs::write(tmp.path().join("data.txt"), "x").expect("w");

        let mut received = false;
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(100));
            if w.try_recv().is_some() {
                received = true;
                break;
            }
        }
        assert!(!received, "非 md 文件不应触发事件");
    }

    // ---------------- P1-2：多根 + 指纹回声 ----------------

    #[test]
    fn watch_roots_accepts_multiple_and_reports_relative_to_own_root() {
        // P1-2：多根工作区下只监听激活根，切到另一个根改文件就收不到事件。
        let a = tempfile::tempdir().expect("a");
        let b = tempfile::tempdir().expect("b");
        let mut w = WatcherState::new();
        w.watch_roots(&[a.path().to_path_buf(), b.path().to_path_buf()])
            .expect("watch roots");
        assert_eq!(w.roots().len(), 2, "两个根都要监听");
        std::thread::sleep(Duration::from_millis(300));

        // 在**第二个**根里写文件：相对路径必须相对第二个根算（不能是 ../xxx）
        std::fs::write(b.path().join("second.md"), "# 2\n").expect("w");

        let mut got: Option<FsChangeBatch> = None;
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(100));
            if let Some(batch) = w.try_recv() {
                got = Some(batch);
                break;
            }
        }
        let batch = got.expect("第二个根的变化也应被看到");
        let all: Vec<String> = batch
            .created
            .iter()
            .chain(batch.modified.iter())
            .map(|c| c.rel.clone())
            .collect();
        assert!(
            all.iter().any(|r| r == "second.md"),
            "rel 应相对它自己的根，实际 {all:?}"
        );
        // 不能出现 ../ 或绝对路径
        assert!(
            all.iter()
                .all(|r| !r.starts_with("..") && !r.contains("://")),
            "相对路径越界：{all:?}"
        );
    }

    #[test]
    fn watch_roots_skips_missing_dir_but_keeps_the_rest() {
        // 一个根不存在（U 盘拔了）不该让整个监听失败。
        let a = tempfile::tempdir().expect("a");
        let gone = a.path().join("不存在的子目录");
        let mut w = WatcherState::new();
        w.watch_roots(&[gone.clone(), a.path().to_path_buf()])
            .expect("部分失败也要成功");
        assert_eq!(w.roots().len(), 1);
        assert_eq!(w.roots()[0], a.path());
    }

    #[test]
    fn watch_roots_all_missing_is_an_error() {
        let mut w = WatcherState::new();
        let gone = std::env::temp_dir().join("mdreader-绝对不存在的目录-zzz");
        let r = w.watch_roots(&[gone]);
        assert!(r.is_err(), "一个都没监听上应该报错");
        assert!(!w.is_watching());
    }

    #[test]
    fn echo_uses_fingerprint_so_external_write_still_reports() {
        // P1-2：登记回声后，**别人**又改了这个文件 → 指纹变了，
        // 这次修改必须照常上报，否则用户永远看不到「文件已在外部更新」。
        let tmp = tempfile::tempdir().expect("tmp");
        let f = tmp.path().join("own.md");
        std::fs::write(&f, "# v1\n").expect("w");

        let mut w = WatcherState::new();
        w.watch(tmp.path()).expect("watch");
        std::thread::sleep(Duration::from_millis(300));

        // 1) 我们自己写 v1 并登记（写盘之后登记，指纹=v1）
        w.note_self_write(&f);
        assert!(w.is_self_echo(&f), "刚写完应算回声");

        // 2) 外部程序把内容改成 v2
        std::fs::write(&f, "# v2 别人改的\n").expect("w2");

        // 3) 指纹已变 → 不再算自己的回声
        assert!(!w.is_self_echo(&f), "磁盘内容已变，不能再压成自己的回声");
    }

    #[test]
    fn echo_falls_back_to_time_window_when_file_absent() {
        // 登记时文件还不存在（或读不到）→ 退化成纯时间窗口判断，
        // 不能因为「读不到指纹」就一律当成外部修改（否则自己新建文件会自我提示）。
        let tmp = tempfile::tempdir().expect("tmp");
        let f = tmp.path().join("brand-new.md");
        let w = WatcherState::new();
        assert!(!f.exists());
        w.note_self_write(&f);
        assert!(w.is_self_echo(&f), "读不到指纹时按时间窗口处理");
    }

    #[test]
    fn file_stamp_detects_content_change() {
        let tmp = tempfile::tempdir().expect("tmp");
        let f = tmp.path().join("x.md");
        std::fs::write(&f, "# a\n").expect("w");
        let s1 = FileStamp::of(&f).expect("stamp");
        std::fs::write(&f, "# b\n").expect("w");
        let s2 = FileStamp::of(&f).expect("stamp");
        assert_ne!(s1, s2, "内容变了指纹必须不同");
        // 同一个文件连续读两次应当相同
        assert_eq!(s2, FileStamp::of(&f).expect("stamp"));
    }

    /* ---------------- P0-3：回声键归范 + 去重按根 ---------------- */

    #[test]
    fn echo_key_is_case_and_separator_insensitive() {
        // 回声键必须是「正斜杠 + 全小写」的规范形式，否则同一文件的不同写法
        // 会落到哈希表的不同桶里，自己写的事件被当成外部修改抛给前端。
        // （第三轮审计 P1-4 ① 之后盘符与路径体都折叠成小写。）
        assert_eq!(echo_key(Path::new(r"D:\ws\a.md")), "d:/ws/a.md");
        assert_eq!(echo_key(Path::new("d:/ws/a.md")), "d:/ws/a.md");
        assert_eq!(echo_key(Path::new(r"d:\ws\a.md")), "d:/ws/a.md");
        assert_eq!(echo_key(Path::new(r"d:/ws\a.md")), "d:/ws/a.md");
        // 三种写法得到同一个键
        assert_eq!(
            echo_key(Path::new(r"D:\ws\a.md")),
            echo_key(Path::new("d:/ws/a.md"))
        );
        // 不同文件仍然是不同的键
        assert_ne!(
            echo_key(Path::new(r"D:\ws\a.md")),
            echo_key(Path::new(r"D:\ws\b.md"))
        );
    }

    #[test]
    fn echo_key_folds_path_body_case() {
        // 第三轮审计 P1-4 ①：`echo_key` 原来只走 `store::path_key`，
        // 它统一分隔符 + 大写盘符但**不整串小写**。于是 `D:\Notes\A.md`
        // 与 `d:/notes/a.md` 是两个键 —— 用户保存后用正斜杠小写路径
        // 收到事件，认不出是自己的回声，刚保存的文档被当成外部修改再刷一遍。
        let upper = echo_key(Path::new(r"D:\Notes\A.md"));
        let lower = echo_key(Path::new("d:/notes/a.md"));
        assert_eq!(upper, "d:/notes/a.md", "路径体必须折叠成小写：{upper}");
        assert_eq!(upper, lower, "同一文件的大小写不同写法必须是同一个回声键");
        // 中文路径体（无大小写）也要与混合斜杠写法一致
        assert_eq!(
            echo_key(Path::new(r"D:\笔记\子目录\A.MD")),
            echo_key(Path::new("d:/笔记/子目录/a.md"))
        );
    }

    #[test]
    fn note_self_write_matches_regardless_of_path_body_case() {
        // P1-4 ① 的端到端版本：登记用大写混合写法，事件用小写正斜杠写法。
        let w = WatcherState::new();
        w.note_self_write(Path::new(r"D:\Notes\A.md"));
        assert!(
            w.is_self_echo(Path::new("d:/notes/a.md")),
            "路径体大小写不同也必须命中自己写入的回声"
        );
        // 未登记过的同目录另一个文件仍然要当外部修改
        assert!(!w.is_self_echo(Path::new("d:/notes/b.md")));
    }

    #[test]
    fn deepest_root_wins_when_roots_are_nested() {
        // 第三轮审计 P1-4 ②：嵌套根必须归属更深（更长）的那个根。
        let roots = vec![PathBuf::from(r"D:\笔记"), PathBuf::from(r"D:\笔记\子目录")];
        // 落在更深根里的文件必须归属子目录根（index = 1）
        assert_eq!(
            crate::path_guard::deepest_root(Path::new(r"D:\笔记\子目录\x.md"), &roots),
            Some(1),
            "嵌套根下必须选最深的那个根，而不是插入序第一个"
        );
        // 只落在外层根里的文件仍然归属外层根
        assert_eq!(
            crate::path_guard::deepest_root(Path::new(r"D:\笔记\y.md"), &roots),
            Some(0)
        );
        // 插入顺序反过来也一样 —— 结果不能依赖用户先加哪个根
        let reversed: Vec<PathBuf> = roots.iter().rev().cloned().collect();
        assert_eq!(
            crate::path_guard::deepest_root(Path::new(r"D:\笔记\子目录\x.md"), &reversed),
            Some(0),
            "插入序反过来后，深根在下标 0，仍须命中深根"
        );
        // 三个层级的嵌套
        let three = vec![
            PathBuf::from(r"D:\a"),
            PathBuf::from(r"D:\a\b\c"),
            PathBuf::from(r"D:\a\b"),
        ];
        assert_eq!(
            crate::path_guard::deepest_root(Path::new(r"D:\a\b\c\d.md"), &three),
            Some(1)
        );
        // 一个都不命中
        assert_eq!(
            crate::path_guard::deepest_root(Path::new(r"E:\other\x.md"), &roots),
            None
        );
        // 空根列表不 panic
        assert_eq!(
            crate::path_guard::deepest_root(Path::new(r"D:\x.md"), &[]),
            None
        );
    }

    #[test]
    fn watcher_attributes_change_to_deepest_root() {
        // P1-4 ② 在 watcher 侧的表现：同一个文件同时监听了外层根与内层根，
        // `try_recv` 生成的 rel 必须相对**最深**的根算，否则侧栏刷错根。
        //
        // 这里不依赖真实文件系统事件（那要等 350ms 防抖且受调度影响），
        // 而是直接验证 try_recv 用的归属规则与 classify 用的 rel 计算一致：
        // 用 `deepest_root` 选根，再用 `scanner::rel_slash` 算 rel。
        let tmp = tempfile::tempdir().expect("tempdir");
        let outer = tmp.path().join("笔记");
        let inner = outer.join("子目录");
        std::fs::create_dir_all(&inner).expect("mkdir");
        let file = inner.join("x.md");
        std::fs::write(&file, "内容").expect("write");

        // 路径都用 canonicalize 之后的形态，模拟 notify 给的真实路径
        let outer = crate::path_guard::canonicalize(&outer).expect("canon");
        let inner = crate::path_guard::canonicalize(&inner).expect("canon");
        let file = crate::path_guard::canonicalize(&file).expect("canon");
        let roots = vec![outer.clone(), inner.clone()];

        let i = crate::path_guard::deepest_root(&file, &roots).expect("必须归属某个根");
        assert_eq!(roots[i], inner, "必须归属更深的内层根");
        assert_eq!(
            crate::scanner::rel_slash(&roots[i], &file),
            "x.md",
            "rel 必须相对最深的根算，而不是相对外层根算成 子目录/x.md"
        );
    }

    #[test]
    fn note_self_write_matches_regardless_of_drive_letter_case() {
        // 对应审计原文：`echoes` 用裸 PathBuf 当键，`D:\X\a.md` 与 `d:\x\a.md`
        // 不同键 → 自我写入抑制失效。
        let w = WatcherState::new();
        w.note_self_write(Path::new(r"D:\ws\a.md"));
        assert!(w.is_self_echo(Path::new(r"D:\ws\a.md")));
        assert!(
            w.is_self_echo(Path::new("d:/ws/a.md")),
            "小写盘符 + 正斜杠的同一文件也必须命中回声"
        );
        assert!(
            w.is_self_echo(Path::new(r"d:\ws\a.md")),
            "小写盘符 + 反斜杠的同一文件也必须命中回声"
        );
        assert!(
            !w.is_self_echo(Path::new(r"D:\ws\b.md")),
            "别的文件不算回声"
        );
    }

    #[test]
    fn echo_registered_with_lowercase_drive_is_found_by_canonical_form() {
        // 反向：登记用正斜杠写法，事件回来是反斜杠（notify 给的形态）
        let w = WatcherState::new();
        w.note_self_write(Path::new("d:/ws/x.md"));
        assert!(w.is_self_echo(Path::new(r"D:\ws\x.md")));
    }

    #[test]
    fn dedupe_keeps_same_rel_from_different_roots() {
        // 对应审计原文：dedupe 只按 c.rel 去重，多根下同名文件被并成一条。
        let mut b = FsChangeBatch::default();
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "README.md".into(),
            path: "D:/rootA/README.md".into(),
        });
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "README.md".into(),
            path: "D:/rootB/README.md".into(),
        });
        let out = dedupe(b);
        assert_eq!(out.modified.len(), 2, "同名但不同根的文件不能合并");
        let paths: Vec<&str> = out.modified.iter().map(|c| c.path.as_str()).collect();
        assert!(paths.contains(&"D:/rootA/README.md"));
        assert!(paths.contains(&"D:/rootB/README.md"));
    }

    #[test]
    fn dedupe_still_collapses_same_file_with_different_separators() {
        // 同一条变化的两种写法（分隔符/盘符大小写不同）必须仍然只留一条，
        // 否则去重退化成完全不去重，前端会收到重复刷新。
        let mut b = FsChangeBatch::default();
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "a.md".into(),
            path: "D:/ws/a.md".into(),
        });
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "a.md".into(),
            path: "d:\\ws\\a.md".into(),
        });
        let out = dedupe(b);
        assert_eq!(out.modified.len(), 1, "同一文件的不同写法仍要去重");
    }

    #[test]
    fn dedupe_priority_survives_cross_root_names() {
        // 优先级规则在加了根维度之后依然成立
        let mut b = FsChangeBatch::default();
        b.modified.push(FsChange {
            kind: "modified".into(),
            rel: "n.md".into(),
            path: "D:/A/n.md".into(),
        });
        b.removed.push(FsChange {
            kind: "removed".into(),
            rel: "n.md".into(),
            path: "D:/A/n.md".into(),
        });
        b.created.push(FsChange {
            kind: "created".into(),
            rel: "n.md".into(),
            path: "D:/B/n.md".into(),
        });
        let out = dedupe(b);
        assert_eq!(out.removed.len(), 1, "A 根的 removed 优先");
        assert_eq!(out.modified.len(), 0, "A 根的 modified 被压制");
        assert_eq!(out.created.len(), 1, "B 根的同名文件不受影响");
    }

    /* ---------------- 第十一轮 P7-BE：独立单文件监听 ---------------- */

    #[test]
    fn standalone_file_changes_are_reported_when_no_roots() {
        // 这条是本轮的核心回归：没有工作区根、只有一个单独打开的文件时，
        // 以前 `try_recv` 在 `roots.is_empty()` 就早退，事件被彻底吞掉。
        let tmp = tempfile::tempdir().expect("tmp");
        let target = tmp.path().join("solo.md");
        std::fs::write(&target, "# v1\n").expect("w");

        let mut w = WatcherState::new();
        w.watch_targets(&[], std::slice::from_ref(&target))
            .expect("watch");
        assert!(w.roots().is_empty(), "没有根");
        assert_eq!(w.standalone_files().len(), 1);
        std::thread::sleep(Duration::from_millis(300));

        std::fs::write(&target, "# v2 changed\n").expect("w");

        let mut got = None;
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(100));
            if let Some(b) = w.try_recv() {
                got = Some(b);
                break;
            }
        }
        let batch = got.expect("单独文件被改应当收到事件");
        let hits: Vec<&str> = batch
            .created
            .iter()
            .chain(batch.modified.iter())
            .map(|c| c.rel.as_str())
            .collect();
        assert!(
            hits.contains(&"solo.md"),
            "rel 应当是文件名 `solo.md`，实际 {hits:?}"
        );
        let full = batch
            .modified
            .iter()
            .chain(batch.created.iter())
            .map(|c| c.path.clone())
            .collect::<Vec<_>>();
        assert!(
            full.iter().any(|p| p.to_lowercase().ends_with("solo.md")),
            "path 应该是完整路径，实际 {full:?}"
        );
    }

    #[test]
    fn standalone_watch_ignores_sibling_files() {
        // 父目录是非递归监听的：同目录别的 md 改一下也会进事件流。
        // 那是完全无关的改动，推给前端只会让侧栏白刷一次。
        let tmp = tempfile::tempdir().expect("tmp");
        let target = tmp.path().join("mine.md");
        let sibling = tmp.path().join("theirs.md");
        std::fs::write(&target, "# mine\n").expect("w");
        std::fs::write(&sibling, "# theirs\n").expect("w");

        let mut w = WatcherState::new();
        w.watch_targets(&[], std::slice::from_ref(&target))
            .expect("watch");
        std::thread::sleep(Duration::from_millis(300));

        std::fs::write(&sibling, "# theirs changed\n").expect("w");

        let mut received = false;
        for _ in 0..25 {
            std::thread::sleep(Duration::from_millis(100));
            if w.try_recv().is_some() {
                received = true;
                break;
            }
        }
        assert!(!received, "同目录别的文件改动不该上报");
    }

    #[test]
    fn standalone_file_inside_a_root_is_not_watched_twice() {
        // 文件已在某个根里 → 递归监听已覆盖，不该再挂一次非递归监听
        // （否则同一事件会到两次，前端收到重复刷新）。
        let tmp = tempfile::tempdir().expect("tmp");
        let inside = tmp.path().join("in-root.md");
        std::fs::write(&inside, "# x\n").expect("w");

        let mut w = WatcherState::new();
        w.watch_targets(&[tmp.path().to_path_buf()], std::slice::from_ref(&inside))
            .expect("watch");
        assert_eq!(w.roots().len(), 1);
        assert!(
            w.standalone_files().is_empty(),
            "根里已有的文件不该再进单独清单"
        );
        w.stop();
    }

    #[test]
    fn standalone_files_in_same_dir_share_one_watch() {
        // 同一目录下两个单独文件：只挂一次非递归 watch。
        let tmp = tempfile::tempdir().expect("tmp");
        let a = tmp.path().join("a.md");
        let b = tmp.path().join("b.md");
        std::fs::write(&a, "# a\n").expect("w");
        std::fs::write(&b, "# b\n").expect("w");

        let mut w = WatcherState::new();
        w.watch_targets(&[], &[a.clone(), b.clone()])
            .expect("watch");
        assert_eq!(w.standalone_files().len(), 2, "两个文件都进清单");
        assert!(w.is_watching());
        w.stop();
    }

    #[test]
    fn standalone_missing_parent_is_skipped_without_failing() {
        // 文件所在的父目录不存在（刚被删）→ 跳过它，但不要让整次 watch 失败
        let tmp = tempfile::tempdir().expect("tmp");
        let ghost = tmp.path().join("gone-dir").join("x.md");
        let real = tmp.path().join("real.md");
        std::fs::write(&real, "# r\n").expect("w");

        let mut w = WatcherState::new();
        w.watch_targets(&[], &[ghost, real.clone()]).expect("watch");
        assert_eq!(w.standalone_files().len(), 1, "只留下真实存在的那个");
        assert!(w.is_watching());
        w.stop();
    }
}
