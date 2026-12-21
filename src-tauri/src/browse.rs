//! 本机文件夹浏览（第七轮 Phase 2）。
//!
//! 为什么需要它：应用原本只有「加入工作区根」这一条进入路径。用户想看一眼
//! 桌面上某个目录里有什么、或者临时打开一篇不在任何根里的笔记，必须先把它
//! 加成工作区根 —— 这既污染了持久化的根列表，又要求用户事先知道路径。
//!
//! **安全模型零降级（§0 铁律三）**：本模块只做「列名字」，两条命令都是纯读：
//!
//! * 不调 [`crate::path_guard::ScopeGuard::add_root`]
//! * 不调 `file_allow_standalone`
//! * 不调 [`crate::asset::allow_dir`]
//!
//! 也就是说，浏览本身**不产生任何权限**。用户真的点开某一篇时，前端会走
//! `file_allow_standalone`（那是既有通道，本来就要单独授权）；加入工作区则走
//! 既有的 `root_add`。浏览只是一次目录列表，跟资源管理器双击进去看一眼等价。
//!
//! 只列一层（不递归）：递归浏览磁盘等于把「扫描整个盘」这件事藏进一个看起来
//! 无害的侧栏标签里，卡死也没法取消。

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::error::{AppError, AppResult};

/// 单层最多列多少个条目。
///
/// 系统目录（`C:\Windows\System32`）动辄上万项，全列出来会让前端一次性建几万个
/// DOM 节点。到上限就截断并如实告诉用户，比悄悄少列更诚实。
pub const MAX_ENTRIES: usize = 2000;

/// 一个「常用位置」或磁盘。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseRoot {
    /// 显示名（`桌面` / `本地磁盘 (D:)`）
    pub name: String,
    /// 绝对路径
    pub path: String,
    /// `home` / `known` / `drive`
    pub kind: String,
}

/// 目录里的一个条目。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    /// 是否是我们能渲染的 Markdown（只有文件有意义）
    pub is_md: bool,
    /// 字节数；目录为 0（不去 stat 每一个子项，那会很慢）
    pub size: u64,
    /// 修改时间（毫秒时间戳）；取不到为 0
    pub mtime: i64,
}

/// 列一层目录的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseDirResult {
    /// 当前目录的绝对路径
    pub path: String,
    /// 上级目录；已经是盘符根时为 `None`
    pub parent: Option<String>,
    pub entries: Vec<BrowseEntry>,
    /// 是否因为 [`MAX_ENTRIES`] 被截断
    pub truncated: bool,
}

/// 这些名字无论 `show_all` 与否都不列。
///
/// 全是「点了也没用」或「点了很危险」的系统文件：分页/休眠文件动辄几 GB，
/// `desktop.ini` 是资源管理器的元数据，`System Volume Information` 连读都不让读。
const ALWAYS_SKIP: &[&str] = &[
    "system volume information",
    "$recycle.bin",
    "recycler",
    "pagefile.sys",
    "hiberfil.sys",
    "swapfile.sys",
    "dumpstack.log.tmp",
    "desktop.ini",
    "thumbs.db",
];

/// 只有在 `show_all = false` 时才跳过的重量级目录。
///
/// `node_modules` / `target` 是构建产物，一个里面几万个文件；用户想找自己的笔记
/// 时它们只是噪音。但既然提供了「显示全部文件」开关，就该让开关真的生效。
const HEAVY_SKIP: &[&str] = &["node_modules", "target", ".git", ".svn", ".hg"];

/// 归一化成「大小写与分隔符无关」的键，只给单测比对路径形状用。
///
/// 生产代码不需要它 —— 浏览是只读的，路径原样透传就能用。放 `#[cfg(test)]`
/// 是因为不放会让 clippy 的 `-D warnings` 把整个构建卡在 `dead_code` 上。
#[cfg(test)]
fn norm_key(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/").to_lowercase()
}

fn display(p: &Path) -> String {
    crate::path_guard::display_path(p)
}

/// 探测「常用位置」：桌面 / 文档 / 下载，以及主目录本身。
///
/// 用的是 `std::env` 而不是 shell API（§0 铁律一：零新增依赖）。这些目录名在
/// 中文 Windows 上会被重定向（`Desktop` → `桌面`），但实际上**磁盘上的真实
/// 目录名仍然是 `Desktop`** —— 重定向是 shell 层的事，`USERPROFILE\Desktop`
/// 一定存在。所以这里直接用英文名探测，显示名用中文。
///
/// v3.2：Android 上没有 `USERPROFILE`，这条探测会直接返回空 —— 见下面的
/// [`android_shortcuts`] 分支。
#[cfg(not(target_os = "android"))]
fn known_locations() -> Vec<BrowseRoot> {
    let mut out = Vec::new();
    let Some(home) = std::env::var_os("USERPROFILE").map(PathBuf::from) else {
        return out;
    };

    let candidates: [(&str, &str); 3] = [
        ("Desktop", "桌面"),
        ("Documents", "文档"),
        ("Downloads", "下载"),
    ];
    for (dir, label) in candidates {
        let p = home.join(dir);
        if p.is_dir() {
            out.push(BrowseRoot {
                name: label.to_string(),
                path: display(&p),
                kind: "known".to_string(),
            });
        }
    }
    if home.is_dir() {
        out.push(BrowseRoot {
            name: "主目录".to_string(),
            path: display(&home),
            kind: "home".to_string(),
        });
    }
    out
}

/// Android 的三个快捷入口（v3.2 Route A）。
///
/// 走的是**真实文件系统路径**（`/storage/emulated/0/...`），不是 SAF 的
/// `content://` URI —— 后者拿到的是流而不是路径，`std::fs` 一律打不开，
/// 而整个阅读器的扫描/监听/图片协议都建立在「有真实路径」之上。
///
/// 代价是必须拿到 `MANAGE_EXTERNAL_STORAGE`（所有文件访问权限），这与
/// §1.1 的功能白名单是一致的取舍：宁可让用户去系统设置里点一下授权，
/// 也不要为了零授权把整个后端改成流式读取。
///
/// 只列**存在**的目录：某些 ROM 没有 `Documents`，列一个点不进去的
/// 入口比不列更糟。`/storage/emulated/0` 是 Android 的共享存储根，
/// 在所有多用户设备上都存在；取不到时退回 `HOME`。
#[cfg(target_os = "android")]
fn android_shortcuts() -> Vec<BrowseRoot> {
    const SHARED: &str = "/storage/emulated/0";
    let mut out = Vec::new();

    let root = Path::new(SHARED);
    if root.is_dir() {
        out.push(BrowseRoot {
            name: "内部存储".to_string(),
            path: display(root),
            kind: "home".to_string(),
        });
    }

    let candidates: [(&str, &str); 2] = [("Documents", "文档"), ("Download", "下载")];
    for (dir, label) in candidates {
        let p = root.join(dir);
        if p.is_dir() {
            out.push(BrowseRoot {
                name: label.to_string(),
                path: display(&p),
                kind: "known".to_string(),
            });
        }
    }

    // 共享存储没挂上（极少见，例如刚开机或授权被撤销）时至少给一个能点的。
    if out.is_empty() {
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            if home.is_dir() {
                out.push(BrowseRoot {
                    name: "主目录".to_string(),
                    path: display(&home),
                    kind: "home".to_string(),
                });
            }
        }
    }
    out
}

/// 探测有盘符的本地磁盘。
///
/// 逐个试 `C:` ..= `Z:` 是否 `is_dir()` 就够了 —— 不引 `windows` crate 的卷枚举
/// 是因为后者要处理 `GetLogicalDrives` 位图 + 设备类型判断，而这里的目的只是
/// 「让用户能从盘符点进去」，多列一个不存在的盘符 `is_dir()` 会返回 false，
/// 自然会过滤掉。
#[cfg(windows)]
fn drives() -> Vec<BrowseRoot> {
    let mut out = Vec::new();
    for letter in 'C'..='Z' {
        let p = format!("{letter}:\\");
        if Path::new(&p).is_dir() {
            out.push(BrowseRoot {
                name: format!("本地磁盘 ({letter}:)"),
                path: p,
                kind: "drive".to_string(),
            });
        }
    }
    out
}

/// 非 Windows 的桌面平台（macOS / Linux）没有盘符，返回空。
///
/// v3.2：Android 也满足 `not(windows)`，但 `browse_roots` 在那边直接返回
/// [`android_shortcuts`] 不会调到这里 —— 不排除掉就会留一条 never-used 警告。
#[cfg(all(not(windows), not(target_os = "android")))]
fn drives() -> Vec<BrowseRoot> {
    Vec::new()
}

/// 本机浏览的根列表：常用位置 + 磁盘。
///
/// Android 侧没有盘符概念，只有三个固定快捷入口（见 [`android_shortcuts`]）。
pub fn browse_roots() -> Vec<BrowseRoot> {
    #[cfg(target_os = "android")]
    {
        return android_shortcuts();
    }
    #[cfg(not(target_os = "android"))]
    {
        let mut out = known_locations();
        out.extend(drives());
        out
    }
}

/// 把 IO 错误翻译成「需要用户去系统设置授权」的专用错误。
///
/// Android 11+ 的「所有文件访问权限」没开时，`read_dir("/storage/emulated/0")`
/// 会返回 `EACCES`。此时前端不该只说「没有权限读取」，而要能识别出
/// **可以引导用户去开启权限** —— 所以错误消息里带一个约定前缀
/// [`PERMISSION_REQUIRED`]，前端据此弹出 `MobileStorageGate`。
///
/// 只对 Android 生效：桌面端 `PermissionDenied` 就是真的权限问题
/// （例如系统目录），没有「去设置里授予」这条路。
pub const PERMISSION_REQUIRED: &str = "[PERMISSION_REQUIRED]";

fn map_read_dir_error(dir: &Path, e: &std::io::Error) -> AppError {
    if e.kind() == std::io::ErrorKind::PermissionDenied {
        #[cfg(target_os = "android")]
        {
            return AppError::Forbidden(format!(
                "{PERMISSION_REQUIRED} 需要「所有文件访问权限」才能读取 {}",
                display(dir)
            ));
        }
        #[cfg(not(target_os = "android"))]
        {
            return AppError::Forbidden(format!("没有权限读取：{}", display(dir)));
        }
    }
    AppError::other(format!("读取目录失败：{e}"))
}

fn mtime_ms(md: &std::fs::Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn should_skip(name: &str, is_dir: bool, show_all: bool) -> bool {
    let lower = name.to_lowercase();
    // 以 `.` / `$` 开头的都不列：前者是配置与隐藏目录（`.git` 另有处理），
    // 后者是 `$RECYCLE.BIN` / `$WinREAgent` / `$WINDOWS.~BT` 这类系统卷。
    //
    // R8-3：这里原本只判了 `.`，注释却写着「`.` / `$`」—— 打开 `C:\` 时会
    // 冒出一排 `$WinREAgent`、`$SysReset`、`$WINDOWS.~BT`。补上 `$` 分支。
    if !show_all && (lower.starts_with('.') || lower.starts_with('$')) {
        return true;
    }
    if ALWAYS_SKIP.contains(&lower.as_str()) {
        return true;
    }
    is_dir && !show_all && HEAVY_SKIP.contains(&lower.as_str())
}

/// 列一层目录。
///
/// `show_all = false` 时只列 Markdown 文件 + 目录；为真时列全部文件（非 md 的
/// 前端会置灰，点开也只会提示不支持）。
pub fn browse_dir(path: &str, show_all: bool) -> AppResult<BrowseDirResult> {
    browse_dir_with_limit(path, show_all, MAX_ENTRIES)
}

/// 带显式上限的 `browse_dir` 内核。
///
/// R8-3：抽出 `limit` 参数只为可测 —— 原来那条「截断」单测造了 25 个文件、
/// 断言 `!truncated`，**根本没跑进 `truncated == true` 分支**，等于什么也没测。
/// 有了这个入口就能用 15 个文件 + `limit = 10` 真断言截断。
fn browse_dir_with_limit(path: &str, show_all: bool, limit: usize) -> AppResult<BrowseDirResult> {
    if path.trim().is_empty() {
        return Err(AppError::other("没有指定要浏览的目录"));
    }
    // 只读，所以不走 ScopeGuard；但 `..` / 相对路径必须归一成本地绝对路径，
    // 否则前端拿到的 `path` 会随 cwd 漂移，面包屑也会把 `a\..\b` 原样显示。
    //
    // 用 `canonicalize` 而不是自己拼：它会解析符号链接与 `..`，路径不存在时
    // 退回最近一个存在的祖先（`path_guard` 里那套逻辑已经验证过）。
    let dir = crate::path_guard::canonicalize(Path::new(path))
        .map_err(|e| AppError::other(format!("目录不存在或无法解析：{path}（{e}）")))?;

    let md = std::fs::metadata(&dir).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => AppError::other(format!("目录不存在：{}", display(&dir))),
        std::io::ErrorKind::PermissionDenied => map_read_dir_error(&dir, &e),
        _ => AppError::other(format!("读取目录失败：{e}")),
    })?;
    if !md.is_dir() {
        return Err(AppError::other(format!(
            "这不是一个文件夹：{}",
            display(&dir)
        )));
    }

    let read = std::fs::read_dir(&dir).map_err(|e| map_read_dir_error(&dir, &e))?;

    let mut entries: Vec<BrowseEntry> = Vec::new();
    let mut truncated = false;
    for item in read.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        if name.is_empty() {
            continue;
        }
        // `metadata()` 会跟随符号链接；对浏览来说跟随是对的（用户看到的是目标
        // 目录的内容），但链接本身坏掉时 metadata 会失败，那就退化成用
        // `file_type()` 判目录，别把整个目录列表搞崩。
        //
        // R8-3：这个分支以前漏了「仅 Markdown」过滤 —— `C:\` 下被锁住的
        // `.sys`/`.dat` 会漏进只看 md 的列表里。
        let Ok(meta) = item.metadata() else {
            let is_dir = item.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if should_skip(&name, is_dir, show_all) {
                continue;
            }
            let is_md = !is_dir && crate::scanner::is_markdown(&name);
            if !show_all && !is_dir && !is_md {
                continue;
            }
            /*
             * R9-3：截断判据放在**所有过滤之后**。
             *
             * 原来它在循环开头（`should_skip` 与「仅 Markdown」之前），于是
             * 目录恰好有 `limit` 个 md 再外加一个 `desktop.ini` 时，虽然一个
             * 可见条目都没丢，却会误报 `truncated = true` —— 界面弹出「仅显示
             * 前 2000 项」，用户点开发现只有 2000 个文件，以为程序漏了。
             *
             * 代价是到上限后还要多 stat 几个被过滤的条目，但只要有一个条目
             * 真的进来就会立刻 break，这里的额外开销可以忽略。
             */
            if entries.len() >= limit {
                truncated = true;
                break;
            }
            entries.push(BrowseEntry {
                name,
                path: display(&item.path()),
                is_dir,
                is_md,
                size: 0,
                mtime: 0,
            });
            continue;
        };
        let is_dir = meta.is_dir();
        if should_skip(&name, is_dir, show_all) {
            continue;
        }
        let is_md = !is_dir && crate::scanner::is_markdown(&name);
        // `show_all = false` 时只留目录与 Markdown —— 列一堆 `.exe`/`.zip` 出来
        // 对「找笔记」这件事毫无帮助，还会把真正的 md 挤出截断窗口。
        if !show_all && !is_dir && !is_md {
            continue;
        }
        // R9-3：与上面的 metadata 失败分支同理，截断只在「真的要丢掉一个
        // 可见条目」时才算数。
        if entries.len() >= limit {
            truncated = true;
            break;
        }
        entries.push(BrowseEntry {
            name,
            path: display(&item.path()),
            is_dir,
            is_md,
            size: if is_dir { 0 } else { meta.len() },
            mtime: mtime_ms(&meta),
        });
    }

    // 目录在前、文件在后；同类按名字排。用 `to_lowercase` 做键是为了让
    // `README.md` 与 `readme.md` 挨在一起，而不是按字节序被 ASCII 大小写撕开。
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });

    Ok(BrowseDirResult {
        path: display(&dir),
        parent: dir.parent().map(display),
        entries,
        truncated,
    })
}

/// 两条 IPC 命令。
///
/// `fs_browse_dir` 声明成 `async` 并包 `spawn_blocking`：列一个网络盘或慢速
/// U 盘的目录可能卡几百毫秒到几秒，而 `std::fs::read_dir` 是**同步阻塞**的。
/// 直接在 async fn 里跑它会把 Tokio 的 worker 线程钉住 —— 那期间同一 worker
/// 上的 `fs_browse_roots`、窗口事件回传全部排队。
#[tauri::command]
pub fn fs_browse_roots() -> Vec<BrowseRoot> {
    browse_roots()
}

#[tauri::command]
pub async fn fs_browse_dir(path: String, show_all: Option<bool>) -> AppResult<BrowseDirResult> {
    let show = show_all.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || browse_dir(&path, show))
        .await
        .map_err(|e| AppError::other(format!("列目录任务异常退出：{e}")))?
}

/// 在资源管理器里选中一个路径（第十一轮 `S6-BE`）。
///
/// **为什么不复用 [`crate::shell::reveal`]**：那条走的是
/// `state.with_scope(|g| g.check(&p))`，也就是「必须在某个工作区根里、
/// 或在单独打开的白名单里」。而本机浏览面板列出来的目录**故意不产生任何
/// 权限**（见本模块顶部注释），所以对「本机」页签里的目录点「在文件夹中
/// 显示」必然被判 `OutsideWorkspace` —— 用户看到的是一个莫名其妙的报错。
///
/// 这里的边界换了个维度，但不比原来松：
/// * 只接受**绝对路径**（拒绝空串、相对路径、UNC `\\server\share`）；
/// * 必须 `canonicalize` 一次（解析 `..` 与符号链接，防止用 `..` 指到别处）；
/// * 目标必须**真实存在**。
///
/// 「已存在」这一条是关键：explorer 只能选中存在的东西，不存在就报错；
/// 而一个已经存在的文件，用户本来就能在资源管理器里自己点开它 —— 这里只是
/// 替他省了几次鼠标点击，没有多给任何访问能力。
#[tauri::command]
pub fn browse_reveal(path: String) -> AppResult<String> {
    let full = reveal_target(&path)?;
    tauri_plugin_opener::reveal_item_in_dir(&full)
        .map_err(|e| AppError::other(format!("打不开资源管理器：{e}")))?;
    Ok(format!("已在文件夹中显示：{}", display(&full)))
}

/// `browse_reveal` 的校验部分，抽成纯函数以便单测（真去调 explorer 没法测）。
pub fn reveal_target(path: &str) -> AppResult<PathBuf> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err(AppError::InvalidPath("路径是空的".into()));
    }
    // UNC（`\\server\share\x`）一律拒绝：一是慢（网络往返可能卡十几秒），
    // 二是它绕开了盘符，`canonicalize` 对不可达主机的行为因系统而异。
    //
    // R13-P2-4：判据必须走 `path_guard::is_unc_like`，不能只判 `starts_with(r"\\")` ——
    // `//server/share/x` 与混写斜杠在 Windows 上同样是 UNC，而且
    // `Path::is_absolute()` 对它们返回 `true`，下面那道「必须是绝对路径」根本拦不住。
    if crate::path_guard::is_unc_like(raw) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC），请在资源管理器里直接打开".into(),
        ));
    }
    let p = PathBuf::from(raw);
    if !p.is_absolute() {
        return Err(AppError::InvalidPath(format!(
            "需要绝对路径，收到的是：{raw}"
        )));
    }
    let full = crate::path_guard::canonicalize(&p)?;
    if !full.exists() {
        return Err(AppError::NotFound(full.to_string_lossy().to_string()));
    }
    Ok(full)
}

/// 判断两个路径是否同一个（大小写与分隔符无关）。
///
/// 单测里用来比对 `display` 的归一化结果，实际业务不需要 —— 留着是因为
/// 下面几条测试都在断言路径形状，抽出来比每处手写一遍 `.replace` 更不容易错。
#[cfg(test)]
fn same_path(a: &str, b: &str) -> bool {
    norm_key(Path::new(a)) == norm_key(Path::new(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skip_rules_hide_noise_and_respect_show_all() {
        // 无论开关如何都不该出现
        assert!(should_skip("pagefile.sys", false, true));
        assert!(should_skip("System Volume Information", true, true));
        assert!(should_skip("desktop.ini", false, true));
        assert!(should_skip("$RECYCLE.BIN", true, true));

        // R8-3：`$` 开头的系统卷一律不列（以前只判了 `.`，打开 C:\ 会冒出
        // $WinREAgent / $SysReset / $WINDOWS.~BT）。show_all 放行。
        assert!(should_skip("$WinREAgent", true, false));
        assert!(should_skip("$SysReset", true, false));
        assert!(should_skip("$WINDOWS.~BT", true, false));
        assert!(!should_skip("$WinREAgent", true, true));

        // 重量级目录：默认跳过，show_all 时放行
        assert!(should_skip("node_modules", true, false));
        assert!(!should_skip("node_modules", true, true));
        assert!(should_skip(".git", true, false));
        assert!(!should_skip(".git", true, true));

        // 普通名字一律放行
        assert!(!should_skip("笔记.md", false, false));
        assert!(!should_skip("src", true, false));
    }

    #[test]
    fn browse_dir_normalizes_dotdot_and_relative_paths() {
        // R8-3：以前只对相对路径做了 `current_dir().join()`，`..` 原样留在
        // `path`/`parent` 里，前端面包屑会显示成 `a\..\b`。
        let base = std::env::temp_dir().join(format!("mdbrowse-norm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let inner = base.join("a").join("b");
        std::fs::create_dir_all(&inner).expect("mkdir");
        std::fs::write(inner.join("x.md"), "# x\n").expect("w");

        // 用 `..` 绕一圈回到同一个目录
        let winding = base.join("a").join("b").join("..").join("b");
        let r = browse_dir(&winding.to_string_lossy(), false).expect("browse");
        assert!(
            !r.path.contains(".."),
            "返回的 path 不该残留 `..`：{}",
            r.path
        );
        assert!(
            same_path(&r.path, &inner.to_string_lossy()),
            "path 应是归一后的 b：{}",
            r.path
        );
        assert_eq!(r.entries.len(), 1);

        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn browse_roots_never_duplicates_and_marks_kind() {
        let roots = browse_roots();
        let mut seen = std::collections::HashSet::new();
        for r in &roots {
            let key = norm_key(Path::new(&r.path));
            assert!(seen.insert(key), "重复的浏览根：{}", r.path);
            assert!(
                matches!(r.kind.as_str(), "home" | "known" | "drive"),
                "未知的 kind：{}",
                r.kind
            );
            assert!(!r.name.is_empty());
        }
    }

    #[test]
    fn browse_dir_lists_markdown_and_dirs_sorted() {
        let dir = std::env::temp_dir().join(format!("mdbrowse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("子目录")).expect("mkdir");
        std::fs::write(dir.join("b.md"), "# B\n").expect("w");
        std::fs::write(dir.join("A.MD"), "# A\n").expect("w");
        std::fs::write(dir.join("pic.png"), [0x89, 0x50]).expect("w");
        std::fs::write(dir.join("pagefile.sys"), b"x").expect("w");

        let r = browse_dir(&dir.to_string_lossy(), false).expect("browse");
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        // 目录在前；文件按小写名排；非 md 与系统文件被过滤掉
        assert_eq!(names, vec!["子目录", "A.MD", "b.md"]);
        assert!(r.entries[0].is_dir);
        assert!(!r.entries[0].is_md);
        assert!(r.entries[1].is_md, "扩展名判定应当大小写无关");
        assert!(!r.entries[1].is_dir);
        assert!(r.entries[1].size > 0);
        assert!(!r.truncated);
        assert!(r.parent.is_some());

        // show_all 时 PNG 也要出现（但仍然没有 pagefile.sys）
        let all = browse_dir(&dir.to_string_lossy(), true).expect("browse all");
        let all_names: Vec<&str> = all.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(all_names.contains(&"pic.png"));
        assert!(!all_names.contains(&"pagefile.sys"));
        assert!(
            !all.entries
                .iter()
                .find(|e| e.name == "pic.png")
                .unwrap()
                .is_md
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn browse_dir_rejects_bad_input_without_panicking() {
        // 空串
        let e = browse_dir("   ", false).expect_err("空路径应当报错");
        assert!(e.to_string().contains("没有指定"), "实际：{e}");

        // 不存在的目录
        let ghost = std::env::temp_dir().join("mdbrowse-does-not-exist-zzz");
        let e = browse_dir(&ghost.to_string_lossy(), false).expect_err("不存在的目录应当报错");
        assert!(e.to_string().contains("目录不存在"), "实际：{e}");

        // 是文件不是目录
        let f = std::env::temp_dir().join(format!("mdbrowse-file-{}.md", std::process::id()));
        std::fs::write(&f, "# x\n").expect("w");
        let e = browse_dir(&f.to_string_lossy(), false).expect_err("文件应当报错");
        assert!(e.to_string().contains("不是一个文件夹"), "实际：{e}");
        std::fs::remove_file(&f).ok();
    }

    #[test]
    fn browse_dir_truncates_instead_of_hanging() {
        // R8-3：原来这条只造 25 个文件、断言 `!truncated` —— **没跑进
        // `truncated == true` 分支**，验收单里「截断已单测覆盖」是不成立的。
        // 现在用内部入口把上限压到 10，造 15 个文件，两个分支都真的走到。
        let dir = std::env::temp_dir().join(format!("mdbrowse-many-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        for i in 0..15 {
            std::fs::write(dir.join(format!("f{i:03}.md")), "# x\n").expect("w");
        }

        // 上限 10 < 实际 15：必须标记截断，且条数正好停在上限。
        let cut = browse_dir_with_limit(&dir.to_string_lossy(), false, 10).expect("browse");
        assert!(cut.truncated, "超过上限时应当标记截断");
        assert_eq!(cut.entries.len(), 10, "应当正好列到上限就停");

        // 同一个目录用默认上限：不截断、条数就是全部。
        let full = browse_dir(&dir.to_string_lossy(), false).expect("browse");
        assert!(!full.truncated, "远小于上限时不该标记截断");
        assert_eq!(full.entries.len(), 15);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn truncation_ignores_filtered_out_entries() {
        // R9-3：截断只在「真的要丢掉一个可见条目」时才算数。
        //
        // 这条用例复现的是原来的误报：目录里有恰好 `limit` 个 md，外加若干
        // 会被过滤掉的 png。旧判据在循环开头就数条目，于是见到第 limit+1 个
        // （哪怕它是 png、根本不会显示）就置 `truncated = true`，界面弹出
        // 「仅显示前 2000 项」，用户点开一数只有 2000 个，以为程序漏文件。
        let dir = std::env::temp_dir().join(format!("mdbrowse-trunc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        for i in 0..10 {
            std::fs::write(dir.join(format!("n{i:02}.md")), "# x\n").expect("w");
        }
        // show_all = false 时 png 一律被过滤，不会占据任何展示位。
        for i in 0..2 {
            std::fs::write(dir.join(format!("p{i}.png")), b"\x89PNG").expect("w");
        }

        let r = browse_dir_with_limit(&dir.to_string_lossy(), false, 10).expect("browse");
        assert_eq!(r.entries.len(), 10, "10 个 md 全部列出来");
        assert!(
            !r.truncated,
            "被过滤掉的 png 不该让界面误报『仅显示前 10 项』"
        );

        // 反向：把上限压到 9，第 10 个 md 是真的被丢掉了，这时必须标截断。
        let cut = browse_dir_with_limit(&dir.to_string_lossy(), false, 9).expect("browse");
        assert_eq!(cut.entries.len(), 9);
        assert!(cut.truncated, "真丢掉一个 md 时必须标记截断");

        // show_all = true 时 png 也进列表，12 个条目、上限 10 → 确实截断。
        let all = browse_dir_with_limit(&dir.to_string_lossy(), true, 10).expect("browse");
        assert_eq!(all.entries.len(), 10);
        assert!(all.truncated, "show_all 下 png 也占位，必须标记截断");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn same_path_ignores_slash_and_case() {
        assert!(same_path("D:\\笔记\\a.md", "d:/笔记/a.md"));
        assert!(!same_path("D:\\笔记\\a.md", "D:\\笔记\\b.md"));
    }

    #[test]
    fn reveal_target_rejects_empty_relative_and_unc() {
        // R11-S6：这三类输入必须在碰文件系统之前就被拒掉。
        assert!(matches!(reveal_target(""), Err(AppError::InvalidPath(_)),));
        assert!(matches!(
            reveal_target("   "),
            Err(AppError::InvalidPath(_)),
        ));
        assert!(
            matches!(reveal_target("笔记\\a.md"), Err(AppError::InvalidPath(_))),
            "相对路径不该被接受"
        );
        assert!(
            matches!(
                reveal_target(r"\\server\share\a.md"),
                Err(AppError::InvalidPath(_))
            ),
            "UNC 路径不该被接受"
        );
        // R13-P2-4：正斜杠 / 混写斜杠的 UNC 也要拦。它们在 Windows 上
        // `Path::is_absolute()` 返回 true，只判 `\\` 开头的实现会整条放行，
        // 接下来 `canonicalize` 就真的去连网络主机。
        for bad in [
            "//server/share/a.md",
            r"\/server\share\a.md",
            r"/\server/share/a.md",
            r"\\?\UNC\server\share\a.md",
            r"\\?\C:\a.md",
        ] {
            assert!(
                matches!(reveal_target(bad), Err(AppError::InvalidPath(_))),
                "正斜杠/混写/前缀形式的 UNC 不该被接受：{bad}"
            );
        }
    }

    #[test]
    fn reveal_target_requires_the_path_to_exist() {
        // 存在性检查是这条 IPC 的安全底线之一：不存在的东西没什么可「选中」，
        // 而且放任它会让 `canonicalize` 的「最近存在祖先」回退悄悄生效。
        let missing = std::env::temp_dir().join("mdbrowse-definitely-missing-xyz.md");
        let _ = std::fs::remove_file(&missing);
        assert!(
            matches!(
                reveal_target(&missing.to_string_lossy()),
                Err(AppError::NotFound(_))
            ),
            "不存在的路径必须报 NotFound"
        );
    }

    #[test]
    fn reveal_target_accepts_a_real_file_and_dir() {
        let dir = std::env::temp_dir().join(format!("mdbrowse-reveal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let file = dir.join("a.md");
        std::fs::write(&file, "# x\n").expect("w");

        // 文件：返回的是规范化之后的绝对路径
        let got = reveal_target(&file.to_string_lossy()).expect("文件应当被接受");
        assert!(got.is_absolute());
        assert!(same_path(&got.to_string_lossy(), &file.to_string_lossy()));

        // 目录也接受（右键「在文件夹中显示」对两种都成立）
        let got_dir = reveal_target(&dir.to_string_lossy()).expect("目录应当被接受");
        assert!(got_dir.is_dir());

        // `..` 会被规范化掉，不会原样透传给资源管理器。
        // 造 `dir\sub\..\a.md`：多绕一层子目录，规范化后应精确等于 `dir\a.md`。
        // （直接写 `dir\..\a.md` 会跑到父目录去找 `a.md`，那是另一个路径。）
        let sub = dir.join("sub");
        std::fs::create_dir_all(&sub).expect("mkdir sub");
        let dotted = format!("{}\\..\\{}", sub.to_string_lossy(), "a.md");
        let got_dotted = reveal_target(&dotted).expect("含 .. 的路径应当被接受");
        assert!(same_path(
            &got_dotted.to_string_lossy(),
            &dir.join("a.md").to_string_lossy()
        ));

        std::fs::remove_dir_all(&dir).ok();
    }

    /// v3.2 · 平台分流的回归网（在 Windows 上跑得到的部分）。
    ///
    /// `android_shortcuts()` 本身是 `#[cfg(target_os = "android")]`，在 Windows
    /// 上根本不编译，所以「Android 支路对不对」只能靠交叉编译 `cargo check
    /// --target aarch64-linux-android` 兜。**能在桌面上守住的**是另外两件事，
    /// 而这两件正好是最容易被改坏、且改坏了桌面用户会直接看见的：
    ///
    /// 1. `PERMISSION_REQUIRED` 前缀**绝不能泄漏到桌面**。桌面上的
    ///    `PermissionDenied` 就是真的没权限（读 `C:\Windows\System32` 之类），
    ///    没有「去设置里授予所有文件访问权限」这条路。如果前缀漏过去，前端
    ///    `MobileStorageGate` 会在 Windows 上弹出来，而用户根本没有那个开关。
    /// 2. `browse_roots()` 在桌面上仍然给盘符，不能只剩三个 POSIX 路径。
    #[test]
    fn platform_split_keeps_desktop_semantics() {
        assert_eq!(PERMISSION_REQUIRED, "[PERMISSION_REQUIRED]");

        // ① 权限错误消息：桌面上不带移动端的引导前缀
        let denied = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        let err = map_read_dir_error(Path::new("C:\\Windows\\System32"), &denied);
        let msg = err.to_string();
        assert!(
            matches!(err, AppError::Forbidden(_)),
            "权限错误应该映射成 Forbidden，实际是 {err:?}"
        );
        #[cfg(not(target_os = "android"))]
        assert!(
            !msg.contains(PERMISSION_REQUIRED),
            "桌面端不该把移动端的授权引导前缀带给用户：{msg}"
        );
        assert!(
            msg.contains("System32"),
            "错误消息里要带上出问题的目录：{msg}"
        );

        // 非权限类的 IO 错误走的不是 Forbidden 分支
        let other = std::io::Error::from(std::io::ErrorKind::NotFound);
        let err2 = map_read_dir_error(Path::new("C:\\nope"), &other);
        assert!(!matches!(err2, AppError::Forbidden(_)));

        // ② 根入口：桌面上必须是盘符/已知位置，绝不能只有 POSIX 共享存储
        let roots = browse_roots();
        assert!(
            !roots.iter().any(|r| r.path.starts_with("/storage/")),
            "桌面上不该出现 Android 的共享存储路径"
        );
        #[cfg(windows)]
        {
            assert!(
                roots.iter().any(|r| r.kind == "drive"),
                "Windows 上 browse_roots 至少要给一个盘符，实际：{:?}",
                roots.iter().map(|r| &r.path).collect::<Vec<_>>()
            );
            // 每个入口都得是能 `is_dir()` 的真实目录，否则前端点进去就是报错
            for r in &roots {
                assert!(
                    Path::new(&r.path).is_dir(),
                    "browse_roots 返回了不存在的目录：{}",
                    r.path
                );
            }
        }
    }
}
