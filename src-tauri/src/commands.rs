//! IPC 命令层：参数校验 → 调业务模块 → 错误映射。
//!
//! 架构文档 §4.4 命令表。所有命令的返回都会经过 `AppError` 序列化成
//! `{ code, message, kind? }`，前端统一 toast 展示。

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::doc_io::{self, Eol, TaskItem};
use crate::error::{AppError, AppResult};
use crate::history::BackupEntry;
use crate::path_guard::{canonicalize, path_eq};
use crate::scanner::{self, FileEntry, ScanMode, TitleCache};
use crate::search::{BacklinkRef, SearchOptions, SearchResult, SearchScope};
use crate::state::AppState;
use crate::store::{AnnotationRow, ProgressRecord, RecentRecord};
use crate::watcher::FsChangeBatch;
use crate::workspace::{self, Root, Workspace};

/* ============================== 返回类型 ============================== */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub data_dir: String,
    pub portable: bool,
    pub schema_version: i32,
    /// 运行平台：`"android"` / `"windows"` / `"other"`（v3.2 跨平台移植）。
    ///
    /// 前端 `src/app/platform.ts` 已经有四种判定来源（构建期 env、URL 参数、
    /// 注入的全局、UA），这里给一份**后端权威值**做二次校验：模拟态下
    /// 前端会用 `?platform=android` 强制切移动壳子，但真跑在 Windows 上时
    /// `platform` 仍是 `"windows"`，两者不一致就说明是模拟，避免把
    /// 「用户真在手机上」和「Playwright 假装在手机上」判成同一件事。
    pub platform: String,
}

/// 编译期判定的平台名。
///
/// 用 `cfg!` 而不是 `#[cfg]` 分三个函数：这里只需要一个字符串，
/// 分支编译会让 `platform` 字段在某个平台上直接消失，前端类型就变成可选了。
fn platform_name() -> String {
    if cfg!(target_os = "android") {
        "android".to_string()
    } else if cfg!(windows) {
        "windows".to_string()
    } else {
        "other".to_string()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootInfo {
    pub id: String,
    pub path: String,
    pub name: String,
    pub file_count: usize,
}

/// 一个命名工作区（P0-3）。`roots` 里的 `file_count` 恒为 0——
/// 恢复工作区时不该为每个根都扫一遍盘。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub id: String,
    pub name: String,
    pub roots: Vec<RootInfo>,
    pub last_used_at: i64,
}

/// `workspace_switch` 的结果：换过去之后生效的根，以及磁盘上已经不存在的根。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchResult {
    pub roots: Vec<RootInfo>,
    /// 库里记着、但磁盘上找不到的根（U 盘没插、目录被删）。
    /// 前端要如实提示用户，而不是悄悄少一个根。
    pub missing: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeResult {
    pub root_id: String,
    pub files: Vec<FileEntryView>,
    /// 是否被截断（大目录保护）
    pub truncated: bool,
}

/// `scan-progress` 事件的载荷（P1-7）。
///
/// 大目录扫描可能跑几十秒，期间界面必须有东西可显示，否则用户以为卡死了。
/// 前端靠 `done` 区分"还在扫"和"扫完了"：`done: true` 那一条的 `scanned`
/// 就是最终文件数。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgress {
    pub root_id: String,
    pub job_id: String,
    /// 到目前为止扫到的文件数
    pub scanned: usize,
    /// 这一轮扫描是否已经结束
    pub done: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntryView {
    pub path: String,
    pub rel: String,
    pub name: String,
    pub dir: String,
    pub size: u64,
    pub mtime: f64,
    pub title: String,
    pub is_md: bool,
    pub ext: String,
}

impl From<FileEntry> for FileEntryView {
    fn from(e: FileEntry) -> Self {
        Self {
            // P1-2：必须走 display_path 统一成「正斜杠 + 大写盘符」。
            // `to_string_lossy()` 会原样保留构造时的分隔符，
            // `root.join(name)` 出来是 `D:/工作区\笔记.md`，
            // 而数据库里的进度/批注键早已全是正斜杠，前端拿 path 查表永远查不到。
            path: crate::path_guard::display_path(&e.path),
            rel: e.rel,
            name: e.name,
            dir: e.dir,
            size: e.size,
            mtime: e.mtime,
            title: e.title,
            is_md: e.is_md,
            ext: e.ext,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocRead {
    pub path: String,
    pub content: String,
    pub mtime: f64,
    pub mtime_ms: u64,
    pub hash: String,
    pub size: u64,
    pub encoding: String,
    pub bom: bool,
    pub eol: String,
    pub tasks: Vec<TaskView>,
    /// 是不是 standalone（不在任何根目录下）
    pub standalone: bool,
    /// 探测时有字节解不出来（已用 `U+FFFD` 顶上）。
    ///
    /// 第三轮审计 P0-3：以前这些文件被 `from_utf8_lossy` 静默塞满替换字符，
    /// 用户一保存就把「」永久烧进文件。现在前端据此显示警告条，
    /// 保存时也要二次确认。
    pub lossy: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskView {
    pub line: usize,
    pub checked: bool,
}

impl From<TaskItem> for TaskView {
    fn from(t: TaskItem) -> Self {
        Self {
            line: t.line,
            checked: t.checked,
        }
    }
}

/* ============================== 基础 ============================== */

#[tauri::command]
pub fn backend_ready() -> bool {
    true
}

#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> AppResult<AppInfo> {
    Ok(build_app_info(&state))
}

/// `app_info` 的实际构造逻辑（抽出来是为了能在单测里直接调用）。
///
/// P2-4 ⑨：`data_dir` 必须用 `path_guard::display_path`，与 `root_add` /
/// `workspace_switch` / `watch_status` 返回的路径保持同一种形状
/// （正斜杠、大写盘符、无 `\\?\` 前缀）。此前这里直接
/// `to_string_lossy()`，前端从 `app_info` 拿到的 data_dir 会带
/// `\\?\D:\...` 前缀和反斜杠，和从 root 列表拿到的路径对不上 ——
/// 前端拿 data_dir 做字符串拼接/前缀比较（例如判断历史备份是不是在
/// data_dir 下、拼历史备份的绝对路径）就会静默失败。
fn build_app_info(state: &AppState) -> AppInfo {
    AppInfo {
        name: "MD 阅读器".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        data_dir: crate::path_guard::display_path(&state.data_dir()),
        portable: matches!(state.layout(), crate::state::DataLayout::Portable),
        schema_version: 1,
        platform: platform_name(),
    }
}

/* ============================== 根目录 ============================== */

/// 添加一个根目录（M1 核心）。
///
/// `confirm=false` 时，大目录会返回 `needs_confirm`；
/// 前端确认后再带 `confirm=true` 调一次。
#[tauri::command]
pub fn root_add(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    confirm: Option<bool>,
) -> AppResult<RootInfo> {
    let p = PathBuf::from(&path);
    let confirm = confirm.unwrap_or(false);

    let root =
        state.with_workspace_mut(|ws, guard| workspace::prepare_root(ws, guard, &p, confirm))?;

    // P0-2：相对路径图片走 asset 协议，必须把根目录动态加进放行集合。
    // 权限跟着 ScopeGuard 走——这里刚放行，root_remove 里立刻收回。
    crate::asset::allow_dir(&app, &root.path);

    // P0-3：根目录落库，否则重启后工作区又空了
    persist_workspace(&state);

    // 统计一次文件数给前端展示
    let count = workspace::estimate_file_count(&root.path, 100_000);

    Ok(RootInfo {
        id: root.id,
        path: crate::path_guard::display_path(&root.path),
        name: root.name,
        file_count: count,
    })
}

#[tauri::command]
pub fn root_remove(app: AppHandle, state: State<'_, AppState>, root_id: String) -> AppResult<bool> {
    let mut denied: Option<PathBuf> = None;
    let removed = state.with_workspace_mut(|ws, guard| {
        let root = ws.find_root(&root_id).map(|r| r.path.clone());
        let ok = ws.remove_root(&root_id);
        if let Some(p) = root {
            guard.remove_root(&p);
            denied = Some(p);
        }
        ok
    });
    // P0-2：根目录移除后立刻收回 asset 作用域，否则 WebView 还能读该目录的图片。
    if let Some(p) = denied {
        crate::asset::deny_dir(&app, &p);
    }
    if removed {
        // P0-3：同步落库，否则重启后被删的根又回来了
        persist_workspace(&state);
        state.drop_index(&root_id);
    }
    Ok(removed)
}

#[tauri::command]
pub fn root_list(state: State<'_, AppState>) -> AppResult<Vec<RootInfo>> {
    Ok(state.with_workspace(|ws| {
        ws.roots
            .iter()
            .map(|r| RootInfo {
                id: r.id.clone(),
                path: crate::path_guard::display_path(&r.path),
                name: r.name.clone(),
                file_count: 0,
            })
            .collect()
    }))
}

/// 单独打开一个文件（不在任何根目录下）：加入 standalone 白名单
#[tauri::command]
pub fn file_allow_standalone(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<String> {
    let canon = canonicalize(&PathBuf::from(&path))?;
    if !canon.is_file() {
        return Err(AppError::NotFound(format!(
            "{}（这不是一个文件）",
            canon.to_string_lossy()
        )));
    }
    state.with_scope_mut(|g| g.allow_standalone(canon.clone()));
    // P0-2：单文件也要能显示它旁边的图片，所以放行父目录。
    //
    // 第二轮审计的 release 驱动发现：只放行**直接子级**不够。文档常把图片放在
    // 自己的子目录里（`![](./图片/像素.png)`），那种写法下 `allow_dir` 命不中，
    // 图片全是破图。所以这里再加一条 `allow_subtree`：从文档所在目录起向下
    // 最多 `EXTRA_TREE_DEPTH` 层可读。比对用 `within_depth`，`../../x.png`
    // 依旧越不出去。
    //
    // 走 `crate::asset` 而不是 `app.asset_protocol_scope()`：内置那份 glob scope
    // 已经不被我们自己的协议处理器使用了，而且它没有「撤销」能力（见 asset.rs）。
    if let Some(dir) = canon.parent() {
        crate::asset::allow_dir(&app, dir);
        crate::asset::allow_subtree(&app, dir);
    }
    crate::asset::allow_file(&app, &canon);
    // P1-2：返回值会被前端直接拿去 openDoc()，必须与其他出口同一形态。
    Ok(crate::path_guard::display_path(&canon))
}

/// 收回一个「单独打开的文件」的授权（第三轮审计 P0-1 的生命周期吊销）。
///
/// 前端在**最后一个**引用这篇独立文件的标签关闭时调用它。收回范围：
/// 1. `ScopeGuard::standalone` 里的这条文件记录；
/// 2. 父目录的 `EXTRA` / `EXTRA_TREE` 授权 —— **仅当**该目录下再没有别的
///    独立打开文件时才收（同时打开桌面上的 `a.md` 和 `b.md` 时，关掉 `a.md`
///    不能把 `b.md` 的图片一起弄坏）。
/// 3. `allow_file` 登记的那条精确文件条目。
///
/// 工作区根目录下的文档**不走这条路**：它们的授权来自根，由 `workspace` 的
/// 移除根逻辑负责收回，这里直接返回 `false` 表明「没动」。
#[tauri::command]
pub fn file_revoke_standalone(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<bool> {
    // 用原始路径做 canonicalize：文件此时可能已经被删或改名，那就用原样路径
    // 归一化后去比对（`path_key` 不依赖文件存在）。
    let raw = PathBuf::from(&path);
    let canon = crate::path_guard::canonicalize(&raw).unwrap_or(raw);

    let (removed, dir_left) = state.with_scope_mut(|g| {
        let removed = g.revoke_standalone(&canon);
        let dir_left = canon.parent().map(|d| g.standalone_in_dir(d)).unwrap_or(0);
        (removed, dir_left)
    });

    if !removed {
        return Ok(false);
    }

    // 精确文件条目总是要收
    if let Some(dir) = canon.parent() {
        crate::asset::deny_file(&app, &canon);
        // 这个目录下再没有独立文件在用 → 目录与子树的临时授权一起收回。
        //
        // 第四轮审计 P1-2：这里必须用 `deny_dir_exact` 而不是 `deny_dir`。
        // 后者的级联清理是给「移除工作区根」准备的，会把 `extra_tree` 里
        // 登记过的**子目录**一起清掉 —— 于是同时打开 `dir\sub\a.md` 与
        // `dir\b.md` 时，关掉 `b.md` 会让还开着的 `a.md` 立刻全部破图。
        // 关单个文件只该收「这个目录键」这一条，兄弟文档的子树授权不归它管。
        if dir_left == 0 {
            crate::asset::deny_dir_exact(&app, dir);
        }
    }
    Ok(true)
}

/* ============================== 工作区（P0-3） ============================== */
impl WorkspaceInfo {
    fn of(ws: Workspace) -> Self {
        Self {
            id: ws.id,
            name: ws.name,
            roots: ws
                .roots
                .into_iter()
                .map(|r| RootInfo {
                    id: r.id,
                    path: crate::path_guard::display_path(&r.path),
                    name: r.name,
                    file_count: 0,
                })
                .collect(),
            last_used_at: ws.last_used_at,
        }
    }
}

/// 把当前内存里的工作区落库。
///
/// **失败只记日志，不向上报错**：根目录已经加进内存工作区，用户的动作确实生效了；
/// 数据库写失败是另一个问题，不该让「添加文件夹」这个动作报错回滚。
fn persist_workspace(state: &State<'_, AppState>) {
    let ws = state.with_workspace(|w| w.clone());
    if let Err(e) = state.with_store_mut(|s| s.workspace_save(&ws)) {
        log::warn!("保存工作区失败：{e}");
    }
}

#[tauri::command]
pub fn workspace_list(state: State<'_, AppState>) -> AppResult<Vec<WorkspaceInfo>> {
    let list = state.with_store(|s| s.workspace_list())?;
    Ok(list.into_iter().map(WorkspaceInfo::of).collect())
}

/// 保存当前工作区（可选改名）。
#[tauri::command]
pub fn workspace_save(
    state: State<'_, AppState>,
    name: Option<String>,
) -> AppResult<WorkspaceInfo> {
    let mut ws = state.with_workspace(|w| w.clone());
    if let Some(n) = name {
        let n = n.trim();
        if n.is_empty() {
            return Err(AppError::Other("工作区名字不能为空".into()));
        }
        ws.name = n.to_string();
    }
    ws.last_used_at = crate::workspace::now_millis();
    // 改名要同步回内存，否则界面上还是旧名字
    state.with_workspace_mut(|w, _| {
        w.name = ws.name.clone();
        w.last_used_at = ws.last_used_at;
    });
    state.with_store_mut(|s| s.workspace_save(&ws))?;
    Ok(WorkspaceInfo::of(ws))
}

/// 用当前的根目录组另存成一个**新的**命名工作区（P1-6）。
///
/// 为什么不复用 `workspace_save`：那条命令是 upsert（`ON CONFLICT(id) DO UPDATE
/// SET name`），传个新名字只会把**当前**工作区改名，库里始终只有一条记录。
/// 审计的验收标准是「可新建保存多个命名工作区」——那需要真的多出一行。
///
/// id 用「名字 + 毫秒」一起算哈希，不是只哈希名字：同名另存两次必须能共存，
/// 只按名字算会撞成同一个 id，`workspace_save` 一 upsert 又变回改名。
///
/// 新建之后它就是「当前」工作区（"另存为"的常规语义），内存里的 `Workspace`
/// 整个换过去 —— 否则列表里多了一条、界面还在用旧的，用户会以为没生效。
#[tauri::command]
pub fn workspace_create(state: State<'_, AppState>, name: String) -> AppResult<WorkspaceInfo> {
    let n = name.trim();
    if n.is_empty() {
        return Err(AppError::Other("工作区名字不能为空".into()));
    }
    let cur = state.with_workspace(|w| w.clone());
    if cur.roots.is_empty() {
        return Err(AppError::Other(
            "这个工作区还没有根目录，没什么可另存的".into(),
        ));
    }
    let now = crate::workspace::now_millis();
    let next = Workspace {
        id: crate::workspace::make_workspace_id(&format!("{n}:{now}")),
        name: n.to_string(),
        roots: cur.roots.clone(),
        created_at: now,
        last_used_at: now,
    };
    state.with_store_mut(|s| s.workspace_save(&next))?;
    state.with_workspace_mut(|w, _| {
        *w = next.clone();
    });
    Ok(WorkspaceInfo::of(next))
}

/// 切换到一个已保存的工作区。
///
/// 顺序很重要：**先收回旧根的文档权限与图片权限，再放行新根**。
/// 反过来的话，两步之间旧根仍然可读——切换就成了摆设。
/// 磁盘上已经不存在的根（U 盘没插、目录被删）不静默丢掉，原样放进 `missing`。
#[tauri::command]
pub fn workspace_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
) -> AppResult<SwitchResult> {
    let all = state.with_store(|s| s.workspace_list())?;
    let target = all
        .into_iter()
        .find(|w| w.id == workspace_id)
        .ok_or_else(|| AppError::NotFound("找不到这个工作区".into()))?;

    let (keep, missing) = split_existing_roots(target.roots);

    let old_paths =
        state.with_workspace(|w| w.roots.iter().map(|r| r.path.clone()).collect::<Vec<_>>());
    let old_ids =
        state.with_workspace(|w| w.roots.iter().map(|r| r.id.clone()).collect::<Vec<_>>());
    let now = crate::workspace::now_millis();
    let next = Workspace {
        id: target.id.clone(),
        name: target.name.clone(),
        roots: keep.clone(),
        created_at: target.created_at,
        last_used_at: now,
    };
    state.with_workspace_mut(|w, guard| {
        for p in &old_paths {
            guard.remove_root(p);
        }
        *w = next;
        for r in &keep {
            guard.add_root(r.path.clone());
        }
    });
    for p in &old_paths {
        crate::asset::deny_dir(&app, p);
    }
    for r in &keep {
        crate::asset::allow_dir(&app, &r.path);
    }
    // 换了工作区，旧索引的 root_id 全部作废
    for id in old_ids {
        state.drop_index(&id);
    }
    state.with_store_mut(|s| s.workspace_touch(&workspace_id, now))?;

    Ok(SwitchResult {
        roots: keep
            .into_iter()
            .map(|r| RootInfo {
                id: r.id,
                path: crate::path_guard::display_path(&r.path),
                name: r.name,
                file_count: 0,
            })
            .collect(),
        missing,
    })
}

/// 删除一个已保存的工作区（P1-6：多命名工作区的管理入口）。
///
/// **不能删「当前正在用的那个」**：删掉之后内存里的 `Workspace` 还挂着一堆根，
/// 数据库里的记录却没了 —— 下次 `workspace_switch` 再也找不到它，用户会看到
/// 「列表里少了当前这个，但界面还在用它」这种自相矛盾的状态，而且那些根
/// 再也不会被任何快照重新放行（`asset` 白名单是照着工作区记录重建的）。
/// 想删就先切到别的去，这里直接拒掉比事后补救干净。
///
/// 返回 `false` 表示库里本来就没有这条记录（重复点击、另一窗口已删）。
#[tauri::command]
pub fn workspace_delete(state: State<'_, AppState>, workspace_id: String) -> AppResult<bool> {
    let current = state.with_workspace(|w| w.id.clone());
    if current == workspace_id {
        return Err(AppError::Other(
            "这是当前正在用的工作区，先切换到别的再删".into(),
        ));
    }
    state.with_store_mut(|s| s.workspace_delete(&workspace_id))
}

/// 把工作区里记着的根拆成「磁盘上还在的」和「已经不见的」。
///
/// P2-4 ⑨：`missing` 里的路径必须用 `path_guard::display_path`，与
/// `SwitchResult.roots[].path` 保持同一种形状。前端会把这两个字段放进
/// 同一个「缺失根目录」提示里渲染，混着 `\\?\` 前缀与反斜杠既难看也不好复制。
/// 抽成函数是为了能直接单测（`workspace_switch` 要 `AppHandle`，单测里造不出来）。
fn split_existing_roots(roots: Vec<Root>) -> (Vec<Root>, Vec<String>) {
    let mut keep: Vec<Root> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    for r in roots {
        if r.path.is_dir() {
            keep.push(r);
        } else {
            missing.push(crate::path_guard::display_path(&r.path));
        }
    }
    (keep, missing)
}

/* ============================== 文件树 ============================== */

/// 列出某个根目录（或某个 standalone 文件的父目录）下的文件
#[tauri::command]
pub fn tree_list(
    state: State<'_, AppState>,
    root_id: String,
    mode: Option<String>,
) -> AppResult<TreeResult> {
    let scan_mode = match mode.as_deref() {
        Some("all") => ScanMode::All,
        _ => ScanMode::Md,
    };

    let root_opt = state.with_workspace(|ws| ws.find_root(&root_id).cloned());
    let root: Root = root_opt.ok_or_else(|| AppError::NotFound("找不到这个根目录".into()))?;

    let cancel = AtomicBool::new(false);
    let mut cache = TitleCache::new();
    // R6-4：文件树与搜索索引必须用同一份忽略规则
    let custom = state.ignore_for_root(&root);
    let items = scanner::scan_root_with(
        &root,
        scanner::ScanOptions {
            mode: scan_mode,
            max_depth: None,
            custom_ignore: custom,
        },
        &mut cache,
        &cancel,
        &mut |_| {},
    );

    Ok(TreeResult {
        root_id,
        files: items.into_iter().map(FileEntryView::from).collect(),
        truncated: false,
    })
}

/// 不带根目录的一次性扫描（用于"打开单个文件"后列出同目录）
#[tauri::command]
pub fn tree_list_path(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    mode: Option<String>,
) -> AppResult<TreeResult> {
    let dir = canonicalize(&PathBuf::from(&path))?;
    let dir = if dir.is_dir() {
        dir
    } else {
        dir.parent()
            .map(|p| p.to_path_buf())
            .ok_or_else(|| AppError::InvalidPath("这个文件没有父目录".into()))?
    };

    // P0-3：单独打开某个文件时（`file_allow_standalone`）只放行了文件本身，
    // 父目录并不在授权范围里。这里要列的正是那个父目录——但不能因此
    // 把整棵子树放行（父目录可能是「桌面」或「下载」，递归下去等于交出
    // 整个磁盘）。所以策略是：父目录已在范围内 → 正常递归扫描；
    // 不在范围内 → 只做**一层**浅列（单文件只读浏览模式），
    // 既能让用户看到同目录的兄弟文档，又不会越权读到任何子目录。
    let in_scope = state.with_scope(|g| g.check(&dir)).is_ok();
    if in_scope {
        crate::asset::allow_dir(&app, &dir);
    }

    let scan_mode = match mode.as_deref() {
        Some("all") => ScanMode::All,
        _ => ScanMode::Md,
    };
    let root = Root::new(dir);
    let cancel = AtomicBool::new(false);
    let mut cache = TitleCache::new();
    // R6-4：这个 root 可能是临时构造的（不在工作区里），
    // 但规则仍按它自己的路径编译 —— 规则是「相对根目录」的 gitignore，
    // 换个根就换个解释，不能拿别的根的编译结果复用。
    let custom = state.ignore_for_root(&root);
    let items = if in_scope {
        scanner::scan_root_with(
            &root,
            scanner::ScanOptions {
                mode: scan_mode,
                max_depth: None,
                custom_ignore: custom,
            },
            &mut cache,
            &cancel,
            &mut |_| {},
        )
    } else {
        scanner::scan_shallow(&root, scan_mode, &mut cache, &custom)
    };

    Ok(TreeResult {
        root_id: root.id,
        files: items.into_iter().map(FileEntryView::from).collect(),
        truncated: false,
    })
}

/* ============================== 后台扫描（P1-7） ============================== */

/// 两次 `scan-progress` 事件之间至少间隔这么久。
///
/// 每扫到一个文件就 emit 会把 IPC 打爆（2 万文件 = 2 万条消息，
/// 主线程光处理事件就卡住了）。120ms 约等于 8 帧一次，
/// 进度条看起来是连续的，而消息量降到最多每秒 8 条。
const SCAN_PROGRESS_INTERVAL_MS: u128 = 120;

/// 后台扫描一个根目录，边扫边用 `scan-progress` 事件报进度，可被 `scan_cancel` 取消。
///
/// 为什么必须是 `async fn` + `spawn_blocking`：
/// 扫描是纯阻塞的磁盘 IO。Tauri 的同步命令跑在主线程上，
/// 扫一个几万文件的目录会让窗口整个卡住（连"取消"按钮都点不动）。
/// 放到阻塞线程池里，主线程才能继续响应 `scan_cancel`。
///
/// **注意闭包里用 `app.state::<AppState>()` 而不是捕获 `State<'_>`**：
/// `State` 带着生命周期，往 `'static` 的阻塞任务里搬会编译不过。
#[tauri::command]
pub async fn tree_scan(
    app: AppHandle,
    root_id: String,
    mode: Option<String>,
    max_depth: Option<usize>,
    job_id: String,
) -> AppResult<TreeResult> {
    let scan_mode = match mode.as_deref() {
        Some("all") => ScanMode::All,
        _ => ScanMode::Md,
    };

    // 进阻塞线程之前先把根目录取出来：State 不能跨 await。
    let root_opt = app
        .state::<AppState>()
        .with_workspace(|ws| ws.find_root(&root_id).cloned());
    let root: Root = root_opt.ok_or_else(|| AppError::NotFound("找不到这个根目录".into()))?;

    // 登记作业 → 拿到取消标志；前端此时就能 scan_cancel(job_id) 了。
    let cancel = app.state::<AppState>().scan_job_register(&job_id);

    // R6-4：规则也要在进阻塞线程之前取好（`ignore_for_root` 会碰 inner 锁，
    // 虽然不跨 await 也没问题，但提前取出来语义更清楚）。
    let custom_ignore = app.state::<AppState>().ignore_for_root(&root);

    let scan_app = app.clone();
    let scan_root_id = root_id.clone();
    let scan_job_id = job_id.clone();

    let joined = tauri::async_runtime::spawn_blocking(move || {
        let mut cache = TitleCache::new();
        // 上一次 emit 的时间点：倒推一个间隔，保证第一条进度一定发得出去。
        let mut last_emit = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_millis(
                SCAN_PROGRESS_INTERVAL_MS as u64,
            ))
            .unwrap_or_else(std::time::Instant::now);

        scanner::scan_root_with(
            &root,
            scanner::ScanOptions {
                mode: scan_mode,
                max_depth,
                custom_ignore,
            },
            &mut cache,
            &cancel,
            &mut |scanned| {
                let now = std::time::Instant::now();
                if now.duration_since(last_emit).as_millis() < SCAN_PROGRESS_INTERVAL_MS {
                    return;
                }
                last_emit = now;
                // emit 失败（窗口已关/序列化出错）不该让整个扫描失败，
                // 进度只是锦上添花，扫出来的文件才是结果。
                if let Err(e) = scan_app.emit(
                    "scan-progress",
                    ScanProgress {
                        root_id: scan_root_id.clone(),
                        job_id: scan_job_id.clone(),
                        scanned,
                        done: false,
                    },
                ) {
                    log::warn!("推送 scan-progress 失败：{e}");
                }
            },
        )
    });

    // 无论成功还是失败都要把作业摘掉，否则 `scan_jobs` 会一直涨。
    let release_state = app.state::<AppState>();
    let items = match joined.await {
        Ok(items) => items,
        Err(e) => {
            release_state.scan_job_release(&job_id);
            return Err(AppError::other(format!("扫描线程异常结束：{e}")));
        }
    };
    release_state.scan_job_release(&job_id);

    // 收尾事件：`done: true` 的 scanned 就是最终文件数。
    // 即使被取消也要发，前端靠它把进度条收掉。
    if let Err(e) = app.emit(
        "scan-progress",
        ScanProgress {
            root_id: root_id.clone(),
            job_id,
            scanned: items.len(),
            done: true,
        },
    ) {
        log::warn!("推送 scan-progress（结束）失败：{e}");
    }

    Ok(TreeResult {
        root_id,
        files: items.into_iter().map(FileEntryView::from).collect(),
        truncated: false,
    })
}

/// 取消一个正在跑的扫描作业。返回 `false` 表示它已经结束或不存在。
#[tauri::command]
pub fn scan_cancel(state: State<'_, AppState>, job_id: String) -> AppResult<bool> {
    Ok(state.scan_job_cancel(&job_id))
}

/* ============================== 读文档 ============================== */

#[tauri::command]
pub fn doc_read(state: State<'_, AppState>, path: String) -> AppResult<DocRead> {
    let p = PathBuf::from(&path);
    let full = state.with_scope(|g| g.check_file(&p))?;
    let doc = doc_io::load_doc(&full)?;
    let standalone = state.with_scope(|g| g.standalone.iter().any(|s| path_eq(s, &full)));

    Ok(DocRead {
        // P1-2：与 FileEntryView / 数据库键统一成「正斜杠 + 大写盘符」，
        // 否则前端拿 doc.path 去 files 里找位置、去 progress 里查进度都对不上。
        path: crate::path_guard::display_path(&full),
        content: doc.text,
        mtime: doc.mtime,
        mtime_ms: doc.mtime_ms,
        hash: doc.hash,
        size: doc.size,
        encoding: doc.encoding.to_string(),
        bom: doc.bom,
        eol: doc.eol.name().to_string(),
        tasks: doc.tasks.into_iter().map(TaskView::from).collect(),
        standalone,
        lossy: doc.lossy,
    })
}

/* ============================== 对话框 ============================== */

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFolderResult {
    pub path: Option<String>,
    pub cancelled: bool,
}

/* ============================== 保存（F28） ============================== */

/// 保存结果
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub ok: bool,
    pub mtime: f64,
    pub mtime_ms: u64,
    pub hash: String,
    pub bytes: usize,
    /// 备份文件相对路径（空串表示没备份）
    pub backup: String,
    /// 内容其实没变
    pub unchanged: bool,
    pub tasks: Vec<TaskView>,
    /// 写盘后磁盘上实际的编码名。
    ///
    /// P1-5：以前没有这一项，于是"编码表示不了字符 → 用户选择另存为 UTF-8"之后，
    /// 界面上的 `.edit-meta` 仍显示旧的 gb18030，用户以为没生效。
    /// 现在保存结果把**真实写下去的那份**编码/换行/BOM 带回来，由前端刷新。
    pub encoding: String,
    /// 写盘后磁盘上实际的换行符（"lf" / "crlf" / "cr"）
    pub eol: String,
    /// 写盘后磁盘上是否有 BOM
    pub bom: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveArgs {
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub base_mtime: Option<f64>,
    #[serde(default)]
    pub base_hash: Option<String>,
    /// 冲突时强制覆盖
    #[serde(default)]
    pub force: bool,
    /// 编码表示不了时允许改存 UTF-8
    #[serde(default)]
    pub allow_utf8_fallback: bool,
}

/// 保存文档（F28）。
///
/// 安全约束（架构文档 §5.2 / §5.3 / §6）：
/// 1. 冲突检测：`base_hash` 或 `base_mtime` 与磁盘不一致 → 返回冲突，不写入；
/// 2. 保持原编码 / BOM / 换行符；
/// 3. 编码表示不了字符时**不静默替换**，返回 `needs_confirm`；
/// 4. 写前备份；
/// 5. 原子写入（临时文件 + rename）。
#[tauri::command]
pub fn doc_save(state: State<'_, AppState>, args: SaveArgs) -> AppResult<SaveResult> {
    let full = state.with_scope(|g| g.check_file(&PathBuf::from(&args.path)))?;

    let old_bytes = std::fs::read(&full)?;
    let old_hash = doc_io::hash_bytes(&old_bytes);
    let old_decoded = doc_io::decode(&old_bytes);
    let st = std::fs::metadata(&full)?;
    let old_mtime = st
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    // ---- 冲突检测 ----
    if !args.force {
        let hash_mismatch = args
            .base_hash
            .as_deref()
            .map(|h| !h.is_empty() && h != old_hash)
            .unwrap_or(false);
        let mtime_mismatch = args
            .base_mtime
            .map(|m| (m - old_mtime).abs() > 0.0015)
            .unwrap_or(false);

        if hash_mismatch || mtime_mismatch {
            let preview = if old_bytes.len() <= 200 * 1024 {
                Some(old_decoded.text.clone())
            } else {
                None
            };
            // P1-5：结构化错误载荷。以前这里是 `AppError::Other(JSON 串)`，
            // 前端只能拿 message 去正则抠 JSON，且和普通错误共用 `other` 错误码。
            return Err(AppError::Conflict(Box::new(crate::error::ConflictInfo {
                current_mtime: old_mtime,
                current_hash: old_hash,
                current_content: preview,
                encoding: old_decoded.encoding.to_string(),
                eol: old_decoded.eol.name().to_string(),
            })));
        }
    }

    // ---- 编码 ----
    let payload = doc_io::encode(
        &args.content,
        old_decoded.encoding,
        old_decoded.bom,
        old_decoded.eol,
        args.allow_utf8_fallback,
    )?;

    // ---- 内容没变就不写 ----
    if payload == old_bytes {
        // 重新 decode 一遍写入的字节：这样"另存为 UTF-8 之后回传的编码"是磁盘上的真值，
        // 不是我们以为要写的值。少一次猜测，界面就少一次对不上。
        let saved = doc_io::decode(&payload);
        let tasks = doc_io::scan_tasks(&saved.text);
        return Ok(SaveResult {
            ok: true,
            mtime: old_mtime,
            mtime_ms: (old_mtime * 1000.0) as u64,
            hash: old_hash,
            bytes: payload.len(),
            backup: String::new(),
            unchanged: true,
            tasks: tasks.into_iter().map(TaskView::from).collect(),
            encoding: saved.encoding.to_string(),
            eol: saved.eol.name().to_string(),
            bom: saved.bom,
        });
    }

    // ---- 备份 ----
    let backup = crate::history::backup_bytes(&state.data_dir(), &full, &old_bytes)?;

    // ---- 原子写入 ----
    doc_io::atomic_write(&full, &payload)?;

    // P0-3：登记"自己写入"，否则这次保存会被 watcher 当成外部修改推回前端，
    // 触发一次多余的"文件已在外部更新"提示。必须在写盘**之后**登记：
    // note_self_write 会抓指纹，写前抓指纹会和写后的磁盘状态对不上。
    state.with_watcher(|w| w.note_self_write(&full));

    let new_mtime = std::fs::metadata(&full)?
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let new_hash = doc_io::hash_bytes(&payload);

    // ---- 索引增量更新 ----
    // 只更新文件**所属根目录**的那一份索引（P0-4：以前写进所有根，
    // 同一文件在每个根里都存一份，搜索结果会重复）。
    let owner = state.with_workspace(|ws| {
        ws.root_of(&full)
            .map(|r| (r.id.clone(), crate::scanner::rel_slash(&r.path, &full)))
    });
    if let Some((root_id, rel)) = owner {
        let name = full
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let title = crate::scanner::title_of(&args.content);
        state.index_upsert(&root_id, &rel, &full, &name, &title, new_mtime);
    }

    let tasks = doc_io::scan_tasks(&args.content);
    // 写盘之后重新 decode 一次：用户选择"另存为 UTF-8"时，
    // payload 是 UTF-8 的，而 old_decoded 还是旧的 gb18030 —— 必须回传真值。
    let saved = doc_io::decode(&payload);
    Ok(SaveResult {
        ok: true,
        mtime: new_mtime,
        mtime_ms: (new_mtime * 1000.0) as u64,
        hash: new_hash,
        bytes: payload.len(),
        backup,
        unchanged: false,
        tasks: tasks.into_iter().map(TaskView::from).collect(),
        encoding: saved.encoding.to_string(),
        eol: saved.eol.name().to_string(),
        bom: saved.bom,
    })
}

/* ============================== 历史版本（F29） ============================== */

#[tauri::command]
pub fn history_list(state: State<'_, AppState>, path: String) -> AppResult<Vec<BackupEntry>> {
    let full = state.with_scope(|g| g.check_file(&PathBuf::from(&path)))?;
    crate::history::list_backups(&state.data_dir(), &full)
}

/// 读某个备份的内容
#[tauri::command]
pub fn history_read(state: State<'_, AppState>, file: String) -> AppResult<String> {
    let base = state.data_dir();
    let full = PathBuf::from(&file);
    // 只允许读 history 目录下的 .bak
    let target = if full.is_absolute() {
        full
    } else {
        base.join(&file)
    };
    let canon = canonicalize(&target)?;
    let hist_root = canonicalize(&base.join("history"))?;
    if !crate::path_guard::path_starts_with(&canon, &hist_root) {
        return Err(AppError::Forbidden("只能读取历史备份目录里的文件".into()));
    }
    if canon.extension().map(|e| e != "bak").unwrap_or(true) {
        return Err(AppError::InvalidPath("只能读取 .bak 备份文件".into()));
    }
    let bytes = std::fs::read(&canon)?;
    Ok(doc_io::decode(&bytes).text)
}

/* ============================== 待办（F20） ============================== */

/// 待办切换结果
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskToggleResult {
    pub mtime: f64,
    pub mtime_ms: u64,
    pub hash: String,
    pub tasks: Vec<TaskView>,
    /// 被改的那一行当前内容（供前端撤销）
    pub line_text: String,
    pub backup: String,
}

/// 切换某一行待办并写回源文件。
///
/// `expected_line_text` 是前端看到的该行原文，用于校验「文件没被别人改过」。
#[tauri::command]
pub fn task_toggle(
    state: State<'_, AppState>,
    path: String,
    line: usize,
    expected_line_text: Option<String>,
    checked: bool,
) -> AppResult<TaskToggleResult> {
    let p = PathBuf::from(&path);
    let full = state.with_scope(|g| g.check_file(&p))?;

    let raw = std::fs::read(&full)?;
    let decoded = doc_io::decode(&raw);

    // 第四轮审计 P2-1：解码丢过字节的文件，**不能**在这里回写。
    //
    // `decode` 会把无法解码的字节换成 U+FFFD，`encode(..., allow_utf8_fallback=false)`
    // 在字符集能表示 U+FFFD 时（GB18030/UTF-16 都能）不会报错 —— 于是「勾一个
    // 待办框」这个很小的动作，会把正文里所有占位符永久固化进用户的源文件。
    // 前端 `Reader.tsx::onToggleTask` 已经先拦了一道并给出说明；这里是第二道，
    // 保证任何绕过界面的调用路径也写不坏文件。**这是硬拒绝，不是二次确认** ——
    // 用户没法在这里做出「知情同意」，因为他看不到哪些字符是坏的那些是原文。
    if decoded.lossy {
        return Err(AppError::other(
            "这个文件解码时丢了字节，勾待办会把这些占位符写进原文件；请先在编辑模式里另存为 UTF-8",
        ));
    }

    let new_text =
        doc_io::toggle_task_at(&decoded.text, line, expected_line_text.as_deref(), checked)?;

    // 写回前备份（F29）
    let backup = crate::history::backup_bytes(&state.data_dir(), &full, &raw)?;

    let payload = doc_io::encode(&new_text, decoded.encoding, decoded.bom, decoded.eol, false)?;
    doc_io::atomic_write(&full, &payload)?;

    // P0-3：勾选待办也是一次"自己写入"，同样要登记回声，
    // 否则前端会收到一条自己刚触发的外部修改通知。
    state.with_watcher(|w| w.note_self_write(&full));

    let st = std::fs::metadata(&full)?;
    let mtime = st
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let tasks = doc_io::scan_tasks(&new_text);
    let line_text = new_text.lines().nth(line).unwrap_or("").to_string();

    // 索引增量更新（只更新所属根目录那一份，P0-4）
    let owner = state.with_workspace(|ws| {
        ws.root_of(&full)
            .map(|r| (r.id.clone(), crate::scanner::rel_slash(&r.path, &full)))
    });
    if let Some((root_id, rel)) = owner {
        let name = full
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        let title = crate::scanner::title_of(&new_text);
        state.index_upsert(&root_id, &rel, &full, &name, &title, mtime);
    }

    Ok(TaskToggleResult {
        mtime,
        mtime_ms: (mtime * 1000.0) as u64,
        hash: doc_io::hash_bytes(&payload),
        tasks: tasks.into_iter().map(TaskView::from).collect(),
        line_text,
        backup,
    })
}

/* ============================== 批注（F21–F24） ============================== */

const ANN_COLORS: [&str; 5] = ["yellow", "green", "blue", "pink", "purple"];
const ANN_MAX_TEXT: usize = 4000;
const ANN_MAX_NOTE: usize = 4000;
const ANN_MAX_PER_FILE: usize = 800;

/// 新增批注的入参
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnInput {
    pub exact: String,
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default)]
    pub start: i64,
    #[serde(default)]
    pub line_hint: i64,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub color: String,
}

/// 校验并规范化一条批注
fn normalize_ann(path: &str, input: &AnnInput, id: Option<String>) -> AppResult<AnnotationRow> {
    let exact = input.exact.trim_matches('\n').to_string();
    if exact.trim().is_empty() {
        return Err(AppError::Other("批注内容不能为空".into()));
    }
    if exact.chars().count() > ANN_MAX_TEXT {
        return Err(AppError::Other(format!(
            "选中的文字太长了（上限 {ANN_MAX_TEXT} 字）"
        )));
    }
    if input.note.chars().count() > ANN_MAX_NOTE {
        return Err(AppError::Other(format!(
            "批注内容太长了（上限 {ANN_MAX_NOTE} 字）"
        )));
    }
    let color = if ANN_COLORS.contains(&input.color.as_str()) {
        input.color.clone()
    } else {
        "yellow".to_string()
    };
    let now = {
        let d =
            time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
        d.format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    };
    Ok(AnnotationRow {
        id: id.unwrap_or_else(|| {
            format!(
                "a{:016x}",
                xxhash_rust::xxh3::xxh3_64(format!("{path}|{exact}|{}", input.start).as_bytes())
            )
        }),
        path: path.to_string(),
        exact,
        prefix: input.prefix.chars().take(64).collect(),
        suffix: input.suffix.chars().take(64).collect(),
        start: input.start.max(0),
        line_hint: input.line_hint.max(0),
        note: input.note.clone(),
        color,
        created_at: now.clone(),
        updated_at: now,
    })
}

/// 列出某个文件的批注
#[tauri::command]
pub fn ann_list(state: State<'_, AppState>, path: String) -> AppResult<Vec<AnnotationRow>> {
    state.with_store(|s| s.ann_list(&path))
}

/// 新增批注
#[tauri::command]
pub fn ann_add(
    state: State<'_, AppState>,
    path: String,
    ann: AnnInput,
) -> AppResult<AnnotationRow> {
    let existing = state.with_store(|s| s.ann_list(&path))?;
    if existing.len() >= ANN_MAX_PER_FILE {
        return Err(AppError::Other(format!(
            "这个文件的批注太多了（上限 {ANN_MAX_PER_FILE} 条）"
        )));
    }

    // 同位置同文字已存在 -> 复用（避免重复点高亮产生多条）
    if let Some(hit) = existing
        .iter()
        .find(|a| a.exact == ann.exact && a.start == ann.start.max(0) && a.prefix == ann.prefix)
    {
        return Ok(hit.clone());
    }

    let row = normalize_ann(&path, &ann, None)?;
    state.with_store_mut(|s| s.ann_insert(&row))?;
    Ok(row)
}

/// 更新批注（内容 / 颜色）
#[tauri::command]
pub fn ann_update(
    state: State<'_, AppState>,
    id: String,
    note: Option<String>,
    color: Option<String>,
) -> AppResult<AnnotationRow> {
    let row = state.with_store(|s| s.ann_find(&id))?;
    let mut row = row.ok_or_else(|| AppError::NotFound("找不到这条批注".into()))?;

    if let Some(n) = note {
        if n.chars().count() > ANN_MAX_NOTE {
            return Err(AppError::Other(format!(
                "批注内容太长了（上限 {ANN_MAX_NOTE} 字）"
            )));
        }
        row.note = n;
    }
    if let Some(c) = color {
        if ANN_COLORS.contains(&c.as_str()) {
            row.color = c;
        }
    }
    let now = {
        let d =
            time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
        d.format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default()
    };
    row.updated_at = now;
    state.with_store_mut(|s| s.ann_insert(&row))?;
    Ok(row)
}

/// 删除一条批注
#[tauri::command]
pub fn ann_delete(state: State<'_, AppState>, id: String) -> AppResult<bool> {
    state.with_store_mut(|s| s.ann_delete(&id))
}

/// 清空某文件全部批注
#[tauri::command]
pub fn ann_clear(state: State<'_, AppState>, path: String) -> AppResult<usize> {
    state.with_store_mut(|s| s.ann_clear(&path))
}

/// 各文件的批注数量（给文件树角标用）
#[tauri::command]
pub fn ann_counts(state: State<'_, AppState>) -> AppResult<std::collections::HashMap<String, i64>> {
    let list = state.with_store(|s| s.ann_counts())?;
    Ok(list.into_iter().collect())
}

/// 导出批注为 markdown 字符串
#[tauri::command]
pub fn ann_export(state: State<'_, AppState>, path: String) -> AppResult<String> {
    let list = state.with_store(|s| s.ann_list(&path))?;
    Ok(crate::history::export_annotations_md(&path, &list))
}

/* ============================== 文件监听（F25） ============================== */

/// 开始监听：P1-2 起支持**全部根目录**（多根工作区下只监听激活根，
/// 切到另一个根再改文件就收不到事件，表现为「实时同步时好时坏」）。
///
/// 第十一轮 `P7-BE`：加上 `standalone_path` —— 当前打开的文档若不在任何
/// 工作区根里（从「本机」页签点开、或者双击 `.md` 冷启动），它的实时同步
/// 以前是彻底失效的。这里把那条路径交给监听器，由它退一步监听父目录并在
/// 事件里逐条比对（详见 [`crate::watcher::WatcherState::watch_targets`]）。
///
/// **`standalone_path` 必须先过 `ScopeGuard`**：它来自前端，而前端被投毒时
/// 可以传任何路径。`check_file` 只放行「在某个根里」或「已登记为单独打开」
/// 的文件，正好是这里需要的边界；不合法就**静默忽略**（不报错）——
/// 少监听一个文件不值得让整个 `watch_start` 失败，那会连带把根目录监听也搞没。
#[tauri::command]
pub fn watch_start(
    state: State<'_, AppState>,
    _root_id: String,
    standalone_path: Option<String>,
) -> AppResult<bool> {
    let paths: Vec<PathBuf> = state.with_workspace(|ws| {
        ws.roots
            .iter()
            .map(|r| r.path.clone())
            .collect::<Vec<PathBuf>>()
    });

    let mut standalone: Vec<PathBuf> = Vec::new();
    if let Some(raw) = standalone_path.as_deref().map(str::trim) {
        if !raw.is_empty() {
            let p = PathBuf::from(raw);
            match state.with_scope(|g| g.check_file(&p)) {
                Ok(full) => standalone.push(full),
                Err(e) => {
                    log::warn!("单独文件不在白名单里，跳过监听：{raw} — {e}");
                }
            }
        }
    }

    state.with_watcher_mut(|w| w.watch_targets(&paths, &standalone))?;
    Ok(true)
}

#[tauri::command]
pub fn watch_stop(state: State<'_, AppState>) -> AppResult<bool> {
    state.with_watcher_mut(|w| w.stop());
    Ok(true)
}

/// 取一批文件变化（前端定时调用，比长连接简单可靠）
///
/// P1-2：`fs-changed` 事件走主动推（见 `watch_pump`），这里是**兜底轮询**——
/// 事件通道偶尔会丢（窗口最小化、WebView2 挂起），轮询能补上。
#[tauri::command]
pub fn watch_poll(state: State<'_, AppState>) -> AppResult<Option<FsChangeBatch>> {
    let batch = state.with_watcher(|w| w.try_recv());
    Ok(batch.map(crate::watcher::dedupe).filter(|b| !b.is_empty()))
}

/// 主动推送一批变化到前端（架构 §4.4 的 `fs-changed` 事件）。
///
/// 由后端定时器调用：有变化就 `emit`，没有就什么都不做。
/// 返回推出去的条数（0 表示没变化），便于测试与日志。
#[tauri::command]
pub fn watch_pump(app: tauri::AppHandle, state: State<'_, AppState>) -> AppResult<usize> {
    let batch = state.with_watcher(|w| w.try_recv());
    let Some(batch) = batch.map(crate::watcher::dedupe).filter(|b| !b.is_empty()) else {
        return Ok(0);
    };
    let n = batch.total();
    // 推送失败不影响兜底轮询（前端 400ms 后还会 poll 一次）
    if let Err(e) = tauri::Emitter::emit(&app, "fs-changed", &batch) {
        log::warn!("推送 fs-changed 失败：{e}");
    }
    Ok(n)
}

/// 登记一次"自己写入"，用于回声抑制
#[tauri::command]
pub fn watch_note_self_write(state: State<'_, AppState>, path: String) -> AppResult<bool> {
    state.with_watcher(|w| w.note_self_write(&PathBuf::from(&path)));
    Ok(true)
}

/// 监听状态（调试用）
#[tauri::command]
pub fn watch_status(state: State<'_, AppState>) -> AppResult<serde_json::Value> {
    Ok(state.with_watcher(|w| {
        serde_json::json!({
            "watching": w.is_watching(),
            "root": w.root().map(crate::path_guard::display_path),
            "roots": w.roots().iter().map(|p| crate::path_guard::display_path(p)).collect::<Vec<_>>(),
        })
    }))
}

/* ============================== 搜索 ============================== */

/// 把多个根目录的搜索结果合并成一份。
///
/// 三条硬约束（审计 P0-4 后半段）：
///
/// 1. **`total` 是真值**：等于所有根里命中的**行数**之和。以前是「每根各带
///    一个被 `limit` 截断过的 total 再相加」，某个根超出 limit 时总数会偏小，
///    前端显示「命中 200 处」而其实有 500 处。现在调用方传入的各 `part`
///    都是**未截断**的，相加即真值。
/// 2. **`limit` 只截断一次**，作用在跨根排序后的合并结果上，不作用在单个根上
///    （否则每个根各留 limit 条，跨根比较失真）。
/// 3. **返回的条数永远不超过 `total`**：`total` 是行数、`files` 是文件数，
///    两者量纲不同，但「返回的命中行数之和」必须 ≤ `total`——
///    因为 total 就是同一批 part 行数之和，截断只会减少返回，不会增多。
///
/// 排序：文件名命中优先 → 命中数降序 → 相对路径升序 → **绝对路径升序**。
/// 最后一级是关键：两个根里可能都有 `README.md`，只按 `rel` 排的话
/// 先后顺序取决于各根被遍历的顺序（HashMap 顺序），同一查询两次结果可能不同。
fn merge_workspace_results(q: String, parts: Vec<SearchResult>, limit: usize) -> SearchResult {
    let mut merged = SearchResult {
        q,
        total: 0,
        truncated: false,
        files: Vec::new(),
        terms: Vec::new(),
    };
    for part in parts {
        merged.total += part.total;
        if merged.terms.is_empty() {
            merged.terms = part.terms;
        }
        merged.files.extend(part.files);
    }
    merged.files.sort_by(|a, b| {
        b.name_hit
            .cmp(&a.name_hit)
            .then_with(|| b.count.cmp(&a.count))
            .then_with(|| a.rel.cmp(&b.rel))
            // 绝对路径兜底：同名文件跨根时保证顺序稳定（见函数文档第 3 段）
            .then_with(|| a.path.cmp(&b.path))
    });
    if merged.files.len() > limit {
        merged.files.truncate(limit);
        merged.truncated = true;
    }
    // 兜底断言：截断只会减少返回的命中行，total 绝不该小于已返回的行数。
    // 万一上游有人又把截断过的 part 传进来，这里把它纠正成「不小于已返回」，
    // 免得前端出现「命中 3 处」却列了 5 行的荒谬显示。
    let returned: usize = merged.files.iter().map(|f| f.count).sum();
    if merged.total < returned {
        merged.total = returned;
    }
    merged
}

/// 在某个根目录（或整个工作区）里建/刷新索引并查询。
///
/// 索引是懒建的：第一次搜索时扫一遍，之后靠 `upsert` 增量更新。
///
/// `SearchScope::Workspace` 会**逐个根目录**刷新索引再合并结果。
/// 早期版本只查一个根（`with_index` 取 HashMap 随机首个），
/// 打开两个根时"当前工作区"搜索根本搜不到另一个根里的文件（P0-4）。
#[tauri::command]
pub fn search_query(
    state: State<'_, AppState>,
    root_id: String,
    q: String,
    scope: Option<String>,
    opts: Option<SearchOptions>,
    current: Option<String>,
) -> AppResult<SearchResult> {
    let scan_scope = match scope.as_deref() {
        Some("file") => SearchScope::File,
        Some("workspace") => SearchScope::Workspace,
        _ => SearchScope::Root,
    };

    // 先拿根目录并刷新索引（索引按 root_id 缓存）
    let root = state
        .with_workspace(|ws| ws.find_root(&root_id).cloned())
        .ok_or_else(|| AppError::NotFound("找不到这个根目录".into()))?;

    let options = opts.unwrap_or_default();

    if scan_scope == SearchScope::Workspace {
        // 全工作区：每个根各建一次索引，再按 root_id 精确查询后合并
        let roots = state.with_workspace(|ws| ws.roots.clone());
        // 每个根都**不截断**地查一遍：
        // 以前把全局 `limit` 直接传给每个根，等于「每根各留 limit 条」，
        // 合并后再截断一次——总数因此和真正的前 N 名对不上，而且
        // `truncated` 会被任意一个根的局部截断带歪。合并只截断一次。
        let mut unbounded = options.clone();
        unbounded.limit = None;
        let mut parts: Vec<SearchResult> = Vec::with_capacity(roots.len());
        for r in &roots {
            state.ensure_index(r, SearchScope::Root)?;
            parts.push(state.with_index_of(&r.id, |idx| {
                idx.query(&q, &unbounded, SearchScope::Root, current.as_deref())
            }));
        }
        let limit = options.limit.unwrap_or(crate::search::DEFAULT_LIMIT);
        return Ok(merge_workspace_results(q, parts, limit));
    }

    state.ensure_index(&root, scan_scope)?;

    let result = state.with_index_of(&root.id, |idx| {
        idx.query(&q, &options, scan_scope, current.as_deref())
    });
    Ok(result)
}

/// 反向链接（N10）
///
/// 跨**整个工作区**汇总：A 根的文件引用 B 根的文件也算反链。
/// 早期版本只查一个根的索引，跨根引用查不到。
///
/// P2-4 ⑩：删掉了未使用的 `root_id` 参数。目标文件属于哪个根是由 `path`
/// 自己算出来的（`ws.root_of`），传进来的 `root_id` 从来没被读过 ——
/// 留着只会误导前端以为「反链是按根查的」。**前端 `backlinksGet` 调用需要
/// 去掉 `rootId` 实参**（`invoke_handler` 注册不用改，Tauri 按函数签名绑定）。
#[tauri::command]
pub fn backlinks_get(state: State<'_, AppState>, path: String) -> AppResult<Vec<BacklinkRef>> {
    let p = PathBuf::from(&path);

    // 目标文件可能属于任意一个根，用它自己的根算相对路径
    let target = state
        .with_workspace(|ws| {
            ws.root_of(&p)
                .map(|r| (r.id.clone(), crate::scanner::rel_slash(&r.path, &p)))
        })
        .ok_or_else(|| AppError::OutsideWorkspace(path.clone()))?;

    let roots = state.with_workspace(|ws| ws.roots.clone());
    let mut out: Vec<BacklinkRef> = Vec::new();
    for r in &roots {
        state.ensure_index(r, SearchScope::Root)?;
        let part = state.with_index_of(&r.id, |idx| idx.backlinks(&target.1));
        out.extend(part);
    }
    Ok(dedupe_backlinks(out))
}

/// 合并、排序并去重反链列表。
///
/// 去重键必须是**绝对路径**（规范化后）**+ 行号**，不能用 `source_rel`：
/// 两个根里各有一个 `README.md` 时，它们的 `source_rel` 完全相同，
/// 按 `rel` 去重会把 B 根的那条反链直接丢掉——用户看到「有 1 条反链」，
/// 其实有 2 条。绝对路径跨根唯一，正好用来区分。
///
/// 排序先按 `source_rel`（人读得舒服：同目录的自然聚在一起），
/// 再按行号，最后按绝对路径，保证跨根同名文件的顺序也稳定。
fn dedupe_backlinks(mut out: Vec<BacklinkRef>) -> Vec<BacklinkRef> {
    out.sort_by(|a, b| {
        a.source_rel
            .cmp(&b.source_rel)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.source_path.cmp(&b.source_path))
    });
    let mut seen: std::collections::HashSet<(String, usize)> = std::collections::HashSet::new();
    out.retain(|b| {
        // 绝对路径统一成「正斜杠 + 大写盘符」并大小写无关化：
        // 同一个来源文件可能以不同写法出现在两个索引里，那才算真重复。
        let key = crate::store::path_key(&b.source_path).to_lowercase();
        seen.insert((key, b.line))
    });
    out
}

/* ============================== 进度 ============================== */

#[tauri::command]
pub fn progress_get(state: State<'_, AppState>, path: String) -> AppResult<Option<ProgressRecord>> {
    state.with_store(|s| s.get_progress(&path))
}

#[tauri::command]
pub fn progress_patch(
    state: State<'_, AppState>,
    path: String,
    ratio: Option<f64>,
    read: Option<bool>,
    reads_inc: Option<bool>,
    fingerprint: Option<String>,
    starred: Option<bool>,
) -> AppResult<ProgressRecord> {
    let now = workspace::now_millis();

    // N07 需要「内容指纹」来判断改名后的旧记录是不是同一个文件。
    // 交给前端算不行：前端每次写进度（滚动节流、reads+1、标记已读）
    // 都得记得带上，漏一处指纹就是空的，改名后就永远认不回来。
    // 这里在后端补：文件存在就当场算一个，前端显式传的优先。
    let fp = match fingerprint {
        Some(f) if !f.is_empty() => Some(f),
        _ => {
            let disk = PathBuf::from(&path);
            if disk.is_file() {
                let computed = crate::relink::fingerprint_file(&disk);
                if computed.is_empty() {
                    None
                } else {
                    Some(computed)
                }
            } else {
                None
            }
        }
    };

    state.with_store_mut(|s| {
        s.patch_progress(
            &path,
            ratio,
            read,
            reads_inc.unwrap_or(false),
            fp.as_deref(),
            starred,
            now,
        )
    })
}

#[tauri::command]
pub fn progress_all(state: State<'_, AppState>) -> AppResult<Vec<ProgressRecord>> {
    state.with_store(|s| s.all_progress())
}

/* ==================== 第十五轮：收藏 / 文件管理 / 粘贴图片 ==================== */

/// 全库批注（F3「全库」聚合视图）。
///
/// `limit` 在这里 `clamp(1, 2000)` 而不是在 `Store::ann_list_all` 里做：
/// 命令层是「外部输入」的边界，钳位属于入口校验；store 只负责按给定数量查。
#[tauri::command]
pub fn ann_list_all(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> AppResult<Vec<AnnotationRow>> {
    let n = limit.unwrap_or(200).clamp(1, 2000);
    state.with_store(|s| s.ann_list_all(n))
}

/// F1：在指定目录新建一篇 Markdown 笔记。
#[tauri::command]
pub fn fs_create_file(
    state: State<'_, AppState>,
    dir_path: String,
    file_name: String,
    initial_content: Option<String>,
) -> AppResult<String> {
    state.with_scope(|g| {
        crate::fs_ops::create_file(g, &dir_path, &file_name, initial_content.as_deref())
    })
}

/// F1：同目录改名，并在一个事务里搬走进度 / 批注 / 最近记录。
#[tauri::command]
pub fn fs_rename_file(
    state: State<'_, AppState>,
    old_path: String,
    new_name: String,
) -> AppResult<crate::fs_ops::RenameResult> {
    state.with_scope(|guard| {
        state.with_store_mut(|store| crate::fs_ops::rename_file(guard, store, &old_path, &new_name))
    })
}

/// F1：把单个文件移入系统回收站（Win32 `SHFileOperationW` + `FOF_ALLOWUNDO`）。
///
/// 第十六轮 R16-5 起还会顺手清掉该文件遗留的未保存草稿（文件都没了，
/// 草稿留着就是一条永远够不着的幽灵记录）。回收站失败时不清 —— 见
/// `fs_ops::trash_file` 的注释。
#[tauri::command]
pub fn fs_trash_file(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
) -> AppResult<String> {
    // 一次 `with_scope_mut` 里做完「搬回收站 + 撤 standalone 授权」。
    //
    // 为什么不能分两次调用：`with_scope` / `with_scope_mut` 锁的是同一把
    // `Mutex<Inner>`，在 `with_scope` 的闭包里再调 `with_scope_mut` 会自锁死。
    // 而且这两步本来就该是原子的 —— 中间那一刻文件已经不在磁盘上了，
    // 授权还没撤，正好是泄漏窗口。
    //
    // 草稿清理放在 `with_scope_mut` **之后**：`with_store_mut` 也要拿同一把锁，
    // 在闭包里调会自锁死（和上面同一个坑）。清失败不影响主流程。
    let (shown, was_standalone) = state.with_scope_mut(|guard| {
        let shown = crate::fs_ops::trash_file(guard, None, &path)?;
        // 独立打开的文件（不在任何根里）回收之后必须收回授权，
        // 否则 `asset://` 还留着一条指向已不存在文件的放行记录。
        // `revoke_standalone` 返回「原来确实登记过」，正好当判据。
        let raw = PathBuf::from(path.trim());
        let canon = crate::path_guard::canonicalize(&raw).unwrap_or(raw);
        let standalone = guard.revoke_standalone(&canon);
        Ok::<_, AppError>((shown, standalone))
    })?;
    // 清草稿：`path_key` 会在 store 内部做归一化，所以这里传 display_path 的
    // 结果和用户原始写法都能命中。
    let _ = state.with_store_mut(|store| store.draft_delete(&shown));
    if was_standalone {
        crate::asset::deny_file(&app, Path::new(&shown));
    }
    Ok(shown)
}

/// F4：把粘贴进来的 Base64 图片落到文档同级的 `assets/` 目录。
#[tauri::command]
pub fn doc_save_pasted_image(
    app: AppHandle,
    state: State<'_, AppState>,
    doc_path: String,
    mime: String,
    data_base64: String,
) -> AppResult<crate::fs_ops::PastedImageResult> {
    let res = state.with_scope(|guard| {
        crate::fs_ops::save_pasted_image(guard, &doc_path, &mime, &data_base64)
    })?;
    // 图片本身必须在 `asset://` 白名单里，否则编辑区右侧预览是破图。
    // 只放行这一个文件，不放开整个 assets 目录 —— 那是「最小授权」。
    crate::asset::allow_file(&app, Path::new(&res.abs_path));
    Ok(res)
}

/* ============================== 未保存草稿（R16-5） ============================== */

/// 校验一条会被写进 `drafts` 表的路径。
///
/// 草稿虽然只进应用私有 SQLite，但它记的是「哪个磁盘文件」，前端拿到之后会拿去
/// 显示路径、做 `==` 比较。所以这里仍然要拦下空串与 UNC：空串会让 `path_key`
/// 产出一个没法用的键，UNC 则意味着用户在网络盘上编辑 —— 那种场景下草稿恢复
/// 出来也没法保存（写 UNC 本来就被禁），提前说清楚比事后报错好。
fn check_draft_path(path: &str) -> AppResult<()> {
    if path.trim().is_empty() {
        return Err(AppError::InvalidPath("草稿的文档路径是空的".into()));
    }
    if crate::path_guard::is_unc_like(path) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC），草稿暂存已跳过".into(),
        ));
    }
    Ok(())
}

/// R16-5：写一条未保存草稿（前端每 5 秒静默调用一次）。
///
/// 时间戳在这里取，而不是让前端传 —— 前端只负责「我这儿有什么文本」，
/// 时钟统一由后端给，免得三个 IPC 的时间基准各不相同。
#[tauri::command]
pub fn draft_save(
    state: State<'_, AppState>,
    path: String,
    content: String,
    base_mtime: i64,
    base_hash: String,
) -> AppResult<()> {
    check_draft_path(&path)?;
    let now = workspace::now_millis();
    state.with_store(|s| s.draft_save(&path, &content, base_mtime, &base_hash, now))
}

/// R16-5：读一条草稿。没有草稿是正常情况，返回 `null` 而不是报错。
#[tauri::command]
pub fn draft_get(
    state: State<'_, AppState>,
    path: String,
) -> AppResult<Option<crate::store::DraftRecord>> {
    check_draft_path(&path)?;
    state.with_store(|s| s.draft_get(&path))
}

/// R16-5：删掉一条草稿（保存成功 / 还原 / 丢弃修改三个出口都会调）。
#[tauri::command]
pub fn draft_delete(state: State<'_, AppState>, path: String) -> AppResult<bool> {
    check_draft_path(&path)?;
    state.with_store(|s| s.draft_delete(&path))
}

/* ============================== 新建文件夹（R16-6） ============================== */

/// R16-6：在指定目录下新建一个空文件夹。
///
/// 注意返回的是**新目录的绝对路径**，前端拿它去 `promptText` 之后的提示里
/// 显示，并且**不能**指望它立刻出现在侧栏目录树里 —— 树是从 Markdown 文件
/// 列表反推的，空目录天然不在（详见 `fs_ops::create_dir_in` 的注释）。
#[tauri::command]
pub fn fs_create_dir(
    state: State<'_, AppState>,
    parent_dir: String,
    name: String,
) -> AppResult<crate::fs_ops::CreateDirResult> {
    state.with_scope(|guard| crate::fs_ops::create_dir_in(guard, &parent_dir, &name))
}

/* ============================== 最近 ============================== */

#[tauri::command]
pub fn recent_list(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> AppResult<Vec<RecentRecord>> {
    state.with_store(|s| s.recent_list(limit.unwrap_or(20)))
}

#[tauri::command]
pub fn recent_push(
    state: State<'_, AppState>,
    kind: String,
    path: String,
) -> AppResult<Vec<RecentRecord>> {
    let now = workspace::now_millis();
    state.with_store_mut(|s| {
        s.recent_push(&kind, &path, now)?;
        s.recent_trim(20)?;
        s.recent_list(20)
    })
}

#[tauri::command]
pub fn recent_remove(
    state: State<'_, AppState>,
    kind: String,
    path: String,
) -> AppResult<Vec<RecentRecord>> {
    state.with_store_mut(|s| {
        s.recent_remove(&kind, &path)?;
        s.recent_list(20)
    })
}

#[tauri::command]
pub fn recent_pin(
    state: State<'_, AppState>,
    kind: String,
    path: String,
    pinned: bool,
) -> AppResult<Vec<RecentRecord>> {
    state.with_store_mut(|s| {
        s.recent_set_pinned(&kind, &path, pinned)?;
        s.recent_list(20)
    })
}

/* ============================== UI 偏好 / 会话 ============================== */

/// 首屏一次性读取的 UI 偏好键白名单（P1-7）。
///
/// **必须与前端 `src/stores/ui.ts::snapshot()` 的字段一一对应。**
/// 以前这里只列了 6 个"高频偏好"，结果 `ui_set` 写进库的
/// `sidebarHidden` / `rightPanel` / `allowHtml` / `fontFamily` /
/// `codeFontFamily` / `defaultLocked` / `ignoreRules` / `sidebarWidth` /
/// `rightWidth` 全都读不回来 —— 用户设完重启就回落默认值，
/// 而这个失败是静默的（没有报错、没有日志），
/// 只能在"设置明明保存过却没生效"的现象里被发现。
///
/// 加字段的规矩：前端 `snapshot()` 与这里**同时**改，否则新字段写进去读不回来。
/// 长度与内容断言在 `ui_state_keys_match_frontend_snapshot` 里守着。
const UI_STATE_KEYS: [&str; 18] = [
    "theme",
    "fontSize",
    "contentWidth",
    "lineHeight",
    "codeWrap",
    "autoRefresh",
    "sidebarHidden",
    "rightPanel",
    "sidebarWidth",
    "rightWidth",
    "allowHtml",
    "fontFamily",
    "codeFontFamily",
    "defaultLocked",
    "ignoreRules",
    // R11：三项新偏好（树排序 / 外部编辑器 / Frontmatter 默认展开）
    "treeSort",
    "externalEditor",
    "fmDefaultOpen",
];

/// 按 [`UI_STATE_KEYS`] 从库里捞出所有 UI 偏好。
///
/// 单独抽出来是为了可测：`ui_get_all` 需要 `State<AppState>`（测试里造不出来），
/// 而这里只要一个 `&Store`，单测可以直接用内存库把「写进去 → 读回来」走通。
fn ui_state_snapshot(store: &crate::store::Store) -> AppResult<serde_json::Value> {
    let mut map = serde_json::Map::new();
    for k in UI_STATE_KEYS {
        if let Ok(Some(v)) = store.ui_get(k) {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&v) {
                map.insert(k.to_string(), parsed);
            }
        }
    }
    Ok(serde_json::Value::Object(map))
}

#[tauri::command]
pub fn ui_get_all(state: State<'_, AppState>) -> AppResult<serde_json::Value> {
    // 白名单里是**前端会写**的全部键；其它任意自定义键仍可走 `ui_get` 单独读。
    state.with_store(ui_state_snapshot)
}

/// 读单个 UI 偏好键（任意键，不受 `ui_get_all` 白名单限制）。
#[tauri::command]
pub fn ui_get(state: State<'_, AppState>, key: String) -> AppResult<serde_json::Value> {
    let raw = state.with_store(|s| s.ui_get(&key))?;
    Ok(raw
        .and_then(|v| serde_json::from_str::<serde_json::Value>(&v).ok())
        .unwrap_or(serde_json::Value::Null))
}

#[tauri::command]
pub fn ui_set(state: State<'_, AppState>, key: String, value: serde_json::Value) -> AppResult<()> {
    let json = serde_json::to_string(&value)?;
    state.with_store_mut(|s| s.ui_set(&key, &json))?;

    // R6-4：忽略规则不只是"存起来"，它还会改变**扫描结果与搜索索引内容**。
    //
    // 之前 `ignoreRules` 和主题、字号一样被当成纯展示偏好：写库就完事，
    // 谁都不看它。用户在设置页写了 `**/drafts/**`，侧栏照样列出草稿、
    // 搜索照样搜得到 —— 这不是"没实现"，是"实现了一半更糟"。
    //
    // 这里必须做两件事：
    //  1. 把新原文交给状态（它会按根重新编译缓存）；
    //  2. 让所有索引失效 —— 规则能改变"哪些文件该在索引里"，
    //     只清缓存不清索引，30s TTL 内的搜索结果还是旧的。
    //
    // 顺序不能反：先更新规则再失效索引，反过来的话失效那一刻
    // 用的还是旧规则，紧接着的 `ensure_index` 会用旧规则重建。
    if key == "ignoreRules" {
        let raw = value.as_str().unwrap_or_default().to_string();
        state.set_ignore_rules(raw);
    }
    Ok(())
}

#[tauri::command]
pub fn session_get(state: State<'_, AppState>) -> AppResult<Option<serde_json::Value>> {
    let raw = state.with_store(|s| s.session_get())?;
    Ok(raw.and_then(|r| serde_json::from_str(&r).ok()))
}

#[tauri::command]
pub fn session_set(state: State<'_, AppState>, value: serde_json::Value) -> AppResult<()> {
    let json = serde_json::to_string(&value)?;
    state.with_store_mut(|s| s.session_set(&json))
}

/* ============================== 单实例 ============================== */

/// 第二个实例启动时：把参数里的路径转发给主窗口（F33 / N01）
///
/// v3.2：整个函数只在桌面端有意义 —— 它依赖 `tauri-plugin-single-instance`
/// （Android 上进程由 Activity 生命周期管理，不存在「第二个实例」），
/// 且 `unminimize()` 在 Android 的 `WebviewWindow` 上不存在。
#[cfg(desktop)]
pub fn handle_second_instance(app: &AppHandle, argv: Vec<String>) {
    let paths = parse_cli_paths(&argv);

    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }

    if !paths.is_empty() {
        let _ = app.emit("open-request", paths);
    }
}

/// 从 argv 里挑出"看起来像路径"的参数。
///
/// 必须过滤掉：
/// * 所有以 `-` 开头的开关（含 cargo/tauri 注入的 `--no-default-features`、`--color`）；
/// * cargo runner 追加的裸 `--` 分隔符与其后的内容；
/// * 程序自身路径（第 0 个）。
fn parse_cli_paths(argv: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for (i, a) in argv.iter().enumerate() {
        if i == 0 {
            continue; // 可执行文件本身
        }
        let s = a.trim();
        if s.is_empty() {
            continue;
        }
        // cargo 的 `--` 之后都是给程序的；但我们自己的路径通常在它之前，
        // 且这里出现的裸 `--` 说明的是 runner 参数边界，跳过即可。
        if s == "--" {
            continue;
        }
        if s.starts_with('-') {
            continue;
        }
        // 排除 cargo 注入的取值（如 `always`、`dev`）
        if matches!(s, "always" | "never" | "auto") {
            continue;
        }
        out.push(s.to_string());
    }
    out
}

/// 启动参数（命令行/文件关联传入的路径）
#[tauri::command]
pub fn startup_paths() -> Vec<String> {
    let argv: Vec<String> = std::env::args().collect();
    parse_cli_paths(&argv)
}

/// 空占位，避免未使用告警；Workspace 在 state 里用到
#[allow(dead_code)]
fn _keep_workspace_type(_w: &Workspace, _e: Eol) {}

/* ============================== 旧版迁移（N08） ============================== */

/// 迁移要找的根目录列表。
///
/// 有工作区就只用工作区（用户明确告诉我们在看哪些笔记，别到处乱翻）。
/// **没有工作区时退回默认探测**：全新安装、还没打开任何文件夹的用户，
/// 恰恰最可能是刚从旧 `.bat` 迁过来的人 —— 旧实现只扫工作区根目录，
/// 于是这批用户永远看不到「检测到旧版阅读记录」（审计 P2-1 点名项）。
fn migration_roots(state: &AppState) -> Vec<std::path::PathBuf> {
    let roots: Vec<std::path::PathBuf> =
        state.with_workspace(|ws| ws.roots.iter().map(|r| r.path.clone()).collect());
    if !roots.is_empty() {
        return roots;
    }
    match crate::migrate::probe_under(&crate::migrate::default_probe_roots()) {
        Some((_state_file, root)) => vec![root],
        None => roots,
    }
}

/// 探测旧版 state.json 是否存在。前端首次启动、以及设置页手动导入前调它。
#[tauri::command]
pub fn migrate_probe(state: State<'_, AppState>) -> AppResult<serde_json::Value> {
    let roots = migration_roots(&state);
    let hit = crate::migrate::find_old_state_rooted(&roots);
    let (found_roots, source, root) = match hit {
        Some((p, r)) => (
            true,
            Some(p.to_string_lossy().to_string()),
            Some(crate::path_guard::display_path(&r)),
        ),
        None => (false, None, None),
    };
    Ok(serde_json::json!({
        "found": found_roots,
        "source": source,
        // 这个根目录是「相对路径要拼到哪儿」的答案；没打开工作区时
        // 它是默认探测出来的，前端把它显示给用户看，导入才有据可依。
        "root": root,
        // 让前端能区分「本来就有工作区」和「靠默认探测找到的」
        "fromDefaultProbe": state.with_workspace(|ws| ws.roots.is_empty()),
    }))
}

/// 执行旧版数据导入。只读旧文件，可重复调用（已导入的不会重复写）。
#[tauri::command]
pub fn migrate_run(state: State<'_, AppState>) -> AppResult<crate::migrate::MigrateReport> {
    let roots = migration_roots(&state);
    let data_dir = state.data_dir();
    state.with_store_mut(|s| Ok(crate::migrate::run(s, &data_dir, &roots)))
}

/// 从用户**显式指定**的旧版笔记文件夹导入。
///
/// 自动探测只能看「常见位置」，用户把笔记放在 D 盘某处时探测不到。
/// 设置页给一个「选择旧版笔记文件夹…」按钮走这条路 —— 审计 P2-1 的
/// 「或在设置页提供显式导入按钮」就是它。
///
/// 安全性：这个根目录**只用于读**。它不进工作区、不加进 asset 白名单、
/// 不写任何文件；`migrate::run` 只读旧 state.json 与旧备份。
#[tauri::command]
pub fn migrate_run_from(
    state: State<'_, AppState>,
    root: String,
) -> AppResult<crate::migrate::MigrateReport> {
    let p = std::path::PathBuf::from(&root);
    if !p.is_dir() {
        return Err(AppError::other(format!("这个路径不是文件夹：{root}")));
    }
    let data_dir = state.data_dir();
    let roots = vec![p];
    state.with_store_mut(|s| Ok(crate::migrate::run(s, &data_dir, &roots)))
}

/* ============================== N07 重新关联 ============================== */

/// 查一个「没有记录」的路径有没有改名前的旧记录可迁移。
///
/// 前端在打开文件、发现该路径既无进度也无批注时调用。
/// 只返回候选，**不自动迁移**——改名可能只是巧合，
/// 合并错了会把两个文件的批注搅在一起。
#[tauri::command]
pub fn relink_candidates(
    state: State<'_, AppState>,
    path: String,
) -> AppResult<Vec<crate::relink::RelinkCandidate>> {
    let p = PathBuf::from(&path);
    let full = state.with_scope(|g| g.check_file(&p))?;
    let key = full.to_string_lossy().to_string();

    // 当前文件内容指纹（读不到就算了，退回只按文件名匹配）
    let fp = crate::relink::fingerprint_file(&full);

    // workspace 里真实存在的 md 路径：这些不算孤儿
    let known = alive_md_paths(&state);

    state.with_store(|s| crate::relink::find_candidates(s, &key, &fp, &known))
}

/// 取 workspace 里当前真实存在的所有 md 文件完整路径。
///
/// **必须先 `ensure_index`。** 搜索索引是懒建的：用户没搜索过时
/// `state.indexes` 是空的，`with_index` 会退回一个静态空索引，
/// `all_files()` 于是永远返回空——后果是**每一个**有进度的文件都被
/// 当成孤儿，N07 会对每个正常文件弹「要迁移旧记录吗」。
fn alive_md_paths(state: &State<'_, AppState>) -> Vec<PathBuf> {
    let roots = state.with_workspace(|ws| ws.roots.clone());
    for root in &roots {
        // 索引建不起来不该让整个命令失败：退回"没有活文件"，
        // 最多是多几个候选，由用户确认，不会丢数据。
        let _ = state.ensure_index(root, crate::search::SearchScope::Root);
    }
    // 用 all_indexed_paths 而不是 with_index：后者只返回第一个根目录的索引，
    // 多根目录时会把其余根目录里的文件全判成孤儿。
    state.all_indexed_paths()
}

/// 用户确认后执行迁移。返回迁移的批注数和是否迁移了进度。
#[tauri::command]
pub fn relink_apply(
    state: State<'_, AppState>,
    from: String,
    to: String,
) -> AppResult<serde_json::Value> {
    // 校验用规范化后的路径（安全边界：必须在工作区内）
    let to_full = state.with_scope(|g| g.check_file(&PathBuf::from(&to)))?;
    let to_key = to_full.to_string_lossy().to_string();

    // `from` 是历史记录里的旧路径，可能已不存在，所以只做字面校验：
    // 不允许空串、不允许和 to 相同。
    if from.trim().is_empty() {
        return Err(crate::error::AppError::other("旧路径为空"));
    }
    // 用归一化 key 比较：同一个文件在索引里是反斜杠、在旧记录里可能是正斜杠，
    // 直接比较会放过「自己迁到自己」这种无意义操作。
    if crate::relink::path_key(&from) == crate::relink::path_key(&to_key) {
        return Err(crate::error::AppError::other("新旧路径相同"));
    }

    // **写库要用调用方给的写法，不能用 check_file 规范化后的 `to_key`。**
    //
    // 前端（以及旧版 state.json）记录的路径是正斜杠 `D:/x/y.md`，
    // 而 check_file 返回的是反斜杠 `D:\x\y.md`。如果按 to_key 写库，
    // 前端随后用正斜杠查批注就查不到——数据明明搬了，界面却一片空白。
    // 校验用 to_key，落库用 to。
    let write_to = if to.trim().is_empty() {
        to_key.clone()
    } else {
        to.clone()
    };

    let (moved, had_progress) =
        state.with_store_mut(|s| crate::relink::apply_relink(s, &from, &write_to))?;
    Ok(serde_json::json!({
        "annotationsMoved": moved,
        "progressMoved": had_progress,
        "to": write_to,
    }))
}

/// 列出所有「孤儿」记录：有批注/进度，但对应文件已不在 workspace 里。
///
/// 设置页用它显示「可清理的历史记录」，也用于 N07 的全局提示。
#[tauri::command]
pub fn relink_orphans(state: State<'_, AppState>) -> AppResult<serde_json::Value> {
    // 必须用归一化 key：索引里是反斜杠、旧记录里常是正斜杠。
    // 直接字符串比较会把工作区里每一个正常文件都误报成孤儿。
    let alive: std::collections::HashSet<String> = alive_md_paths(&state)
        .into_iter()
        .map(|p| crate::relink::path_key(&p.to_string_lossy()))
        .collect();

    let (ann, progress) = state.with_store(|s| {
        let ann = s.ann_counts()?;
        let prog = s.progress_paths()?;
        Ok((ann, prog))
    })?;

    let mut items: Vec<serde_json::Value> = Vec::new();
    for (p, n) in &ann {
        if alive.contains(&crate::relink::path_key(p)) {
            continue;
        }
        let has_prog = progress
            .iter()
            .any(|x| crate::relink::path_key(x) == crate::relink::path_key(p));
        items.push(serde_json::json!({
            "path": p,
            "name": crate::relink::file_name_of(p),
            "annCount": n,
            "hasProgress": has_prog,
        }));
    }
    // 只有进度没有批注的也算孤儿
    for p in &progress {
        let key = crate::relink::path_key(p);
        if alive.contains(&key) || ann.iter().any(|(a, _)| crate::relink::path_key(a) == key) {
            continue;
        }
        items.push(serde_json::json!({
            "path": p,
            "name": crate::relink::file_name_of(p),
            "annCount": 0,
            "hasProgress": true,
        }));
    }

    Ok(serde_json::json!({
        "count": items.len(),
        "items": items,
    }))
}

/// 清理孤儿记录（P1-4：设置页的「清理」按钮）。
///
/// `paths` 为空 = 清理**全部**孤儿。这个「全清」语义是危险动作，
/// 所以前端一定要先 `confirm`，而且这里会**再核一遍**：
/// 只有确实不在活文件集合里的路径才会被删。用户手滑传了活文件路径也不会丢数据。
///
/// 返回 `{annotations, progress}` 两个删除计数——分开返回是因为
/// 用户看到的提示要说清楚「删掉了哪一类记录」，合并成一个数字没法解释。
#[tauri::command]
pub fn relink_orphan_clean(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> AppResult<serde_json::Value> {
    let alive: std::collections::HashSet<String> = alive_md_paths(&state)
        .into_iter()
        .map(|p| crate::relink::path_key(&p.to_string_lossy()))
        .collect();

    // 只删真正的孤儿：传进来的每个路径都要再和活文件集合比一次。
    let targets: Vec<String> = if paths.is_empty() {
        // 全清：现算一遍孤儿集合，避免前端拿到的列表已经过期。
        let (ann, prog) = state.with_store(|s| {
            let ann = s.ann_counts()?;
            let prog = s.progress_paths()?;
            Ok((ann, prog))
        })?;
        let mut out: Vec<String> = ann
            .into_iter()
            .map(|(p, _)| p)
            .filter(|p| !alive.contains(&crate::relink::path_key(p)))
            .collect();
        for p in prog {
            let k = crate::relink::path_key(&p);
            if !alive.contains(&k) && !out.iter().any(|x| crate::relink::path_key(x) == k) {
                out.push(p);
            }
        }
        out
    } else {
        paths
            .into_iter()
            .filter(|p| !alive.contains(&crate::relink::path_key(p)))
            .collect()
    };

    let (mut ann_deleted, mut prog_deleted) = (0usize, 0usize);
    for p in &targets {
        let (a, pr) = state.with_store_mut(|s| {
            let a = s.ann_clear(p)?;
            let pr = s.progress_delete(p)?;
            Ok((a, pr))
        })?;
        ann_deleted += a;
        if pr {
            prog_deleted += 1;
        }
    }

    Ok(serde_json::json!({
        "annotations": ann_deleted,
        "progress": prog_deleted,
        "paths": targets.len(),
    }))
}

/* ============================== N09 文件关联 ============================== */
/// 查询当前文件关联状态（设置页显示用）
#[tauri::command]
pub fn file_assoc_status() -> AppResult<serde_json::Value> {
    crate::fileassoc::query()
}

/// 注册文件关联：让本应用出现在「打开方式」列表里。
///
/// **只写 HKCU**，不需要管理员权限，也不抢占用户已有的默认编辑器。
#[tauri::command]
pub fn file_assoc_register() -> AppResult<serde_json::Value> {
    crate::fileassoc::register()?;
    crate::fileassoc::query()
}

/// 撤销文件关联，只删自己写的内容
#[tauri::command]
pub fn file_assoc_unregister() -> AppResult<serde_json::Value> {
    crate::fileassoc::unregister()?;
    crate::fileassoc::query()
}

/// 把本应用设为某个扩展名的默认打开方式（用户主动操作）
#[tauri::command]
pub fn file_assoc_set_default(ext: String) -> AppResult<serde_json::Value> {
    crate::fileassoc::set_default(&ext)?;
    crate::fileassoc::query()
}

/* ==================== P0-1 链接分流：系统打开 / 显示 ==================== */

/// 用系统默认程序打开外链或本地文件。
///
/// 安全约束全在 [`crate::shell::open`] 里：
/// * 本地路径必须先过 `ScopeGuard`（工作区外一律拒绝）；
/// * 外链只允许 http / https / mailto / tel；
/// * 危险扩展名未确认时返回 `needs_confirm` + `kind=dangerousFile`，
///   前端弹红字警告，用户点「仍然打开」后带 `confirmed=true` 重调。
#[tauri::command]
pub fn shell_open(app: AppHandle, target: String, confirmed: Option<bool>) -> AppResult<String> {
    crate::shell::open(&app, &target, confirmed.unwrap_or(false))
}

/// 在资源管理器里选中某个文件/文件夹。
#[tauri::command]
pub fn shell_reveal(app: AppHandle, path: String) -> AppResult<String> {
    crate::shell::reveal(&app, &path)
}

/// 用指定程序打开文件（第十一轮 `S6`）。
///
/// `editor` 为空（或全是空白）时弹系统的「打开方式」对话框，让用户自己挑；
/// 非空时按用户填的程序启动。安全约束全在 [`crate::shell::open_with`] 里：
/// `ScopeGuard` 边界、必须是普通文件、危险扩展名直接拒、程序名逐参传递。
#[tauri::command]
pub fn shell_open_with(app: AppHandle, path: String, editor: Option<String>) -> AppResult<String> {
    crate::shell::open_with(&app, &path, editor.as_deref())
}

/// 查询一个路径的扩展名信息，供前端决定是否提前弹危险警告。
///
/// 前端 `link.ts` 里也有一份 `DANGEROUS_EXTS`，但那份只用于「提前」提示；
/// **真正的判定以后端为准**，所以前端切链接时先问这里。
#[tauri::command]
pub fn shell_ext_info(path: String) -> AppResult<serde_json::Value> {
    let ext = crate::shell::ext_of(&path);
    Ok(serde_json::json!({
        "ext": ext,
        "dangerous": crate::shell::is_dangerous(&path),
    }))
}

/* ======================== N12 资源管理器右键菜单 ======================== */

/// 查询右键菜单注册状态（文件 / 文件夹 / 空白处三类）
#[tauri::command]
pub fn shell_context_menu_get() -> AppResult<serde_json::Value> {
    crate::shellmenu::status()
}

/// 开关右键菜单。`true` 注册三类，`false` 全部清理。
///
/// **只写 HKCU\\Software\\Classes**，不需要管理员权限；
/// 关闭时递归删自己那几个键，不会动别的软件注册项。
#[tauri::command]
pub fn shell_context_menu_set(enabled: bool) -> AppResult<serde_json::Value> {
    crate::shellmenu::set_enabled(enabled)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn cli_paths_skip_exe_and_flags() {
        let argv = v(&[
            "md-reader.exe",
            r"D:\sample\notes",
            "--no-default-features",
            "--color",
            "always",
            "--",
        ]);
        let paths = parse_cli_paths(&argv);
        assert_eq!(paths, vec![r"D:\sample\notes".to_string()]);
    }

    #[test]
    fn cli_paths_keep_chinese_and_spaces() {
        let argv = v(&["app.exe", r"D:\我的 文档\笔记\x.md"]);
        assert_eq!(parse_cli_paths(&argv), vec![r"D:\我的 文档\笔记\x.md"]);
    }

    #[test]
    fn cli_paths_multiple() {
        let argv = v(&["app.exe", r"C:\a", r"D:\b\c.md"]);
        assert_eq!(parse_cli_paths(&argv).len(), 2);
    }

    #[test]
    fn cli_paths_empty_when_only_flags() {
        let argv = v(&["app.exe", "--help", "-v"]);
        assert!(parse_cli_paths(&argv).is_empty());
    }

    #[test]
    fn cli_paths_ignore_empty() {
        let argv = v(&["app.exe", "", "   ", r"C:\real"]);
        assert_eq!(parse_cli_paths(&argv), vec![r"C:\real".to_string()]);
    }

    #[test]
    fn cli_paths_only_exe() {
        assert!(parse_cli_paths(&v(&["app.exe"])).is_empty());
    }

    /// P1-7：`ui_get_all` 的白名单必须覆盖前端 `snapshot()` 写的**每一个**键。
    ///
    /// 白名单少一个键 = 那个偏好写进库却永远读不回来，重启即回落默认值，
    /// 而且整个过程静默无报错（这是审计点名的 P1-7 项）。
    #[test]
    fn ui_state_keys_match_frontend_snapshot() {
        assert_eq!(UI_STATE_KEYS.len(), 18, "前端 snapshot() 一共写 18 个键");

        // 前端 src/stores/ui.ts::snapshot() 的字段，逐个点名，
        // 防止有人"改白名单时顺手删掉一个"却被长度断言放过。
        for k in [
            "theme",
            "fontSize",
            "contentWidth",
            "lineHeight",
            "codeWrap",
            "autoRefresh",
            "sidebarHidden",
            "rightPanel",
            "sidebarWidth",
            "rightWidth",
            "allowHtml",
            "fontFamily",
            "codeFontFamily",
            "defaultLocked",
            "ignoreRules",
            // R11 新增三项
            "treeSort",
            "externalEditor",
            "fmDefaultOpen",
        ] {
            assert!(UI_STATE_KEYS.contains(&k), "白名单缺了 `{k}`");
        }
        // 没有重复项（重复会让 map 少一个键却仍满足长度）
        let mut uniq = UI_STATE_KEYS.to_vec();
        uniq.sort_unstable();
        uniq.dedup();
        assert_eq!(uniq.len(), UI_STATE_KEYS.len(), "白名单里有重复键");
    }

    /// R11 新增的三项偏好必须是**前端真的会写**的键，而不是后端自己想象的。
    ///
    /// 这条挡的是「白名单加了、前端 snapshot() 没加」：那种情况下长度断言会过、
    /// 往返测试也会过（测试自己写自己读），但真实运行时前端从不写它，
    /// 于是这个键永远是 `null` —— 白名单里多一个死键。
    #[test]
    fn r11_preference_keys_are_serializable_primitives() {
        let mut store = crate::store::Store::open_memory().expect("内存库");
        // 前端写这三个键时用的就是这些形状：字符串枚举、字符串、布尔
        store.ui_set("treeSort", "\"mtime\"").expect("写 treeSort");
        store
            .ui_set("externalEditor", "\"D:\\\\Tools\\\\typora.exe\"")
            .expect("写 externalEditor");
        store
            .ui_set("fmDefaultOpen", "true")
            .expect("写 fmDefaultOpen");

        let got = ui_state_snapshot(&store).expect("读回来");
        let obj = got.as_object().expect("应是对象");
        assert_eq!(obj.get("treeSort").and_then(|v| v.as_str()), Some("mtime"));
        assert_eq!(
            obj.get("externalEditor").and_then(|v| v.as_str()),
            Some(r"D:\Tools\typora.exe")
        );
        assert_eq!(
            obj.get("fmDefaultOpen").and_then(|v| v.as_bool()),
            Some(true)
        );
    }

    /// `ui_set` 写进去的每一个键，`ui_get_all` 都要能原样读回来。
    ///
    /// 这条才是「白名单对不对」的真正判据：只断言键名列表可能自欺欺人，
    /// 走一遍内存库的写入 → 读回才证明链路通。
    #[test]
    fn ui_get_all_reads_back_every_key() {
        let mut store = crate::store::Store::open_memory().expect("内存库");

        // 每个键塞一个不同的值，读回来必须一一对上（不能串位、不能丢）
        for (i, k) in UI_STATE_KEYS.iter().enumerate() {
            let json = if i % 2 == 0 {
                // 数字型（sidebarWidth / rightWidth 这类像素宽度可能是小数）
                format!("{}", i as f64 + 0.5)
            } else {
                format!("\"值{i}\"")
            };
            store.ui_set(k, &json).expect("写 ui 偏好");
        }

        let got = ui_state_snapshot(&store).expect("读 ui 偏好");
        let obj = got.as_object().expect("应是 JSON 对象");
        assert_eq!(obj.len(), UI_STATE_KEYS.len(), "读回的键数必须齐全");
        for (i, k) in UI_STATE_KEYS.iter().enumerate() {
            let v = obj.get(*k).unwrap_or_else(|| panic!("没读回 `{k}`"));
            if i % 2 == 0 {
                assert_eq!(
                    v.as_f64().unwrap_or(-1.0),
                    i as f64 + 0.5,
                    "`{k}` 的值没对上"
                );
            } else {
                assert_eq!(
                    v.as_str().unwrap_or(""),
                    format!("值{i}"),
                    "`{k}` 的值没对上"
                );
            }
        }
    }

    /// 空库时不该 panic，也不该凭空造默认值（缺省交给前端自己回落）。
    #[test]
    fn ui_get_all_on_empty_store_is_empty_object() {
        let store = crate::store::Store::open_memory().expect("内存库");
        let got = ui_state_snapshot(&store).expect("读 ui 偏好");
        let obj = got.as_object().expect("应是 JSON 对象");
        assert!(obj.is_empty(), "空库不该返回任何键：{got}");
    }

    /// `scan-progress` 事件的载荷形状：camelCase，前端读 `rootId`/`jobId`。
    #[test]
    fn scan_progress_payload_is_camel_case() {
        let p = ScanProgress {
            root_id: "r0123456789abcdef".into(),
            job_id: "job-1".into(),
            scanned: 42,
            done: true,
        };
        let v = serde_json::to_value(&p).expect("serialize");
        assert_eq!(v["rootId"], "r0123456789abcdef");
        assert_eq!(v["jobId"], "job-1");
        assert_eq!(v["scanned"], 42);
        assert_eq!(v["done"], true);
    }

    /* ==================== 反链跨根去重（P0-4） ==================== */

    fn backlink(source_path: &str, source_rel: &str, line: usize) -> BacklinkRef {
        BacklinkRef {
            source_path: source_path.to_string(),
            source_rel: source_rel.to_string(),
            source_name: source_rel
                .rsplit('/')
                .next()
                .unwrap_or(source_rel)
                .to_string(),
            title: String::new(),
            line,
            text: String::new(),
            kind: crate::search::LinkKind::Md,
        }
    }

    /// 两个根里各有一个 `README.md`，都链到同一个目标文件：
    /// 必须是**两条**反链，不能因为 `source_rel` 同名就并成一条。
    ///
    /// 旧实现 `dedup_by(|a,b| a.source_rel == b.source_rel && a.line == b.line)`
    /// 在这种场景下会丢掉 B 根那条，用户以为只有 1 处引用。
    #[test]
    fn backlinks_with_same_rel_in_different_roots_are_both_kept() {
        let out = dedupe_backlinks(vec![
            backlink("D:/notes-a/README.md", "README.md", 3),
            backlink("D:/notes-b/README.md", "README.md", 3),
        ]);
        assert_eq!(out.len(), 2, "跨根同名文件是两条不同的反链：{out:?}");
        let paths: Vec<&str> = out.iter().map(|b| b.source_path.as_str()).collect();
        assert!(
            paths.contains(&"D:/notes-a/README.md"),
            "丢了 A 根：{paths:?}"
        );
        assert!(
            paths.contains(&"D:/notes-b/README.md"),
            "丢了 B 根：{paths:?}"
        );
    }

    /// 真重复（同一个文件、同一行）要合掉：分隔符/盘符大小写不同也算同一个。
    #[test]
    fn backlinks_dedupe_removes_true_duplicates() {
        let out = dedupe_backlinks(vec![
            backlink("D:/ws/a.md", "a.md", 7),
            backlink(r"D:\ws\a.md", "a.md", 7),
            backlink("d:/ws/A.md", "a.md", 7),
        ]);
        assert_eq!(out.len(), 1, "同一文件同一行只该留一条：{out:?}");
        assert_eq!(out[0].line, 7);
    }

    /// 同一个文件的不同行是不同反链，不能合。
    #[test]
    fn backlinks_dedupe_keeps_distinct_lines() {
        let out = dedupe_backlinks(vec![
            backlink("D:/ws/a.md", "a.md", 2),
            backlink("D:/ws/a.md", "a.md", 9),
            backlink("D:/ws/a.md", "a.md", 2),
        ]);
        assert_eq!(out.len(), 2, "{out:?}");
        let lines: Vec<usize> = out.iter().map(|b| b.line).collect();
        assert_eq!(lines, vec![2, 9], "按行号升序");
    }

    /// 排序稳定：先 rel、再行号、再绝对路径；同样的输入顺序不同，输出必须一致。
    #[test]
    fn backlinks_dedupe_sort_is_deterministic() {
        let a = dedupe_backlinks(vec![
            backlink("D:/r-b/README.md", "README.md", 1),
            backlink("D:/r-a/README.md", "README.md", 1),
        ]);
        let b = dedupe_backlinks(vec![
            backlink("D:/r-a/README.md", "README.md", 1),
            backlink("D:/r-b/README.md", "README.md", 1),
        ]);
        let pa: Vec<&str> = a.iter().map(|x| x.source_path.as_str()).collect();
        let pb: Vec<&str> = b.iter().map(|x| x.source_path.as_str()).collect();
        assert_eq!(pa, pb, "输入顺序不该影响输出顺序");
        assert_eq!(pa, vec!["D:/r-a/README.md", "D:/r-b/README.md"]);
    }

    /// 端到端：两个根各有一个 `README.md`，都引用各自的 `target.md`。
    /// 分别建索引、各自取 `backlinks("target.md")`、跨根合并后必须是 **2** 条。
    ///
    /// 这条走真实的 `SearchIndex::build` / `backlinks`，而不是手搓结构体，
    /// 确保 `source_path`（display_path）和 `source_rel`」的组合真的能区分跨根。
    #[test]
    fn backlinks_from_two_roots_with_same_rel_both_survive() {
        let idx_a = {
            let mut idx = crate::search::SearchIndex::new();
            idx.build(vec![(
                PathBuf::from(r"D:\notes-a\README.md"),
                "README.md".to_string(),
                "README.md".to_string(),
                "根 A 首页".to_string(),
                1.0,
                "# 根 A\n\n见 [目标](target.md)。\n".to_string(),
            )]);
            idx.backlinks("target.md")
        };
        let idx_b = {
            let mut idx = crate::search::SearchIndex::new();
            idx.build(vec![(
                PathBuf::from(r"D:\notes-b\README.md"),
                "README.md".to_string(),
                "README.md".to_string(),
                "根 B 首页".to_string(),
                1.0,
                "# 根 B\n\n见 [目标](target.md)。\n".to_string(),
            )]);
            idx.backlinks("target.md")
        };
        assert_eq!(idx_a.len(), 1, "A 根自己要有一条");
        assert_eq!(idx_b.len(), 1, "B 根自己要有一条");

        let mut out = idx_a;
        out.extend(idx_b);
        let merged = dedupe_backlinks(out);

        assert_eq!(merged.len(), 2, "跨根同名文件是两条反链：{merged:?}");
        let paths: Vec<&str> = merged.iter().map(|b| b.source_path.as_str()).collect();
        assert!(paths.contains(&"D:/notes-a/README.md"), "{paths:?}");
        assert!(paths.contains(&"D:/notes-b/README.md"), "{paths:?}");
        // source_path 必须是「正斜杠 + 大写盘符」，前端会直接拿它去 openDoc()
        for p in &paths {
            assert!(!p.contains('\\'), "source_path 必须统一成正斜杠：{p}");
            assert!(
                p.starts_with("D:/"),
                "source_path 盘符要大写且带正斜杠：{p}"
            );
        }
    }

    /* ==================== 工作区搜索结果合并（P0-4） ==================== */

    fn file_hits(path: &str, rel: &str, hits: usize, name_hit: bool) -> crate::search::FileHits {
        crate::search::FileHits {
            path: path.to_string(),
            rel: rel.to_string(),
            name: rel.rsplit('/').next().unwrap_or(rel).to_string(),
            title: String::new(),
            name_hit,
            count: hits,
            hits: (1..=hits)
                .map(|i| crate::search::SearchHit {
                    line: i,
                    text: String::new(),
                    ranges: Vec::new(),
                })
                .collect(),
        }
    }

    fn part(files: Vec<crate::search::FileHits>) -> SearchResult {
        SearchResult {
            q: "x".into(),
            total: files.iter().map(|f| f.count).sum(),
            truncated: false,
            files,
            terms: Vec::new(),
        }
    }

    /// `total` 必须是**真值**：所有根命中行数之和，等于各根未截断 total 相加。
    #[test]
    fn workspace_total_sums_all_roots() {
        let merged = merge_workspace_results(
            "x".into(),
            vec![
                part(vec![
                    file_hits("D:/r-a/a.md", "a.md", 3, false),
                    file_hits("D:/r-a/b.md", "b.md", 1, false),
                ]),
                part(vec![file_hits("D:/r-b/c.md", "c.md", 5, false)]),
            ],
            200,
        );
        assert_eq!(merged.total, 9, "3 + 1 + 5");
        assert_eq!(merged.files.len(), 3, "三个不同文件");
        assert!(!merged.truncated, "没超 limit 不该标记截断");
    }

    /// 超过 limit 时：`total` 仍是真值（不跟着截断缩水），`truncated` 为真，
    /// 返回的文件数正好是 limit。
    ///
    /// 旧实现把全局 limit 直接传给每个根，每根各留 limit 条再相加，
    /// 于是 total 会小于真实命中数，前端显示「命中 N 处」比实际少。
    #[test]
    fn workspace_limit_truncates_once_but_total_stays_true() {
        let root_a = part(
            (0..5)
                .map(|i| file_hits(&format!("D:/r-a/{i}.md"), &format!("{i}.md"), 2, false))
                .collect(),
        );
        let root_b = part(
            (0..5)
                .map(|i| file_hits(&format!("D:/r-b/{i}.md"), &format!("{i}.md"), 3, false))
                .collect(),
        );
        let merged = merge_workspace_results("x".into(), vec![root_a, root_b], 4);

        assert_eq!(merged.files.len(), 4, "limit 只截断一次，作用在合并结果上");
        assert!(merged.truncated, "被截断要如实标记");
        // 真值 = 5*2 + 5*3 = 25，不能因为只返回 4 个文件就缩水
        assert_eq!(merged.total, 25, "total 必须是未截断的真值");
        let returned: usize = merged.files.iter().map(|f| f.count).sum();
        assert!(
            merged.total >= returned,
            "total({}) 不该小于已返回的命中行数({returned})",
            merged.total
        );
    }

    /// 返回的文件数永远不超过 total（行数 ≥ 文件数，除非有文件命中但 0 行命中）。
    #[test]
    fn workspace_total_is_never_less_than_returned() {
        // 极端：上游误传了「已被截断」的 part（total 比 hits 之和还小）
        let broken = SearchResult {
            q: "x".into(),
            total: 1,
            truncated: true,
            files: vec![
                file_hits("D:/r/a.md", "a.md", 4, false),
                file_hits("D:/r/b.md", "b.md", 4, false),
            ],
            terms: Vec::new(),
        };
        let merged = merge_workspace_results("x".into(), vec![broken], 200);
        let returned: usize = merged.files.iter().map(|f| f.count).sum();
        assert_eq!(returned, 8);
        assert_eq!(merged.total, 8, "兜底纠正成不小于已返回：{}", merged.total);
    }

    /// 跨根同名文件（都叫 `README.md`）都要出现，且排序稳定不依赖遍历顺序。
    #[test]
    fn workspace_keeps_same_rel_from_different_roots_deterministically() {
        let r1 = part(vec![file_hits("D:/r-b/README.md", "README.md", 2, false)]);
        let r2 = part(vec![file_hits("D:/r-a/README.md", "README.md", 2, false)]);

        let m1 = merge_workspace_results("x".into(), vec![r1, r2], 200);
        let m2 = merge_workspace_results(
            "x".into(),
            vec![
                part(vec![file_hits("D:/r-a/README.md", "README.md", 2, false)]),
                part(vec![file_hits("D:/r-b/README.md", "README.md", 2, false)]),
            ],
            200,
        );

        assert_eq!(m1.files.len(), 2, "同名不同根是两个文件：{:?}", m1.files);
        let p1: Vec<&str> = m1.files.iter().map(|f| f.path.as_str()).collect();
        let p2: Vec<&str> = m2.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(p1, p2, "结果不能取决于根的遍历顺序");
    }

    /// 文件名命中优先于正文命中，且 `name_hit` 在跨根合并后仍然生效。
    #[test]
    fn workspace_name_hits_sort_first() {
        let merged = merge_workspace_results(
            "x".into(),
            vec![
                part(vec![file_hits("D:/r-a/zzz.md", "zzz.md", 9, false)]),
                part(vec![file_hits("D:/r-b/x-notes.md", "x-notes.md", 1, true)]),
            ],
            200,
        );
        assert_eq!(merged.files[0].rel, "x-notes.md", "文件名命中的排前面");
    }

    /// 空工作区（没有任何根）不该 panic，也不该编造结果。
    #[test]
    fn workspace_merge_of_no_roots_is_empty() {
        let merged = merge_workspace_results("x".into(), Vec::new(), 200);
        assert_eq!(merged.total, 0);
        assert!(merged.files.is_empty());
        assert!(!merged.truncated);
        assert_eq!(merged.q, "x");
    }

    /// 端到端：两个根各建**真索引**，各查一遍（不截断）再合并。
    ///
    /// 每个文件只命中 1 行时，`total`（命中行数）恰好等于「匹配文件数」，
    /// 这条同时钉住那个数：3 个不同文件 → total == 3 == files.len()。
    #[test]
    fn workspace_total_equals_distinct_matching_files_when_one_hit_each() {
        let mut a = crate::search::SearchIndex::new();
        a.build(vec![
            (
                PathBuf::from(r"D:\r-a\one.md"),
                "one.md".into(),
                "one.md".into(),
                "一".into(),
                1.0,
                "# 一\n\n这里有 keyword。\n".into(),
            ),
            (
                PathBuf::from(r"D:\r-a\two.md"),
                "two.md".into(),
                "two.md".into(),
                "二".into(),
                1.0,
                "# 二\n\n这里也有 keyword。\n".into(),
            ),
        ]);
        let mut b = crate::search::SearchIndex::new();
        b.build(vec![(
            PathBuf::from(r"D:\r-b\three.md"),
            "three.md".into(),
            "three.md".into(),
            "三".into(),
            1.0,
            "# 三\n\nkeyword 在这里。\n".into(),
        )]);

        let opts = SearchOptions::default();
        let parts = vec![
            a.query("keyword", &opts, SearchScope::Root, None),
            b.query("keyword", &opts, SearchScope::Root, None),
        ];
        assert_eq!(parts[0].total, 2, "A 根 2 条命中");
        assert_eq!(parts[1].total, 1, "B 根 1 条命中");

        let merged = merge_workspace_results("keyword".into(), parts, 200);
        assert_eq!(merged.files.len(), 3, "3 个不同文件：{:?}", merged.files);
        assert_eq!(merged.total, 3, "每个文件 1 条命中 → total 等于文件数");
        assert_eq!(merged.total, merged.files.len());
        assert!(!merged.truncated);
    }

    /// 同上两个真索引，但一个文件里命中多行：`total` 是真行数，且不小于返回的文件数。
    #[test]
    fn workspace_total_counts_all_match_lines_from_real_indexes() {
        let mut a = crate::search::SearchIndex::new();
        a.build(vec![(
            PathBuf::from(r"D:\r-a\one.md"),
            "one.md".into(),
            "one.md".into(),
            "一".into(),
            1.0,
            "# 一\n\nkeyword 第一次。\nkeyword 第二次。\nkeyword 第三次。\n".into(),
        )]);
        let mut b = crate::search::SearchIndex::new();
        b.build(vec![(
            PathBuf::from(r"D:\r-b\two.md"),
            "two.md".into(),
            "two.md".into(),
            "二".into(),
            1.0,
            "# 二\n\nkeyword 一次。\n".into(),
        )]);

        let opts = SearchOptions::default();
        let parts = vec![
            a.query("keyword", &opts, SearchScope::Root, None),
            b.query("keyword", &opts, SearchScope::Root, None),
        ];
        let merged = merge_workspace_results("keyword".into(), parts, 200);
        assert_eq!(merged.files.len(), 2);
        assert_eq!(merged.total, 4, "3 + 1 条命中行");
        assert!(merged.total >= merged.files.len());
    }

    /// `limit` 只作用在合并结果上：两个根各 3 个文件、每文件 1 条命中，
    /// 取 limit=2 时返回 2 个文件，但 total 仍是 6。
    #[test]
    fn workspace_limit_applies_after_merge_not_per_root() {
        let make = |root: &str| {
            let mut idx = crate::search::SearchIndex::new();
            idx.build(
                (0..3)
                    .map(|i| {
                        (
                            PathBuf::from(format!(r"{root}\{i}.md")),
                            format!("{i}.md"),
                            format!("{i}.md"),
                            format!("标题{i}"),
                            1.0,
                            format!("# 标题{i}\n\nkeyword 在这里。\n"),
                        )
                    })
                    .collect(),
            );
            idx
        };
        let opts = SearchOptions::default();
        let parts = vec![
            make(r"D:\r-a").query("keyword", &opts, SearchScope::Root, None),
            make(r"D:\r-b").query("keyword", &opts, SearchScope::Root, None),
        ];
        let merged = merge_workspace_results("keyword".into(), parts, 2);

        assert_eq!(merged.files.len(), 2, "limit=2 只留 2 个文件");
        assert!(merged.truncated, "截断了要如实标记");
        assert_eq!(merged.total, 6, "total 是合并后、截断前的真值");
        let returned: usize = merged.files.iter().map(|f| f.count).sum();
        assert_eq!(returned, 2);
        assert!(merged.total > returned, "total 不该被截断带小");
    }

    /* ==================== 路径形状统一（P2-4 ⑨） ==================== */

    /// `app_info.data_dir` 必须是 `display_path` 形状：正斜杠、大写盘符、
    /// 没有 `\\?\` 前缀。
    ///
    /// 旧实现返回 `to_string_lossy()`，前端拿 data_dir 拼绝对路径
    /// （例如 `dataDir + "/history/..."`）时，遇到 `\\?\` 前缀或反斜杠就对不上。
    #[test]
    fn app_info_data_dir_uses_display_path() {
        let state = AppState::new();
        let info = build_app_info(&state);
        let d = &info.data_dir;

        assert!(!d.contains('\\'), "data_dir 必须是正斜杠：{d}");
        assert!(
            !d.starts_with("//?/") && !d.starts_with(r"\\?\"),
            "data_dir 不能带 \\\\?\\ 前缀：{d}"
        );
        assert_eq!(
            d,
            &crate::path_guard::display_path(&state.data_dir()),
            "必须与 display_path 逐字一致"
        );
        // 盘符（如果有）必须大写
        let bytes = d.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' {
            assert!(bytes[0].is_ascii_uppercase(), "盘符必须大写，实际：{d}");
        }
        // 其余字段不能被这次改动带坏
        assert_eq!(info.name, "MD 阅读器");
        assert!(!info.version.is_empty());
        assert_eq!(info.schema_version, 1);
    }

    /// `workspace_switch` 的 `missing` 必须是 display_path，且只收
    /// 「磁盘上真正不存在」的根。
    #[test]
    fn switch_result_missing_uses_display_path() {
        let d = tempfile::tempdir().expect("tmp");
        let alive = crate::workspace::Root::new(d.path().to_path_buf());
        // 造一个明确不存在的深路径（tempdir 下的子目录，保证唯一且不会误存在）
        let ghost_path = d.path().join("已删除的根").join("再深一层");
        let ghost = crate::workspace::Root::new(ghost_path.clone());

        let (keep, missing) = split_existing_roots(vec![alive.clone(), ghost]);

        assert_eq!(keep.len(), 1, "只有存在的那个根能留下");
        assert_eq!(keep[0].id, alive.id);
        assert_eq!(missing.len(), 1, "不存在的根要如实上报");

        let m = &missing[0];
        assert_eq!(
            m,
            &crate::path_guard::display_path(&ghost_path),
            "missing 必须用 display_path"
        );
        assert!(!m.contains('\\'), "missing 必须是正斜杠：{m}");
        assert!(!m.contains(r"\\?\"), "missing 不能带 \\\\?\\ 前缀：{m}");
    }

    /// `missing` 与 `roots[].path` 必须是**同一种形状**——前端会并排渲染它们。
    #[test]
    fn missing_and_roots_paths_share_the_same_shape() {
        let d = tempfile::tempdir().expect("tmp");
        let alive = crate::workspace::Root::new(d.path().to_path_buf());
        let ghost = crate::workspace::Root::new(d.path().join("不存在").join("更深"));

        let (keep, missing) = split_existing_roots(vec![alive, ghost]);
        let shown: Vec<String> = keep
            .iter()
            .map(|r| crate::path_guard::display_path(&r.path))
            .collect();

        for p in shown.iter().chain(missing.iter()) {
            assert!(!p.contains('\\'), "两处路径都得是正斜杠：{p}");
            assert!(!p.contains("//?/"), "两处路径都不能带 \\\\?\\ 前缀：{p}");
        }
    }

    /// 全部根都在：`missing` 必须为空（不能凭空造一条提示）。
    #[test]
    fn switch_missing_is_empty_when_all_roots_exist() {
        let d = tempfile::tempdir().expect("tmp");
        let r = crate::workspace::Root::new(d.path().to_path_buf());
        let (keep, missing) = split_existing_roots(vec![r]);
        assert_eq!(keep.len(), 1);
        assert!(missing.is_empty(), "不该有缺失：{missing:?}");
    }

    /* ==================== 反链参数清理（P2-4 ⑩） ==================== */

    /* ==================== 另存为新工作区（P1-6） ==================== */

    /// 「另存为」必须能造出第二条记录 —— 前提是 id 不能只由名字算出来。
    ///
    /// `workspace_create` 用 `名字:毫秒` 一起哈希。只哈希名字的话，同名
    /// 另存两次会拿到同一个 id，`workspace_save` 一 upsert 又变回「改名」，
    /// 用户在菜单里点一次「另存为」就少一个工作区（表面上什么都没发生）。
    #[test]
    fn create_uses_time_so_the_same_name_can_be_saved_twice() {
        use crate::workspace::make_workspace_id;

        let a = make_workspace_id("笔记:1000");
        let b = make_workspace_id("笔记:1001");
        assert_ne!(a, b, "同名不同时刻必须是两个工作区");

        // 同一个输入要稳定（重启之后仍能算回同一个 id，否则切不回去）
        assert_eq!(a, make_workspace_id("笔记:1000"));

        // 「名字里本来就带冒号」不会撞车：哈希吃的是整串，不是切分后的字段
        assert_ne!(
            make_workspace_id("a:b:1000"),
            make_workspace_id("a:1000"),
            "边界不同就是不同 id，不能因为拼接而混淆"
        );
    }

    /// 反链查询只依赖 `path`：目标文件属于哪个根由 `root_of` 自己算。
    ///
    /// 这条钉住「删掉 root_id 参数不损失能力」：嵌套根场景下归属由
    /// `root_of`（最长前缀）决定，与调用方传什么 id 无关。
    #[test]
    fn backlinks_target_root_is_derived_from_path_alone() {
        use crate::workspace::{Root, Workspace};

        let outer = Root::new(PathBuf::from(r"C:\笔记"));
        let inner = Root::new(PathBuf::from(r"C:\笔记\子目录"));
        let mut ws = Workspace::new("测试");
        ws.add_root(outer.clone());
        ws.add_root(inner.clone());

        // 内层文件必须归内层根——这正是「不需要调用方告诉后端用哪个根」的证据
        let target = PathBuf::from(r"C:\笔记\子目录\target.md");
        let owner = ws.root_of(&target).expect("应能找到归属");
        assert_eq!(owner.id, inner.id, "嵌套根必须归最深那个");
        assert_eq!(crate::scanner::rel_slash(&owner.path, &target), "target.md");

        // 外层文件归外层
        let outer_file = PathBuf::from(r"C:\笔记\outer.md");
        let o2 = ws.root_of(&outer_file).expect("应能找到归属");
        assert_eq!(o2.id, outer.id);
    }
}
