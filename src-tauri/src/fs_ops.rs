//! 文件系统写操作（第十五轮 F1 侧栏文件管理 + F4 粘贴截图）。
//!
//! ## 为什么单独一个模块
//!
//! 这四个动作（新建 / 重命名 / 移入回收站 / 落盘粘贴图片）都是**会改磁盘**的，
//! 而项目里其余的 fs 写只有 `doc_save` 一条。把「校验」和「IO 入口」都收在这里，
//! 才能做到三件事：
//! 1. 每个入口都过同一套闸门（UNC 拒绝 → `ScopeGuard` → 真实类型检查），
//!    不会因为某个命令写的人手滑少一道；
//! 2. 校验逻辑是**纯函数**，可以脱离 Tauri / 真实磁盘做单测
//!    （`validate_single_file_name` / `ensure_md_extension` / `sanitize_asset_stem`
//!    / `encode_shfileop_double_nul`）；
//! 3. 回收站这种平台相关代码只在一个 `#[cfg(windows)]` 分支里出现，
//!    非 Windows 直接报错而不是悄悄降级成硬删 —— **绝不能有 `std::fs::remove_file`**。
//!
//! ## 安全边界
//!
//! 所有入口的第一步都是 `!path_guard::is_unc_like(raw)`，第二步是
//! `ScopeGuard::check`。顺序不能反：`canonicalize` 遇到 `\\server\share`
//! 会真的去连网络主机（慢、且行为随系统而异），在拒绝之前不该碰它。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::path_guard::{display_path, is_unc_like, ScopeGuard};
use crate::store::{path_key, Store};

/// 文件名最大字符数。
///
/// Windows 单段文件名上限是 255 个 UTF-16 码元，但整条路径总共 260。
/// 留出目录部分，这里取 200 —— 比上限保守，用户也不会真的用 200 字的文件名。
const MAX_NAME_CHARS: usize = 200;

/// Windows 不允许出现在文件名里的字符（含分隔符）。
const ILLEGAL_NAME_CHARS: &[char] = &['/', '\\', ':', '*', '?', '"', '<', '>', '|'];

/// Windows 设备名。这些名字**带不带扩展名都不能用**（`CON.md` 也是设备）。
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// 认作 Markdown 的后缀（与 `src/app/paths.ts::MD_EXTS` 保持一致）。
const MD_EXTENSIONS: &[&str] = &["md", "markdown", "mdown", "mkd"];

/// 粘贴图片的体积上限。
///
/// 和 `export.rs` 的 64 MiB 不是一回事：那是导出产物，这是**用户从截图工具
/// 直接粘进来的**。10 MiB 已经足够 4K 截图（PNG 无损通常 2–5 MB），
/// 再大基本是误粘了整个相册。
pub const MAX_PASTE_IMAGE_BYTES: usize = 10 * 1024 * 1024;

/* ============================== 纯校验 ============================== */

/// 校验「单个文件名」（不含目录、不含路径分隔符）。
///
/// 返回合法文件名（首尾不允许有空白，见第 6 条）。拒绝的九类：
/// 1. 空 / 全空白
/// 2. `.` 与 `..`（路径语义，不是文件名）
/// 3. 超过 [`MAX_NAME_CHARS`]
/// 4. 控制字符（`\t` 也能让资源管理器显示错乱）
/// 5. `/\:*?"<>|` 八个非法字符
/// 6. 首尾空白（尾随空格会被 Windows 静默截掉，导致「建了 a.md 却找不到 a .md」）
/// 7. 尾随点（同上，且 `a.md.` 会被当成 `a.md`）
/// 8. Windows 保留设备名（`CON`/`NUL`/`COM1`…，带后缀也拦）
/// 9. 以 `.` 开头的空主干（`".md"` 这种，主干为空）
pub fn validate_single_file_name(raw: &str) -> AppResult<String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(AppError::InvalidPath("文件名不能为空".into()));
    }
    if name == "." || name == ".." {
        return Err(AppError::InvalidPath(
            "「.」和「..」不是合法的文件名".into(),
        ));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(AppError::InvalidPath(format!(
            "文件名太长了（最多 {MAX_NAME_CHARS} 个字符）"
        )));
    }
    for ch in name.chars() {
        if ch.is_control() {
            return Err(AppError::InvalidPath(
                "文件名里不能有控制字符（换行、制表符等）".into(),
            ));
        }
        if ILLEGAL_NAME_CHARS.contains(&ch) {
            return Err(AppError::InvalidPath(format!(
                "文件名里不能有 {ch:?} 这样的字符"
            )));
        }
    }
    // 首尾空白一律拒，而不是「悄悄 trim 掉」：
    // 文件名以空格结尾在 Windows 上会被系统静默截掉，用户看到的和盘上的不一致；
    // 与其替用户做决定（`"笔记 "` 变成 `笔记.md`），不如直说。
    // 中间的空格（`"笔记 v2"`）照常允许。
    if raw != raw.trim() {
        return Err(AppError::InvalidPath(
            "文件名首尾不能有空格（Windows 会静默截掉尾部空格）".into(),
        ));
    }
    if name.ends_with('.') {
        return Err(AppError::InvalidPath(
            "文件名不能以点结尾（Windows 会静默截掉）".into(),
        ));
    }
    // 保留名判据只看「第一个点之前」：`CON`、`con.md`、`CON.tar.gz` 全都是设备。
    let stem = name.split('.').next().unwrap_or(name);
    if stem.is_empty() {
        return Err(AppError::InvalidPath("文件名不能只有一个后缀".into()));
    }
    if RESERVED_NAMES.iter().any(|r| r.eq_ignore_ascii_case(stem)) {
        return Err(AppError::InvalidPath(format!(
            "「{stem}」是 Windows 保留的设备名，换一个吧"
        )));
    }
    Ok(name.to_string())
}

/// 没有 Markdown 后缀就补 `.md`。
///
/// 用户可以只输「复习笔记」，也可以输「笔记.markdown」。带别的后缀（`笔记.txt`）
/// 也补而不是替换 —— 替换等于悄悄丢掉用户输入的一部分。
pub fn ensure_md_extension(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    let has = MD_EXTENSIONS
        .iter()
        .any(|e| lower.ends_with(&format!(".{e}")));
    if has {
        name.to_string()
    } else {
        format!("{name}.md")
    }
}

/// 把文档名压成可做文件名的片段（粘贴图片用）。
///
/// 保留字母/数字（含中文）/`-`/`_`；空白转 `-`；其余标点一律丢掉。
/// 全被丢光时兜底 `"image"` —— 文件名可以是 `《笔记》.md`，但 `assets/<笔记>-….png`
/// 里那对书名号既没用又容易在某些工具链上出问题。
pub fn sanitize_asset_stem(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else if ch.is_whitespace() {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "image".to_string()
    } else {
        trimmed
    }
}

/// 把路径编码成 `SHFileOperationW` 要的 `pFrom` 缓冲。
///
/// 两个都必须做对，否则回收站一定失败：
/// * **剥掉 `\\?\` 前缀**（`dunce::simplified`）。`SHFileOperationW` 是
///   2000 年代的 API，遇到 verbatim 路径返回 `0x7C`（`ERROR_INVALID_NAME`），
///   而 `path_guard::canonicalize` 恰恰会给出带前缀的形态 —— 直接喂 canonical
///   路径的话，测试里会全部报「移入回收站失败」。
/// * **以两个 `\0` 结尾**。`pFrom` 是「双 null 结尾的字符串列表」，
///   单个 null 会让它把栈上的相邻内存也当路径读，行为不可预测。
pub fn encode_shfileop_double_nul(path: &Path) -> AppResult<Vec<u16>> {
    let plain = dunce::simplified(path);
    let text = plain.to_string_lossy();
    if text.trim().is_empty() {
        return Err(AppError::InvalidPath("路径是空的".into()));
    }
    let mut buf: Vec<u16> = text.encode_utf16().collect();
    buf.push(0);
    buf.push(0);
    Ok(buf)
}

/* ============================== 新建文件 ============================== */

/// 在 `dir_path` 下新建一个 Markdown 文件，返回**规范化后的绝对路径**。
///
/// `initial_content` 为 `None` 时用 `# <文件名主干>\n\n` 作为骨架 —— 新建完
/// 直接进编辑模式，光标后面已经有标题和一个空行，比白纸好写。
pub fn create_file(
    guard: &ScopeGuard,
    dir_path: &str,
    file_name: &str,
    initial_content: Option<&str>,
) -> AppResult<String> {
    let raw_dir = dir_path.trim();
    if raw_dir.is_empty() {
        return Err(AppError::InvalidPath("目标文件夹不能为空".into()));
    }
    if is_unc_like(raw_dir) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC），请在资源管理器里直接操作".into(),
        ));
    }
    let dir = guard.check(Path::new(raw_dir))?;
    if !dir.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "{} 不是一个文件夹",
            dir.to_string_lossy()
        )));
    }

    let name = validate_single_file_name(file_name)?;
    let final_name = ensure_md_extension(&name);
    let target = dir.join(&final_name);
    // 再过一次 guard：`dir` 里可能有 junction / symlink 指向根外，
    // 只查父目录是不够的。
    let target = guard.check(&target)?;

    if target.exists() {
        return Err(AppError::Other(format!(
            "「{final_name}」已经存在了，换个名字吧"
        )));
    }

    let content = match initial_content {
        Some(c) => c.to_string(),
        None => {
            let stem = target
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "新笔记".to_string());
            format!("# {stem}\n\n")
        }
    };
    crate::doc_io::atomic_write(&target, content.as_bytes())?;
    Ok(display_path(&target))
}

/* ============================== 新建文件夹（R16-6） ============================== */

/// 新建文件夹的返回体。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreateDirResult {
    /// 新建文件夹的规范化绝对路径（前端拿去刷新/选中）
    pub path: String,
}

/// 在 `parent_dir` 下新建一个**空文件夹**（第十六轮 R16-6）。
///
/// ## 为什么不调 `ensure_md_extension`
///
/// 这是文件夹，不是笔记。`create_file` 那套「没后缀就补 `.md`」用在这里会
/// 建出 `第三章.md/` 这种离谱目录名 —— 用户输「第三章」想的是文件夹。
///
/// ## 为什么建完后树里可能看不到它
///
/// 侧栏的目录树是 `buildDirTree(files)` 从**扫描到的 Markdown 文件列表**
/// 反推出来的（`scanner.rs` 只收 `.md`），空文件夹天然不在里面。这是刻意的
/// 取舍：为了让空目录出现而去改扫描器，会让「1 万文件 < 2s」的性能基准和
/// 状态复杂度一起变差。所以前端建完提示的是「往里面新建或放入笔记后会在树中
/// 显示」，而不是假装它已经在树里了。
pub fn create_dir_in(
    guard: &ScopeGuard,
    parent_dir: &str,
    name: &str,
) -> AppResult<CreateDirResult> {
    let raw = parent_dir.trim();
    if raw.is_empty() {
        return Err(AppError::InvalidPath("父文件夹不能为空".into()));
    }
    if is_unc_like(raw) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC），请在资源管理器里直接操作".into(),
        ));
    }
    let parent = guard.check(Path::new(raw))?;
    if !parent.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "{} 不是一个文件夹",
            parent.to_string_lossy()
        )));
    }

    // 只校验文件名合法性，**绝不**补 `.md`
    let clean = validate_single_file_name(name)?;
    let target = parent.join(&clean);
    // 再过一次 guard：父目录里可能有 junction / symlink 指向根外
    guard.check(&target)?;

    if target.exists() {
        // 用 `Other` 而不是新加一个 `AlreadyExists` 变体：`create_file` 里撞名
        // 走的就是 `Other`（「「x.md」已经存在了，换个名字吧」），前端对
        // `other` 的处理路径已经磨好了；凭空多一个错误码，前端与 mock 都得
        // 跟着加分支，收益只是文案更精确一点。
        return Err(AppError::Other(format!("文件夹「{clean}」已经存在了")));
    }
    std::fs::create_dir(&target)?;
    Ok(CreateDirResult {
        path: display_path(&target),
    })
}

/* ============================== 重命名 ============================== */

/// 重命名结果（前端据此提示「同步迁移了 N 条批注」）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    pub old_path: String,
    pub new_path: String,
    pub migrated_anns: usize,
    pub migrated_progress: bool,
}

/// 在同目录内给文件改名，并把 SQLite 里挂在旧路径上的记录整体搬过去。
///
/// **只允许同目录改名**：文件名里出现分隔符已经在 [`validate_single_file_name`]
/// 被拒，所以这里不存在「悄悄移动到别的目录」的可能 —— 移动目录是另一个语义
/// （要不要跨根？要不要更新工作区索引？），本轮明确不做。
///
/// 大小写改名（`abc.md` → `Abc.md`）要放行：Windows 上 `target.exists()` 为真
/// 但两者其实是同一个文件，用 `path_key` 相等来区分。
pub fn rename_file(
    guard: &ScopeGuard,
    store: &mut Store,
    old_path: &str,
    new_name: &str,
) -> AppResult<RenameResult> {
    let raw = old_path.trim();
    if raw.is_empty() {
        return Err(AppError::InvalidPath("要改名的文件路径是空的".into()));
    }
    if is_unc_like(raw) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC），请在资源管理器里直接操作".into(),
        ));
    }
    let old = guard.check(Path::new(raw))?;
    if !old.is_file() {
        return Err(AppError::InvalidPath(format!(
            "{} 不是一个文件",
            old.to_string_lossy()
        )));
    }
    let parent = old
        .parent()
        .ok_or_else(|| AppError::InvalidPath("这个文件没有所在目录".into()))?
        .to_path_buf();

    let name = validate_single_file_name(new_name)?;
    let final_name = ensure_md_extension(&name);
    let target = parent.join(&final_name);
    // 这次 `check` **只用来验证**「解析后的真实路径仍在白名单内」（防 junction 逃逸），
    // 不能用它的返回值去做 rename：`guard.check` 内部会 `canonicalize`，
    // 而 canonicalize 在大小写不敏感的文件系统上会把 `Abc.md` 解回磁盘上的 `abc.md`，
    // 于是 `abc.md → Abc.md` 这种改名就变成了空操作（单测 `rename_allows_case_only_change`
    // 第一次跑就是这么红的）。所以要改的那条路径用**用户输入的大小写**。
    guard.check(&target)?;

    let old_str = display_path(&old);
    let new_str = display_path(&target);
    // 仅大小写不同时（`abc.md` → `Abc.md`）`path_key` 相等**只有前半段**：
    // `compare_key` 会把盘符大写、分隔符统一，但**不**统一文件名大小写 ——
    // 所以这里必须再 `.eq_ignore_ascii_case` 一次，否则 Windows 上
    // 「文件明明存在但那是我自己」会被当成撞名（单测 `rename_allows_case_only_change`）。
    let same_file = path_key(&old_str).eq_ignore_ascii_case(&path_key(&new_str));
    if target.exists() && !same_file {
        return Err(AppError::Other(format!(
            "「{final_name}」已经存在了，换个名字吧"
        )));
    }
    if old_str == new_str {
        return Ok(RenameResult {
            old_path: old_str.clone(),
            new_path: new_str,
            migrated_anns: 0,
            migrated_progress: false,
        });
    }

    std::fs::rename(&old, &target)?;
    // 磁盘改名成功之后才动数据库：反过来（先搬库再改名）一旦改名失败，
    // 库里的记录就指向一个不存在的文件，进度和批注都查不到了。
    let stats = store.rename_path_records(&old_str, &new_str)?;

    Ok(RenameResult {
        old_path: old_str,
        new_path: new_str,
        migrated_anns: stats.migrated_anns,
        migrated_progress: stats.migrated_progress,
    })
}

/* ============================== 移入回收站 ============================== */

/// 把**单个文件**移入系统回收站，返回它原来的绝对路径。
///
/// 不支持目录：本轮 F1 的边界就是单文件（见规格书 §4「禁止重命名/删除整个文件夹」）。
/// 也不主动删 SQLite 里的进度与批注 —— 用户可能去回收站还原，那时代码只需要
/// 重新打开就能看到原来的进度；反过来如果这里把记录清了，还原回来等于丢数据。
///
/// **例外是草稿**（第十六轮 R16-5）：草稿不是「这个文件的历史」，而是「这个文件
/// 还没存下来的改动」。文件都被扔掉了，草稿留着只会变成一条永远够不着的幽灵记录
/// （`draft_get` 只有打开该路径时才会调，而它已经打不开了），所以这里顺手清掉。
/// 调用方把 `store` 传成 `Some` 才会清，测试 / 无库场景可以传 `None`。
pub fn trash_file(guard: &ScopeGuard, store: Option<&mut Store>, path: &str) -> AppResult<String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err(AppError::InvalidPath("要删除的文件路径是空的".into()));
    }
    if is_unc_like(raw) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC），请在资源管理器里直接操作".into(),
        ));
    }
    let target = guard.check(Path::new(raw))?;
    if !target.is_file() {
        return Err(AppError::InvalidPath(
            "只支持把单个文件移入回收站，文件夹请用资源管理器".into(),
        ));
    }
    // `is_file()` 已经排除了「工作区根目录本身」，不需要再单独判一次。
    recycle_bin(&target)?;
    let shown = display_path(&target);
    // 回收站成功了才清草稿：反过来（先清后删）一旦回收失败，草稿就白丢了。
    // 清失败也不影响主流程（`let _ =`），草稿条最多多存在一次。
    if let Some(store) = store {
        let _ = store.draft_delete(&shown);
    }
    Ok(shown)
}

#[cfg(windows)]
fn recycle_bin(target: &Path) -> AppResult<()> {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FO_DELETE,
        SHFILEOPSTRUCTW,
    };

    let mut buf = encode_shfileop_double_nul(target)?;
    let flags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI;
    let mut op = SHFILEOPSTRUCTW {
        hwnd: Default::default(),
        wFunc: FO_DELETE,
        pFrom: PCWSTR(buf.as_mut_ptr()),
        pTo: PCWSTR::null(),
        fFlags: flags.0 as u16,
        fAnyOperationsAborted: Default::default(),
        hNameMappings: std::ptr::null_mut(),
        lpszProgressTitle: PCWSTR::null(),
    };
    // SAFETY: `op` 的所有指针要么是我们持有的 `buf`（在 `op` 之前声明，
    // 活得比这次调用久），要么是 null。`SHFileOperationW` 只读这些指针。
    let ret = unsafe { SHFileOperationW(&mut op) };
    if ret != 0 {
        return Err(AppError::Io(format!(
            "移入回收站失败（Win32 错误码 {ret}）"
        )));
    }
    if op.fAnyOperationsAborted.as_bool() {
        return Err(AppError::Io("移入回收站被取消了".to_string()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn recycle_bin(_target: &Path) -> AppResult<()> {
    // 明确拒绝，绝不降级成 `std::fs::remove_file` —— 硬删是不可撤销的，
    // 而用户在非 Windows 上点「移入回收站」期待的仍然是「还能找回来」。
    Err(AppError::InvalidPath(
        "当前平台不支持「移入回收站」，请在文件管理器里删除".into(),
    ))
}

/* ============================== 粘贴截图 ============================== */

/// 粘贴落盘的结果。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PastedImageResult {
    /// 图片的绝对路径（用于 `asset://` 授权与调试）
    pub abs_path: String,
    /// 可以直接写进 Markdown 的相对路径（带 `%20` 转义）
    pub rel_markdown_path: String,
}

/// MIME → 后缀。**只认位图**，`image/svg+xml` 一律拒绝。
///
/// SVG 是「能带 `<script>` 的 XML」，粘进笔记后如果被当图片渲染，
/// 等于给文档开了一条脚本通道；而用户的截图永远不会是 SVG。
fn image_ext_for_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        _ => None,
    }
}

/// 剥掉 `data:image/png;base64,` 前缀（用户从浏览器复制时常见）。
fn strip_data_url_prefix(raw: &str) -> &str {
    match raw.find("base64,") {
        Some(pos) => &raw[pos + "base64,".len()..],
        None => raw,
    }
}

/// `YYYYMMDD-HHmmss` 本地时间戳（与 `history.rs` 的 `format_local_ms` 同一套取值方式）。
fn now_stamp() -> String {
    let now = time::OffsetDateTime::now_local().unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day(),
        now.hour(),
        now.minute(),
        now.second()
    )
}

/// 把粘贴进来的 Base64 图片落到文档同级的 `assets/` 目录。
///
/// 返回的相对路径形如 `assets/笔记-20261126-180512.png`，前端直接拼
/// `![](assets/…)` 写进源码。重名时按 `-1`/`-2` 递增 —— 同一秒里粘两张图
/// 很常见（比如连拍），覆盖掉第一张是绝对不能接受的。
///
/// 注意 `asset_registry.allow_file` 的授权不在这里做：本模块不依赖
/// `AppHandle`（否则单测要伪造一整个 Tauri 应用），由命令层拿到
/// [`PastedImageResult::abs_path`] 之后自己放行。
pub fn save_pasted_image(
    guard: &ScopeGuard,
    doc_path: &str,
    mime: &str,
    data_base64: &str,
) -> AppResult<PastedImageResult> {
    save_pasted_image_at(guard, doc_path, mime, data_base64, &now_stamp())
}

/// [`save_pasted_image`] 的时钟注入口。
///
/// 时间戳从外面传进来而不是内部 `now()`，唯一目的就是**让「重名递增」可测**：
/// 真实调用里两次粘贴很可能跨过一秒，那样连粘贴两张也不会撞名，
/// 断言 `-1` 就成了靠运气（这一版第一次跑就是这么偶发失败、再跑又通过）。
/// 生产路径没有第二分支，只是把 `now_stamp()` 的结果透传。
fn save_pasted_image_at(
    guard: &ScopeGuard,
    doc_path: &str,
    mime: &str,
    data_base64: &str,
    stamp: &str,
) -> AppResult<PastedImageResult> {
    let raw_doc = doc_path.trim();
    if raw_doc.is_empty() {
        return Err(AppError::InvalidPath("当前文档路径是空的".into()));
    }
    if is_unc_like(raw_doc) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC），请在资源管理器里直接操作".into(),
        ));
    }
    let doc = guard.check(Path::new(raw_doc))?;
    if !doc.is_file() {
        return Err(AppError::InvalidPath(format!(
            "{} 不是一个文件",
            doc.to_string_lossy()
        )));
    }

    let ext = image_ext_for_mime(mime).ok_or_else(|| {
        AppError::InvalidPath(format!(
            "不支持粘贴这种格式的图片（{mime}）；支持 PNG / JPEG / WebP / GIF"
        ))
    })?;

    let payload = strip_data_url_prefix(data_base64);
    let bytes = crate::export::decode_base64(payload)?;
    if bytes.is_empty() {
        return Err(AppError::InvalidPath("粘贴的图片是空的".into()));
    }
    if bytes.len() > MAX_PASTE_IMAGE_BYTES {
        return Err(AppError::InvalidPath(format!(
            "图片超过 {} MB 上限，无法粘贴",
            MAX_PASTE_IMAGE_BYTES / 1024 / 1024
        )));
    }

    let parent = doc
        .parent()
        .ok_or_else(|| AppError::InvalidPath("这篇文档没有所在目录".into()))?
        .to_path_buf();
    let assets_dir = parent.join("assets");
    // 目录可能还不存在，`check` 对不存在的路径会走 canonicalize 的
    // 「取最近存在的祖先」分支，能正常返回规范化路径。
    let assets_dir = guard.check(&assets_dir)?;

    let doc_stem = doc
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let stem = sanitize_asset_stem(&doc_stem);

    let mut chosen: Option<PathBuf> = None;
    for attempt in 0..1000u32 {
        let candidate_name = if attempt == 0 {
            format!("{stem}-{stamp}.{ext}")
        } else {
            format!("{stem}-{stamp}-{attempt}.{ext}")
        };
        let candidate = assets_dir.join(&candidate_name);
        if !candidate.exists() {
            chosen = Some(candidate);
            break;
        }
    }
    let target =
        chosen.ok_or_else(|| AppError::Other("同一秒内同名图片太多了，请稍后重试".to_string()))?;

    let final_name = target
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| format!("{stem}-{stamp}.{ext}"));
    if !assets_dir.exists() {
        std::fs::create_dir_all(&assets_dir)?;
    }
    crate::doc_io::atomic_write(&target, &bytes)?;

    Ok(PastedImageResult {
        abs_path: display_path(&target),
        // 空格转 `%20`：Markdown 图片语法里带空格的路径必须转义，
        // 否则 `![](...)` 会在第一个空格处断开。
        rel_markdown_path: format!("assets/{}", final_name.replace(' ', "%20")),
    })
}

/* ============================== 测试 ============================== */

#[cfg(test)]
mod tests {
    use super::*;
    use crate::path_guard::ScopeGuard;
    use crate::store::Store;

    /// 建一个临时根目录 + 已把该根登记进去的 `ScopeGuard`。
    fn setup() -> (tempfile::TempDir, ScopeGuard) {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut guard = ScopeGuard::new();
        guard.add_root(dir.path().to_path_buf());
        (dir, guard)
    }

    #[test]
    fn file_name_validation_accepts_normal_names() {
        for ok in ["笔记", "复习笔记", "a", "a.md", "Week2_Redis", "笔记 v2"] {
            assert!(
                validate_single_file_name(ok).is_ok(),
                "{ok} 应该被接受：{:?}",
                validate_single_file_name(ok)
            );
        }
        // 首尾空白一律拒绝（见函数文档第 6 条），不是悄悄 trim ——
        // 用户看到的名字必须和盘上的一模一样。
        assert!(validate_single_file_name("  笔记  ").is_err());
        // 中间的空格是正常的
        assert_eq!(validate_single_file_name("笔记 v2").unwrap(), "笔记 v2");
    }

    #[test]
    fn file_name_validation_rejects_every_illegal_shape() {
        let cases: &[(&str, &str)] = &[
            ("", "空名字"),
            ("   ", "全空白"),
            (".", "点"),
            ("..", "双点"),
            ("a/b", "正斜杠"),
            (r"a\b", "反斜杠"),
            ("a:b", "冒号"),
            ("a*b", "星号"),
            ("a?b", "问号"),
            ("a\"b", "引号"),
            ("a<b", "小于号"),
            ("a>b", "大于号"),
            ("a|b", "竖线"),
            ("a\tb", "制表符"),
            ("a\nb", "换行"),
            (".md", "只有一个后缀"),
        ];
        for (raw, why) in cases {
            assert!(
                validate_single_file_name(raw).is_err(),
                "{why}（{raw:?}）应该被拒绝"
            );
        }
        // 保留设备名：带后缀也拦
        for raw in ["CON", "con.md", "NUL", "COM1", "lpt9.markdown"] {
            let err = validate_single_file_name(raw).unwrap_err();
            assert!(
                err.to_string().contains("保留"),
                "{raw} 应该报保留设备名，实际 {err}"
            );
        }
        // 尾随空格 / 尾随点（trim 之后中间的空格是允许的）
        for raw in ["a ", "a."] {
            assert!(
                validate_single_file_name(raw).is_err(),
                "{raw:?} 尾随空白/点应该被拒绝"
            );
        }
        // 超长
        assert!(validate_single_file_name(&"字".repeat(MAX_NAME_CHARS + 1)).is_err());
    }

    #[test]
    fn md_extension_is_appended_only_when_missing() {
        assert_eq!(ensure_md_extension("笔记"), "笔记.md");
        assert_eq!(ensure_md_extension("笔记.md"), "笔记.md");
        assert_eq!(ensure_md_extension("笔记.MARKDOWN"), "笔记.MARKDOWN");
        assert_eq!(ensure_md_extension("笔记.mkd"), "笔记.mkd");
        // 别的后缀是「补」不是「替换」—— 保留用户的命名意图
        assert_eq!(ensure_md_extension("笔记.txt"), "笔记.txt.md");
    }

    #[test]
    fn create_file_writes_skeleton_and_rejects_overwrite() {
        let (dir, guard) = setup();
        let root = dir.path().to_string_lossy().to_string();

        // 不传内容 → 默认骨架 `# <stem>\n\n`
        let created = create_file(&guard, &root, "新笔记", None).expect("create");
        assert!(created.ends_with("新笔记.md"), "实际返回 {created}");
        let body = std::fs::read_to_string(dir.path().join("新笔记.md")).expect("read");
        assert_eq!(body, "# 新笔记\n\n");

        // 同名再建必须报错，不能静默覆盖
        let err = create_file(&guard, &root, "新笔记", None).unwrap_err();
        assert!(err.to_string().contains("已经存在"), "实际 {err}");

        // 只输名字不带后缀 → 自动补 .md
        let created2 = create_file(&guard, &root, "第二篇", Some("# 自带内容\n")).expect("create2");
        assert!(created2.ends_with("第二篇.md"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("第二篇.md")).unwrap(),
            "# 自带内容\n"
        );
    }

    #[test]
    fn create_file_rejects_dirs_outside_the_scope() {
        let (dir, guard) = setup();
        let outside = tempfile::tempdir().expect("outside");
        let err = create_file(&guard, &outside.path().to_string_lossy(), "x", None).unwrap_err();
        assert_eq!(err.code(), "outside_workspace", "实际 {err}");
        // 根目录本身还在，没被上面的失败影响
        assert!(dir.path().is_dir());
    }

    #[test]
    fn rename_moves_file_and_migrates_database_rows() {
        let (dir, guard) = setup();
        let root = dir.path().join("旧名.md");
        std::fs::write(&root, "# 旧\n").expect("write");

        let mut store = Store::open_memory().expect("store");
        let old_str = display_path(&root);
        // 造三类记录：进度（带收藏）、批注、最近
        store
            .patch_progress(&old_str, Some(0.42), None, false, None, Some(true), 1000)
            .expect("progress");
        store
            .ann_insert(&crate::store::AnnotationRow {
                id: "a1".into(),
                path: old_str.clone(),
                exact: "旧".into(),
                prefix: String::new(),
                suffix: String::new(),
                start: 0,
                line_hint: 1,
                note: "笔记".into(),
                color: "yellow".into(),
                created_at: "2026-01-01 00:00:00".into(),
                updated_at: "2026-01-01 00:00:00".into(),
            })
            .expect("ann");
        store.recent_push("file", &old_str, 1000).expect("recent");

        let res = rename_file(&guard, &mut store, &old_str, "新名").expect("rename");
        assert!(res.new_path.ends_with("新名.md"), "实际 {}", res.new_path);
        assert_eq!(res.migrated_anns, 1);
        assert!(res.migrated_progress);
        assert!(!root.exists(), "旧文件应该已经不在");
        assert!(dir.path().join("新名.md").is_file());

        // 三张表都跟着搬走了，旧键一条不剩
        let rec = store
            .get_progress(&res.new_path)
            .expect("get")
            .expect("some");
        assert!((rec.ratio - 0.42).abs() < 1e-9);
        assert!(rec.starred, "收藏必须跟着搬走");
        assert!(store.get_progress(&old_str).unwrap().is_none());
        assert_eq!(store.ann_list(&res.new_path).unwrap().len(), 1);
        assert!(store.ann_list(&old_str).unwrap().is_empty());

        // 同目录重名必须报错
        std::fs::write(dir.path().join("占位.md"), "x").unwrap();
        let err = rename_file(&guard, &mut store, &res.new_path, "占位").unwrap_err();
        assert!(err.to_string().contains("已经存在"), "实际 {err}");
    }

    #[test]
    fn rename_allows_case_only_change() {
        let (dir, guard) = setup();
        let p = dir.path().join("abc.md");
        std::fs::write(&p, "# a\n").unwrap();
        let mut store = Store::open_memory().expect("store");
        let old_str = display_path(&p);
        let res = rename_file(&guard, &mut store, &old_str, "Abc").expect("case rename");
        assert!(res.new_path.ends_with("Abc.md"), "实际 {}", res.new_path);
    }

    #[test]
    fn shfileop_buffer_strips_verbatim_prefix_and_double_nuls() {
        let buf = encode_shfileop_double_nul(Path::new(r"\\?\D:\笔记\a.md")).expect("encode");
        let text = String::from_utf16_lossy(&buf[..buf.len() - 2]);
        assert_eq!(text, r"D:\笔记\a.md", "必须剥掉 \\\\?\\ 前缀");
        assert_eq!(buf.len(), text.encode_utf16().count() + 2);
        assert_eq!(&buf[buf.len() - 2..], &[0u16, 0u16], "结尾必须是两个 NUL");
        // 空路径直接报错，而不是 encode 出一个只有两个 NUL 的缓冲
        assert!(encode_shfileop_double_nul(Path::new("")).is_err());
    }

    #[test]
    fn trash_file_refuses_directories_and_outside_paths() {
        let (dir, guard) = setup();
        let sub = dir.path().join("子目录");
        std::fs::create_dir_all(&sub).unwrap();
        let err = trash_file(&guard, None, &display_path(&sub)).unwrap_err();
        assert!(
            err.to_string().contains("单个文件"),
            "目录必须被拒绝，实际 {err}"
        );

        let outside = tempfile::tempdir().expect("outside");
        let f = outside.path().join("x.md");
        std::fs::write(&f, "x").unwrap();
        let err = trash_file(&guard, None, &display_path(&f)).unwrap_err();
        assert_eq!(err.code(), "outside_workspace", "实际 {err}");
        // 关键：拒绝之后文件还在（绝不能被硬删）
        assert!(f.is_file(), "拒绝的路径必须原样保留");
    }

    /// 回收站成功后必须顺手清掉草稿（第十六轮 R16-5 联动）。
    ///
    /// 这个断言只能在**真磁盘**上做（`recycle_bin` 走 `SHFileOperationW`），
    /// 所以它同时验证了「文件真的没了」和「草稿真的没了」两件事。
    #[test]
    fn trash_file_clears_draft_after_recycle() {
        let (dir, guard) = setup();
        let f = dir.path().join("要扔掉的.md");
        std::fs::write(&f, "# x\n").unwrap();
        let shown = display_path(&f);
        let mut store = Store::open_memory().expect("store");
        store
            .draft_save(&shown, "还没存下来的改动", 1, "h", 10)
            .expect("seed draft");
        assert!(store.draft_get(&shown).expect("get").is_some());

        trash_file(&guard, Some(&mut store), &shown).expect("trash");
        assert!(!f.exists(), "文件必须已经进回收站");
        assert!(
            store.draft_get(&shown).expect("get2").is_none(),
            "文件都扔了，草稿不能留成幽灵记录"
        );
    }

    #[test]
    fn paste_image_rejects_svg_and_oversize() {
        let (dir, guard) = setup();
        let doc = dir.path().join("笔记.md");
        std::fs::write(&doc, "# 笔记\n").unwrap();
        let doc_str = display_path(&doc);

        // SVG 必须拒（脚本注入通道）
        let err = save_pasted_image(&guard, &doc_str, "image/svg+xml", "PHN2Zy8+").unwrap_err();
        assert!(err.to_string().contains("不支持粘贴"), "实际 {err}");

        // 超过 10 MiB 必须拒（用 4/3 比例的 base64 造一个刚好超限的）
        let big = "A".repeat((MAX_PASTE_IMAGE_BYTES / 3 + 8) * 4);
        let err = save_pasted_image(&guard, &doc_str, "image/png", &big).unwrap_err();
        assert!(!err.to_string().is_empty());
    }

    #[test]
    fn paste_image_writes_into_assets_with_increasing_suffix() {
        let (dir, guard) = setup();
        let doc = dir.path().join("我的 笔记.md");
        std::fs::write(&doc, "# 笔记\n").unwrap();
        let doc_str = display_path(&doc);

        // 1×1 透明 PNG 的 base64
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
        // 时间戳固定住：真跑两次可能跨秒，那样连粘两张不会撞名，
        // 「-1 递增」就变成了靠运气（第一次跑就这么偶发红过一次）。
        let stamp = "20260101-000000";
        let first = save_pasted_image_at(&guard, &doc_str, "image/png", png, stamp).expect("first");
        assert!(first.rel_markdown_path.starts_with("assets/"));
        assert!(first.rel_markdown_path.ends_with(".png"));
        // 文档名里的空格被压成 `-`，而不是留在文件名里
        assert!(
            first.rel_markdown_path.contains("我的-笔记-"),
            "实际 {}",
            first.rel_markdown_path
        );
        assert!(!first.rel_markdown_path.contains(' '));
        let abs = Path::new(&first.abs_path);
        assert!(abs.is_file(), "图片应该真的落盘了：{}", first.abs_path);
        // 断言「真的是 PNG」而不是「正好 N 字节」：字节数跟着 base64 样例走，
        // 换个样例就要改断言，而 PNG 签名（`89 50 4E 47 0D 0A 1A 0A`）是稳定的。
        let bytes = std::fs::read(abs).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n", "落盘的必须是一张真 PNG");
        let png_len = bytes.len();
        assert!(png_len > 8, "PNG 只有 {png_len} 字节，太短了");

        // 同一时间戳再粘一张 → 追加 `-1`
        let second =
            save_pasted_image_at(&guard, &doc_str, "image/png", png, stamp).expect("second");
        assert_ne!(first.rel_markdown_path, second.rel_markdown_path);
        assert!(
            second.rel_markdown_path.contains("-1.png"),
            "重名要递增，实际 {}",
            second.rel_markdown_path
        );

        // data URL 前缀也要能吃
        let with_prefix = format!("data:image/png;base64,{png}");
        let third = save_pasted_image(&guard, &doc_str, "image/png", &with_prefix).expect("third");
        assert!(Path::new(&third.abs_path).is_file());
    }

    #[test]
    fn sanitize_stem_keeps_only_safe_characters() {
        assert_eq!(sanitize_asset_stem("我的笔记"), "我的笔记");
        assert_eq!(sanitize_asset_stem("Week2 Redis"), "Week2-Redis");
        assert_eq!(sanitize_asset_stem("《笔记》"), "笔记");
        assert_eq!(sanitize_asset_stem("a/b:c"), "abc");
        assert_eq!(sanitize_asset_stem("---"), "image");
        assert_eq!(sanitize_asset_stem(""), "image");
    }

    /* ------------------- 新建文件夹（第十六轮 R16-6） ------------------- */

    /// 正常建目录：真的落盘、**不补 `.md`**、返回的是规范化绝对路径。
    #[test]
    fn create_dir_creates_plain_folder_without_md_suffix() {
        let (dir, guard) = setup();
        let root = display_path(dir.path());
        let res = create_dir_in(&guard, &root, "第三章").expect("create dir");
        assert!(res.path.ends_with("/第三章"), "实际返回 {}", res.path);
        assert!(
            !res.path.ends_with(".md") && !res.path.ends_with(".md/"),
            "文件夹绝不能补 .md 后缀，实际 {}",
            res.path
        );
        let on_disk = dir.path().join("第三章");
        assert!(on_disk.is_dir(), "磁盘上必须真的建出来了");
        assert!(!on_disk.is_file());
    }

    /// 同名文件夹 / 同名文件都要拒，而且**不能**破坏原有内容。
    #[test]
    fn create_dir_rejects_existing_folder_and_file() {
        let (dir, guard) = setup();
        let root = display_path(dir.path());

        std::fs::create_dir(dir.path().join("已有目录")).unwrap();
        let err = create_dir_in(&guard, &root, "已有目录").unwrap_err();
        assert!(err.to_string().contains("已经存在"), "实际 {err}");

        // 同名**文件**也必须拒：否则 `create_dir` 只会得到一张系统级的
        // 「已存在」错误，文案对用户毫无信息量。
        std::fs::write(dir.path().join("占位"), "x").unwrap();
        let err = create_dir_in(&guard, &root, "占位").unwrap_err();
        assert!(err.to_string().contains("已经存在"), "实际 {err}");
        // 原文件内容没被动过
        assert_eq!(
            std::fs::read_to_string(dir.path().join("占位")).unwrap(),
            "x"
        );
    }

    /// 越界目录 / UNC 路径都要在碰磁盘之前被拒。
    #[test]
    fn create_dir_rejects_outside_and_unc() {
        let (_dir, guard) = setup();
        let outside = tempfile::tempdir().expect("outside");
        let err = create_dir_in(&guard, &display_path(outside.path()), "x").unwrap_err();
        assert_eq!(err.code(), "outside_workspace", "实际 {err}");

        let err = create_dir_in(&guard, r"\\server\share", "x").unwrap_err();
        assert!(
            err.to_string().contains("UNC") || err.to_string().contains("网络路径"),
            "实际 {err}"
        );

        // 父路径本身是个文件 → 「不是一个文件夹」
        let (dir2, guard2) = setup();
        let f = dir2.path().join("其实是文件.md");
        std::fs::write(&f, "# x\n").unwrap();
        let err = create_dir_in(&guard2, &display_path(&f), "子目录").unwrap_err();
        assert!(err.to_string().contains("不是一个文件夹"), "实际 {err}");
    }

    /// 非法名字一律拒（保留设备名、含分隔符、`..`、空）。
    #[test]
    fn create_dir_rejects_illegal_names() {
        let (dir, guard) = setup();
        let root = display_path(dir.path());
        for bad in ["", "   ", "..", "a/b", r"a\b", "CON", "NUL.md", "a*b"] {
            if let Ok(res) = create_dir_in(&guard, &root, bad) {
                panic!("{bad:?} 应该被拒绝，却建出了 {}", res.path);
            }
        }
        // 一个合法的名字仍然能过（证明上面拒绝不是「全都拒」）
        assert!(create_dir_in(&guard, &root, "合法的名字").is_ok());
    }
}
