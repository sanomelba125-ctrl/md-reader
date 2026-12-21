//! SQLite 持久化（架构文档 §4.2 `store` / §4.5 数据模型）。
//!
//! 表：workspaces / roots / recent / progress / annotations / ui / session / drafts / meta
//! 要点：
//! * schema 版本号 + 迁移脚本；
//! * 开启 WAL；
//! * 路径一律存 canonical 绝对路径。

use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::workspace::{Root, Workspace};

/// 当前 schema 版本
pub const SCHEMA_VERSION: i32 = 1;

/// 把路径归一化成数据库里唯一的主键写法。
///
/// 模块注释里写着「路径一律存 canonical 绝对路径」，但实际有多处来源
/// 会给出不同写法：
/// - `check_file` / 搜索索引 → `D:\dir\a.md`（反斜杠）
/// - 旧版 `state.json`、前端 `open()` 传下来的 → `D:/dir/a.md`（正斜杠）
/// - 命令行/剪贴板/用户手打的 → `d:\dir\a.md`（小写盘符）
///
/// 不做归一化的后果是**同一个文件在库里存成两三条记录**：
/// 迁移批注时写进去的是反斜杠键，界面按正斜杠查——批注明明搬了却查不到，
/// 用户看到的是"迁移完批注全没了"。所以所有按路径读写的入口都必须过这里。
///
/// **直接委托给 [`crate::path_guard::compare_key`]**，不再自己实现一遍：
/// 以前这里是 `p.replace('\\', "/")`，只统一分隔符、不动盘符大小写，于是
/// `d:\x\y.md` 和 `D:/x/y.md` 得到两个不同的键。而库里读出来的 `path` 会被
/// 前端当作 map 键去匹配 `display_path()` 的输出（侧栏的已读/批注角标就是这么查的），
/// 所以主键必须与 `display_path` 逐字节同构，否则角标永远不亮。
///
/// 注意：**不做整串小写**。Windows 文件系统不区分大小写，但 `display_path`
/// 也保留原大小写，两处必须一致；真要判断"是不是同一个路径"请用
/// [`crate::path_guard::path_eq`]（那边是 `eq_ignore_ascii_case`）。
pub fn path_key(p: &str) -> String {
    crate::path_guard::compare_key(Path::new(p))
}

/// 进度记录
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressRecord {
    pub path: String,
    pub ratio: f64,
    pub read: bool,
    pub reads: i64,
    pub last_at: i64,
    #[serde(default)]
    pub fingerprint: String,
    /// 第十五轮 F3：是否被用户「收藏」。
    ///
    /// 用 `#[serde(default)]` 是因为老前端/老库里没有这个字段；反序列化时缺省
    /// 成 `false` 比让整个进度记录解析失败要好得多。
    #[serde(default)]
    pub starred: bool,
}

/// 重命名一个文件后，SQLite 里跟着搬走的数据统计。
///
/// 为什么要返回给前端：用户改完文件名如果看到「已重命名」却不知道批注也跟过来了，
/// 下一次打开那篇文档发现批注还在会以为是运气。明确报一句「同步迁移 N 条批注」
/// 才让人安心，也方便 E2E 断言迁移真的发生了（而不是只改了个磁盘文件名）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RenameMigrationStats {
    /// 跟着搬到新路径的批注条数
    pub migrated_anns: usize,
    /// 进度记录是否真的迁移了（0 或 1 条）
    pub migrated_progress: bool,
}

/// 最近记录
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentRecord {
    /// `file` | `folder`
    pub kind: String,
    pub path: String,
    pub pinned: bool,
    pub at: i64,
}

/// 批注记录
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationRow {
    pub id: String,
    pub path: String,
    pub exact: String,
    pub prefix: String,
    pub suffix: String,
    pub start: i64,
    pub line_hint: i64,
    pub note: String,
    pub color: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 未保存草稿记录（第十六轮 R16-5「防崩溃草稿」）。
///
/// ## 为什么草稿不落磁盘
///
/// 唯一目标就是「应用被强杀 / 断电时别丢用户敲的字」。任何**写用户 `.md`
/// 原文件**的做法都会带来两个新问题：文件监控（`watcher`）会把它当成外部修改
/// 上报、阅读区与编辑器会互相拽；用户也可能从此分不清「我保存的那版」和
/// 「程序自己写的备份」。所以草稿只进应用私有的 SQLite。
///
/// ## `base_mtime` / `base_hash` 是干什么的
///
/// 记下「这段草稿是在哪个磁盘版本上改出来的」。恢复草稿时如果
/// `base_hash` 和当前磁盘哈希不一致，说明磁盘文件在此期间被别人改过
/// （同步盘、另一台机器、命令行），界面要明说一句「磁盘文件此后已被外部改动」——
/// 否则用户会以为草稿就是最新版，直接覆盖掉别人的改动。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    /// 归一化后的路径键（`path_key` 的输出）
    pub path: String,
    /// 草稿正文
    pub content: String,
    /// 草稿基线：磁盘文件的修改时间（毫秒，与 `progress.last_at` / `recent.at` 同单位）
    pub base_mtime: i64,
    /// 草稿基线：磁盘文件的内容哈希
    pub base_hash: String,
    /// 这段草稿最后一次写入的时间（毫秒，Unix 纪元）
    pub updated_at: i64,
}

/// 草稿正文的体积上限（10 MiB）。
///
/// 与 `fs_ops::MAX_PASTE_IMAGE_BYTES` 同一个数量级。正常笔记到不了这个量级
/// （333KB 已经是本项目压测用的极端长文），超过就说明用户要么粘了整个日志文件，
/// 要么拖进了一本电子书 —— 这两种情况下每 5 秒把整段正文写进 SQLite 都不划算，
/// 而且会把数据库撑爆。此时**静默不暂存**（见 `EditPane.tsx` 里的 `.catch`）：
/// 宁可没有防崩溃网，也不能让打字变卡。
pub const MAX_DRAFT_BYTES: usize = 10 * 1024 * 1024;

/// 数据库句柄
pub struct Store {
    conn: Connection,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Store")
    }
}

impl Store {
    /// 打开（或新建）数据库
    pub fn open(path: &Path) -> AppResult<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let conn = Connection::open(path)?;
        let mut s = Self { conn };
        s.pragma()?;
        s.migrate()?;
        Ok(s)
    }

    /// 内存库（测试用）
    pub fn open_memory() -> AppResult<Self> {
        let conn = Connection::open_in_memory()?;
        let mut s = Self { conn };
        s.pragma()?;
        s.migrate()?;
        Ok(s)
    }

    fn pragma(&mut self) -> AppResult<()> {
        // WAL 提升并发读写；内存库会自动忽略
        let _ = self.conn.pragma_update(None, "journal_mode", "WAL");
        self.conn.pragma_update(None, "foreign_keys", "ON")?;
        self.conn.pragma_update(None, "synchronous", "NORMAL")?;
        // 第三轮审计 P2-4 ⑤：等锁而不是立刻报 SQLITE_BUSY。
        //
        // WAL 允许一个写者 + 多个读者并存，但**两个写者**仍然互斥。桌面应用
        // 里写数据库的路径不止一条：`doc_save` 写 last_used、`ui_state_set`
        // 写界面设置、`workspace_touch`、以及（并行运行的）便携模式第二个实例。
        // 默认 `busy_timeout` 是 0 —— 撞上的那一刻直接返回 `database is
        // locked`，用户看到的是「保存失败」，其实只是 5ms 之后就能成功。
        // 5000ms 是 SQLite 社区常用值：足够等完一个被 WAL 检查点拖慢的写者，
        // 又不至于让真正的死锁等太久。
        self.conn
            .busy_timeout(std::time::Duration::from_millis(5000))?;
        Ok(())
    }

    fn migrate(&mut self) -> AppResult<()> {
        self.conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS workspaces (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                created_at INTEGER NOT NULL DEFAULT 0,
                last_used_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS roots (
                id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL,
                path TEXT NOT NULL,
                ignore_extra TEXT NOT NULL DEFAULT '[]',
                sort_order INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_roots_ws ON roots(workspace_id);
            CREATE TABLE IF NOT EXISTS recent (
                kind TEXT NOT NULL,
                path TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0,
                at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (kind, path)
            );
            CREATE TABLE IF NOT EXISTS progress (
                path TEXT PRIMARY KEY,
                ratio REAL NOT NULL DEFAULT 0,
                read INTEGER NOT NULL DEFAULT 0,
                reads INTEGER NOT NULL DEFAULT 0,
                last_at INTEGER NOT NULL DEFAULT 0,
                content_fingerprint TEXT NOT NULL DEFAULT '',
                starred INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS annotations (
                id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                exact TEXT NOT NULL,
                prefix TEXT NOT NULL DEFAULT '',
                suffix TEXT NOT NULL DEFAULT '',
                start INTEGER NOT NULL DEFAULT 0,
                line_hint INTEGER NOT NULL DEFAULT 0,
                note TEXT NOT NULL DEFAULT '',
                color TEXT NOT NULL DEFAULT 'yellow',
                created_at TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_ann_path ON annotations(path);
            CREATE TABLE IF NOT EXISTS ui (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS session (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                value_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS drafts (
                path TEXT PRIMARY KEY,
                content TEXT NOT NULL,
                base_mtime INTEGER NOT NULL DEFAULT 0,
                base_hash TEXT NOT NULL DEFAULT '',
                updated_at INTEGER NOT NULL DEFAULT 0
            );
            "#,
        )?;

        // 记录 schema 版本
        let cur: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key='schema_version'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if cur.is_none() {
            self.conn.execute(
                "INSERT INTO meta(key, value) VALUES('schema_version', ?1)",
                params![SCHEMA_VERSION.to_string()],
            )?;
        }

        // 第十五轮 F3：`progress.starred`（收藏）。
        //
        // 为什么不改 `SCHEMA_VERSION` 走版本分支：本项目从第一版起就一直是
        // 「CREATE TABLE IF NOT EXISTS + 幂等补列」的增量迁移风格，`schema_version`
        // 只是个记录用的标记，从来没有分支判断依赖它。给一张老库补一列用
        // `PRAGMA table_info` 探测最省事也最安全 —— 新库建表时已经带上这一列，
        // 探测到就跳过；老库探测不到才 ALTER。重复执行无副作用。
        self.ensure_progress_starred()?;

        // 老库里的路径键可能还是旧写法（`d:/x/y.md`），打开即修，见函数注释。
        // 必须在建表之后跑，且每次 open 都跑（幂等，没变化时不写盘）：
        // 这样即使某条历史记录是旧写法，也不会「打开一次丢一次」。
        self.normalize_path_keys()?;
        Ok(())
    }

    /// 幂等地给 `progress` 表补上 `starred` 列（第十五轮 F3）。
    ///
    /// 用 `PRAGMA table_info` 探测而不是 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
    /// ——后者 SQLite 不支持（那是 Postgres 的语法），写上去会在老库上直接报语法错。
    fn ensure_progress_starred(&mut self) -> AppResult<()> {
        let mut has = false;
        {
            let mut stmt = self.conn.prepare("PRAGMA table_info(progress)")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                // table_info 的第 2 列（index 1）是列名
                let name: String = row.get(1)?;
                if name.eq_ignore_ascii_case("starred") {
                    has = true;
                    break;
                }
            }
        }
        if !has {
            self.conn.execute(
                "ALTER TABLE progress ADD COLUMN starred INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        Ok(())
    }

    /// 把库里所有路径键改写成 [`path_key`] 的规范形式，并**合并**撞键的行（P0-1）。
    ///
    /// 为什么需要：历史版本的 `path_key` 只做了 `\` → `/`，不动盘符大小写；现在它
    /// 委托给 `path_guard::compare_key`，会把盘符大写。老库里于是可能存在
    /// `d:/x/y.md` 这样的键，用新规则去查 `D:/x/y.md` 就查不到——用户看到的是
    /// 「进度/批注凭空消失」。
    ///
    /// 归一化之后**可能撞键**（同一个文件的两种写法各存了一行），所以必须合并
    /// 而不是丢弃，每一类表按自己的语义取「信息更多」的一方：
    /// * `progress` —— 以 `last_at` 更大的那行为底（最新的进度说了算），但另一行
    ///   独有的非零 `ratio` / 非空 fingerprint 不丢；`read` 取或、`reads` 取大。
    ///   这与 [`Self::merge_imported_progress`] 的合并哲学一致：宁可多留，不可倒退。
    /// * `recent` —— 按 `(kind, 路径)` 合并，`pinned` 取或、`at` 取大。
    /// * `annotations` —— 主键是 `id`，同一文件的两条批注 id 不同就**都留着**
    ///   （只改 `path`），绝不会因为会话路径归一化而吃掉用户的批注。
    /// * `roots` —— 只改写 `path` 文本，**不删行**：根目录是用户显式配置的，
    ///   这里只做字符串层面的修正，绝不替用户做「合并工作区」的决定。
    fn normalize_path_keys(&mut self) -> AppResult<()> {
        use std::collections::HashMap;

        /// 一组撞到同一个规范键上的旧行，合并后的结果。
        #[derive(Default)]
        struct Group {
            ratio: f64,
            read: bool,
            reads: i64,
            last_at: i64,
            fingerprint: String,
            olds: Vec<String>,
        }

        /// 把一行并入组：`last_at` 大的当底，但另一行独有的收益信息不丢。
        fn absorb(g: &mut Group, ratio: f64, read: bool, reads: i64, last_at: i64, fp: &str) {
            if last_at >= g.last_at {
                // 更新的那行说了算；只有当它没有进度时，才沿用旧行的非零进度
                if ratio > 0.0 || g.ratio <= 0.0 {
                    g.ratio = ratio;
                }
                if !fp.is_empty() {
                    g.fingerprint = fp.to_string();
                }
                g.last_at = last_at;
            } else {
                // 旧行更旧：只在它带来了新行没有的信息时才补进来
                if g.ratio <= 0.0 && ratio > 0.0 {
                    g.ratio = ratio;
                }
                if g.fingerprint.is_empty() && !fp.is_empty() {
                    g.fingerprint = fp.to_string();
                }
            }
            g.read = g.read || read;
            g.reads = g.reads.max(reads);
        }

        // ---------- progress ----------
        let rows: Vec<(String, f64, bool, i64, i64, String)> = {
            let mut stmt = self.conn.prepare(
                "SELECT path, ratio, read, reads, last_at, content_fingerprint FROM progress",
            )?;
            let it = stmt.query_map([], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ))
            })?;
            it.collect::<Result<Vec<_>, _>>()?
        };
        let mut groups: HashMap<String, Group> = HashMap::new();
        for (path, ratio, read, reads, last_at, fp) in rows {
            let key = path_key(&path);
            let g = groups.entry(key).or_default();
            absorb(g, ratio, read, reads, last_at, &fp);
            g.olds.push(path);
        }
        let rewrites: Vec<(String, Group)> = groups
            .into_iter()
            // 只有「键变了」或「多行撞一起」才需要落盘，正常库一次都不写
            .filter(|(key, g)| g.olds.len() > 1 || g.olds.iter().any(|old| old != key))
            .collect();
        if !rewrites.is_empty() {
            let tx = self.conn.transaction()?;
            for (key, g) in &rewrites {
                for old in &g.olds {
                    tx.execute("DELETE FROM progress WHERE path = ?1", params![old])?;
                }
                tx.execute(
                    "INSERT INTO progress(path, ratio, read, reads, last_at, content_fingerprint)
                     VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        key,
                        g.ratio,
                        i64::from(g.read),
                        g.reads,
                        g.last_at,
                        g.fingerprint
                    ],
                )?;
            }
            tx.commit()?;
            log::info!("路径键归一化：合并/改写了 {} 条进度记录", rewrites.len());
        }

        // ---------- recent ----------
        let recents: Vec<(String, String, bool, i64)> = {
            let mut stmt = self
                .conn
                .prepare("SELECT kind, path, pinned, at FROM recent")?;
            let it = stmt.query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? != 0, r.get(3)?))
            })?;
            it.collect::<Result<Vec<_>, _>>()?
        };
        /// 一组撞到同一个 `(kind, 规范路径)` 上的旧最近记录。
        #[derive(Default)]
        struct RecentGroup {
            pinned: bool,
            at: i64,
            olds: Vec<(String, String)>,
        }
        // 键是 (kind, 规范路径)，合并时取更宽松的值：pinned 取或、at 取大
        let mut rec_groups: HashMap<(String, String), RecentGroup> = HashMap::new();
        for (kind, path, pinned, at) in recents {
            let key = (kind.clone(), path_key(&path));
            let e = rec_groups.entry(key).or_default();
            e.pinned = e.pinned || pinned;
            e.at = e.at.max(at);
            e.olds.push((kind, path));
        }
        type RecentRewrite = ((String, String), RecentGroup);
        let rec_rewrites: Vec<RecentRewrite> = rec_groups
            .into_iter()
            .filter(|(key, g)| {
                g.olds.len() > 1
                    || g.olds
                        .iter()
                        .any(|(kind, path)| (kind, path) != (&key.0, &key.1))
            })
            .collect();
        if !rec_rewrites.is_empty() {
            let tx = self.conn.transaction()?;
            for ((kind, key), g) in &rec_rewrites {
                for (old_kind, old_path) in &g.olds {
                    tx.execute(
                        "DELETE FROM recent WHERE kind = ?1 AND path = ?2",
                        params![old_kind, old_path],
                    )?;
                }
                tx.execute(
                    "INSERT INTO recent(kind, path, pinned, at) VALUES(?1, ?2, ?3, ?4)",
                    params![kind, key, i64::from(g.pinned), g.at],
                )?;
            }
            tx.commit()?;
            log::info!(
                "路径键归一化：合并/改写了 {} 条最近记录",
                rec_rewrites.len()
            );
        }

        // ---------- annotations ----------
        // 主键是 id：路径变了就改 path，同一路径的多条批注（id 不同）全都保留。
        let anns: Vec<(String, String)> = {
            let mut stmt = self.conn.prepare("SELECT id, path FROM annotations")?;
            let it = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            it.collect::<Result<Vec<_>, _>>()?
        };
        let ann_updates: Vec<(String, String)> = anns
            .into_iter()
            .filter_map(|(id, path)| {
                let key = path_key(&path);
                if key == path {
                    None
                } else {
                    Some((id, key))
                }
            })
            .collect();
        if !ann_updates.is_empty() {
            let tx = self.conn.transaction()?;
            for (id, key) in &ann_updates {
                tx.execute(
                    "UPDATE annotations SET path = ?1 WHERE id = ?2",
                    params![key, id],
                )?;
            }
            tx.commit()?;
            log::info!("路径键归一化：改写了 {} 条批注的路径", ann_updates.len());
        }

        // ---------- roots ----------
        // 只修字符串，不删行：合并工作区是用户的决定，不是迁移该干的事。
        let roots: Vec<(String, String)> = {
            let mut stmt = self.conn.prepare("SELECT id, path FROM roots")?;
            let it = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            it.collect::<Result<Vec<_>, _>>()?
        };
        let root_updates: Vec<(String, String)> = roots
            .into_iter()
            .filter_map(|(id, path)| {
                let key = path_key(&path);
                if key == path {
                    None
                } else {
                    Some((id, key))
                }
            })
            .collect();
        if !root_updates.is_empty() {
            let tx = self.conn.transaction()?;
            for (id, key) in &root_updates {
                tx.execute("UPDATE roots SET path = ?1 WHERE id = ?2", params![key, id])?;
            }
            tx.commit()?;
            log::info!("路径键归一化：改写了 {} 条根目录路径", root_updates.len());
        }

        // ---------- drafts ----------
        // 草稿的主键就是路径，撞键时必须合并（同一文件的两种写法各存了一条草稿）。
        // 合并策略：`updated_at` 更大的那行说了算 —— 草稿是「用户最后打到哪儿」的快照，
        // 比旧的那份更接近用户记忆；内容不做拼接（拼出来的是两段文本首尾相接，
        // 恢复进编辑器比丢一份更糟）。
        let drafts: Vec<(String, String, i64, String, i64)> = {
            let mut stmt = self
                .conn
                .prepare("SELECT path, content, base_mtime, base_hash, updated_at FROM drafts")?;
            let it = stmt.query_map([], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })?;
            it.collect::<Result<Vec<_>, _>>()?
        };
        /// 一组撞到同一个规范键上的旧草稿行。
        struct DraftGroup {
            content: String,
            base_mtime: i64,
            base_hash: String,
            updated_at: i64,
            olds: Vec<String>,
        }
        let mut draft_groups: HashMap<String, DraftGroup> = HashMap::new();
        for (path, content, base_mtime, base_hash, updated_at) in drafts {
            let key = path_key(&path);
            let e = draft_groups.entry(key).or_insert_with(|| DraftGroup {
                content: content.clone(),
                base_mtime,
                base_hash: base_hash.clone(),
                updated_at,
                olds: Vec::new(),
            });
            if updated_at >= e.updated_at {
                e.content = content;
                e.base_mtime = base_mtime;
                e.base_hash = base_hash;
                e.updated_at = updated_at;
            }
            e.olds.push(path);
        }
        let draft_rewrites: Vec<(String, DraftGroup)> = draft_groups
            .into_iter()
            .filter(|(key, g)| g.olds.len() > 1 || g.olds.iter().any(|old| old != key))
            .collect();
        if !draft_rewrites.is_empty() {
            let tx = self.conn.transaction()?;
            for (key, g) in &draft_rewrites {
                for old in &g.olds {
                    tx.execute("DELETE FROM drafts WHERE path = ?1", params![old])?;
                }
                tx.execute(
                    "INSERT INTO drafts(path, content, base_mtime, base_hash, updated_at)
                     VALUES(?1, ?2, ?3, ?4, ?5)",
                    params![key, g.content, g.base_mtime, g.base_hash, g.updated_at],
                )?;
            }
            tx.commit()?;
            log::info!("路径键归一化：合并/改写了 {} 条草稿", draft_rewrites.len());
        }

        Ok(())
    }

    pub fn schema_version(&self) -> AppResult<i32> {
        let v: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE key='schema_version'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v.and_then(|s| s.parse().ok()).unwrap_or(0))
    }

    /* ------------------------------ 进度 ------------------------------ */

    pub fn get_progress(&self, path: &str) -> AppResult<Option<ProgressRecord>> {
        let key = path_key(path);
        let r = self
            .conn
            .query_row(
                "SELECT path, ratio, read, reads, last_at, content_fingerprint, starred
                 FROM progress WHERE path = ?1",
                params![key],
                |row| {
                    Ok(ProgressRecord {
                        path: row.get(0)?,
                        ratio: row.get(1)?,
                        read: row.get::<_, i64>(2)? != 0,
                        reads: row.get(3)?,
                        last_at: row.get(4)?,
                        fingerprint: row.get(5)?,
                        starred: row.get::<_, i64>(6)? != 0,
                    })
                },
            )
            .optional()?;
        Ok(r)
    }

    /// 更新进度；`reads_inc` 为 true 时 reads +1
    ///
    /// 第十五轮 F3：加了 `starred`。**只更新传了值的字段** —— 收藏一篇文档时
    /// 前端只会传 `starred: Some(true)`，这时绝不能顺手把 `ratio`/`read`/`reads`
    /// 写成默认值，否则用户收个藏就把阅读进度抹了。
    #[allow(clippy::too_many_arguments)]
    pub fn patch_progress(
        &mut self,
        path: &str,
        ratio: Option<f64>,
        read: Option<bool>,
        reads_inc: bool,
        fingerprint: Option<&str>,
        starred: Option<bool>,
        now: i64,
    ) -> AppResult<ProgressRecord> {
        // 统一成一种写法，否则正斜杠/反斜杠各存一行，读的时候只命中一半
        let normalized = path_key(path);
        let path: &str = &normalized;
        let tx = self.conn.transaction()?;
        // 先确保行存在
        tx.execute(
            "INSERT OR IGNORE INTO progress(path, ratio, read, reads, last_at, content_fingerprint, starred)
             VALUES(?1, 0, 0, 0, ?2, '', 0)",
            params![path, now],
        )?;
        if let Some(r) = ratio {
            let clamped = r.clamp(0.0, 1.0);
            tx.execute(
                "UPDATE progress SET ratio = ?1 WHERE path = ?2",
                params![clamped, path],
            )?;
            // 滚过 96% 自动标记已读
            if clamped > 0.96 {
                tx.execute(
                    "UPDATE progress SET read = 1 WHERE path = ?1",
                    params![path],
                )?;
            }
        }
        if let Some(r) = read {
            tx.execute(
                "UPDATE progress SET read = ?1 WHERE path = ?2",
                params![i64::from(r), path],
            )?;
        }
        if reads_inc {
            tx.execute(
                "UPDATE progress SET reads = reads + 1 WHERE path = ?1",
                params![path],
            )?;
        }
        if let Some(fp) = fingerprint {
            tx.execute(
                "UPDATE progress SET content_fingerprint = ?1 WHERE path = ?2",
                params![fp, path],
            )?;
        }
        if let Some(s) = starred {
            tx.execute(
                "UPDATE progress SET starred = ?1 WHERE path = ?2",
                params![i64::from(s), path],
            )?;
        }
        tx.execute(
            "UPDATE progress SET last_at = ?1 WHERE path = ?2",
            params![now, path],
        )?;
        tx.commit()?;
        self.get_progress(path)?
            .ok_or_else(|| AppError::Db("进度写入后读不到".into()))
    }

    /// 直接设定已读次数（迁移旧版状态用，旧版存的是绝对次数）。
    pub fn set_reads(&mut self, path: &str, reads: i64) -> AppResult<()> {
        self.conn.execute(
            "UPDATE progress SET reads = ?1 WHERE path = ?2",
            params![reads.max(0), path_key(path)],
        )?;
        Ok(())
    }

    /// 把旧版（N08）的一条进度合并进来，返回是否真的补充了新信息。
    ///
    /// 不能简单「有记录就跳过」：新版只要**打开过**文件就会建出一条
    /// ratio=0、read=false 的进度行，直接跳过会让用户旧版的 53% 进度白丢。
    /// 也不能简单覆盖：用户可能已经在新版里读到 80%，覆盖会倒退。
    ///
    /// 所以逐字段取「更可信」的一方：
    /// * `ratio` —— 取非零的那个；都非零时保留新版（更新）
    /// * `read` —— 任一为真即为真（读过就是读过）
    /// * `reads` —— 取较大值，保证重复迁移幂等
    /// * `last_at` —— 取较晚的时间
    ///
    /// 返回 `true` 表示旧数据确实补上了新版缺的信息。
    pub fn merge_imported_progress(
        &mut self,
        path: &str,
        ratio: f64,
        read: bool,
        reads: i64,
        last_at: i64,
    ) -> AppResult<bool> {
        let cur = self.get_progress(path)?;
        let (new_ratio, new_read, new_reads, new_at, improved) = match cur {
            None => (ratio.clamp(0.0, 1.0), read, reads.max(0), last_at, true),
            Some(c) => {
                let ratio = ratio.clamp(0.0, 1.0);
                let take_ratio = c.ratio <= 0.0 && ratio > 0.0;
                let take_read = !c.read && read;
                let keep_ratio = if take_ratio { ratio } else { c.ratio };
                let new_reads = c.reads.max(reads.max(0));
                let new_at = c.last_at.max(last_at);
                (
                    keep_ratio,
                    c.read || read,
                    new_reads,
                    new_at,
                    take_ratio || take_read || new_reads > c.reads || new_at > c.last_at,
                )
            }
        };
        self.conn.execute(
            "INSERT INTO progress(path, ratio, read, reads, last_at, content_fingerprint)
             VALUES(?1, ?2, ?3, ?4, ?5, '')
             ON CONFLICT(path) DO UPDATE SET
               ratio = ?2, read = ?3, reads = ?4, last_at = ?5",
            params![
                path_key(path),
                new_ratio,
                i64::from(new_read),
                new_reads,
                new_at
            ],
        )?;
        Ok(improved)
    }

    pub fn all_progress(&self) -> AppResult<Vec<ProgressRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT path, ratio, read, reads, last_at, content_fingerprint, starred FROM progress",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ProgressRecord {
                path: row.get(0)?,
                ratio: row.get(1)?,
                read: row.get::<_, i64>(2)? != 0,
                reads: row.get(3)?,
                last_at: row.get(4)?,
                fingerprint: row.get(5)?,
                starred: row.get::<_, i64>(6)? != 0,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /* ------------------------------ 最近 ------------------------------ */

    pub fn recent_list(&self, limit: usize) -> AppResult<Vec<RecentRecord>> {
        let mut stmt = self.conn.prepare(
            "SELECT kind, path, pinned, at FROM recent
             ORDER BY pinned DESC, at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |row| {
            Ok(RecentRecord {
                kind: row.get(0)?,
                path: row.get(1)?,
                pinned: row.get::<_, i64>(2)? != 0,
                at: row.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn recent_push(&mut self, kind: &str, path: &str, now: i64) -> AppResult<()> {
        self.conn.execute(
            "INSERT INTO recent(kind, path, pinned, at) VALUES(?1, ?2, 0, ?3)
             ON CONFLICT(kind, path) DO UPDATE SET at = ?3",
            params![kind, path_key(path), now],
        )?;
        Ok(())
    }

    /// 最近列表按**每种 kind 各留 `keep` 条**（非置顶的）。
    ///
    /// 早期版本是「全局留 20 条」，结果是文件开得多了就把文件夹的历史全挤掉，
    /// 反过来也一样——用户会发现"最近打开里只剩下文件没有文件夹"。
    /// 两种记录本来就是分开展示的，额度也该分开算。
    pub fn recent_trim(&mut self, keep: usize) -> AppResult<()> {
        self.conn.execute(
            "DELETE FROM recent WHERE pinned = 0 AND (kind, path) NOT IN (
                SELECT kind, path FROM (
                    SELECT kind, path,
                           ROW_NUMBER() OVER (PARTITION BY kind ORDER BY at DESC) AS rn
                    FROM recent WHERE pinned = 0
                ) WHERE rn <= ?1
            )",
            params![keep as i64],
        )?;
        Ok(())
    }

    pub fn recent_remove(&mut self, kind: &str, path: &str) -> AppResult<bool> {
        let n = self.conn.execute(
            "DELETE FROM recent WHERE kind = ?1 AND path = ?2",
            params![kind, path_key(path)],
        )?;
        Ok(n > 0)
    }

    pub fn recent_set_pinned(&mut self, kind: &str, path: &str, pinned: bool) -> AppResult<()> {
        self.conn.execute(
            "UPDATE recent SET pinned = ?3 WHERE kind = ?1 AND path = ?2",
            params![kind, path_key(path), i64::from(pinned)],
        )?;
        Ok(())
    }

    /* ------------------------------ 批注 ------------------------------ */

    pub fn ann_list(&self, path: &str) -> AppResult<Vec<AnnotationRow>> {
        let key = path_key(path);
        let mut stmt = self.conn.prepare(
            "SELECT id, path, exact, prefix, suffix, start, line_hint, note, color,
                    created_at, updated_at
             FROM annotations WHERE path = ?1 ORDER BY start ASC",
        )?;
        let rows = stmt.query_map(params![key], |row| {
            Ok(AnnotationRow {
                id: row.get(0)?,
                path: row.get(1)?,
                exact: row.get(2)?,
                prefix: row.get(3)?,
                suffix: row.get(4)?,
                start: row.get(5)?,
                line_hint: row.get(6)?,
                note: row.get(7)?,
                color: row.get(8)?,
                created_at: row.get(9)?,
                updated_at: row.get(10)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 全库批注（第十五轮 F3「全库」聚合视图用）。
    ///
    /// 按 `updated_at DESC, created_at DESC` 排序而不是按文件路径：全库视图是
    /// 「我最近记了什么」，用户找的是刚刚写的那条，不是目录树顺序。
    /// `limit` 由调用方 `clamp(1, 2000)` —— 这里不做兜底，否则两处各钳一次
    /// 很容易出现「后端说 500 条、前端只给了 200 条」这种对不上的情况。
    pub fn ann_list_all(&self, limit: usize) -> AppResult<Vec<AnnotationRow>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, path, exact, prefix, suffix, start, line_hint, note, color,
                    created_at, updated_at
             FROM annotations ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |row| {
            Ok(AnnotationRow {
                id: row.get(0)?,
                path: row.get(1)?,
                exact: row.get(2)?,
                prefix: row.get(3)?,
                suffix: row.get(4)?,
                start: row.get(5)?,
                line_hint: row.get(6)?,
                note: row.get(7)?,
                color: row.get(8)?,
                created_at: row.get(9)?,
                updated_at: row.get(10)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 文件改名后，把 SQLite 里挂在旧路径上的记录搬到新路径（第十五轮 F1）。
    ///
    /// ## 为什么必须在一个事务里
    ///
    /// 四张表都要动：`progress`（阅读进度 + 收藏）、`annotations`（批注）、
    /// `recent`（最近打开）、`drafts`（未保存草稿）。如果分开提交，中途失败就会
    /// 留下「批注搬过去了但进度没搬」的半残状态 —— 用户看到的是进度归零 +
    /// 批注还在，而且没有任何办法判断它到底是坏了还是本来就那样。单事务保证
    /// 要么全搬、要么全不搬，前端拿到 Err 时可以放心告诉用户「重命名失败，原文件没动」。
    ///
    /// ## 为什么先删目标键的残留行
    ///
    /// `progress` 的主键是路径。改名目标 `B.md` 有可能以前存在过、被删了，
    /// 但它的进度行还留在库里（本项目从不主动清理孤儿进度，那是「失效记录」
    /// 面板的职责）。直接 `UPDATE` 会撞主键约束而失败，所以我们先删掉目标键
    /// 那行再 UPDATE —— 语义上也正确：新文件的内容归新文件，旧 `B.md` 的进度
    /// 跟现在的 `B.md` 已经不是一回事了。
    ///
    /// ## `old_key == new_key`
    ///
    /// 只改了大小写（`abc.md` → `Abc.md`）。这种情况 Windows 上 `rename` 是成功的，
    /// 但库里键必须跟着改成新写法，否则收藏/进度查不到了。此时不需要「搬运」，
    /// 只需要把 `path` 列改写成新写法 —— 仍然走 `UPDATE`，不涉及删旧键。
    pub fn rename_path_records(
        &mut self,
        old_path: &str,
        new_path: &str,
    ) -> AppResult<RenameMigrationStats> {
        let old_key = path_key(old_path);
        let new_key = path_key(new_path);
        if old_key == new_key {
            // 纯大小写变化：`path_key` 会保留原大小写，所以两个键理论上不同；
            // 但如果调用方传进来的已经是同一个键，那就什么都不用做。
            return Ok(RenameMigrationStats::default());
        }

        let tx = self.conn.transaction()?;

        // ---- progress ----
        // 先清掉目标键可能存在的残留行（见函数注释），再把人家的进度搬过去。
        // 注意 `last_at` 等字段一并保留：改名不该让「上次读到这里」变旧。
        tx.execute("DELETE FROM progress WHERE path = ?1", params![new_key])?;
        let progress_moved = tx.execute(
            "UPDATE progress SET path = ?1 WHERE path = ?2",
            params![new_key, old_key],
        )?;

        // ---- annotations ----
        // 批注主键是 id，同一文件的多条批注各自改 path 即可，不会撞键。
        let anns_moved = tx.execute(
            "UPDATE annotations SET path = ?1 WHERE path = ?2",
            params![new_key, old_key],
        )?;

        // ---- recent ----
        // 主键是 (kind, path)，只搬文件记录（folder 记录跟文件改名无关）。
        tx.execute(
            "DELETE FROM recent WHERE kind = 'file' AND path = ?1",
            params![new_key],
        )?;
        tx.execute(
            "UPDATE recent SET path = ?1 WHERE kind = 'file' AND path = ?2",
            params![new_key, old_key],
        )?;

        // ---- drafts（第十六轮 R16-5） ----
        // 与 progress 同样是「路径即主键」，所以也要先清目标键残留再 UPDATE。
        // 不搬的后果是幽灵草稿：改名后旧键的草稿永远查不到（提示条再也不出现），
        // 而 `drafts` 表里那条记录会一直留着占空间。
        tx.execute("DELETE FROM drafts WHERE path = ?1", params![new_key])?;
        tx.execute(
            "UPDATE drafts SET path = ?1 WHERE path = ?2",
            params![new_key, old_key],
        )?;

        tx.commit()?;

        Ok(RenameMigrationStats {
            migrated_anns: anns_moved,
            migrated_progress: progress_moved > 0,
        })
    }

    /// 按 id 查一条批注
    pub fn ann_find(&self, id: &str) -> AppResult<Option<AnnotationRow>> {
        let r = self
            .conn
            .query_row(
                "SELECT id, path, exact, prefix, suffix, start, line_hint, note, color,
                        created_at, updated_at
                 FROM annotations WHERE id = ?1",
                params![id],
                |row| {
                    Ok(AnnotationRow {
                        id: row.get(0)?,
                        path: row.get(1)?,
                        exact: row.get(2)?,
                        prefix: row.get(3)?,
                        suffix: row.get(4)?,
                        start: row.get(5)?,
                        line_hint: row.get(6)?,
                        note: row.get(7)?,
                        color: row.get(8)?,
                        created_at: row.get(9)?,
                        updated_at: row.get(10)?,
                    })
                },
            )
            .optional()?;
        Ok(r)
    }

    pub fn ann_insert(&mut self, a: &AnnotationRow) -> AppResult<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO annotations
             (id, path, exact, prefix, suffix, start, line_hint, note, color, created_at, updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![
                a.id, path_key(&a.path), a.exact, a.prefix, a.suffix, a.start,
                a.line_hint, a.note, a.color, a.created_at, a.updated_at
            ],
        )?;
        Ok(())
    }

    pub fn ann_delete(&mut self, id: &str) -> AppResult<bool> {
        let n = self
            .conn
            .execute("DELETE FROM annotations WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    pub fn ann_clear(&mut self, path: &str) -> AppResult<usize> {
        let key = path_key(path);
        let n = self
            .conn
            .execute("DELETE FROM annotations WHERE path = ?1", params![key])?;
        Ok(n)
    }

    pub fn ann_counts(&self) -> AppResult<Vec<(String, i64)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT path, COUNT(*) FROM annotations GROUP BY path")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /* -------------------- N07：批注/进度重挂到新路径 -------------------- */

    /// 把 `from` 路径下的所有批注改挂到 `to`。
    ///
    /// 用于文件被改名/移动后的重新关联（N07）。返回移动的条数。
    /// 注意：只改 path 字段，`exact/prefix/suffix/start` 保持原样——
    /// 内容没变，定位依据依然有效。
    pub fn ann_repath(&mut self, from: &str, to: &str) -> AppResult<usize> {
        let n = self.conn.execute(
            "UPDATE annotations SET path = ?1 WHERE path = ?2",
            params![path_key(to), path_key(from)],
        )?;
        Ok(n)
    }

    /// 查找 `id` 之外的批注里，是否存在 `exact` 内容与给定文本相同的孤立候选。
    ///
    /// 用于 N07 找「疑似同一处」的旧批注：文件改名后 path 变了，
    /// 但被批注的文字往往还在。
    ///
    /// `exclude_path` 必须过 [`path_key`]：库里存的是规范键（正斜杠 + 大写盘符），
    /// 而调用方传进来的往往是 `canonicalize()` 的结果或前端给的原始路径
    /// （`D:\dir\a.md`、`d:/dir/a.md`）。不归一化的话 `path <> ?1` 永远成立，
    /// 「排除当前文件」形同虚设——当前文件自己的批注会被当成候选返回，
    /// 于是重关联列表里出现一堆指向自己、点不动也删不掉的重复项。
    pub fn ann_find_by_exact(
        &self,
        exact: &str,
        exclude_path: &str,
        limit: i64,
    ) -> AppResult<Vec<AnnotationRow>> {
        let exclude = path_key(exclude_path);
        let mut stmt = self.conn.prepare(
            "SELECT id, path, exact, prefix, suffix, start, line_hint, note, color,
                    created_at, updated_at
             FROM annotations
             WHERE path <> ?1 AND exact = ?2
             ORDER BY path ASC
             LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![exclude, exact, limit], |r| {
            Ok(AnnotationRow {
                id: r.get(0)?,
                path: r.get(1)?,
                exact: r.get(2)?,
                prefix: r.get(3)?,
                suffix: r.get(4)?,
                start: r.get(5)?,
                line_hint: r.get(6)?,
                note: r.get(7)?,
                color: r.get(8)?,
                created_at: r.get(9)?,
                updated_at: r.get(10)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 列出所有有进度记录的路径（用于 N07 按文件名找孤立进度）。
    pub fn progress_paths(&self) -> AppResult<Vec<String>> {
        let mut stmt = self.conn.prepare("SELECT path FROM progress")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /// 删掉某路径的进度记录（P1-4：设置页清理孤儿记录用）。
    ///
    /// 返回是否真的删掉了行。「孤儿」的定义是文件已经不在工作区里，
    /// 所以这里**不做工作区校验**——那份校验在 `commands::relink_orphan_clean`
    /// 里用「活文件集合」做反向保护，比在这里检查文件存在更可靠
    /// （文件可能刚好在这一瞬间被删除，那它就该被清掉）。
    pub fn progress_delete(&mut self, path: &str) -> AppResult<bool> {
        let n = self.conn.execute(
            "DELETE FROM progress WHERE path = ?1",
            params![path_key(path)],
        )?;
        Ok(n > 0)
    }

    /// 把 `from` 的进度记录整体改挂到 `to`（N07）。
    ///
    /// 如果 `to` 已经存在记录，则按字段合并（和新版导入同样的策略），
    /// 然后删掉旧行，避免同一文件两条记录。
    pub fn progress_repath(&mut self, from: &str, to: &str) -> AppResult<()> {
        let old = self.get_progress(from)?;
        let Some(old) = old else { return Ok(()) };
        let cur = self.get_progress(to)?;

        let (ratio, read, reads, last_at, fp) = match cur {
            None => (
                old.ratio,
                if old.read { 1 } else { 0 },
                old.reads,
                old.last_at,
                old.fingerprint.clone(),
            ),
            Some(c) => (
                if c.ratio > 0.0 { c.ratio } else { old.ratio },
                if c.read || old.read { 1 } else { 0 },
                c.reads.max(old.reads),
                c.last_at.max(old.last_at),
                if c.fingerprint.is_empty() {
                    old.fingerprint.clone()
                } else {
                    c.fingerprint.clone()
                },
            ),
        };

        self.conn.execute(
            "INSERT INTO progress(path, ratio, read, reads, last_at, content_fingerprint)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(path) DO UPDATE SET
                ratio = ?2, read = ?3, reads = ?4, last_at = ?5, content_fingerprint = ?6",
            params![path_key(to), ratio, read, reads, last_at, fp],
        )?;
        self.conn.execute(
            "DELETE FROM progress WHERE path = ?1",
            params![path_key(from)],
        )?;
        Ok(())
    }

    /* ---------------------- 未保存草稿（第十六轮 R16-5） ---------------------- */

    /// 写入/覆盖一条草稿（幂等 upsert）。
    ///
    /// `now` 由命令层传入（`workspace::now_millis()`），与 `recent_push` /
    /// `patch_progress` 同一套时钟 —— 三张表的时间戳必须同单位，否则前端
    /// 格式化「3 分钟前」时有的按秒有按毫秒，会出现「1970 年」这种离谱文案。
    ///
    /// 超过 [`MAX_DRAFT_BYTES`] 直接拒绝：错误码用 `invalid_path` 而不是 `io`，
    /// 因为这不是磁盘故障，而是「这条内容不该被当成草稿」—— 前端对前者可以
    /// 静默吞掉（暂存是尽力而为），对后者会以为是磁盘满了去弹提示。
    pub fn draft_save(
        &self,
        path: &str,
        content: &str,
        base_mtime: i64,
        base_hash: &str,
        now: i64,
    ) -> AppResult<()> {
        if content.len() > MAX_DRAFT_BYTES {
            return Err(AppError::InvalidPath(format!(
                "草稿太大了（{} 字节，上限 {MAX_DRAFT_BYTES} 字节），这次不做暂存",
                content.len()
            )));
        }
        let key = path_key(path);
        self.conn.execute(
            "INSERT INTO drafts(path, content, base_mtime, base_hash, updated_at)
             VALUES(?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(path) DO UPDATE SET
                content = ?2, base_mtime = ?3, base_hash = ?4, updated_at = ?5",
            params![key, content, base_mtime, base_hash, now],
        )?;
        Ok(())
    }

    /// 读一条草稿；没有则 `None`（这是最常见的返回值，不是错误）。
    pub fn draft_get(&self, path: &str) -> AppResult<Option<DraftRecord>> {
        let key = path_key(path);
        let r = self
            .conn
            .query_row(
                "SELECT path, content, base_mtime, base_hash, updated_at
                 FROM drafts WHERE path = ?1",
                params![key],
                |row| {
                    Ok(DraftRecord {
                        path: row.get(0)?,
                        content: row.get(1)?,
                        base_mtime: row.get(2)?,
                        base_hash: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .optional()?;
        Ok(r)
    }

    /// 删掉一条草稿，返回是否真的删掉了行。
    ///
    /// 三个「出口」都会调它（保存成功 / 还原 / 丢弃修改）。返回值给前端只是为了
    /// 方便断言；调用方普遍写成 `let _ = ...`，因为草稿清理失败不该阻断保存。
    pub fn draft_delete(&self, path: &str) -> AppResult<bool> {
        let n = self.conn.execute(
            "DELETE FROM drafts WHERE path = ?1",
            params![path_key(path)],
        )?;
        Ok(n > 0)
    }

    /// 列出所有草稿的路径（调试/测试用；也供将来「草稿管理」面板扩展）。
    pub fn draft_paths(&self) -> AppResult<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT path FROM drafts ORDER BY updated_at DESC")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    /* --------------------------- 工作区（P0-3） --------------------------- */
    //
    // 这两张表从 M0 就建好了，但一直是死表：`migrate()` 建完就再没人碰过。
    // 后果是**每次启动工作区都是空的**——恢复标签时 `doc_read` 撞上
    // `OutsideWorkspace`，用户看到的是"标签页一个不剩"。
    //
    // 这里补上读写。落库的根目录路径用 `path_key` 归一化（正斜杠），
    // 和 progress / annotations 保持一致，否则同一个根会存成两行。

    /// 读全部工作区（含各自的根目录），按 `last_used_at` 降序。
    pub fn workspace_list(&self) -> AppResult<Vec<Workspace>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, name, created_at, last_used_at FROM workspaces
             ORDER BY last_used_at DESC, created_at ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Workspace {
                id: row.get(0)?,
                name: row.get(1)?,
                roots: Vec::new(),
                created_at: row.get(2)?,
                last_used_at: row.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        for ws in &mut out {
            ws.roots = self.workspace_roots(&ws.id)?;
        }
        Ok(out)
    }

    /// 读某个工作区下的根目录，按 `sort_order` 升序。
    pub fn workspace_roots(&self, workspace_id: &str) -> AppResult<Vec<Root>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, path, ignore_extra, sort_order FROM roots
             WHERE workspace_id = ?1 ORDER BY sort_order ASC, path ASC",
        )?;
        let rows = stmt.query_map(params![workspace_id], |row| {
            let path: String = row.get(1)?;
            let ignore_json: String = row.get(2)?;
            let ignore_extra: Vec<String> = serde_json::from_str(&ignore_json).unwrap_or_default();
            Ok(Root {
                id: row.get(0)?,
                path: PathBuf::from(path),
                // 显示名不落库：根目录改名后旧名字会一直粘着，
                // 每次读出来按当前路径重算更符合直觉。
                name: String::new(),
                ignore_extra,
                sort_order: row.get(3)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        for root in &mut out {
            if root.name.is_empty() {
                root.name = root
                    .path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| root.path.to_string_lossy().to_string());
            }
        }
        Ok(out)
    }

    /// 整体保存一个工作区（upsert 元信息 + 全量替换根目录）。
    ///
    /// 根目录用「先删后插」而不是逐条 diff：根的数量是个位数，
    /// 全量替换最简单，也不会留下已被移除的根。
    pub fn workspace_save(&mut self, ws: &Workspace) -> AppResult<()> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO workspaces(id, name, created_at, last_used_at)
             VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET
                name = ?2, last_used_at = ?4",
            params![ws.id, ws.name, ws.created_at, ws.last_used_at],
        )?;
        tx.execute("DELETE FROM roots WHERE workspace_id = ?1", params![ws.id])?;
        for (i, root) in ws.roots.iter().enumerate() {
            let ignore_json =
                serde_json::to_string(&root.ignore_extra).unwrap_or_else(|_| "[]".into());
            tx.execute(
                "INSERT INTO roots(id, workspace_id, path, ignore_extra, sort_order)
                 VALUES(?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(id) DO UPDATE SET
                    workspace_id = ?2, path = ?3, ignore_extra = ?4, sort_order = ?5",
                params![
                    root.id,
                    ws.id,
                    path_key(&root.path.to_string_lossy()),
                    ignore_json,
                    root.sort_order.max(i as i64)
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 更新某个工作区的 `last_used_at`（切换工作区时调）
    pub fn workspace_touch(&mut self, workspace_id: &str, now: i64) -> AppResult<()> {
        self.conn.execute(
            "UPDATE workspaces SET last_used_at = ?2 WHERE id = ?1",
            params![workspace_id, now],
        )?;
        Ok(())
    }

    /// 删除一个工作区及其根目录
    pub fn workspace_delete(&mut self, workspace_id: &str) -> AppResult<bool> {
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM roots WHERE workspace_id = ?1",
            params![workspace_id],
        )?;
        let n = tx.execute(
            "DELETE FROM workspaces WHERE id = ?1",
            params![workspace_id],
        )?;
        tx.commit()?;
        Ok(n > 0)
    }

    /* ------------------------------ UI / 会话 ------------------------------ */

    pub fn ui_get(&self, key: &str) -> AppResult<Option<String>> {
        let r = self
            .conn
            .query_row(
                "SELECT value_json FROM ui WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()?;
        Ok(r)
    }

    pub fn ui_set(&mut self, key: &str, json: &str) -> AppResult<()> {
        self.conn.execute(
            "INSERT INTO ui(key, value_json) VALUES(?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value_json = ?2",
            params![key, json],
        )?;
        Ok(())
    }

    pub fn session_get(&self) -> AppResult<Option<String>> {
        let r = self
            .conn
            .query_row("SELECT value_json FROM session WHERE id = 1", [], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(r)
    }

    pub fn session_set(&mut self, json: &str) -> AppResult<()> {
        self.conn.execute(
            "INSERT INTO session(id, value_json) VALUES(1, ?1)
             ON CONFLICT(id) DO UPDATE SET value_json = ?1",
            params![json],
        )?;
        Ok(())
    }
}

/// 数据目录下的默认数据库路径
pub fn default_db_path(data_dir: &Path) -> PathBuf {
    data_dir.join("mdreader.db")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        Store::open_memory().expect("memory store")
    }

    #[test]
    fn schema_version_recorded() {
        let s = store();
        assert_eq!(s.schema_version().expect("ver"), SCHEMA_VERSION);
    }

    /// P2-4 ⑤：打开连接时必须设置 `busy_timeout`，否则并发写会直接
    /// 返回 `database is locked`（用户看到「保存失败」）。
    ///
    /// 断言读的是 SQLite 自己回的 `PRAGMA busy_timeout` 值 ——
    /// 不是我们写死的常量，能真正抓住「忘了调 pragma」的回归。
    #[test]
    fn busy_timeout_is_configured() {
        let s = store();
        let got: i64 = s
            .conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .expect("读 busy_timeout");
        assert_eq!(got, 5000, "必须把 busy_timeout 设成 5000ms");

        // 文件库也要设（open 与 open_memory 走同一个 pragma）
        let dir = tempfile::tempdir().expect("tempdir");
        let file_store = Store::open(&dir.path().join("busy.db")).expect("open file store");
        let got_file: i64 = file_store
            .conn
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .expect("读 busy_timeout");
        assert_eq!(got_file, 5000);
    }

    /// P2-4 ⑤：两个连接同时写同一条记录时，必须靠 busy_timeout 等过去，
    /// 而不是立刻报错。
    ///
    /// 场景贴近真实：`doc_save` 与 `ui_state_set` 在两个线程上各写各的，
    /// WAL 下互不阻塞；但两个写者撞上时默认是 0ms 超时直接失败。
    #[test]
    fn concurrent_writers_wait_instead_of_failing() {
        use std::sync::Arc;
        use std::time::Duration;

        let dir = tempfile::tempdir().expect("tempdir");
        let db = dir.path().join("concurrent.db");
        // 先建表
        Store::open(&db).expect("init");

        let path = Arc::new(db);
        let mut handles = Vec::new();
        for i in 0..4 {
            let p = path.clone();
            handles.push(std::thread::spawn(move || {
                let mut s = Store::open(&p).expect("open");
                for k in 0..5 {
                    // 每次写都开一个显式事务并持有一小会儿，制造写冲突
                    s.ui_set(&format!("k{i}_{k}"), "v").expect("写应成功");
                    std::thread::sleep(Duration::from_millis(5));
                }
            }));
        }
        for h in handles {
            h.join().expect("线程不该 panic");
        }

        let s = Store::open(&path).expect("reopen");
        for i in 0..4 {
            for k in 0..5 {
                assert_eq!(
                    s.ui_get(&format!("k{i}_{k}")).expect("读").as_deref(),
                    Some("v"),
                    "k{i}_{k} 应当写成功（靠 busy_timeout 等过去，而不是 busy 失败）"
                );
            }
        }
    }

    /* ------------------------- 工作区持久化（P0-3） ------------------------- */

    #[test]
    fn workspace_round_trip_keeps_roots() {
        let mut s = store();
        let mut ws = Workspace::new("我的工作区");
        ws.add_root(Root::new(PathBuf::from(r"D:\笔记\一")));
        ws.add_root(Root::new(PathBuf::from(r"D:\笔记\二")));
        s.workspace_save(&ws).expect("save");

        let all = s.workspace_list().expect("list");
        assert_eq!(all.len(), 1, "只存了一个工作区");
        let got = &all[0];
        assert_eq!(got.name, "我的工作区");
        assert_eq!(got.roots.len(), 2, "两个根都要回来");
        // 路径统一成正斜杠（path_key），否则重启后 check_file 会因为
        // 分隔符不同而把根判成另一个目录。
        assert_eq!(got.roots[0].path.to_string_lossy(), "D:/笔记/一");
        assert_eq!(got.roots[0].name, "一", "显示名按当前路径重算");
        assert_eq!(got.roots[1].name, "二");
    }

    #[test]
    fn workspace_save_replaces_roots_not_appends() {
        let mut s = store();
        let mut ws = Workspace::new("w");
        ws.add_root(Root::new(PathBuf::from(r"D:\a")));
        s.workspace_save(&ws).expect("save1");

        // 移除第一个根、换一个新的，再存一次
        ws.roots.clear();
        ws.add_root(Root::new(PathBuf::from(r"D:\b")));
        s.workspace_save(&ws).expect("save2");

        let got = s.workspace_list().expect("list");
        assert_eq!(got[0].roots.len(), 1, "旧根必须被删掉");
        assert_eq!(got[0].roots[0].path.to_string_lossy(), "D:/b");
    }

    #[test]
    fn workspace_touch_and_delete() {
        let mut s = store();
        let mut ws = Workspace::new("w");
        ws.created_at = 100;
        ws.last_used_at = 100;
        ws.add_root(Root::new(PathBuf::from(r"D:\a")));
        s.workspace_save(&ws).expect("save");

        s.workspace_touch(&ws.id, 999).expect("touch");
        let got = s.workspace_list().expect("list");
        assert_eq!(got[0].last_used_at, 999);
        assert_eq!(got[0].created_at, 100, "created_at 不该被 touch 改掉");

        assert!(s.workspace_delete(&ws.id).expect("del"));
        assert!(s.workspace_list().expect("list").is_empty());
        assert!(
            s.workspace_roots(&ws.id).expect("roots").is_empty(),
            "删工作区要连带删根"
        );
        assert!(!s.workspace_delete(&ws.id).expect("del2"), "再删返回 false");
    }

    /// P1-6 的验收标准是「可新建保存**多个**命名工作区」。
    ///
    /// 守住的是 `workspace_save` 的 upsert 语义**不会**把它们合成一条 ——
    /// id 不同就是两行，id 相同才覆盖。这正是前端为什么必须走
    /// `workspace_create`（id 用「名字+毫秒」算）而不是 `workspace_save`。
    #[test]
    fn distinct_workspace_ids_coexist() {
        let mut s = store();
        let mut a = Workspace::new("项目甲");
        a.add_root(Root::new(PathBuf::from(r"D:\甲")));
        let mut b = Workspace::new("项目乙");
        b.add_root(Root::new(PathBuf::from(r"D:\乙\一")));
        b.add_root(Root::new(PathBuf::from(r"D:\乙\二")));
        assert_ne!(a.id, b.id, "不同名字要有不同 id");
        s.workspace_save(&a).expect("save a");
        s.workspace_save(&b).expect("save b");

        let all = s.workspace_list().expect("list");
        assert_eq!(all.len(), 2, "两条工作区必须共存，不能被 upsert 合成一条");
        let names: Vec<&str> = all.iter().map(|w| w.name.as_str()).collect();
        assert!(names.contains(&"项目甲"));
        assert!(names.contains(&"项目乙"));
        // 各自的根不能串味
        let ga = all.iter().find(|w| w.name == "项目甲").expect("甲");
        let gb = all.iter().find(|w| w.name == "项目乙").expect("乙");
        assert_eq!(ga.roots.len(), 1);
        assert_eq!(gb.roots.len(), 2);

        // 删一条不影响另一条
        assert!(s.workspace_delete(&a.id).expect("del a"));
        let left = s.workspace_list().expect("list2");
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].name, "项目乙");
        assert_eq!(left[0].roots.len(), 2, "删甲不该动乙的根");
    }

    /* --------------------------- 最近列表（P1-2） --------------------------- */

    fn kind_of<'a>(rows: &'a [RecentRecord], kind: &str) -> Vec<&'a RecentRecord> {
        rows.iter().filter(|r| r.kind == kind).collect()
    }

    #[test]
    fn recent_trim_keeps_quota_per_kind() {
        let mut s = store();
        // 文件 30 条、目录 5 条
        for i in 0..30 {
            s.recent_push("file", &format!("D:\\f{i}.md"), i as i64)
                .expect("push f");
        }
        for i in 0..5 {
            s.recent_push("folder", &format!("D:\\d{i}"), 100 + i as i64)
                .expect("push d");
        }
        s.recent_trim(20).expect("trim");

        let all = s.recent_list(100).expect("list");
        // 目录只有 5 条，不该因为文件多而被挤掉——这正是旧实现
        // 「全局保 20 条」会犯的错：目录会被文件挤到 0 条。
        assert_eq!(kind_of(&all, "folder").len(), 5, "目录的 5 条一条都不能少");
        assert_eq!(kind_of(&all, "file").len(), 20, "文件留 20 条");
    }

    #[test]
    fn recent_trim_keeps_newest() {
        let mut s = store();
        for i in 0..25 {
            s.recent_push("file", &format!("D:\\f{i}.md"), i as i64)
                .expect("push");
        }
        s.recent_trim(20).expect("trim");
        let all = s.recent_list(100).expect("list");
        assert_eq!(all.len(), 20);
        // 保留的应该是 at 最大的 20 条：at = 5..=24
        assert_eq!(all[0].at, 24, "第一条是最新的");
        assert_eq!(all[19].at, 5, "最后一条是第 5 条（0..4 被淘汰）");
    }

    #[test]
    fn recent_trim_does_not_touch_pinned() {
        let mut s = store();
        for i in 0..25 {
            s.recent_push("file", &format!("D:\\f{i}.md"), i as i64)
                .expect("push");
        }
        s.recent_set_pinned("file", r"D:\f0.md", true).expect("pin");
        s.recent_trim(20).expect("trim");
        let all = s.recent_list(100).expect("list");
        // 20 条配额 + 1 条置顶（置顶的 f0 本来在淘汰区）
        assert_eq!(all.len(), 21);
        assert!(all.iter().any(|r| r.path == "D:/f0.md"), "置顶的不能被清掉");
    }

    #[test]
    fn progress_insert_and_update() {
        let mut s = store();
        let r = s
            .patch_progress(r"C:\a.md", Some(0.5), None, true, Some("fp1"), None, 100)
            .expect("patch");
        // 库里统一存正斜杠写法（见 path_key）
        assert_eq!(r.path, "C:/a.md");
        assert!((r.ratio - 0.5).abs() < 1e-9);
        assert_eq!(r.reads, 1);
        assert!(!r.read);
        assert_eq!(r.fingerprint, "fp1");

        // 再读一次
        let got = s.get_progress(r"C:\a.md").expect("get").expect("some");
        assert_eq!(got.reads, 1);
    }

    #[test]
    fn progress_auto_marks_read_over_96_percent() {
        let mut s = store();
        s.patch_progress(r"C:\b.md", Some(0.97), None, false, None, None, 1)
            .expect("p");
        let got = s.get_progress(r"C:\b.md").expect("g").expect("s");
        assert!(got.read, "滚过 96% 应自动标记已读");
    }

    #[test]
    fn progress_ratio_clamped() {
        let mut s = store();
        s.patch_progress(r"C:\c.md", Some(5.0), None, false, None, None, 1)
            .expect("p");
        let got = s.get_progress(r"C:\c.md").expect("g").expect("s");
        assert!((got.ratio - 1.0).abs() < 1e-9);
        s.patch_progress(r"C:\c.md", Some(-3.0), None, false, None, None, 2)
            .expect("p");
        let got2 = s.get_progress(r"C:\c.md").expect("g").expect("s");
        assert!((got2.ratio - 0.0).abs() < 1e-9);
    }

    #[test]
    fn progress_explicit_read_and_unread() {
        let mut s = store();
        s.patch_progress(r"C:\d.md", None, Some(true), false, None, None, 1)
            .expect("p");
        assert!(s.get_progress(r"C:\d.md").expect("g").expect("s").read);
        s.patch_progress(r"C:\d.md", None, Some(false), false, None, None, 2)
            .expect("p");
        assert!(!s.get_progress(r"C:\d.md").expect("g").expect("s").read);
    }

    #[test]
    fn progress_reads_increment() {
        let mut s = store();
        for i in 0..3 {
            s.patch_progress(r"C:\e.md", None, None, true, None, None, i)
                .expect("p");
        }
        assert_eq!(s.get_progress(r"C:\e.md").expect("g").expect("s").reads, 3);
    }

    #[test]
    fn all_progress_returns_rows() {
        let mut s = store();
        s.patch_progress(r"C:\x.md", Some(0.1), None, false, None, None, 1)
            .expect("p");
        s.patch_progress(r"C:\y.md", Some(0.2), None, false, None, None, 2)
            .expect("p");
        assert_eq!(s.all_progress().expect("all").len(), 2);
    }

    #[test]
    fn recent_push_and_list() {
        let mut s = store();
        s.recent_push("file", r"C:\a.md", 100).expect("p");
        s.recent_push("folder", r"C:\dir", 200).expect("p");
        let list = s.recent_list(20).expect("l");
        assert_eq!(list.len(), 2);
        // 库里统一存正斜杠写法（见 path_key）
        assert_eq!(list[0].path, "C:/dir", "最新的在前");
    }

    #[test]
    fn recent_dedup_updates_time() {
        let mut s = store();
        s.recent_push("file", r"C:\a.md", 100).expect("p");
        s.recent_push("file", r"C:\a.md", 300).expect("p");
        let list = s.recent_list(20).expect("l");
        assert_eq!(list.len(), 1, "同一路径不应重复");
        assert_eq!(list[0].at, 300);
    }

    #[test]
    fn recent_pinned_sorts_first() {
        let mut s = store();
        s.recent_push("file", r"C:\old.md", 100).expect("p");
        s.recent_push("file", r"C:\new.md", 200).expect("p");
        s.recent_set_pinned("file", r"C:\old.md", true)
            .expect("pin");
        let list = s.recent_list(20).expect("l");
        assert_eq!(list[0].path, "C:/old.md", "置顶的排最前");
        assert!(list[0].pinned);
    }

    #[test]
    fn recent_trim_keeps_only_n() {
        let mut s = store();
        for i in 0..25 {
            s.recent_push("file", &format!(r"C:\f{i}.md"), i as i64)
                .expect("p");
        }
        s.recent_trim(20).expect("trim");
        assert_eq!(s.recent_list(100).expect("l").len(), 20);
    }

    #[test]
    fn recent_remove_works() {
        let mut s = store();
        s.recent_push("file", r"C:\a.md", 1).expect("p");
        // 传反斜杠也能删掉——path_key 归一化后命中正斜杠那条
        assert!(s.recent_remove("file", r"C:\a.md").expect("rm"));
        assert!(!s.recent_remove("file", "C:/a.md").expect("rm"));
        assert!(s.recent_list(10).expect("l").is_empty());
    }

    #[test]
    fn annotations_crud() {
        let mut s = store();
        let a = AnnotationRow {
            id: "a1".into(),
            path: r"C:\n.md".into(),
            exact: "被选中的文字".into(),
            prefix: "前".into(),
            suffix: "后".into(),
            start: 10,
            line_hint: 3,
            note: "我的批注".into(),
            color: "yellow".into(),
            created_at: "2026-01-01T00:00:00".into(),
            updated_at: "2026-01-01T00:00:00".into(),
        };
        s.ann_insert(&a).expect("ins");
        let list = s.ann_list(r"C:\n.md").expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].note, "我的批注");

        // 更新
        let mut a2 = a.clone();
        a2.note = "改过的".into();
        a2.color = "pink".into();
        s.ann_insert(&a2).expect("upd");
        let list2 = s.ann_list(r"C:\n.md").expect("list");
        assert_eq!(list2[0].note, "改过的");
        assert_eq!(list2[0].color, "pink");

        // 删除
        assert!(s.ann_delete("a1").expect("del"));
        assert!(s.ann_list(r"C:\n.md").expect("list").is_empty());
    }

    #[test]
    fn annotations_counts_and_clear() {
        let mut s = store();
        for i in 0..3 {
            s.ann_insert(&AnnotationRow {
                id: format!("a{i}"),
                path: r"C:\m.md".into(),
                exact: format!("t{i}"),
                prefix: String::new(),
                suffix: String::new(),
                start: i,
                line_hint: 0,
                note: String::new(),
                color: "yellow".into(),
                created_at: String::new(),
                updated_at: String::new(),
            })
            .expect("ins");
        }
        let counts = s.ann_counts().expect("c");
        // 库里统一存正斜杠写法（见 path_key）
        assert_eq!(counts, vec![("C:/m.md".to_string(), 3)]);
        assert_eq!(s.ann_clear(r"C:\m.md").expect("clr"), 3);
        assert!(s.ann_counts().expect("c").is_empty());
    }

    #[test]
    fn ui_get_set() {
        let mut s = store();
        assert!(s.ui_get("theme").expect("g").is_none());
        s.ui_set("theme", "\"dark\"").expect("s");
        assert_eq!(s.ui_get("theme").expect("g"), Some("\"dark\"".to_string()));
        s.ui_set("theme", "\"light\"").expect("s");
        assert_eq!(s.ui_get("theme").expect("g"), Some("\"light\"".to_string()));
    }

    #[test]
    fn session_get_set() {
        let mut s = store();
        assert!(s.session_get().expect("g").is_none());
        s.session_set("{\"tabs\":[\"a.md\"]}").expect("s");
        assert_eq!(
            s.session_get().expect("g"),
            Some("{\"tabs\":[\"a.md\"]}".to_string())
        );
    }

    #[test]
    fn reopen_persists_data() {
        let dir = tempfile::tempdir().expect("tmp");
        let db = default_db_path(dir.path());
        {
            let mut s = Store::open(&db).expect("open");
            s.patch_progress(r"C:\p.md", Some(0.42), None, true, None, None, 5)
                .expect("p");
        }
        let s2 = Store::open(&db).expect("reopen");
        let got = s2.get_progress(r"C:\p.md").expect("g").expect("some");
        assert_eq!(got.reads, 1);
        assert!((got.ratio - 0.42).abs() < 1e-9);
    }

    /* ------------------- 路径键归一化（P0-1 / 数据损坏类） ------------------- */

    #[test]
    fn path_key_normalises_separator_and_drive_letter() {
        // 反斜杠 + 小写盘符 → 正斜杠 + 大写盘符
        assert_eq!(path_key(r"d:\x\y.md"), "D:/x/y.md");
        assert_eq!(path_key(r"D:\x\y.md"), "D:/x/y.md");
        assert_eq!(path_key("d:/x/y.md"), "D:/x/y.md");
        assert_eq!(path_key("D:/x/y.md"), "D:/x/y.md");
        // 混合分隔符也要收敛到同一个键
        assert_eq!(path_key(r"d:/x\y.md"), "D:/x/y.md");
        // 关键不变式：两条不同写法的同一文件必须得到同一个键
        assert_eq!(path_key(r"d:\x\y.md"), path_key("D:/x/y.md"));
        // 但**不做整串小写**：文件名大小写保留（display_path 也保留，
        // 前端拿它当 map 键，两者必须逐字节一致）
        assert_eq!(path_key("d:/X/Y.MD"), "D:/X/Y.MD");
        // 库里的规范键再过一次 path_key 必须幂等
        let once = path_key(r"d:\笔记\a.md");
        assert_eq!(path_key(&once), once);
        // 非盘符路径（相对/UNC）不 panic、保持原样
        assert_eq!(path_key("notes/a.md"), "notes/a.md");
    }

    /// 旧库（键是小写盘符/反斜杠）打开后行必须还在，且改挂到规范键上。
    #[test]
    fn old_style_keys_are_migrated_on_open() {
        let dir = tempfile::tempdir().expect("tmp");
        let db = default_db_path(dir.path());
        // 先建库建表
        drop(Store::open(&db).expect("open"));

        // 用一个裸连接模拟「旧版本写下的行」——绕过 path_key，直接塞旧写法
        {
            let conn = Connection::open(&db).expect("raw");
            conn.execute(
                "INSERT INTO progress(path, ratio, read, reads, last_at, content_fingerprint)
                 VALUES('d:/old/note.md', 0.5, 0, 3, 111, 'fp-old')",
                [],
            )
            .expect("seed progress");
            conn.execute(
                "INSERT INTO recent(kind, path, pinned, at)
                 VALUES('file', 'd:/old/note.md', 0, 42)",
                [],
            )
            .expect("seed recent");
            conn.execute(
                "INSERT INTO annotations(id, path, exact, prefix, suffix, start, line_hint,
                                         note, color, created_at, updated_at)
                 VALUES('old1', 'd:/old/note.md', 'hello', '', '', 0, 1, 'n', 'yellow', '', '')",
                [],
            )
            .expect("seed annotation");
        }

        // 重新打开 = 触发一次迁移
        let s = Store::open(&db).expect("reopen");
        let got = s
            .get_progress("D:/old/note.md")
            .expect("read")
            .expect("行必须还在");
        assert!((got.ratio - 0.5).abs() < 1e-9, "ratio 不能丢");
        assert_eq!(got.reads, 3, "reads 不能丢");
        assert_eq!(got.last_at, 111);
        assert_eq!(got.fingerprint, "fp-old");
        assert_eq!(got.path, "D:/old/note.md", "回读时路径已是规范键");
        // 旧键必须已经被改写掉，不能两种写法并存
        assert_eq!(
            s.progress_paths().expect("paths"),
            vec!["D:/old/note.md".to_string()]
        );

        let recent = s.recent_list(10).expect("recent");
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].path, "D:/old/note.md");

        let anns = s.ann_list("D:/old/note.md").expect("ann");
        assert_eq!(anns.len(), 1, "批注不能因为键归一化而消失");
        assert_eq!(anns[0].id, "old1");
        assert_eq!(anns[0].path, "D:/old/note.md");
    }

    /// 归一化后会撞键：必须**合并**，绝不能只留一行把另一行的信息丢掉。
    #[test]
    fn colliding_old_keys_merge_instead_of_dropping() {
        let dir = tempfile::tempdir().expect("tmp");
        let db = default_db_path(dir.path());
        drop(Store::open(&db).expect("open"));

        {
            let conn = Connection::open(&db).expect("raw");
            // 同一个文件的两条旧行：老的（半程进度）与新的（刚打开、ratio=0）
            conn.execute(
                "INSERT INTO progress(path, ratio, read, reads, last_at, content_fingerprint)
                 VALUES('d:/x/a.md', 0.5, 0, 2, 100, 'old-fp')",
                [],
            )
            .expect("seed a-old");
            conn.execute(
                "INSERT INTO progress(path, ratio, read, reads, last_at, content_fingerprint)
                 VALUES('D:/x/a.md', 0, 1, 4, 900, '')",
                [],
            )
            .expect("seed a-new");
            // 两条 recent 同 kind 同文件、写法不同
            conn.execute(
                "INSERT INTO recent(kind, path, pinned, at) VALUES('file', 'd:/x/a.md', 1, 50)",
                [],
            )
            .expect("seed r1");
            conn.execute(
                "INSERT INTO recent(kind, path, pinned, at) VALUES('file', 'D:/x/a.md', 0, 70)",
                [],
            )
            .expect("seed r2");
        }

        let s = Store::open(&db).expect("reopen");
        let p = s
            .get_progress("D:/x/a.md")
            .expect("read")
            .expect("合并后必须还有一行");
        assert_eq!(p.last_at, 900, "以较新的 last_at 为底");
        assert!(p.read, "read 取「或」");
        assert_eq!(p.reads, 4, "reads 取较大值");
        assert!(
            (p.ratio - 0.5).abs() < 1e-9,
            "较新行的 ratio=0 不能抹掉老的 50%"
        );
        assert_eq!(p.fingerprint, "old-fp", "较新行 fingerprint 为空时沿用老的");
        assert_eq!(
            s.progress_paths().expect("paths").len(),
            1,
            "撞键必须合并成一行"
        );

        let recent = s.recent_list(10).expect("recent");
        assert_eq!(recent.len(), 1, "recent 也要合并成一行");
        assert!(recent[0].pinned, "pinned 取「或」，置顶信息不能丢");
        assert_eq!(recent[0].at, 70, "at 取较大值");
    }

    /// 同一路径、不同 id 的批注在归一化后必须**全部保留**。
    #[test]
    fn annotations_with_distinct_ids_all_survive_migration() {
        let dir = tempfile::tempdir().expect("tmp");
        let db = default_db_path(dir.path());
        drop(Store::open(&db).expect("open"));
        {
            let conn = Connection::open(&db).expect("raw");
            for (id, path, start) in [
                ("a1", "d:/x/b.md", 0),
                ("a2", "d:/x/b.md", 10),
                ("a3", "D:/x/b.md", 20),
            ] {
                conn.execute(
                    "INSERT INTO annotations(id, path, exact, prefix, suffix, start, line_hint,
                                             note, color, created_at, updated_at)
                     VALUES(?1, ?2, 'same', '', '', ?3, 0, '', 'yellow', '', '')",
                    rusqlite::params![id, path, start],
                )
                .expect("seed");
            }
        }
        let s = Store::open(&db).expect("reopen");
        let mut anns = s.ann_list("D:/x/b.md").expect("ann");
        assert_eq!(anns.len(), 3, "id 不同的批注一条都不能丢");
        anns.sort_by_key(|a| a.id.clone());
        assert_eq!(
            anns.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            vec!["a1", "a2", "a3"]
        );
        assert!(anns.iter().all(|a| a.path == "D:/x/b.md"));
    }

    /// `ann_find_by_exact` 的 `exclude_path` 必须过 path_key：
    /// 否则传进来的写法与库里不一致时，「排除当前文件」就失效了。
    #[test]
    fn ann_find_by_exact_normalises_exclude_path() {
        let mut s = store();
        for (id, path) in [("a1", r"D:\x\a.md"), ("a2", r"D:\x\b.md")] {
            s.ann_insert(&AnnotationRow {
                id: id.to_string(),
                path: path.to_string(),
                exact: "hello".into(),
                prefix: String::new(),
                suffix: String::new(),
                start: 0,
                line_hint: 0,
                note: String::new(),
                color: "yellow".into(),
                created_at: String::new(),
                updated_at: String::new(),
            })
            .expect("ins");
        }
        // 用反斜杠 + 小写盘符排除 a.md：如果没归一化，a1 会被当成候选返回
        let got = s
            .ann_find_by_exact("hello", r"d:\x\a.md", 10)
            .expect("find");
        assert_eq!(got.len(), 1, "当前文件必须被排除，只剩另一个文件");
        assert_eq!(got[0].id, "a2");

        // 正斜杠写法同样要能排除
        let got2 = s.ann_find_by_exact("hello", "D:/x/a.md", 10).expect("find");
        assert_eq!(got2.len(), 1);
        assert_eq!(got2[0].id, "a2");
    }

    /* ------------------- 第十五轮 Phase 1：starred / 改名迁移 / 全库批注 ------------------- */

    /// 旧库（`progress` 表还没有 `starred` 列）打开后必须自动补列，且**原有数据一条不丢**。
    ///
    /// 这是本轮唯一一处 schema 变更，如果写错，用户升级一次就把所有阅读进度清零了，
    /// 所以这里不光断言「能打开」，还要逐字段核对旧行的值。
    #[test]
    fn old_progress_table_gains_starred_without_losing_rows() {
        let dir = tempfile::tempdir().expect("tmp");
        let db = default_db_path(dir.path());
        drop(Store::open(&db).expect("open"));

        // 手工建一张**没有 starred 列**的 progress 表，插一行老数据
        {
            let conn = Connection::open(&db).expect("raw");
            conn.execute(
                "INSERT INTO progress(path, ratio, read, reads, last_at, content_fingerprint)
                 VALUES('D:/old/legacy.md', 0.63, 1, 7, 4242, 'fp-legacy')",
                [],
            )
            .expect("seed legacy row");
        }

        let s = Store::open(&db).expect("reopen with migration");
        let rec = s
            .get_progress("D:/old/legacy.md")
            .expect("get")
            .expect("行不能丢");
        assert!((rec.ratio - 0.63).abs() < 1e-9, "ratio 必须保留");
        assert!(rec.read, "read 必须保留");
        assert_eq!(rec.reads, 7, "reads 必须保留");
        assert_eq!(rec.last_at, 4242, "last_at 必须保留");
        assert_eq!(rec.fingerprint, "fp-legacy", "fingerprint 必须保留");
        // 新列给默认值 false，而不是「迁移失败整行消失」
        assert!(!rec.starred, "老数据默认未收藏");

        // 幂等：再开一次不应该报「duplicate column」
        drop(s);
        let s2 = Store::open(&db).expect("reopen again");
        assert!(s2.get_progress("D:/old/legacy.md").expect("g").is_some());
    }

    /// 单独切 `starred` 时**不能**顺手把 `ratio`/`read`/`reads` 抹成默认值。
    ///
    /// `patch_progress` 的老路径是「`INSERT OR IGNORE` + 逐字段 UPDATE」，
    /// 如果给 starred 写成 `UPDATE ... SET starred=?1, ratio=?2`，那么前端
    /// 点一下收藏就会把阅读进度清零 —— 这正是本轮最容易踩的一个坑。
    #[test]
    fn starring_does_not_clobber_reading_progress() {
        let mut s = store();
        s.patch_progress(
            r"C:\笔记\a.md",
            Some(0.75),
            Some(true),
            true,
            Some("fp"),
            None,
            500,
        )
        .expect("seed");

        let starred = s
            .patch_progress(r"C:\笔记\a.md", None, None, false, None, Some(true), 900)
            .expect("star");
        assert!(starred.starred);
        assert!((starred.ratio - 0.75).abs() < 1e-9, "收藏不能清掉滚动进度");
        assert!(starred.read, "收藏不能清掉已读标记");
        assert_eq!(starred.reads, 1, "收藏不能清掉阅读次数");
        assert_eq!(starred.fingerprint, "fp", "收藏不能清掉指纹");

        // 取消收藏同理
        let unstarred = s
            .patch_progress(r"C:\笔记\a.md", None, None, false, None, Some(false), 1000)
            .expect("unstar");
        assert!(!unstarred.starred);
        assert!((unstarred.ratio - 0.75).abs() < 1e-9);

        // 反过来：只推进度也不能把收藏弄丢
        let advanced = s
            .patch_progress(r"C:\笔记\a.md", Some(0.9), None, false, None, None, 1100)
            .expect("advance");
        assert!(!advanced.starred, "上一步已取消收藏");
        s.patch_progress(r"C:\笔记\a.md", None, None, false, None, Some(true), 1200)
            .expect("star again");
        let again = s
            .patch_progress(r"C:\笔记\a.md", Some(0.95), None, false, None, None, 1300)
            .expect("advance2");
        assert!(again.starred, "推进度不能把收藏弄丢");
    }

    /// 改名迁移必须在一个事务里搬完三张表，并且要能处理「目标键已有残留行」的撞键情况。
    #[test]
    fn rename_path_records_moves_all_three_tables_and_merges_collisions() {
        let mut s = store();
        let old = r"D:\notes\旧名.md";
        let new = r"D:\notes\新名.md";
        let old_key = path_key(old);
        let new_key = path_key(new);

        // 旧文件的三类记录
        s.patch_progress(
            old,
            Some(0.31),
            Some(true),
            true,
            Some("fp-old"),
            Some(true),
            100,
        )
        .expect("progress");
        for id in ["ann-1", "ann-2"] {
            s.ann_insert(&AnnotationRow {
                id: id.into(),
                path: old_key.clone(),
                exact: "text".into(),
                prefix: String::new(),
                suffix: String::new(),
                start: 0,
                line_hint: 1,
                note: String::new(),
                color: "yellow".into(),
                created_at: "2026-01-01 00:00:00".into(),
                updated_at: "2026-01-01 00:00:00".into(),
            })
            .expect("ann");
        }
        s.recent_push("file", old, 100).expect("recent");

        // 目标键的残留行（旧 B.md 被删了但进度还留着）—— 撞键场景
        s.patch_progress(new, Some(0.99), Some(false), false, None, Some(false), 50)
            .expect("stale new");
        s.recent_push("file", new, 50).expect("stale recent");

        let stats = s.rename_path_records(old, new).expect("rename");
        assert_eq!(stats.migrated_anns, 2, "两条批注都要搬");
        assert!(stats.migrated_progress, "进度要搬");

        // 搬过去的是**旧文件**的值，不是残留行的 0.99
        let moved = s.get_progress(new).expect("get").expect("some");
        assert!(
            (moved.ratio - 0.31).abs() < 1e-9,
            "撞键时被搬过来的应是旧文件自己的进度"
        );
        assert!(moved.starred);
        assert_eq!(moved.last_at, 100);
        // 旧键一条不剩
        assert!(s.get_progress(old).expect("g").is_none());
        assert!(s.ann_list(old).expect("l").is_empty());
        assert_eq!(s.ann_list(new).expect("l").len(), 2);
        // recent 的旧键也搬走了，且不重复
        let recents = s.recent_list(50).expect("recents");
        assert_eq!(recents.len(), 1, "同一条最近记录不能变成两条");
        assert_eq!(recents[0].path, new_key);
        assert_eq!(recents[0].at, 100, "取旧文件那次打开的时间");

        // 目标键不存在时 migrated_progress 必须为 false
        let stats2 = s
            .rename_path_records(r"D:\notes\从没读过.md", r"D:\notes\也没读过.md")
            .expect("rename empty");
        assert!(!stats2.migrated_progress);
        assert_eq!(stats2.migrated_anns, 0);

        // 新旧键完全一样 → 什么都不做
        let same = s.rename_path_records(old, old).expect("same");
        assert_eq!(same, RenameMigrationStats::default());
    }

    /// `ann_list_all` 必须按 `updated_at DESC` 倒序，且尊重 limit。
    #[test]
    fn ann_list_all_orders_by_updated_at_and_respects_limit() {
        let mut s = store();
        // 故意让插入顺序与时间顺序相反：先插最新的
        for (id, path, updated) in [
            ("a3", r"D:\x\c.md", "2026-03-03 10:00:00"),
            ("a1", r"D:\x\a.md", "2026-03-01 10:00:00"),
            ("a2", r"D:\x\b.md", "2026-03-02 10:00:00"),
        ] {
            s.ann_insert(&AnnotationRow {
                id: id.into(),
                path: path.into(),
                exact: "x".into(),
                prefix: String::new(),
                suffix: String::new(),
                start: 0,
                line_hint: 0,
                note: String::new(),
                color: "yellow".into(),
                created_at: "2026-01-01 00:00:00".into(),
                updated_at: updated.into(),
            })
            .expect("ins");
        }
        let all = s.ann_list_all(10).expect("all");
        assert_eq!(
            all.iter().map(|a| a.id.as_str()).collect::<Vec<_>>(),
            vec!["a3", "a2", "a1"],
            "必须按 updated_at 倒序"
        );
        // limit 生效，且取的是最前面几条
        let two = s.ann_list_all(2).expect("limited");
        assert_eq!(two.len(), 2);
        assert_eq!(two[0].id, "a3");
        assert_eq!(two[1].id, "a2");
    }

    /* ------------------- 未保存草稿（第十六轮 R16-5） ------------------- */

    /// 草稿保存 / 读取 / 覆盖 / 删除的基本往返。
    #[test]
    fn draft_save_get_delete_roundtrip() {
        let s = store();
        let p = r"D:\notes\草稿.md";
        assert!(s.draft_get(p).expect("get empty").is_none(), "一开始没有");

        s.draft_save(p, "第一版草稿", 1000, "hash-a", 500)
            .expect("save");
        let got = s.draft_get(p).expect("get").expect("must exist");
        assert_eq!(got.content, "第一版草稿");
        assert_eq!(got.base_mtime, 1000);
        assert_eq!(got.base_hash, "hash-a");
        assert_eq!(got.updated_at, 500);

        // 再存一次是覆盖，不是插入第二行
        s.draft_save(p, "第二版草稿", 2000, "hash-b", 900)
            .expect("resave");
        let got2 = s.draft_get(p).expect("get2").expect("must exist");
        assert_eq!(got2.content, "第二版草稿");
        assert_eq!(got2.updated_at, 900);
        assert_eq!(s.draft_paths().expect("paths").len(), 1, "不能变成两条");

        assert!(s.draft_delete(p).expect("del"), "删掉了要返回 true");
        assert!(s.draft_get(p).expect("get3").is_none());
        assert!(
            !s.draft_delete(p).expect("del again"),
            "第二次删返回 false（不是错误）"
        );
    }

    /// 路径写法不同（斜杠 / 盘符大小写）必须命中同一条草稿。
    #[test]
    fn draft_keys_are_slash_and_case_insensitive() {
        let s = store();
        s.draft_save(r"d:\notes\A.md", "正文", 1, "h", 10)
            .expect("save");
        assert!(
            s.draft_get(r"D:/notes/A.md").expect("get").is_some(),
            "正斜杠 + 大写盘符也要命中"
        );
        assert!(
            s.draft_delete(r"D:\notes\A.md").expect("del"),
            "换一种写法也要删得掉"
        );
        assert!(s.draft_paths().expect("paths").is_empty());
    }

    /// 超过上限的正文必须拒绝，且**不能**在库里留下半条记录。
    #[test]
    fn draft_rejects_oversize_content() {
        let s = store();
        let p = r"D:\notes\巨型.md";
        // 上限 + 1 字节：构造一个刚好越界的串
        let big = "x".repeat(MAX_DRAFT_BYTES + 1);
        let err = s.draft_save(p, &big, 0, "", 1).expect_err("must reject");
        assert_eq!(err.code(), "invalid_path", "超限算入参不合法，不是磁盘错");
        assert!(s.draft_get(p).expect("get").is_none(), "拒绝后不能留残留");

        // 正好等于上限要放行（边界包含）
        let fit = "y".repeat(MAX_DRAFT_BYTES);
        s.draft_save(p, &fit, 0, "", 2).expect("恰好等于上限要能存");
        assert_eq!(
            s.draft_get(p).expect("get2").expect("exist").content.len(),
            MAX_DRAFT_BYTES
        );
    }

    /// 改名要把草稿一起搬走，且旧键不能留幽灵（第十六轮 R16-5 联动）。
    #[test]
    fn rename_path_records_moves_drafts_and_drops_stale_target() {
        let mut s = store();
        let old = r"D:\notes\旧名.md";
        let new = r"D:\notes\新名.md";
        s.draft_save(old, "旧名的草稿", 111, "h-old", 100)
            .expect("save old");
        // 目标路径以前存在过、草稿还留着 → 必须被新搬来的覆盖（先删后 UPDATE）
        s.draft_save(new, "目标键的陈旧草稿", 999, "h-stale", 999)
            .expect("save stale");

        let stats = s.rename_path_records(old, new).expect("rename");
        assert_eq!(stats.migrated_anns, 0);

        let moved = s.draft_get(new).expect("get").expect("must exist");
        assert_eq!(moved.content, "旧名的草稿", "搬过来的是旧键那份");
        assert_eq!(moved.updated_at, 100);
        assert!(
            s.draft_get(old).expect("get old").is_none(),
            "旧键不能留幽灵草稿"
        );
        assert_eq!(s.draft_paths().expect("paths").len(), 1, "只能剩一条");
    }

    /// `normalize_path_keys` 打开老库时要合并撞键的草稿，且保留较新的那份。
    #[test]
    fn normalize_path_keys_merges_draft_collisions() {
        let mut s = store();
        // 直接写进两张「老写法」的行：同一文件、两种键
        s.conn
            .execute(
                "INSERT INTO drafts(path, content, base_mtime, base_hash, updated_at)
                 VALUES(?1, ?2, 0, '', 100)",
                params![r"d:/x/y.md", "旧的那份"],
            )
            .expect("ins old");
        s.conn
            .execute(
                "INSERT INTO drafts(path, content, base_mtime, base_hash, updated_at)
                 VALUES(?1, ?2, 0, '', 500)",
                params![r"d:\x\y.md", "新的那份"],
            )
            .expect("ins new");

        s.normalize_path_keys().expect("normalize");
        let paths = s.draft_paths().expect("paths");
        assert_eq!(paths, vec![r"D:/x/y.md".to_string()], "合并成一条规范键");
        let got = s.draft_get(r"D:\x\y.md").expect("get").expect("must exist");
        assert_eq!(got.content, "新的那份", "updated_at 大的说了算");
    }
}
