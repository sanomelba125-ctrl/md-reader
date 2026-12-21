//! 应用运行时共享状态。
//!
//! 用 `Mutex` 包起来，因为 Tauri 命令可能在多个线程上被调用。
//! 注意：**不要**在这里持有锁跨越 `.await`。
//!
//! # 锁的划分（第三轮审计 P2-4 ⑤）
//!
//! 早期版本所有东西（`Store`、`ScopeGuard`、根配置、索引、watcher、扫描作业）
//! 都挤在一个 `Mutex<Inner>` 里。这带来一个很实际的问题：**搜索**只需要读索引，
//! 但它要和其他一切互斥 —— 一次 2 秒的全量重建（`ensure_index` 的扫描阶段虽然
//! 已经把锁放开了，但真正 `build` 的那一刻仍要独占）、一次 `doc_save` 的
//! SQLite 写入、一次 watcher 轮询，彼此排队，UI 表现为「卡一下」。
//!
//! 现在把**读多写少的搜索索引**拆成独立的 `RwLock<IndexStore>`：
//! 多个搜索/反链查询可以并发读，写（重建/增量）才独占。
//!
//! 其余部分**有意保持在 `inner` 里不动**：`store`、`scope`、`workspace`
//! 三者的写入路径本来就短（一次 SQLite 单语句、一次内存 Vec 改动），
//! 拆开带来的收益远小于「多锁顺序」引入死锁的风险。真要继续拆，
//! 顺序必须是 `inner` → `index`（永远先拿大锁，再拿索引锁），
//! 而现在代码里**没有任何**地方同时持有两者，把这一点保持下去。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use crate::error::{AppError, AppResult};
use crate::path_guard::ScopeGuard;
use crate::search::{SearchIndex, SearchScope};
use crate::store::{default_db_path, Store};
use crate::watcher::WatcherState;
use crate::workspace::{Root, Workspace};

/// 数据目录位置（N09 便携模式）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DataLayout {
    /// exe 旁边有 portable.flag，数据在 exe 同目录的 data\
    Portable,
    /// 默认：%APPDATA%\MDReader\
    Roaming,
}

/// 全局共享状态
pub struct AppState {
    inner: Mutex<Inner>,
    /// 搜索索引（读多写少，独立 RwLock）。
    ///
    /// 见模块文档：拆出来的唯一目的就是让并发的搜索/反链查询不再和
    /// SQLite 写入、watcher 轮询抢同一把锁（P2-4 ⑤）。
    index: RwLock<IndexStore>,
}

/// 索引容器：原本在 `Inner` 里的 `indexes` + `index_built_at` 两字段。
#[derive(Debug, Default)]
struct IndexStore {
    /// 每个 root_id 一份搜索索引
    indexes: HashMap<String, SearchIndex>,
    /// 每个根目录索引最近一次构建的时间（毫秒），用于判断过期。
    ///
    /// **必须按 root_id 分开记。** 早期版本是全工作区一个 `i64`：
    /// 打开两个根目录时，搜 A 根会刷新这个全局时间戳，接着搜 B 根
    /// 就认为"刚建过、还是新鲜的"，于是 B 根永远不重建索引——
    /// 两个根互相遮蔽，用户在 B 根里搜不到任何东西（P0-4）。
    built_at: HashMap<String, i64>,
}

/// 索引有效期：超过这个时间就重扫一次，让新增/改名/删除的文件能被搜到。
///
/// 太短会让频繁搜索变慢（1 万文件约 2s），太长会让新文件「搜不到」。
/// 30 秒是折中：改完文件马上搜通常能命中，连续搜索也不会反复重扫。
const INDEX_TTL_MS: i64 = 30_000;

#[derive(Debug)]
struct Inner {
    /// 作用域守卫：哪些目录/文件允许访问
    scope: ScopeGuard,
    /// 当前工作区（一组根目录）
    workspace: Workspace,
    /// SQLite（懒打开）
    store: Option<Store>,
    /// 文件监听器（M6 / F25）
    watcher: WatcherState,
    /// 数据目录
    data_dir: PathBuf,
    /// 数据布局
    layout: DataLayout,
    /// 正在跑的扫描作业：job_id → 取消标志（P1-7）。
    ///
    /// 为什么要登记在状态里：`tree_scan` 跑在 `spawn_blocking` 的线程上，
    /// 前端要取消它只能靠 `scan_cancel` 命令 —— 那条命令跑在**另一个**
    /// 线程上，两边唯一的交集就是这个表。存 `Arc<AtomicBool>` 而不是
    /// 直接存标志，是因为扫描线程要把同一份标志搬进阻塞闭包里用。
    scan_jobs: HashMap<String, Arc<AtomicBool>>,
    /// 用户在设置页写的自定义忽略规则原文（R6-4）。
    ///
    /// 存**原文**而不是编译结果：`Gitignore` 是相对某个根目录编译的
    /// （`GitignoreBuilder::new(root)`），而工作区可以有多个根，
    /// 一份规则要为每个根各编一次。原文是唯一的真值来源，
    /// 编译结果按 root_id 缓存在 `ignore_cache` 里。
    ignore_rules: String,
    /// 是否已经从数据库读过一次 `ignore_rules`。
    ///
    /// 单靠 `ignore_rules.is_empty()` 判断会误判：用户主动清空规则时它也是
    /// 空串，那样每次扫描都会多查一次库。这个标记只在启动后第一次用到时翻一次。
    ignore_loaded: bool,
    /// 每个根目录编译好的忽略规则（key = root_id）。
    ///
    /// 为什么不每次现编：`index_touch_path` 会被 watcher 每个文件事件
    /// 调一次，规则有几条时编译一次约几十微秒，一秒钟几百个事件就是
    /// 白烧 CPU。规则原文一变就整表清空（见 [`AppState::set_ignore_rules`]）。
    ignore_cache: HashMap<String, Arc<crate::scanner::CustomIgnore>>,
}

impl AppState {
    pub fn new() -> Self {
        let (data_dir, layout) = resolve_data_dir();
        let _ = std::fs::create_dir_all(&data_dir);
        Self {
            inner: Mutex::new(Inner {
                scope: ScopeGuard::new(),
                workspace: Workspace::new("默认工作区"),
                store: None,
                watcher: WatcherState::new(),
                data_dir,
                layout,
                scan_jobs: HashMap::new(),
                ignore_rules: String::new(),
                ignore_loaded: false,
                ignore_cache: HashMap::new(),
            }),
            index: RwLock::new(IndexStore::default()),
        }
    }

    /// 只用一次：拿数据目录和布局
    pub fn data_dir(&self) -> PathBuf {
        match self.inner.lock() {
            Ok(g) => g.data_dir.clone(),
            Err(_) => PathBuf::from("."),
        }
    }

    pub fn layout(&self) -> DataLayout {
        match self.inner.lock() {
            Ok(g) => g.layout,
            Err(_) => DataLayout::Roaming,
        }
    }

    /// 覆盖数据目录（v3.2 · Android 必需）。
    ///
    /// 为什么必须有这个入口：[`resolve_data_dir`] 的兜底是
    /// `std::env::temp_dir()`，那是 Windows 桌面语境下的合理猜测 ——
    /// 便携模式优先、否则 `%APPDATA%{\}MDReader`。放到 Android 上
    /// 两条都不成立：**没有 `APPDATA` 这个环境变量**，于是所有用户的
    /// 阅读进度/批注/收藏全落进 `temp_dir()`，而 Android 的临时目录
    /// 由系统随时清理，重启一次数据就没了。
    ///
    /// Android 正确的位置只能从 Tauri 的应用上下文拿
    /// （`app.path().app_data_dir()`），而 `.setup` 里才第一次拿得到
    /// `AppHandle`，此时 `AppState::new()` 已经在 `.manage()` 里跑过了。
    /// 所以只能事后再覆盖一次。
    ///
    /// 调用时会**丢弃已打开的 store**：Sqlite 连接绑在旧路径上，留着
    /// 会让后续写入跑进临时目录。`store: None` 之后下一次 `with_store`
    /// 会按新的 `data_dir` 重新懒打开。
    ///
    /// **Windows 端不调这个方法**：桌面的 `resolve_data_dir()` 与
    /// `portable.flag` 判定逻辑一个字都没动（红线：桌面零回归）。
    pub fn set_data_dir(&self, dir: PathBuf, layout: DataLayout) {
        let _ = std::fs::create_dir_all(&dir);
        self.with_inner_mut(|g| {
            if g.data_dir != dir {
                g.store = None;
                g.data_dir = dir;
                g.layout = layout;
            }
        });
    }

    /// 在作用域守卫上执行一段逻辑（读）
    pub fn with_scope<T>(&self, f: impl FnOnce(&ScopeGuard) -> T) -> T {
        self.with_inner(|g| f(&g.scope))
    }

    /// 在作用域守卫上执行一段逻辑（写）
    pub fn with_scope_mut<T>(&self, f: impl FnOnce(&mut ScopeGuard) -> T) -> T {
        self.with_inner_mut(|g| f(&mut g.scope))
    }

    /// 读工作区
    pub fn with_workspace<T>(&self, f: impl FnOnce(&Workspace) -> T) -> T {
        self.with_inner(|g| f(&g.workspace))
    }

    /// 同时读写工作区和作用域守卫（加根目录需要两者一致）
    pub fn with_workspace_mut<T>(&self, f: impl FnOnce(&mut Workspace, &mut ScopeGuard) -> T) -> T {
        self.with_inner_mut(|g| f(&mut g.workspace, &mut g.scope))
    }

    /* ----------------------- store（SQLite） ----------------------- */

    /// 读 store（懒打开）。闭包返回值直接透传，便于命令层直接 `?`。
    pub fn with_store<T>(&self, f: impl FnOnce(&Store) -> AppResult<T>) -> AppResult<T> {
        self.with_inner_mut(|g| {
            if g.store.is_none() {
                let db = default_db_path(&g.data_dir);
                g.store = Some(Store::open(&db)?);
            }
            match g.store.as_ref() {
                Some(s) => f(s),
                None => Err(AppError::Db("数据库未初始化".into())),
            }
        })
    }

    /// 写 store（懒打开）
    pub fn with_store_mut<T>(&self, f: impl FnOnce(&mut Store) -> AppResult<T>) -> AppResult<T> {
        self.with_inner_mut(|g| {
            if g.store.is_none() {
                let db = default_db_path(&g.data_dir);
                g.store = Some(Store::open(&db)?);
            }
            match g.store.as_mut() {
                Some(s) => f(s),
                None => Err(AppError::Db("数据库未初始化".into())),
            }
        })
    }

    /* ----------------------- 文件监听 ----------------------- */

    pub fn with_watcher<T>(&self, f: impl FnOnce(&WatcherState) -> T) -> T {
        self.with_inner(|g| f(&g.watcher))
    }

    pub fn with_watcher_mut<T>(&self, f: impl FnOnce(&mut WatcherState) -> T) -> T {
        self.with_inner_mut(|g| f(&mut g.watcher))
    }

    /* ----------------------- 自定义忽略规则（R6-4） ----------------------- */

    /// 取某个根目录编译好的忽略规则。
    ///
    /// 懒加载 + 懒编译：
    ///  1. 第一次调用时从 SQLite 的 `ui` 表把 `"ignoreRules"` 捞出来塞进
    ///     `ignore_rules`（数据库里存的是 JSON 字符串，要再反序列化一次，
    ///     因为 `ui_set` 收到的是任意 `serde_json::Value`）；
    ///  2. 每个 root 第一次用时编译一次，之后走缓存。
    ///
    /// **不能在这里拿索引锁**：`ensure_index` 先调这个再拿写锁，
    /// 反过来就会和锁顺序约定（inner → index，绝不同时持有）冲突。
    pub fn ignore_for_root(&self, root: &Root) -> Arc<crate::scanner::CustomIgnore> {
        self.ensure_ignore_rules_loaded();
        let cached = self.with_inner(|g| g.ignore_cache.get(&root.id).cloned());
        if let Some(hit) = cached {
            return hit;
        }
        let raw = self.with_inner(|g| g.ignore_rules.clone());
        let compiled = Arc::new(crate::scanner::CustomIgnore::compile(&root.path, &raw));
        self.with_inner_mut(|g| {
            g.ignore_cache.insert(root.id.clone(), compiled.clone());
        });
        compiled
    }

    /// 从数据库补一次 `ignore_rules`（只在空且未加载过时读盘）。
    ///
    /// 用一个 `bool` 标记「读过没」而不是拿 `ignore_rules.is_empty()` 判：
    /// 用户真的把规则清空时，`is_empty()` 为真会让我们每次调用都去查一次库。
    fn ensure_ignore_rules_loaded(&self) {
        let need = self.with_inner(|g| !g.ignore_loaded);
        if !need {
            return;
        }
        // 先置位再读库：读库失败（比如库还没建）也算"加载过"，
        // 否则每次扫描都会重试一次 IO。规则本来就是可选的。
        self.with_inner_mut(|g| g.ignore_loaded = true);
        let raw = self
            .with_store(|s| s.ui_get("ignoreRules"))
            .ok()
            .flatten()
            .and_then(|json| serde_json::from_str::<String>(&json).ok())
            .unwrap_or_default();
        if !raw.is_empty() {
            self.with_inner_mut(|g| g.ignore_rules = raw);
        }
    }

    /// 用户在设置页改完规则后调用：换原文、清编译缓存、让所有索引失效。
    ///
    /// **索引必须整份作废**，不能只删命中项：忽略规则能同时影响
    /// 「哪些文件被扫进来」和「搜索里能看到哪些文件」。TTL 是 30 秒，
    /// 用户改完规则立刻去搜，如果这里不主动清，他会看到被忽略的目录
    /// 还能搜出来，以为设置没生效（第六轮真桌面实测 ⑤ 就是查这个）。
    pub fn set_ignore_rules(&self, raw: String) {
        // 注意闭包里的 `return` 只从闭包返回，不会跳过函数后面的
        // `invalidate_all_indexes()` —— 所以这里用返回值把「变没变」带出来。
        // 第一版正是写成闭包内 `return`，结果规则没变也每次都清索引，
        // 用户改个主题就把搜索索引全废了（单测
        // `set_ignore_rules_is_noop_when_unchanged` 抓到的）。
        let changed = self.with_inner_mut(|g| {
            if g.ignore_rules == raw {
                return false;
            }
            g.ignore_rules = raw;
            g.ignore_loaded = true;
            // 编译缓存是按根编出来的，原文变了就全废。
            g.ignore_cache.clear();
            true
        });
        if changed {
            self.invalidate_all_indexes();
        }
    }

    /// 清掉所有根目录的搜索索引，强制下次搜索重建。
    pub fn invalidate_all_indexes(&self) {
        self.with_index_mut(|g| {
            g.indexes.clear();
            g.built_at.clear();
        });
    }

    /* ----------------------- 搜索索引 ----------------------- */

    /// 确保某个根目录的索引已经建好。
    ///
    /// **索引会过期。** 早期版本只在索引为空时才构建，结果是：
    /// 一旦建过索引，之后新增/改名/删除的文件永远不会出现在搜索结果里，
    /// 用户会以为"搜索坏了"（N05 的 E2E 就踩到了这个）。
    ///
    /// 现在用 TTL 控制：超过 `INDEX_TTL` 就重扫一次。
    /// 不每次搜索都重扫，是因为扫描 1 万个文件要 2s 左右，
    /// 那样每次按键都会卡住。
    ///
    /// P2-4 ⑤：判过期用索引锁的**读**，扫描过程完全不持锁（磁盘 I/O 慢，
    /// 持锁扫 1 万个文件会把所有搜索卡死），只在最后 `build` 时拿写锁。
    pub fn ensure_index(&self, root: &Root, _scope: SearchScope) -> AppResult<()> {
        let now = crate::workspace::now_millis();
        let need_rebuild = self.with_index(|g| match g.indexes.get(&root.id) {
            None => true,
            // 时间戳按 root_id 取，多根互不干扰（P0-4）
            Some(idx) => {
                idx.is_empty()
                    || now.saturating_sub(*g.built_at.get(&root.id).unwrap_or(&0)) > INDEX_TTL_MS
            }
        });

        if !need_rebuild {
            return Ok(());
        }

        let mut cache = crate::scanner::TitleCache::new();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        // R6-4：索引和文件树必须用同一套忽略规则，否则会出现
        // 「侧栏看不见但能搜到」或者反过来的错位。
        let custom = self.ignore_for_root(root);
        let items = crate::scanner::scan_root_with(
            root,
            crate::scanner::ScanOptions {
                mode: crate::scanner::ScanMode::Md,
                max_depth: None,
                custom_ignore: custom,
            },
            &mut cache,
            &cancel,
            &mut |_| {},
        );

        let mut entries = Vec::with_capacity(items.len());
        for it in items {
            let content = match std::fs::read(&it.path) {
                Ok(bytes) => {
                    let d = crate::doc_io::decode(&bytes);
                    d.text
                }
                Err(_) => continue,
            };
            entries.push((
                it.path.clone(),
                it.rel.clone(),
                it.name.clone(),
                it.title.clone(),
                it.mtime,
                content,
            ));
        }

        self.with_index_mut(|g| {
            let idx = g
                .indexes
                .entry(root.id.clone())
                .or_insert_with(SearchIndex::new);
            idx.build(entries);
            g.built_at.insert(root.id.clone(), now);
        });
        Ok(())
    }

    /// 读**指定根目录**的索引。
    ///
    /// 早期版本是 `with_index(f)` + `indexes.values().next()`：HashMap 取
    /// 第一个值是随机的，多根目录时查反链/搜索会命中**任意一个**根，
    /// 用户看到的是别的根的文件名（P0-4）。
    pub fn with_index_of<T>(&self, root_id: &str, f: impl FnOnce(&SearchIndex) -> T) -> T {
        self.with_index(|g| {
            f(g.indexes.get(root_id).unwrap_or_else(|| {
                // 没有索引时给一个空的（只需读操作，用静态空实例）
                static EMPTY: std::sync::OnceLock<SearchIndex> = std::sync::OnceLock::new();
                EMPTY.get_or_init(SearchIndex::new)
            }))
        })
    }

    /// 依次读多个根目录的索引并把结果合并。
    ///
    /// 用于 `SearchScope::Workspace`：跨全工作区搜索/查反链。
    /// 每个根先单独 `ensure_index`（由调用方保证），这里只负责合并。
    pub fn with_indexes<T, R>(
        &self,
        root_ids: &[String],
        f: impl Fn(&SearchIndex) -> Vec<T>,
    ) -> Vec<R>
    where
        T: Into<R>,
    {
        self.with_index(|g| {
            root_ids
                .iter()
                .filter_map(|id| g.indexes.get(id))
                .flat_map(|idx| f(idx).into_iter().map(Into::into))
                .collect()
        })
    }

    /// 取**所有**根目录索引里的全部文件路径。
    ///
    /// 不能直接用单索引读取：那个只看一个根，多根目录时会漏掉
    /// 其余根目录里的文件，N07 就会把它们的记录误判成孤儿。
    pub fn all_indexed_paths(&self) -> Vec<std::path::PathBuf> {
        self.with_index(|g| {
            g.indexes
                .values()
                .flat_map(|idx| idx.all_files().into_iter().map(|f| f.path.clone()))
                .collect()
        })
    }

    /// 让某个文件在**它所属根目录**的索引里增量更新。
    ///
    /// 早期版本写进所有根的索引：同一个文件在每个根里都有一份，
    /// 搜索结果里会出现重复行，反链也会重复计数。
    pub fn index_upsert(
        &self,
        root_id: &str,
        rel: &str,
        path: &Path,
        name: &str,
        title: &str,
        mtime: f64,
    ) {
        let content = match std::fs::read(path) {
            Ok(b) => crate::doc_io::decode(&b).text,
            Err(_) => return,
        };
        self.with_index_mut(|g| {
            if let Some(idx) = g.indexes.get_mut(root_id) {
                idx.upsert(
                    path.to_path_buf(),
                    rel.to_string(),
                    name.to_string(),
                    title.to_string(),
                    mtime,
                    content,
                );
            }
        });
    }

    /// 让某个文件从**指定根目录**的索引里移除。
    pub fn index_remove(&self, root_id: &str, rel: &str) {
        self.with_index_mut(|g| {
            if let Some(idx) = g.indexes.get_mut(root_id) {
                idx.remove(rel);
            }
        });
    }

    /// watcher 推送路径专用：把一个文件的新增/修改**立刻**同步进索引（P1-4 ④）。
    ///
    /// 为什么需要它：`ensure_index` 有 30s TTL，用户新建一个文件后马上搜
    /// 是搜不到的，得等下一次重建（审计原文：「否则用户新建的文件要等 30s
    /// TTL 才搜得到」）。这里走 `SearchIndex::upsert_file`，只重读这一个文件。
    ///
    /// 返回 `true` 表示索引内容真的变了（用于决定是否额外通知前端）。
    /// 索引还没建过（这个根没被搜过）时返回 `false`：此时没必要为一次文件
    /// 变动去建整份索引，等用户真的搜索时 `ensure_index` 会一次性建全。
    pub fn index_touch_path(&self, path: &Path) -> bool {
        // root_id 要从 workspace 拿，属于 `inner` 锁；索引属于 `index` 锁。
        // 两把锁**先后拿、不重叠**（P2-4 ⑤ 的锁顺序约定），不会死锁。
        let Some((root_id, rel)) = self.with_inner(|g| {
            g.workspace
                .root_of(path)
                .map(|r| (r.id.clone(), crate::scanner::rel_slash(&r.path, path)))
        }) else {
            return false;
        };

        // R6-4：命中自定义忽略规则的文件不该进索引。
        //
        // 另一半逻辑在 `filter_entry`（扫描时不进去），两处都要判：
        // 扫描时判定管「本来就不该在索引里」，这里管「规则改完之后
        // watcher 又把这个文件推过来了」。只做前者的话，用户把
        // `**/drafts/**` 加进规则后，只要草稿目录里的文件被编辑一次，
        // 它就会重新出现在搜索结果里。
        if let Some(root) = self.with_inner(|g| g.workspace.root_of(path).cloned()) {
            let custom = self.ignore_for_root(&root);
            if !custom.is_empty() && custom.is_ignored(path, false) {
                // 已在索引里的话顺手清掉（用户在改规则前就扫进来过）。
                self.with_index_mut(|g| {
                    if let Some(idx) = g.indexes.get_mut(&root_id) {
                        idx.remove_file(&rel);
                    }
                });
                return false;
            }
        }

        let mtime = std::fs::metadata(path)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|t| {
                t.duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs_f64())
                    .unwrap_or(0.0)
            })
            .unwrap_or(0.0);

        self.with_index_mut(|g| match g.indexes.get_mut(&root_id) {
            Some(idx) => idx.upsert_file(path, &rel, mtime),
            // 没有索引 = 这个根还没被搜过，交给 ensure_index 建全量，别单独建
            None => false,
        })
    }

    /// watcher 推送路径专用：把被删掉的文件从索引移除（P1-4 ④）。
    ///
    /// 返回 `true` 表示原本在索引里。与 [`Self::index_touch_path`] 不同，
    /// 删除**即使索引还没建**也不会漏：没建索引时确实没东西可删，返回 false 是对的。
    pub fn index_forget_path(&self, path: &Path) -> bool {
        let Some((root_id, rel)) = self.with_inner(|g| {
            g.workspace
                .root_of(path)
                .map(|r| (r.id.clone(), crate::scanner::rel_slash(&r.path, path)))
        }) else {
            return false;
        };
        self.with_index_mut(|g| match g.indexes.get_mut(&root_id) {
            Some(idx) => idx.remove_file(&rel),
            None => false,
        })
    }

    /// 按文件路径找到它所属根的 id（多根时给增量更新用）
    pub fn root_id_of(&self, path: &Path) -> Option<String> {
        self.with_inner(|g| g.workspace.root_of(path).map(|r| r.id.clone()))
    }

    /// 因根目录被移除而清掉对应索引（避免内存泄漏与陈旧结果）
    pub fn drop_index(&self, root_id: &str) {
        self.with_index_mut(|g| {
            g.indexes.remove(root_id);
            g.built_at.remove(root_id);
        });
    }

    /// 读索引（RwLock 读锁；中毒时仍取内部数据）。
    fn with_index<T>(&self, f: impl FnOnce(&IndexStore) -> T) -> T {
        match self.index.read() {
            Ok(g) => f(&g),
            Err(poisoned) => f(&poisoned.into_inner()),
        }
    }

    /// 写索引（RwLock 写锁；中毒时仍取内部数据）。
    fn with_index_mut<T>(&self, f: impl FnOnce(&mut IndexStore) -> T) -> T {
        match self.index.write() {
            Ok(mut g) => f(&mut g),
            Err(poisoned) => f(&mut poisoned.into_inner()),
        }
    }

    /// 登记一个扫描作业，返回它的取消标志（P1-7）。
    ///
    /// 同一个 `job_id` 重复登记会**替换**旧标志：前端重试/重开同一次扫描时
    /// 不该因为 id 撞车而拿到一个已经被取消过的旧标志。
    /// 老标志的持有者（上一轮扫描线程）不受影响，它自己那份 `Arc` 还在。
    pub fn scan_job_register(&self, job_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.with_inner_mut(|g| {
            g.scan_jobs.insert(job_id.to_string(), flag.clone());
        });
        flag
    }

    /// 请求取消某个扫描作业。作业不存在（或已经结束）时返回 `false`。
    pub fn scan_job_cancel(&self, job_id: &str) -> bool {
        self.with_inner(|g| {
            if let Some(flag) = g.scan_jobs.get(job_id) {
                flag.store(true, Ordering::Relaxed);
                true
            } else {
                false
            }
        })
    }

    /// 扫描结束后把它从表里摘掉（正常结束和出错路径都要调，否则表会一直涨）。
    pub fn scan_job_release(&self, job_id: &str) {
        self.with_inner_mut(|g| {
            g.scan_jobs.remove(job_id);
        });
    }

    /// 当前还在跑的扫描作业 id（调试与测试用）。
    pub fn scan_jobs_running(&self) -> Vec<String> {
        self.with_inner(|g| {
            let mut v: Vec<String> = g.scan_jobs.keys().cloned().collect();
            v.sort();
            v
        })
    }

    fn with_inner<T>(&self, f: impl FnOnce(&Inner) -> T) -> T {
        match self.inner.lock() {
            Ok(g) => f(&g),
            Err(poisoned) => {
                // 锁中毒：仍取出内部数据，避免整个应用不可用
                let g = poisoned.into_inner();
                f(&g)
            }
        }
    }

    fn with_inner_mut<T>(&self, f: impl FnOnce(&mut Inner) -> T) -> T {
        match self.inner.lock() {
            Ok(mut g) => f(&mut g),
            Err(poisoned) => {
                let mut g = poisoned.into_inner();
                f(&mut g)
            }
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

/// 决定数据目录：便携模式优先。
fn resolve_data_dir() -> (PathBuf, DataLayout) {
    // 便携模式：exe 旁边有 portable.flag
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("portable.flag").exists() {
                let d = dir.join("data");
                return (d, DataLayout::Portable);
            }
        }
    }
    // 默认 %APPDATA%\MDReader
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    (base.join("MDReader"), DataLayout::Roaming)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_constructs_without_panic() {
        let s = AppState::new();
        let d = s.data_dir();
        assert!(!d.as_os_str().is_empty());
    }

    #[test]
    fn scope_roundtrip() {
        let s = AppState::new();
        s.with_scope_mut(|g| g.add_root(PathBuf::from(r"C:\dev\md-reader")));
        let has = s.with_scope(|g| g.roots.len());
        assert_eq!(has, 1);
    }

    #[test]
    fn workspace_is_wired() {
        let s = AppState::new();
        let name = s.with_workspace(|w| w.name.clone());
        assert_eq!(name, "默认工作区");
    }

    #[test]
    fn workspace_and_scope_can_be_mutated_together() {
        let s = AppState::new();
        s.with_workspace_mut(|ws, g| {
            let root = crate::workspace::Root::new(PathBuf::from(r"C:\demo"));
            ws.add_root(root.clone());
            g.add_root(root.path.clone());
        });
        assert_eq!(s.with_workspace(|w| w.roots.len()), 1);
        assert_eq!(s.with_scope(|g| g.roots.len()), 1);
    }

    /// P1-7：扫描作业的登记 / 取消 / 释放三件套。
    ///
    /// 关键是取消标志要真的被置真 —— `tree_scan` 的阻塞线程靠
    /// `cancel.load(Relaxed)` 提前退出，标志没传到就等于没取消。
    #[test]
    fn scan_jobs_register_cancel_release() {
        let s = AppState::new();
        assert!(s.scan_jobs_running().is_empty(), "新状态不该有作业");

        // 还没登记时取消无效
        assert!(!s.scan_job_cancel("job-x"), "未登记的作业取消应返回 false");

        let flag = s.scan_job_register("job-x");
        assert!(!flag.load(Ordering::Relaxed), "新作业的取消标志应为 false");
        assert_eq!(s.scan_jobs_running(), vec!["job-x".to_string()]);

        // 取消要真的置真，并返回 true
        assert!(s.scan_job_cancel("job-x"), "已登记的作业应能取消");
        assert!(flag.load(Ordering::Relaxed), "取消后标志必须为 true");

        // 释放后从表里消失，再取消就无效了
        s.scan_job_release("job-x");
        assert!(s.scan_jobs_running().is_empty(), "释放后不该再列出");
        assert!(!s.scan_job_cancel("job-x"), "释放后取消应返回 false");
    }

    /// 同一个 job_id 重复登记必须换一个新标志，不能复用已被取消的旧标志。
    #[test]
    fn scan_job_register_again_replaces_flag() {
        let s = AppState::new();
        let first = s.scan_job_register("job-y");
        assert!(s.scan_job_cancel("job-y"));
        assert!(first.load(Ordering::Relaxed));

        let second = s.scan_job_register("job-y");
        assert!(
            !second.load(Ordering::Relaxed),
            "重新登记应拿到全新的未取消标志"
        );
        assert_eq!(
            s.scan_jobs_running(),
            vec!["job-y".to_string()],
            "不该重复列出"
        );
    }

    /* ------------------ P2-4 ⑤：索引独立锁 ------------------ */

    /// 索引读不占用大锁：读索引期间别的线程仍能改工作区/作用域。
    ///
    /// 这条测试抓的是「把索引塞回 `Mutex<Inner>`」的回归 —— 一旦塞回去，
    /// 下面 `with_index_of` 的闭包里再调 `with_workspace_mut` 就会**同一线程
    /// 二次加锁直接死锁**，测试会挂住（而不是静默通过）。
    #[test]
    fn index_read_does_not_block_workspace_lock() {
        let s = AppState::new();
        let hit = s.with_index_of("不存在的根", |idx| {
            // 读索引的同时改工作区：两把独立的锁，不该互相阻塞
            s.with_workspace_mut(|ws, _guard| ws.name.clone());
            idx.len()
        });
        assert_eq!(hit, 0, "没有索引时应返回静态空实例");
    }

    /// 索引的写锁是独立的：写索引时读工作区不会死锁（P2-4 ⑤ 锁顺序约定）。
    #[test]
    fn index_write_does_not_block_workspace_lock() {
        let s = AppState::new();
        let name = s.with_index_mut(|g| {
            g.built_at.insert("r1".to_string(), 1);
            s.with_workspace(|ws| ws.name.clone())
        });
        assert_eq!(name, "默认工作区");
        // 写进去的时间戳读得回来
        let at = s.with_index(|g| g.built_at.get("r1").copied());
        assert_eq!(at, Some(1));
    }

    /// 并发读索引必须真的能同时进行（RwLock 读锁不是互斥锁）。
    ///
    /// **第一版用计时判据，是错的**：两线程各持 30ms 读 5 轮，串行 ≥300ms、
    /// 并发 <200ms。理论上正确，实际上窗宽只有 100ms，跑在 CI / 杀毒软件
    /// 扫描 / CPU 降频的机器上会偶发红灯 —— 而且它测的是「快不快」，
    /// 不是「能不能同时」。R6-6 改成**确定性判据**：
    ///
    /// 用 `Barrier::new(2)` 让两个线程都在 `with_index` **读锁临界区内部**
    /// 汇合。这是充分必要的：
    ///   * 若 `IndexStore` 是真 `RwLock`，两个读者同时持锁 → 双方
    ///     `barrier.wait()` 立刻返回，测试微秒级通过；
    ///   * 若退化成 `Mutex`（或任何写锁）→ 线程 A 持锁等 barrier、
    ///     线程 B 卡在抢锁上永远到不了 barrier → **死锁**。
    ///
    /// 主线程通过 `mpsc` 等待结果，2 秒收不到就当失败。计时抖动零风险
    /// （实际耗时是微秒级，2 秒预算有 4 个数量级余量）。
    #[test]
    fn concurrent_index_reads_run_in_parallel() {
        use std::sync::mpsc;
        use std::sync::{Arc, Barrier};
        use std::time::Duration;

        let s = Arc::new(AppState::new());
        s.with_index_mut(|g| {
            g.built_at.insert("r1".to_string(), 7);
        });

        // 2 = 两个读者都进入临界区；主线程不参与，只等结果
        let barrier = Arc::new(Barrier::new(2));
        let (tx, rx) = mpsc::channel::<()>();

        let mut handles = Vec::new();
        for _ in 0..2 {
            let st = s.clone();
            let bar = barrier.clone();
            let done = tx.clone();
            handles.push(std::thread::spawn(move || {
                st.with_index(|g| {
                    assert_eq!(g.built_at.get("r1").copied(), Some(7));
                    // 持锁等另一个读者也进来 —— 只有真并发读锁才可能返回
                    bar.wait();
                });
                let _ = done.send(());
            }));
        }
        drop(tx);

        // 收满两个信号才算通过；收不满就是死锁（读锁变成了互斥）
        let mut got = 0;
        while got < 2 {
            match rx.recv_timeout(Duration::from_secs(2)) {
                Ok(()) => got += 1,
                Err(_) => panic!(
                    "两个读者未能在 2 秒内同时进入读锁临界区 —— \
                     IndexStore 很可能退化成了互斥锁（已收到 {got}/2 个完成信号）"
                ),
            }
        }
        for h in handles {
            h.join().expect("线程不该 panic");
        }
    }

    /* ------------------ P1-4 ④：watcher 驱动索引 ------------------ */

    /// 索引没建过时，watcher 的增量调用应当安全地什么都不做。
    ///
    /// 关键点：**绝不能**为了一个文件变动去现场建整份索引
    /// （那会把一次保存变成一次全盘扫描）。
    #[test]
    fn index_touch_path_is_noop_when_index_absent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root_path = dir.path();
        let file = root_path.join("a.md");
        std::fs::write(&file, "# A\n").expect("write");
        let file = crate::path_guard::canonicalize(&file).expect("canonicalize");

        let s = AppState::new();
        let root = Root::new(root_path.to_path_buf());
        s.with_workspace_mut(|ws, _g| {
            ws.add_root(root.clone());
        });

        assert!(!s.index_touch_path(&file), "索引未建 → 不应假装更新成功");
        assert!(
            s.with_index_of(&root.id, |i| i.is_empty()),
            "不该被就地建索引"
        );
        assert!(!s.index_forget_path(&file), "索引未建 → 无从删除");
    }

    /// 索引已在时，新增/修改/删除都要立刻反映到搜索结果里（P1-4 ④ 的核心）。
    ///
    /// 这条测试抓的正是审计原句：「否则用户新建的文件要等 30s TTL 才搜得到」。
    /// 断言用的是**搜索可见性**，不是内部计数器 —— 计数器动过但搜索搜不到
    /// 才是真 bug。
    #[test]
    fn watcher_incremental_updates_are_searchable_immediately() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root_path = dir.path();
        let file = root_path.join("新文件.md");

        let s = AppState::new();
        let root = Root::new(root_path.to_path_buf());
        s.with_workspace_mut(|ws, _g| {
            ws.add_root(root.clone());
        });
        // 先建一份（空根）索引，模拟「用户已经搜过一次」
        s.ensure_index(&root, SearchScope::Root).expect("ensure");
        assert!(s.with_index_of(&root.id, |i| i.is_empty()));

        // 新增 → 立刻可搜
        std::fs::write(&file, "# 新文件\n\n提到 platypus 这个词。\n").expect("write");
        let file = crate::path_guard::canonicalize(&file).expect("canonicalize");
        assert!(s.index_touch_path(&file), "索引在 → 应真的更新");
        let hits = s.with_index_of(&root.id, |i| {
            i.query("platypus", &Default::default(), SearchScope::Root, None)
                .files
                .len()
        });
        assert_eq!(hits, 1, "新建文件必须立刻搜得到");

        // 修改 → 新词可搜、旧词不可搜
        std::fs::write(&file, "# 新文件\n\n换成了 capybara。\n").expect("write");
        assert!(s.index_touch_path(&file));
        s.with_index_of(&root.id, |i| {
            assert_eq!(
                i.query("platypus", &Default::default(), SearchScope::Root, None)
                    .files
                    .len(),
                0,
                "旧内容必须被替换"
            );
            assert_eq!(
                i.query("capybara", &Default::default(), SearchScope::Root, None)
                    .files
                    .len(),
                1
            );
        });

        // 删除 → 立刻搜不到
        std::fs::remove_file(&file).expect("remove");
        assert!(s.index_forget_path(&file), "原本在索引里 → 应返回 true");
        s.with_index_of(&root.id, |i| {
            assert_eq!(i.len(), 0);
            assert_eq!(
                i.query("capybara", &Default::default(), SearchScope::Root, None)
                    .files
                    .len(),
                0
            );
        });
        assert!(!s.index_forget_path(&file), "已经删过了 → 返回 false");
    }

    /// 不在任何根下的路径不该被增量更新接受（作用域外的文件绝不能进索引）。
    #[test]
    fn index_touch_path_rejects_outside_workspace() {
        let dir = tempfile::tempdir().expect("tempdir");
        let outside = dir.path().join("outsider.md");
        std::fs::write(&outside, "# 外面\n").expect("write");

        let s = AppState::new();
        assert!(!s.index_touch_path(&outside));
        assert!(!s.index_forget_path(&outside));
    }

    /// `drop_index` 必须把索引和时间戳一起清掉（否则同一个根重建后可能被判「还新鲜」）。
    #[test]
    fn drop_index_clears_built_at_too() {
        let s = AppState::new();
        s.with_index_mut(|g| {
            g.indexes.insert("r9".to_string(), SearchIndex::new());
            g.built_at.insert("r9".to_string(), 12345);
        });
        s.drop_index("r9");
        s.with_index(|g| {
            assert!(!g.indexes.contains_key("r9"));
            assert!(
                !g.built_at.contains_key("r9"),
                "时间戳也要清，否则重建后会被误判为新鲜"
            );
        });
    }

    /* ------------------ R6-4：自定义忽略规则 ------------------ */

    /// 规则改了就真的要换掉：编译缓存要清、索引要失效。
    ///
    /// 这条测试抓的是「只写库不生效」—— 第六轮真桌面实测 ⑤ 要验的就是
    /// 用户在设置页写完规则后，侧栏和搜索里都立刻看不到被忽略的内容。
    #[test]
    fn set_ignore_rules_clears_cache_and_indexes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root_path = dir.path();
        std::fs::write(root_path.join("a.md"), "# A\n\n藏狐\n").expect("write");
        std::fs::create_dir_all(root_path.join("drafts")).expect("mkdir");
        std::fs::write(root_path.join("drafts").join("b.md"), "# B\n\n藏狐\n").expect("write");

        let s = AppState::new();
        let root = Root::new(root_path.to_path_buf());
        s.with_workspace_mut(|ws, _g| {
            ws.add_root(root.clone());
        });

        // 先不带规则建索引：两份文件都搜得到
        s.ensure_index(&root, SearchScope::Root).expect("ensure");
        let before = s.with_index_of(&root.id, |i| {
            i.query("藏狐", &Default::default(), SearchScope::Root, None)
                .files
                .len()
        });
        assert_eq!(before, 2, "没有规则时两份都在索引里");

        // 加规则 → 索引失效 → 重建后只剩一份
        s.set_ignore_rules("**/drafts/**".to_string());
        assert!(
            s.with_index_of(&root.id, |i| i.is_empty()),
            "改规则必须立刻清空索引，不能等 30s TTL"
        );
        s.ensure_index(&root, SearchScope::Root).expect("ensure");
        let after = s.with_index_of(&root.id, |i| {
            i.query("藏狐", &Default::default(), SearchScope::Root, None)
                .files
                .len()
        });
        assert_eq!(after, 1, "drafts 下的笔记应被忽略掉");
    }

    /// 规则原文没变时不该白清索引（每次写偏好都会调 ui_set）。
    #[test]
    fn set_ignore_rules_is_noop_when_unchanged() {
        let s = AppState::new();
        s.set_ignore_rules("*.tmp.md".to_string());
        s.with_index_mut(|g| {
            g.indexes.insert("r1".to_string(), SearchIndex::new());
        });
        s.set_ignore_rules("*.tmp.md".to_string());
        assert!(
            s.with_index(|g| g.indexes.contains_key("r1")),
            "规则没变时不该清索引"
        );
        s.set_ignore_rules("*.bak.md".to_string());
        assert!(
            !s.with_index(|g| g.indexes.contains_key("r1")),
            "规则变了就必须清"
        );
    }

    /// 忽略目录里的文件被 watcher 推过来时，不能重新进索引。
    ///
    /// 另一半防线在 `filter_entry`（扫描时就进不去）。这一条管的是
    /// 「规则加完之后文件又被编辑了一次」—— 只靠扫描侧的话，
    /// 草稿文件一改就重新出现在搜索结果里。
    #[test]
    fn index_touch_path_rejects_custom_ignored_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root_path = dir.path();
        std::fs::create_dir_all(root_path.join("drafts")).expect("mkdir");
        let file = root_path.join("drafts").join("d.md");
        std::fs::write(&file, "# D\n\n藏狐\n").expect("write");

        let s = AppState::new();
        let root = Root::new(root_path.to_path_buf());
        s.with_workspace_mut(|ws, _g| {
            ws.add_root(root.clone());
        });
        // 先建索引（此时还没规则，文件在索引里）
        s.ensure_index(&root, SearchScope::Root).expect("ensure");
        assert_eq!(s.with_index_of(&root.id, |i| i.len()), 1);

        // 加规则后索引被清空；重建时 drafts 进不来
        s.set_ignore_rules("**/drafts/**".to_string());
        s.ensure_index(&root, SearchScope::Root).expect("ensure");
        assert_eq!(
            s.with_index_of(&root.id, |i| i.len()),
            0,
            "drafts 不该进索引"
        );

        // watcher 再把文件推过来：必须拒绝
        let file = crate::path_guard::canonicalize(&file).expect("canonicalize");
        assert!(
            !s.index_touch_path(&file),
            "被忽略的文件不该被 watcher 增量塞回索引"
        );
        assert_eq!(s.with_index_of(&root.id, |i| i.len()), 0);
    }

    /// 换根后规则要按新根重新编译，不能复用别的根的匹配结果。
    ///
    /// `Gitignore` 是**相对根**编译的：同一条 `drafts/` 规则，
    /// 在 `D:\a` 根下匹配 `D:\a\drafts\x.md`，换到 `D:\b` 根下
    /// 就该匹配 `D:\b\drafts\x.md`。缓存键必须是 root_id 而不是规则原文。
    #[test]
    fn ignore_rules_are_compiled_per_root() {
        let d1 = tempfile::tempdir().expect("t1");
        let d2 = tempfile::tempdir().expect("t2");
        std::fs::create_dir_all(d1.path().join("drafts")).expect("mk1");
        std::fs::create_dir_all(d2.path().join("drafts")).expect("mk2");

        let s = AppState::new();
        let r1 = Root::new(d1.path().to_path_buf());
        let r2 = Root::new(d2.path().to_path_buf());
        s.set_ignore_rules("drafts/".to_string());

        let c1 = s.ignore_for_root(&r1);
        let c2 = s.ignore_for_root(&r2);
        assert!(c1.is_ignored(&d1.path().join("drafts").join("x.md"), false));
        assert!(
            !c1.is_ignored(&d2.path().join("drafts").join("x.md"), false),
            "第一个根的规则不该匹配第二个根的路径"
        );
        assert!(c2.is_ignored(&d2.path().join("drafts").join("x.md"), false));
    }

    /// v3.2 · Android：`.setup` 里可以把数据目录改到 `app_data_dir()`。
    ///
    /// 断言的是一件很具体的事：**改目录必须把已打开的 store 丢掉**。
    /// `Store` 里的 Sqlite 连接绑在旧路径上，留着的话后续所有写入会继续
    /// 落进旧目录（Android 上是系统随时会清的 `temp_dir()`），用户表现为
    /// 「重启一次进度/批注全没了」。
    #[test]
    fn set_data_dir_moves_the_data_and_drops_a_stale_store() {
        let d1 = tempfile::tempdir().expect("d1");
        let d2 = tempfile::tempdir().expect("d2");

        let s = AppState::new();
        s.set_data_dir(d1.path().to_path_buf(), DataLayout::Roaming);
        assert_eq!(s.data_dir(), d1.path());
        assert_eq!(s.layout(), DataLayout::Roaming);

        // 先让 store 真的打开一次（懒打开，不碰它就永远是 None）
        s.with_store(|_| Ok(())).expect("open store");
        assert!(s.with_inner(|g| g.store.is_some()), "store 应该已经打开");

        // 换到第二个目录：旧连接必须被丢掉
        s.set_data_dir(d2.path().to_path_buf(), DataLayout::Roaming);
        assert!(
            s.with_inner(|g| g.store.is_none()),
            "换目录后必须丢弃旧的 store，否则会继续往旧路径写"
        );

        // 再打开一次，数据库文件必须落在**新**目录里
        s.with_store(|_| Ok(())).expect("reopen store");
        assert!(
            d2.path().join("mdreader.db").exists(),
            "新目录里应该出现 mdreader.db"
        );

        // 写一条真数据，它必须进新库、不进旧库。
        //
        // 注意这里**不能**断言「旧目录里没有 mdreader.db」—— 上面第一次
        // `with_store` 时它就已经被合法创建了。能证明「换目录生效」的是
        // 写入落在哪一边，而不是文件存不存在。
        s.with_store_mut(|st| st.ui_set("v32-probe", "1"))
            .expect("write after switch");
        let old_db = d1.path().join("mdreader.db");
        let old_has = Store::open(&old_db)
            .and_then(|st| st.ui_get("v32-probe"))
            .ok()
            .flatten();
        assert!(
            old_has.is_none(),
            "换目录后的写入不该出现在旧库里，实际读到：{old_has:?}"
        );
    }

    /// 同一个目录重复设一次是 no-op —— 不能在每次 `app_info` 刷新时把
    /// store 关了又开（那会丢掉 Sqlite 的页缓存，也让正在进行的写事务悬空）。
    #[test]
    fn set_data_dir_is_noop_when_the_path_is_unchanged() {
        let d = tempfile::tempdir().expect("d");
        let s = AppState::new();
        s.set_data_dir(d.path().to_path_buf(), DataLayout::Portable);
        s.with_store(|_| Ok(())).expect("open store");

        s.set_data_dir(d.path().to_path_buf(), DataLayout::Portable);
        assert!(
            s.with_inner(|g| g.store.is_some()),
            "路径没变就不该丢弃 store"
        );
        assert_eq!(s.layout(), DataLayout::Portable);
    }

    /// Android 上 `set_data_dir` 会 `create_dir_all`：目录不存在时也要能成，
    /// 否则第一次启动就写不进任何东西。
    #[test]
    fn set_data_dir_creates_the_directory() {
        let d = tempfile::tempdir().expect("d");
        let nested = d.path().join("a").join("b").join("c");
        let s = AppState::new();
        s.set_data_dir(nested.clone(), DataLayout::Roaming);
        assert!(nested.is_dir(), "目录应该被创建出来");
        assert_eq!(s.data_dir(), nested);
    }
}
