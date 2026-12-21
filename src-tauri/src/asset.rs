//! asset 协议：把工作区内的图片喂给 `<img>`（P0-2）。
//!
//! 相对路径图片要能显示，必须满足两个条件：
//! 1. 前端把绝对路径过一遍 `convertFileSrc` 转成 `http://asset.localhost/<编码后的绝对路径>`；
//! 2. 后端在**每次请求**时判断这个路径是否被允许。
//!
//! # 为什么不用 Tauri 内置的 asset 协议（必须看）
//!
//! Tauri 内置的 asset 协议靠 `Scope`（一份 glob 模式列表）授权，而这个 `Scope` 有两个
//! 致命局限：
//!
//! 1. **没有「取消放行」的 API**。只有 `allow_directory` / `forbid_directory`，没有
//!    `unforbid` / `unallow`；
//! 2. **禁止永远优先**。`tauri::scope::fs::Scope::is_allowed` 的实现是
//!    `if forbidden { false } else { ...allowed... }`。
//!
//! 两条合起来意味着：任何目录只要被 `forbid_directory` 过一次，**本进程内就永久不可读**。
//! 而 `workspace_switch` 的正常流程恰恰是「先收回旧根，再放行新根」——当新旧工作区有
//! 公共目录时（启动时恢复工作区也会走同一条路），同一个目录会被先 forbid 再 allow，
//! 结果就是**所有图片永久 403**。这不是配置问题，是那套 API 表达不了「可撤销」。
//!
//! # 现在的做法
//!
//! 自己注册同名 `asset` 协议覆盖内置实现（Tauri 在
//! `manager/webview.rs` 里先遍历用户注册的协议并记进 `registered_scheme_protocols`，
//! 之后 `if !registered_scheme_protocols.contains("asset")` 才装内置的那份）。
//! 每次请求实时问两处：
//!
//! - `path_guard::ScopeGuard`：用户真正打开的根目录 / 单文件（**权威边界**）；
//! - 本模块的 `EXTRA`：为了「单文件只读浏览模式」临时放行过的目录（见 `allow_dir`）；
//! - 本模块的 `EXTRA_TREE`：同上，但允许浅层子目录（见 `allow_subtree`）。
//!
//! 三者都是普通集合，放行和收回都只是增删元素，**天然可撤销**，不存在污染。

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::{OnceLock, RwLock};

use tauri::http::{header, Request, Response, StatusCode};
use tauri::Manager;

use crate::error::AppResult;
use crate::state::AppState;

/* ----------------------------- 额外放行集合 ----------------------------- */

/// 除 `ScopeGuard` 之外额外允许读取的路径（目录或单文件）。
///
/// 存在的原因：`tree_list_path` 允许用户在**工作区之外**浅层浏览一个目录（单文件只读
/// 浏览模式），此时那个目录并不在 `ScopeGuard` 里，但同目录的兄弟图片理应能看。
///
/// 用普通 `HashSet` 而不是 Tauri 的 glob scope，就是为了能真正撤销。
fn extra() -> &'static RwLock<HashSet<String>> {
    static EXTRA: OnceLock<RwLock<HashSet<String>>> = OnceLock::new();
    EXTRA.get_or_init(|| RwLock::new(HashSet::new()))
}

/// 归一化成可比较的键：分隔符统一成 `/`、Windows 下小写。
///
/// **盘符根要保住那个斜杠**：`D:\` 直接 `trim_end_matches('/')` 会变成 `"d:"`，
/// 于是它和「任何以 `d:` 开头的相对名字」在字符串层面无法区分。统一成 `"d:/"`
/// 之后，[`entry_base`] 再把比较用的形式还原成 `"d:"`，两种写法都能正确处理。
fn key_of(p: &Path) -> String {
    let mut s = p.to_string_lossy().replace('\\', "/");
    while s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    if cfg!(windows) {
        s = s.to_lowercase();
    }
    // 盘符根（`d:` / `d:/`）：补回收尾斜杠，避免和相对路径前缀混淆
    if s.len() == 2 && s.ends_with(':') {
        s.push('/');
    }
    s
}

/// 比较时用的条目基名：去掉 [`key_of`] 给盘符根补的那条收尾斜杠。
///
/// 三个匹配函数（`under` / `direct_child` / `within_depth`）都用它，这样
/// 「登记 `d:/`、查询 `d:/a.png`」和「登记 `d:`、查询 `d:/a.png`」结论一致。
fn entry_base(entry: &str) -> &str {
    entry.strip_suffix('/').unwrap_or(entry)
}

/// `path` 是否等于 `entry` 或位于 `entry` 之内（**任意深度**）。
///
/// 只用于「收回权限时连带清理后代条目」，不用于放行判定：放行必须是直接子级，
/// 见 `direct_child`。
fn under(path_key: &str, entry_key: &str) -> bool {
    let entry = entry_base(entry_key);
    if path_key == entry {
        return true;
    }
    path_key
        .strip_prefix(entry)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// `path` 是否等于 `entry`，或恰好是 `entry` 的**直接子级**（不递归）。
///
/// `allow_dir(父目录)` 只应该放行「父目录 + 一层文件名」，多一层就拒绝：
/// 否则放行一个目录等于放行整棵子树，和 `allow_dir` 的契约不符（
/// `file_allow_standalone` 只想要「同目录的兄弟图片」）。
///
/// 对 `allow_file` 登记的精确文件条目，这里退化成「完全相同」判断。
fn direct_child(path_key: &str, entry_key: &str) -> bool {
    let entry = entry_base(entry_key);
    if path_key == entry {
        return true;
    }
    match path_key.strip_prefix(entry) {
        Some(rest) => match rest.strip_prefix('/') {
            Some(leaf) => !leaf.is_empty() && !leaf.contains('/'),
            None => false,
        },
        None => false,
    }
}

/// `allow_subtree` 登记的目录，向下最多放行几层。
///
/// 3 层够覆盖实际写法：`图片/a.png`、`assets/img/a.png`、`static/i/x/a.png`。
/// 不设成无穷的原因是这条通道服务于「双击打开单个 md」，万一那篇 md 就在
/// `D:\` 根上，无穷深度等于把整个盘交给 `asset://` 读。
const EXTRA_TREE_DEPTH: usize = 3;

/// 允许通过 `asset://` 服务出去的**资源后缀白名单**（第三轮审计 P0-1）。
///
/// 为什么必须白名单而不是黑名单：放行的是「这篇文档自己所在的目录及其浅层子目录」，
/// 用户很可能在桌面或文档目录里同时放着 `.env`、`id_rsa`、`cookies.sqlite`、
/// `config.json` —— 黑名单永远列不完（新的敏感文件类型层出不穷，且敏感内容常常
/// 根本不用扩展名，比如 `id_rsa`、`.npmrc`）。这里的契约是「asset 协议只服务于
/// `<img>` / `<video>` / `@font-face` 会加载的东西」，超出这个范围一律 403。
///
/// 注意：这是**第二道**闸门。第一道是作用域（`ScopeGuard` + `EXTRA`/`EXTRA_TREE`），
/// 已经挡住了目录外的一切；这一道再挡住「同一目录里的非媒体文件」。
const ALLOWED_EXTS: &[&str] = &[
    // 位图 / 矢量图 / 图标
    "png", "jpg", "jpeg", "jfif", "pjpeg", "pjp", "gif", "webp", "avif", "bmp", "ico", "svg",
    "svgz", "tif", "tiff", "heic", "heif", "apng", // 音视频
    "mp3", "wav", "ogg", "oga", "m4a", "flac", "aac", "opus", "mp4", "m4v", "webm", "ogv", "mov",
    "mkv", // 字体
    "woff", "woff2", "ttf", "otf", "eot",
];

/// 后缀是否在资源白名单内（大小写不敏感）。
///
/// **没有扩展名的文件一律拒绝**：`id_rsa`、`.npmrc`、`Dockerfile` 都是这类，
/// 而它们恰恰是最敏感的那批。
fn has_allowed_ext(path: &Path) -> bool {
    let Some(ext) = path.extension() else {
        return false;
    };
    let ext = ext.to_string_lossy().to_lowercase();
    ALLOWED_EXTS.contains(&ext.as_str())
}

/// 文件名是否以 `.` 开头（隐藏文件，如 `.env` / `.git-credentials`）。
///
/// 即便将来有人往白名单里塞了某个扩展名，隐藏文件也不该被服务出去。
fn is_hidden_file(path: &Path) -> bool {
    path.file_name()
        .map(|n| n.to_string_lossy().starts_with('.'))
        .unwrap_or(false)
}

/// 祖先目录里是否有「不该被穿透」的（`.git` / `.ssh` / `.aws` 这类）。
///
/// 第四轮审计 P2-1：`is_hidden_file` 只看**文件名**，于是
/// `D:\笔记\.git\objects\ab\cd.png` 这种路径能一路走到 `content_allowed` ——
/// 文件名 `cd.png` 不隐藏、后缀在白名单里，就放行了。虽然 `.git` 里放
/// `.png` 的概率不高，但用户完全可能把截图存进 `.ssh` 同级的小目录，而
/// 「隐藏目录等同私有」是更可辩护的默认值：编辑器/文件管理器默认也都不显示它们。
///
/// 只查**路径中间**的段，不查文件名本身（文件名由 [`is_hidden_file`] 管）。
fn has_hidden_ancestor(path: &Path) -> bool {
    let mut cur = path.parent();
    while let Some(dir) = cur {
        let hidden = dir
            .file_name()
            .map(|n| n.to_string_lossy().starts_with('.'))
            .unwrap_or(false);
        if hidden {
            return true;
        }
        cur = dir.parent();
    }
    false
}

/// 判断一个已 canonicalize 的路径**内容层面**是否允许被 asset 协议服务。
fn content_allowed(path: &Path) -> bool {
    has_allowed_ext(path) && !is_hidden_file(path) && !has_hidden_ancestor(path)
}

/// 这个文件是不是 SVG（决定要不要加 `CSP: sandbox`）。
///
/// 第四轮审计 P2-1：SVG 是**可执行**的 —— 里面的 `<script>` 在顶级导航下会跑，
/// 而 `asset://` 是同源加载的，脚本能拿到 `window.__TAURI_INTERNALS__` 去
/// 调命令。我们只把它当 `<img src>` 用（`<img>` 里的 SVG 不执行脚本），
/// 但用户完全可以直接在地址栏打开那个 URL。加 `CSP: sandbox` 让浏览器
/// 把它当成唯一的 opaque origin 文档，脚本/表单/顶层导航全禁掉 ——
/// `<img>` 渲染不受影响（位图化本来就不跑脚本）。
fn is_svg(path: &Path) -> bool {
    path.extension()
        .map(|e| {
            let e = e.to_string_lossy().to_lowercase();
            e == "svg" || e == "svgz"
        })
        .unwrap_or(false)
}

/// `allow_subtree` 登记的目录键（**递归**放行，与 `EXTRA` 的直接子级相反）。
fn extra_tree() -> &'static RwLock<HashSet<String>> {
    static TREE: OnceLock<RwLock<HashSet<String>>> = OnceLock::new();
    TREE.get_or_init(|| RwLock::new(HashSet::new()))
}

/// `path_key` 是否在 `entry_key` 之下，且深度不超过 `max_depth` 层。
///
/// 与 `under` 的区别：`under` 任意深度（只用于连带清理），这里要卡层数。
fn within_depth(path_key: &str, entry_key: &str, max_depth: usize) -> bool {
    let entry = entry_base(entry_key);
    let Some(rest) = path_key.strip_prefix(entry) else {
        return false;
    };
    let Some(rest) = rest.strip_prefix('/') else {
        // 与 `entry_key` 完全相同（就是这个目录本身）：目录不会被服务，不算「在里面」
        return false;
    };
    !rest.is_empty() && rest.matches('/').count() < max_depth
}

/// 登记一个额外可读的目录：**只覆盖它的直接子文件**，不含子目录。
///
/// 入口强制 `canonicalize`（第三轮审计 P0-1）：调用方传进来的可能是 `D:\a\..\b`、
/// 短路径（`PROGRA~1`）或带符号链接的路径。登记非规范形式会让之后的 `key_of`
/// 比对与 `deny_dir` 收回都对不上号 —— 放行的是 `d:/a/../b`，收回时拿到的是
/// `d:/b`，于是权限永远收不回来。canonicalize 失败（路径不存在）就不登记。
fn allow_dir_key(dir: &Path) {
    let Ok(canon) = crate::path_guard::canonicalize(dir) else {
        return;
    };
    if let Ok(mut set) = extra().write() {
        set.insert(key_of(&canon));
    }
}

/// 登记一个额外可读的目录，**连带它下面 `EXTRA_TREE_DEPTH` 层内的文件**。
///
/// 为什么需要比 `allow_dir` 更宽：单文件只读浏览模式下，文档常把图片放在
/// 自己的子目录里（`![](./图片/像素.png)`）。只放行同级时这类文档的图片全是
/// 破图——第二轮审计的 release 驱动就是这么抓到的。
///
/// 为什么仍然有界：放行的是「这篇文档自己所在的目录」及其浅层子目录，
/// 文档里写 `../../secrets/x.png` 依旧越不出去，因为比对的是 `within_depth`。
/// 再叠上 [`content_allowed`] 的媒体后缀白名单，即便同目录下有 `.env` 也读不到。
///
/// 入口同样强制 `canonicalize`，理由见 [`allow_dir_key`]。
pub fn allow_subtree(_app: &tauri::AppHandle, dir: &Path) {
    let Ok(canon) = crate::path_guard::canonicalize(dir) else {
        return;
    };
    if let Ok(mut set) = extra_tree().write() {
        set.insert(key_of(&canon));
    }
}

/// 登记一个额外可读的单文件。
fn allow_file_key(file: &Path) {
    let Ok(canon) = crate::path_guard::canonicalize(file) else {
        return;
    };
    if let Ok(mut set) = extra().write() {
        set.insert(key_of(&canon));
    }
}

/// 登记一个额外可读的目录（只放行**直接子文件**，非递归）。
///
/// `_app` 保留是为了调用点不必改动，也与将来可能重新引入的框架级开关保持一致的签名。
pub fn allow_dir(_app: &tauri::AppHandle, dir: &Path) {
    allow_dir_key(dir);
}

/// 登记一个额外可读的单文件。
pub fn allow_file(_app: &tauri::AppHandle, file: &Path) {
    allow_file_key(file);
}

/// 收回一个**单文件**的额外读取权限（不动它所在的目录）。
///
/// 与 [`deny_dir`] 分开是为了「同目录还有别的独立文件在用」的场景：关掉
/// `a.md` 时只该收回 `a.md` 自己的条目，父目录的授权留给 `b.md`。
pub fn deny_file(_app: &tauri::AppHandle, file: &Path) {
    let key = key_of(file);
    if let Ok(mut set) = extra().write() {
        set.remove(&key);
    }
}

/// 只收回**这一个目录键**，不碰它下面单独登记过的子目录。
///
/// 第四轮审计 P1-2：`deny_dir` 的级联清理是给「移除工作区根」准备的 ——
/// 移除 `D:\笔记` 时，之前单独放行过的 `D:\笔记\子目录` 也该一起失效。
/// 但「关掉一个单独打开的文件」是另一回事：同时打开 `dir\sub\a.md` 与
/// `dir\b.md` 时，关掉 `b.md` 会连带 `deny_dir(dir)`，而级联会把
/// `extra_tree` 里的 `dir\sub` 一起清掉 —— 还开着的 `a.md` 立刻全部破图。
///
/// 所以拆开：**移除根**走级联版 [`deny_dir`]，**关单个文件**走这个精确版。
pub fn deny_dir_exact(_app: &tauri::AppHandle, dir: &Path) {
    let key = key_of(dir);
    if let Ok(mut set) = extra().write() {
        set.remove(&key);
    }
    if let Ok(mut set) = extra_tree().write() {
        set.remove(&key);
    }
}

/// 收回一个目录（或单文件）的额外读取权限。
///
/// 只是从集合里删掉，**不会**像 Tauri 的 `forbid_*` 那样留下永久禁止记录，
/// 所以同一个目录之后被重新打开时能立刻恢复。
///
/// 级联清理（第三轮审计 P0-1）：`extra_tree` 里登记的是**目录**，但它放行的是
/// 整棵浅层子树。只 `remove(&key)` 会把「这个目录自己」删掉，可如果之前还单独
/// 登记过它的子目录（例如先开 `D:\笔记`、再开 `D:\笔记\子目录`），那条子目录
/// 条目会留下来继续放行 —— 移除根之后图片还能读，就是这条漏的。
/// 所以两个集合都用 `under` 级联清。
///
/// **只用于「移除工作区根」这类真正的整体退出**。关掉一个单独打开的文件要用
/// [`deny_dir_exact`]，否则会把兄弟文档的子目录授权一起误删（第四轮审计 P1-2）。
pub fn deny_dir(_app: &tauri::AppHandle, dir: &Path) {
    let key = key_of(dir);
    if let Ok(mut set) = extra().write() {
        set.remove(&key);
        // 同时清掉它下面残留的精确文件条目（`allow_file` 登记的）
        set.retain(|e| !under(e, &key));
    }
    if let Ok(mut set) = extra_tree().write() {
        set.remove(&key);
        // 同上：子目录条目也要一起清，否则移除根之后它仍在放行
        set.retain(|e| !under(e, &key));
    }
}

/// 该路径是否在额外放行集合里（诊断 + 单测用）。
///
/// 直接子级判定：登记的是目录时只放行它**直接包含**的文件，不递归。
pub fn is_extra_allowed(path: &Path) -> bool {
    let path_key = key_of(path);
    let direct = match extra().read() {
        Ok(set) => set.iter().any(|e| direct_child(&path_key, e)),
        Err(_) => false,
    };
    if direct {
        return true;
    }
    match extra_tree().read() {
        Ok(set) => set
            .iter()
            .any(|e| within_depth(&path_key, e, EXTRA_TREE_DEPTH)),
        Err(_) => false,
    }
}

/// 清空额外放行集合（测试用）。
#[cfg(test)]
pub fn clear_extra() {
    if let Ok(mut set) = extra().write() {
        set.clear();
    }
    if let Ok(mut set) = extra_tree().write() {
        set.clear();
    }
}

/* ------------------------------- 协议处理 ------------------------------- */

/// 百分号解码。只处理 `%XX`，非法序列原样保留（与浏览器的宽松行为一致）。
fn percent_decode(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 判断一个请求路径是否被允许读取；允许时返回规整化后的真实路径。
///
/// 先走 `ScopeGuard`（权威边界），再走额外放行集合。
///
/// 安全要点（P0）：**任何**候选路径都必须先 `canonicalize()`，并且只用
/// canonical 结果去比对白名单；返回的也永远是 canonical 路径。
/// 早期版本在额外放行这条分支上直接返回 `raw`，于是「允许目录里的一个
/// 符号链接/junction」可以指向目录之外仍然被照原样服务出去 —— 逃逸。
fn resolve_allowed(state: &AppState, raw: &Path) -> Option<PathBuf> {
    // 1. 权威边界：工作区根目录 / 单文件白名单（`check` 内部已 canonicalize）
    if let Ok(canon) = state.with_scope(|g| g.check(raw)) {
        return Some(canon);
    }
    // 2. 额外放行（单文件只读浏览模式等）。
    //    必须 canonicalize 之后再判定，否则 symlink/junction 能逃出放行目录。
    let canon = crate::path_guard::canonicalize(raw).ok()?;
    if canon.is_file() && is_extra_allowed(&canon) {
        return Some(canon);
    }
    None
}

/// 把 URL 的 path 段解成「磁盘上的真实路径字符串」。
///
/// **为什么不能只写 `path.strip_prefix('/')`**（v3.2 跨平台移植的致命坑）：
///
/// - Windows 下 `convertFileSrc("D:\\notes\\a.png")` 编出来是
///   `http://asset.localhost/D%3A%2Fnotes%2Fa.png` —— 开头的 `/` 是 URL
///   的根，去掉它得到 `D:/notes/a.png`，正好是绝对路径。
/// - POSIX（Android/Linux/macOS）下真实路径本身就**以 `/` 开头**，
///   同一个函数编出来是 `http://asset.localhost/%2Fstorage%2Femulated%2F0%2Fa.png`
///   （浏览器会把 `//` 折叠成一个，所以会多一层编码）。此时若照样
///   `strip_prefix('/')`，得到的是 `storage/emulated/0/a.png` —— 变成
///   相对路径，`canonicalize` 会相对进程当前目录去解析，`ScopeGuard`
///   必然判定「越界」，**所有本地图片一律 403**。
///
/// 所以：解码之后如果本来就不以 `/` 开头，说明剥掉的那个 `/` 是平台
/// 路径自己的根，要补回去。Windows 上解码结果以盘符开头（`D:`），
/// 前缀条件不成立，行为与旧实现完全一致（桌面零回归）。
///
/// 百分号解码只做一次：`%2F` → `/` 之后已经能区分「原来的根」与「编码
/// 进来的分隔符」，再补就直接命中这个分支。
fn decode_request_path(raw_uri_path: &str) -> String {
    let stripped = raw_uri_path.strip_prefix('/').unwrap_or(raw_uri_path);
    let decoded = percent_decode(stripped.as_bytes());
    // 只有「解码后不是绝对路径」才需要把 URL 根补回去。
    // Windows 盘符（`C:`）不以 `/` 开头但这本来就是绝对路径，
    // 所以判据同时要看「是否以 `/` 开头」和「是不是盘符形态」。
    let looks_posix_absolute = decoded.starts_with('/');
    let looks_drive_letter = {
        let b = decoded.as_bytes();
        b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
    };
    if looks_posix_absolute || looks_drive_letter {
        return decoded;
    }
    // 走到这里有两种可能：
    //   1) POSIX 绝对路径被 `strip_prefix('/')` 削掉了根（要补回来）；
    //   2) 真的是相对路径（`..` 穿越、畸形输入）—— 补一个根出来也
    //      不会被放行，后面的 `..` 检查与 `ScopeGuard` 仍然会拦。
    format!("/{decoded}")
}

/// `asset://` / `http://asset.localhost/` 的处理器。
///
/// 由 `lib.rs` 用 `register_uri_scheme_protocol("asset", ...)` 注册，**覆盖**内置实现。
pub fn serve<R: tauri::Runtime>(
    ctx: tauri::UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let path = request.uri().path();
    let decoded = decode_request_path(path);

    // CORS 收紧（第三轮审计 P0-1）：原来一律回 `Access-Control-Allow-Origin: *`，
    // 意味着任何页面（包括用户在应用里点开的外部网页，或者被注入的 iframe）都能
    // 直接 `fetch('http://asset.localhost/D:/...')` 把本地文件读走。
    //
    // 这里只回显「可信的 Tauri 自身来源」：打包后是 `http://tauri.localhost`，
    // dev 下是 `http://localhost:1420`，Linux/macOS 是 `tauri://localhost`。
    // 其它来源不回这个头 —— 浏览器据此拒绝跨源读取。注意这**不是**授权判定
    // （授权在前面两步），只是不让别的源借道读取。
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let allow_origin = if is_trusted_origin(origin) {
        origin.to_string()
    } else {
        String::new()
    };
    let cors = |mut b: tauri::http::response::Builder| {
        if !allow_origin.is_empty() {
            b = b.header(header::ACCESS_CONTROL_ALLOW_ORIGIN, allow_origin.as_str());
        }
        // 私有缓存 + 不允许被其它源带 cookie 复用
        b.header(header::ACCESS_CONTROL_ALLOW_CREDENTIALS, "false")
            .header(header::VARY, "Origin")
    };

    let bad = |code: StatusCode| {
        cors(Response::builder().status(code))
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()))
    };

    // 防目录穿越：`convertFileSrc` 编出来的是绝对路径，正常不该出现 `..`
    let requested = PathBuf::from(&decoded);
    if requested
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        log::error!("asset 协议拒绝了包含 `..` 的路径：{decoded}");
        return bad(StatusCode::FORBIDDEN);
    }

    let state = ctx.app_handle().state::<AppState>();
    let Some(real) = resolve_allowed(&state, &requested) else {
        log::error!("asset 协议拒绝了作用域外的路径：{decoded}");
        return bad(StatusCode::FORBIDDEN);
    };

    // 第二道闸门（第三轮审计 P0-1）：即便是作用域内的文件，也必须是「资源」。
    //
    // 单文件模式打开桌面上的笔记后，作用域会放行整层目录；这一道把
    // `.env` / `id_rsa` / `cookies.sqlite` / `config.json` 全部挡回去。
    if !content_allowed(&real) {
        log::error!("asset 协议拒绝了非媒体资源：{decoded}（只服务图片/音视频/字体）");
        return bad(StatusCode::FORBIDDEN);
    }

    let body = match std::fs::read(&real) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            log::error!("asset 协议要读的文件不存在：{}", real.to_string_lossy());
            return bad(StatusCode::NOT_FOUND);
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            log::error!("asset 协议没有系统权限读取：{}", real.to_string_lossy());
            return bad(StatusCode::FORBIDDEN);
        }
        Err(e) => {
            log::error!("asset 协议读文件失败：{e}");
            return bad(StatusCode::INTERNAL_SERVER_ERROR);
        }
    };

    let mime = tauri::utils::mime_type::MimeType::parse(&body, &real.to_string_lossy());
    let len = body.len();
    let mut builder = cors(Response::builder().status(StatusCode::OK))
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, len)
        .header(header::CACHE_CONTROL, "no-cache");
    // SVG 是唯一「能带脚本」的图片格式。我们只把它用在 `<img src>` 上（不执行
    // 脚本），但用户完全可以把这个 URL 直接粘进地址栏 —— 那是顶级文档导航，
    // 里面的 `<script>` 会以 tauri.localhost 的身份跑，能拿到
    // `window.__TAURI_INTERNALS__` 去 invoke 任意命令。`sandbox` 指令把文档
    // 放进唯一的 opaque origin，脚本/表单/弹窗/顶层导航全禁掉；`<img>` 的
    // 位图化渲染不受影响。
    if is_svg(&real) {
        builder = builder.header("Content-Security-Policy", "sandbox");
    }
    builder
        .body(body)
        .unwrap_or_else(|_| bad(StatusCode::INTERNAL_SERVER_ERROR))
}

/// `origin` 是否是本应用自己的 WebView 来源。
///
/// 打包后 Tauri 用自定义协议承载前端，Windows 上是 `http://tauri.localhost`；
/// dev 模式是 `http://localhost:1420`；其它平台是 `tauri://localhost`。
/// 端口写法与末尾斜杠的差异都归一到「协议 + 主机 + 端口」再比。
fn is_trusted_origin(origin: &str) -> bool {
    const TRUSTED: &[&str] = &[
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
        "http://localhost:1420",
        "http://127.0.0.1:1420",
    ];
    let trimmed = origin.trim_end_matches('/');
    if TRUSTED.contains(&trimmed) {
        return true;
    }
    // `Origin` 头带端口时也要匹配（`http://localhost:1420` 本身就是精确形式，
    // 这里额外容忍 `http://localhost` 的 80 端口写法）
    trimmed == "http://localhost" || trimmed == "https://tauri.localhost"
}

/// 诊断用：某个路径当前能否被 asset 协议读到。
pub fn is_allowed(app: &tauri::AppHandle, path: &Path) -> bool {
    let state = app.state::<AppState>();
    resolve_allowed(&state, path).is_some()
}

/// 兼容旧调用点（新实现里不再需要 AppResult 参数）
pub fn _unused(_: AppResult<()>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decode_handles_chinese_and_spaces() {
        assert_eq!(
            percent_decode(b"D%3A%2Fnotes%2F%E5%9B%BE%20%E7%89%87%2Fa.png"),
            "D:/notes/图 片/a.png"
        );
    }

    #[test]
    fn percent_decode_keeps_invalid_sequences() {
        // 非法的 %ZZ / 结尾孤立的 % 原样保留，不能丢字符
        assert_eq!(percent_decode(b"a%ZZb"), "a%ZZb");
        assert_eq!(percent_decode(b"a%"), "a%");
        assert_eq!(percent_decode(b"a%4"), "a%4");
    }

    #[test]
    fn percent_decode_passes_through_plain_bytes() {
        assert_eq!(percent_decode(b"/plain/path.png"), "/plain/path.png");
    }

    /* ---------- v3.2：URL path → 磁盘路径的解码（跨平台） ---------- */

    /// Windows 形态：`convertFileSrc("D:\\notes\\图 片\\a.png")`
    /// 编出来是 `/D%3A%2Fnotes%2F...`，剥掉 URL 根的 `/` 就是盘符绝对路径。
    #[test]
    fn decode_request_path_keeps_drive_letter_absolute() {
        let got = decode_request_path("/D%3A%2Fnotes%2Fa.png");
        assert_eq!(got, "D:/notes/a.png");
        // 中文与空格
        let got = decode_request_path("/D%3A%2Fnotes%2F%E5%9B%BE%20%E7%89%87%2Fa.png");
        assert_eq!(got, "D:/notes/图 片/a.png");
    }

    /// POSIX 形态（Android 主用）：真实路径本身以 `/` 开头，编出来是
    /// `/%2Fstorage%2F...`。**必须把根补回来**，否则变成相对路径，
    /// `ScopeGuard` 一律判越界，本地图片全 403。
    #[test]
    fn decode_request_path_restores_posix_root() {
        let got = decode_request_path("/%2Fstorage%2Femulated%2F0%2Fnotes%2Fa.png");
        assert_eq!(got, "/storage/emulated/0/notes/a.png");
        assert!(got.starts_with('/'), "POSIX 绝对路径必须保住前导斜杠");
    }

    /// POSIX 未编码形态：有些调用方（或手动拼的 URL）不会把 `/` 编码成 `%2F`，
    /// 直接给出 `/storage/emulated/0/a.png`。剥掉根之后同样要补回来。
    #[test]
    fn decode_request_path_handles_plain_posix_path() {
        assert_eq!(
            decode_request_path("/storage/emulated/0/notes/a.png"),
            "/storage/emulated/0/notes/a.png"
        );
    }

    /// 穿越尝试不能被「补前导斜杠」洗白：`..` 仍在，后续检查照样拦。
    #[test]
    fn decode_request_path_does_not_launder_traversal() {
        let got = decode_request_path("/%2Fstorage%2F..%2F..%2Fetc%2Fpasswd");
        assert_eq!(got, "/storage/../../etc/passwd");
        assert!(PathBuf::from(&got)
            .components()
            .any(|c| matches!(c, Component::ParentDir)));
    }

    #[test]
    fn under_is_segment_aware() {
        assert!(under("d:/notes/a.png", "d:/notes"));
        assert!(under("d:/notes", "d:/notes"));
        // 前缀相同但不是同一层目录，不能算作在里面
        assert!(!under("d:/notes2/a.png", "d:/notes"));
        assert!(!under("d:/notesx", "d:/notes"));
    }

    #[test]
    fn key_of_normalizes_separators() {
        assert_eq!(key_of(Path::new(r"D:\notes\a.png")), "d:/notes/a.png");
        assert_eq!(key_of(Path::new("D:/notes/a.png")), "d:/notes/a.png");
    }

    #[test]
    fn direct_child_is_non_recursive() {
        // 自己 + 直接子级
        assert!(direct_child("d:/notes", "d:/notes"));
        assert!(direct_child("d:/notes/a.png", "d:/notes"));
        // 两层以下：`allow_dir` 不该放行
        assert!(!direct_child("d:/notes/sub/a.png", "d:/notes"));
        assert!(!direct_child("d:/notes/sub/deep/a.png", "d:/notes"));
        // 前缀相同但不是同一层
        assert!(!direct_child("d:/notes2/a.png", "d:/notes"));
        assert!(!direct_child("d:/notesx", "d:/notes"));
        // 精确文件条目：只匹配自己
        assert!(direct_child("d:/notes/a.png", "d:/notes/a.png"));
        assert!(!direct_child("d:/notes/b.png", "d:/notes/a.png"));
    }

    /* ----------------------- P0：s 越权 / 逃逸回归 ----------------------- */

    /// 造一个独立的临时目录（不依赖 tempfile，避免平行测试互相踩）。
    fn scratch_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mdtest-{}-{}", std::process::id(), tag));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("创建临时目录失败");
        dir
    }

    #[test]
    fn allow_dir_rejects_file_two_levels_below() {
        let root = scratch_dir("asset-deep");
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).expect("创建子目录失败");
        let direct = root.join("direct.png");
        let deep = sub.join("deep.png");
        std::fs::write(&direct, b"png").expect("写直接子文件失败");
        std::fs::write(&deep, b"png").expect("写深层文件失败");

        allow_dir_key(&root);

        // 直接子级：放行
        assert!(is_extra_allowed(&direct), "放行目录的直接子文件应该被允许");
        // 两层以下：拒绝（`under` 是递归的，但放行判定不是）
        assert!(
            !is_extra_allowed(&deep),
            "放行目录的孙代文件不该被允许（allow_dir 只覆盖直接子级）"
        );

        // 端到端：走 resolve_allowed 也必须是同样的结论
        let state = AppState::new();
        assert!(
            resolve_allowed(&state, &direct).is_some(),
            "直接子文件应能通过 resolve_allowed"
        );
        assert!(
            resolve_allowed(&state, &deep).is_none(),
            "两层以下的文件必须被 resolve_allowed 拒绝"
        );

        deny_dir_test_only(&root);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn allow_dir_accepts_direct_child_but_not_the_dir_itself() {
        let root = scratch_dir("asset-direct");
        let direct = root.join("a.png");
        std::fs::write(&direct, b"png").expect("写文件失败");

        allow_dir_key(&root);

        assert!(is_extra_allowed(&direct));
        assert!(
            is_extra_allowed(&root),
            "目录自身命中放行集合（但不会被服务）"
        );

        let state = AppState::new();
        // 目录不是文件，即便命中放行集合也不会被读出来
        assert!(
            resolve_allowed(&state, &root).is_none(),
            "目录本身不能被 asset 协议服务"
        );

        deny_dir_test_only(&root);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 放行目录里的 symlink 指向目录外 → 必须拒绝（canonical 结果不在白名单内）。
    #[cfg(windows)]
    #[test]
    fn symlink_inside_allowed_dir_cannot_escape() {
        use std::os::windows::fs::symlink_file;

        let root = scratch_dir("asset-link-root");
        let outside = scratch_dir("asset-link-outside");
        let secret = outside.join("secret.png");
        std::fs::write(&secret, b"secret").expect("写目标文件失败");
        let link = root.join("link.png");

        match symlink_file(&secret, &link) {
            Ok(()) => {}
            Err(e) => {
                // Windows 上建符号链接需要权限（或开发者模式）。没有权限就跳过这条断言，
                // 不让整台机器的权限配置把测试搞红。
                eprintln!("跳过 symlink 逃逸断言：创建符号链接失败（{e}），可能是缺少 SeCreateSymbolicLinkPrivilege");
                let _ = std::fs::remove_dir_all(&root);
                let _ = std::fs::remove_dir_all(&outside);
                return;
            }
        }

        allow_dir_key(&root);
        let state = AppState::new();

        // 前提：链接本身确实被链接了
        if std::fs::canonicalize(&link).is_err() {
            eprintln!("跳过 symlink 逃逸断言：canonicalize 链接失败，环境不支持");
            deny_dir_test_only(&root);
            let _ = std::fs::remove_dir_all(&root);
            let _ = std::fs::remove_dir_all(&outside);
            return;
        }

        assert!(
            resolve_allowed(&state, &link).is_none(),
            "放行目录内的 symlink 若指向目录外，必须被拒绝（不能返回未 canonical 的路径）"
        );

        deny_dir_test_only(&root);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// 测试里没有 `AppHandle`，直接操作集合做清理。
    fn deny_dir_test_only(dir: &Path) {
        let key = key_of(dir);
        if let Ok(mut set) = extra().write() {
            set.remove(&key);
            set.retain(|e| !under(e, &key));
        }
        if let Ok(mut set) = extra_tree().write() {
            set.remove(&key);
        }
    }

    /// `allow_subtree`：文档自己子目录里的图片要能读，但 `..` 越界不行。
    #[test]
    fn allow_subtree_covers_shallow_children_only() {
        let root = scratch_dir("asset-subtree");
        let imgs = root.join("图片");
        let deep = imgs.join("deep");
        let deeper = deep.join("deeper");
        std::fs::create_dir_all(&deeper).expect("创建深层目录失败");
        let sibling = root.join("s.png");
        let child = imgs.join("a.png");
        let grand = deep.join("b.png");
        let too_deep = deeper.join("c.png");
        for p in [&sibling, &child, &grand, &too_deep] {
            std::fs::write(p, b"png").expect("写图片失败");
        }

        allow_subtree_test_only(&root);

        // 1、2、3 层：放行（这是 release 驱动抓到的真实场景：`./图片/像素.png`）
        assert!(is_extra_allowed(&sibling), "同级文件应该可读");
        assert!(is_extra_allowed(&child), "子目录里的图片应该可读");
        assert!(is_extra_allowed(&grand), "孙代目录里的图片应该可读");
        // 4 层：超出 `EXTRA_TREE_DEPTH`，拒绝
        assert!(
            !is_extra_allowed(&too_deep),
            "超过 {EXTRA_TREE_DEPTH} 层的文件不该被放行"
        );

        // 越界：完全不属于这个目录的路径永远不放行
        let outside = scratch_dir("asset-subtree-outside");
        let secret = outside.join("secret.png");
        std::fs::write(&secret, b"secret").expect("写外部文件失败");
        assert!(!is_extra_allowed(&secret), "目录外的文件不能被放行");
        // 前缀相似但不是子目录
        assert!(
            !is_extra_allowed(Path::new(&format!("{}2/a.png", key_of(&root)))),
            "前缀相同的兄弟目录不算子目录"
        );

        deny_dir_test_only(&root);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// `within_depth` 的边界行为。
    #[test]
    fn within_depth_counts_segments() {
        assert!(within_depth("d:/a/b.png", "d:/a", 1));
        assert!(within_depth("d:/a/x/b.png", "d:/a", 2));
        assert!(!within_depth("d:/a/x/y/b.png", "d:/a", 2));
        // 完全相同的键（目录自身）不算「在里面」——目录不会被服务
        assert!(!within_depth("d:/a", "d:/a", 3));
        // 前缀相似但不是子目录
        assert!(!within_depth("d:/ab/c.png", "d:/a", 3));
    }

    #[cfg(test)]
    fn allow_subtree_test_only(dir: &Path) {
        if let Ok(mut set) = extra_tree().write() {
            set.insert(key_of(dir));
        }
    }

    /* ------------- 第三轮审计 P0-1：最小权限沙盒与吊销回归 ------------- */

    /// 盘符根不能被截断成 `"d:"`：否则「任何以 `d:` 开头的名字」都成了它的子级。
    #[test]
    fn key_of_keeps_drive_root_distinguishable() {
        let root = key_of(Path::new(r"D:\"));
        assert_eq!(root, "d:/", "盘符根必须留收尾斜杠，不能被裁成 'd:'");
        // 盘符根作为放行条目时，仍然能正确匹配它下面的文件
        assert!(under("d:/a.png", &root) || under("d:/notes/a.png", &root));
        assert!(direct_child("d:/a.png", &root), "盘符根的直接子级应命中");
        assert!(
            !direct_child("d:/notes/a.png", &root),
            "两层以下不属于直接子级"
        );
        // `"d:"` 形式（有人手工塞进来的旧条目）也要能工作
        assert!(direct_child("d:/a.png", "d:"), "裸 d: 条目也应匹配直接子级");
    }

    /// 资源后缀白名单：媒体文件放行，配置/密钥/可执行一律拒绝。
    #[test]
    fn content_allowlist_blocks_non_media() {
        for ok in [
            "a.png", "b.JPG", "c.jpeg", "d.gif", "e.webp", "f.svg", "g.ico", "h.mp4", "i.woff2",
        ] {
            assert!(
                content_allowed(Path::new(&format!("d:/notes/{ok}"))),
                "{ok} 应该是允许的资源"
            );
        }
        for bad in [
            ".env",
            "id_rsa",
            "config.json",
            "cookies.sqlite",
            "notes.db",
            "secret.txt",
            "main.rs",
            "run.exe",
            "token.yaml",
            "Dockerfile",
            // 隐藏文件：即便后缀在白名单里也不放行
            ".hidden.png",
        ] {
            assert!(
                !content_allowed(Path::new(&format!("d:/notes/{bad}"))),
                "{bad} 不该被 asset 协议服务出去"
            );
        }
        // 祖先目录隐藏：文件名正常、后缀在白名单，路径中间有 `.git` / `.ssh` 这类段。
        // 第四轮审计 P2-1：早期只查文件名，这类路径会被放行。
        for bad in [
            "d:/notes/.git/objects/ab/cd.png",
            "d:/notes/.ssh/shot.png",
            "d:/n/.config/app/bg.jpg",
            // 相对路径形态（canonicalize 之前也可能走到这里）
            ".git/ab.png",
        ] {
            assert!(
                !content_allowed(Path::new(bad)),
                "{bad} 的祖先目录是隐藏的，不该被服务出去"
            );
        }
        // 反过来：文件名里的点不是「祖先隐藏」，`v1.2.final.png` 得能读
        assert!(
            content_allowed(Path::new("d:/notes/v1.2.final.png")),
            "文件名中的点不等于隐藏目录"
        );
        assert!(
            content_allowed(Path::new("d:/notes/图/a.b/c.png")),
            "普通深目录应当放行"
        );
    }

    /// 只有 SVG（`svg` / `svgz`，大小写无关）需要加 `CSP: sandbox`。
    #[test]
    fn svg_detection_covers_both_extensions() {
        for yes in ["a.svg", "b.SVG", "c.svgz", "d:/notes/图/icon.svg"] {
            assert!(is_svg(Path::new(yes)), "{yes} 应被认作 SVG");
        }
        for no in ["a.png", "b.svg.png", "c.svgx", "svg", "d:/notes/svg"] {
            assert!(!is_svg(Path::new(no)), "{no} 不该被当作 SVG");
        }
    }

    /// 放行目录里的 `.env` / `.db` / `.json` 必须读不到 —— 端到端走 `resolve_allowed`。
    #[test]
    fn sensitive_files_in_allowed_dir_are_not_served() {
        let root = scratch_dir("asset-sensitive");
        let png = root.join("a.png");
        let env = root.join(".env");
        let db = root.join("notes.db");
        let json = root.join("config.json");
        for p in [&png, &env, &db, &json] {
            std::fs::write(p, b"x").expect("写文件失败");
        }

        allow_dir_key(&root);
        allow_subtree_test_only(&root);
        let state = AppState::new();

        // 作用域层面它们确实在放行集合里（这是 P1 的对称事实，不是缺陷）
        assert!(is_extra_allowed(&env), "作用域层不区分文件类型");
        // 但 asset 协议最终不会服务它们：内容白名单是第二道闸门
        assert!(
            !content_allowed(&env) && !content_allowed(&db) && !content_allowed(&json),
            "敏感后缀必须被内容白名单拒绝（asset 协议据此回 403）"
        );
        assert!(content_allowed(&png), "图片仍然要能读");
        // 端到端：图片能过，敏感文件被内容白名单挡在 serve 里
        assert!(
            resolve_allowed(&state, &png).is_some_and(|p| content_allowed(&p)),
            "图片应该能通过两道闸门"
        );

        deny_dir_test_only(&root);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// `deny_dir` 必须级联清掉 `extra_tree` 里的子目录条目。
    ///
    /// 复现的是同一目录被开两次的场景：先开 `root`，再开 `root/sub`。
    /// 移除根之后如果 `sub` 那条还在，它下面的文件仍然能读 —— 权限收不回来。
    #[test]
    fn deny_dir_cascades_into_extra_tree() {
        let root = scratch_dir("asset-cascade");
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).expect("创建子目录失败");
        let inside = sub.join("a.png");
        std::fs::write(&inside, b"png").expect("写文件失败");

        allow_dir_key(&root);
        allow_subtree_test_only(&root);
        allow_subtree_test_only(&sub);
        assert!(is_extra_allowed(&inside), "两组授权都应放行它");

        // 只收回根（模拟「移除根目录」）
        let key = key_of(&root);
        if let Ok(mut set) = extra().write() {
            set.remove(&key);
            set.retain(|e| !under(e, &key));
        }
        if let Ok(mut set) = extra_tree().write() {
            set.remove(&key);
            set.retain(|e| !under(e, &key));
        }

        assert!(
            !is_extra_allowed(&inside),
            "根被收回后，它下面的子目录授权必须一起消失，否则权限永远收不回来"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    /// `deny_dir_exact` 只收自己那一条，不碰下面单独登记过的子目录。
    ///
    /// 第四轮审计 P1-2 的回归：同时打开 `dir\sub\a.md` 与 `dir\b.md` 之后
    /// 先关 `b.md`。`file_revoke_standalone` 走的是「这个目录下没有独立文件了
    /// → 收目录」，如果误用级联版 `deny_dir`，`dir\sub` 那条子树授权会连同
    /// `a.md` 的图片一起失效。这里把两种收回的**作用范围**钉死。
    #[test]
    fn deny_dir_exact_keeps_nested_subtree_grants() {
        let root = scratch_dir("asset-nested-deny");
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).expect("创建子目录失败");
        let a_png = sub.join("a.png");
        let b_png = root.join("b.png");
        std::fs::write(&a_png, b"png").expect("写文件失败");
        std::fs::write(&b_png, b"png").expect("写文件失败");

        allow_dir_key(&root);
        allow_subtree_test_only(&root);
        allow_subtree_test_only(&sub);
        assert!(is_extra_allowed(&a_png), "a.md 的图片此时可读");
        assert!(is_extra_allowed(&b_png), "b.md 的图片此时可读");

        // 模拟「关掉 root 下最后一个独立文件」：精确收 root 这一条
        let key = key_of(&root);
        if let Ok(mut set) = extra().write() {
            set.remove(&key);
        }
        if let Ok(mut set) = extra_tree().write() {
            set.remove(&key);
        }

        assert!(
            is_extra_allowed(&a_png),
            "只关 root 下的独立文件，不能把 sub 里还开着的那篇的图片弄丢"
        );
        assert!(
            !is_extra_allowed(&b_png),
            "root 自己的授权要真的收回（直接子级不该再可读）"
        );

        deny_dir_test_only(&root);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 可信来源判定：只允许 Tauri 自身来源。
    #[test]
    fn trusted_origins_are_the_tauri_ones() {
        for ok in [
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
            "http://localhost:1420",
            "http://127.0.0.1:1420",
        ] {
            assert!(is_trusted_origin(ok), "{ok} 应该被信任");
        }
        for bad in [
            "https://evil.example.com",
            "http://localhost:8080",
            "http://127.0.0.1:1420.evil.com",
            "null",
            "",
        ] {
            assert!(!is_trusted_origin(bad), "{bad} 不该被信任");
        }
    }

    /// 单文件吊销：只收自己，不误伤同目录的另一个独立文件。
    #[test]
    fn deny_file_only_drops_that_file() {
        let root = scratch_dir("asset-denyfile");
        let a = root.join("a.md");
        let b = root.join("b.md");
        let img = root.join("p.png");
        for p in [&a, &b] {
            std::fs::write(p, b"x").expect("写文件失败");
        }
        std::fs::write(&img, b"png").expect("写图片失败");

        // 只登记两条精确文件，不登记目录 —— 这样 `is_extra_allowed` 的结论
        // 完全由「精确条目在不在」决定，能干净地验证 `deny_file` 的作用范围。
        allow_file_key(&a);
        allow_file_key(&b);
        assert!(is_extra_allowed(&a));
        assert!(is_extra_allowed(&b));

        // 收起 a
        if let Ok(mut set) = extra().write() {
            set.remove(&key_of(&a));
        }
        assert!(!is_extra_allowed(&a), "a.md 的条目应该被移除");
        assert!(is_extra_allowed(&b), "b.md 的条目不该被牵连");

        // 目录授权是另一层：登记后 a.md 会重新可读（这是预期的分层语义，
        // 不是 deny_file 失灵 —— 真正「关标签」时目录由 deny_dir 一起收）
        allow_dir_key(&root);
        assert!(is_extra_allowed(&img), "目录授权生效后图片可读");
        assert!(
            is_extra_allowed(&a),
            "目录授权覆盖直接子级，这是分层设计的预期结果"
        );

        deny_dir_test_only(&root);
        let _ = std::fs::remove_dir_all(&root);
    }
}
