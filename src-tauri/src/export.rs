//! 安全原生导出通道（R6-1）。
//!
//! ## 为什么不能有 `write_file(path, content)`
//!
//! 前端只要拿到「往任意路径写任意字节」的能力，一次 XSS（markdown 里的
//! `<img onerror>`、被污染的第三方脚本、恶意 `data:` 链接）就能覆盖用户的
//! `.ssh/authorized_keys`、`%APPDATA%\...\config.json`、或者把系统目录里的
//! 可执行文件替换掉。渲染层是**最不该被信任**的那一层，因为它处理的就是
//! 用户随手从网上粘进来的内容。
//!
//! ## 正确的边界
//!
//! Rust 收下「推荐文件名 + 受限后缀 + 内容（或作用域内的源路径）」，
//! 然后**由 Rust 自己**弹系统「另存为」对话框 —— 落盘路径必须是用户在
//! OS 原生窗口里亲手点出来的，前端从头到尾没有决定权。之后 Rust 再做三道
//! 校验（后缀白名单 / 扩展名补齐 / 防自覆盖），才调 [`doc_io::atomic_write`]。
//!
//! 这就是「用户意图」与「前端输入」的分界线：文件名是建议、后缀是白名单、
//! 路径来自对话框。任何一步不满足就报错，绝不「尽力猜一个路径写下去」。
//!
//! ## 为什么不用 `base64` crate
//!
//! PNG 导出需要把 `canvas.toDataURL()` 的 Base64 传回来。为此加一个依赖
//! 只为了 ~50 行解码逻辑不值得（也违反离线门禁的「零新增外部依赖」）。
//! 手写版本同时在测试里钉住了「中文 / padding 0-1-2 / 非法字符 / 超限」
//! 这些边界，比多一个 crate 更可控。

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::doc_io;
use crate::error::{AppError, AppResult};
use crate::path_guard::{compare_key, display_path};
use crate::state::AppState;

/// Base64 解码产物的上限（64 MiB）。
///
/// 一张 8192×8192 的 PNG 也不过几十 MiB；超过这个量级的一定不是正常的
/// 图表导出，而是有人在拿它当「往磁盘写大文件」的通道 —— 直接拒绝。
const MAX_DECODED_BYTES: usize = 64 * 1024 * 1024;

/// PNG 魔数：`\x89PNG\r\n\x1a\n`。
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

/// 导出结果。
///
/// `saved == false` 只表示**用户取消了对话框**，不是错误 —— 取消是正常操作，
/// 前端据此决定要不要弹「已导出」的 toast。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSaveResult {
    pub saved: bool,
    /// 落盘路径，`display_path` 形式（正斜杠 + 盘符大写，与其它 IPC 出口一致）。
    pub path: Option<String>,
    pub bytes: usize,
}

impl ExportSaveResult {
    fn cancelled() -> Self {
        Self {
            saved: false,
            path: None,
            bytes: 0,
        }
    }

    fn saved(path: &Path, bytes: usize) -> Self {
        Self {
            saved: true,
            path: Some(display_path(path)),
            bytes,
        }
    }
}

/* ============================== 纯函数（可单测） ============================== */

/// 文本导出的后缀白名单。
///
/// **只有这三个**。加新后缀必须在这里显式加一行，且想清楚它会不会变成
/// 「写任意可执行内容到磁盘」的通道（比如 `exe` / `bat` / `ps1` 永远不许）。
fn text_ext_allowed(ext: &str) -> bool {
    matches!(ext, "html" | "md" | "svg")
}

/// 二进制导出的后缀白名单。
fn binary_ext_allowed(ext: &str) -> bool {
    matches!(ext, "png")
}

/// 归一化调用方传来的后缀：去前导 `.`、去空白、转小写。
fn normalize_ext(raw: &str) -> String {
    raw.trim().trim_start_matches('.').to_lowercase()
}

/// 清洗「推荐文件名」里 Windows 不接受的字符。
///
/// 为什么必须做：原生「另存为」对话框的 initial filename 里如果含 `<>:"/\|?*`
/// 或控制字符，Windows 侧可能直接拒绝打开对话框（用户看到的是「点了导出没反应」），
/// 或者把我们拼出来的名字悄悄截断。这里统一换成 `_`，并去掉首尾空白与结尾的点/空格
/// （Windows 不允许文件名以 `.` 或空格结尾）。
fn sanitize_file_name(raw: &str, fallback: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let bad =
            ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
        out.push(if bad { '_' } else { ch });
    }
    let trimmed = out.trim().trim_end_matches(['.', ' ']).to_string();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed
    }
}

/// 让路径的后缀变成 `.{ext}`。
///
/// 两种情形都补：用户没写后缀（`笔记` → `笔记.html`）、写了别的后缀
/// （`笔记.txt` → `笔记.txt.html`）。
///
/// 为什么「写了别的」也补而不是替换：替换等于悄悄丢掉用户输入的一部分，
/// 而补上去既保留了用户的命名意图，又保证了白名单后缀成立 —— 预览里
/// 一眼就能看出实际文件名。
fn ensure_ext(path: &Path, ext: &str) -> PathBuf {
    let matches_ext = path
        .extension()
        .map(|e| e.to_string_lossy().eq_ignore_ascii_case(ext))
        .unwrap_or(false);
    if matches_ext {
        return path.to_path_buf();
    }
    let mut s = path.to_string_lossy().to_string();
    s.push('.');
    s.push_str(ext);
    PathBuf::from(s)
}

/// 手写 Base64 解码。
///
/// 契约：忽略 ASCII 空白（`canvas.toDataURL()` 有时会带换行）；支持可选 `=` padding；
/// 严格校验字符集（出现别的字符立刻报错，而不是悄悄丢弃 —— 悄悄丢弃会把
/// 「前端传错了」变成「磁盘上多了一张坏图」）；拒绝超过 [`MAX_DECODED_BYTES`]。
///
/// `pub(crate)`：第十五轮 F4 粘贴截图（`fs_ops::save_pasted_image`）复用它，
/// 这样「零新增依赖」才守得住 —— 不为一个 20 行的解码器再引一个 base64 crate。
pub(crate) fn decode_base64(input: &str) -> AppResult<Vec<u8>> {
    let mut out: Vec<u8> = Vec::with_capacity(input.len() / 4 * 3 + 3);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    let mut padding_seen = false;

    for (idx, ch) in input.chars().enumerate() {
        let val = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            'a'..='z' => ch as u32 - 'a' as u32 + 26,
            '0'..='9' => ch as u32 - '0' as u32 + 52,
            '+' => 62,
            '/' => 63,
            '=' => {
                padding_seen = true;
                continue;
            }
            c if c.is_ascii_whitespace() => continue,
            c => {
                return Err(AppError::other(format!(
                    "不是合法的 Base64：第 {} 个字符是 {c:?}",
                    idx + 1
                )))
            }
        };
        if padding_seen {
            return Err(AppError::other("不是合法的 Base64：`=` 之后还有数据"));
        }
        acc = (acc << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
            if out.len() > MAX_DECODED_BYTES {
                return Err(AppError::other(format!(
                    "Base64 解码后超过 {} MiB 上限",
                    MAX_DECODED_BYTES / 1024 / 1024
                )));
            }
        }
    }
    // 收尾：剩余 bit 必须补零（标准 Base64 要求），否则说明数据被截断过。
    if bits > 0 && (acc & ((1 << bits) - 1)) != 0 {
        return Err(AppError::other("不是合法的 Base64：末尾有非零填充位"));
    }
    Ok(out)
}

/// 校验二进制内容与后缀是否匹配。
fn check_binary_magic(ext: &str, bytes: &[u8]) -> AppResult<()> {
    // 目前只有 PNG 一种二进制后缀（`binary_ext_allowed` 也只放 png），
    // 但判据写成「按后缀查魔数」的形状，将来加 webp/jpeg 时只需扩表。
    if ext == "png" && (bytes.len() < PNG_MAGIC.len() || bytes[..PNG_MAGIC.len()] != PNG_MAGIC) {
        return Err(AppError::other(
            "导出的内容不是有效的 PNG（前 8 字节不是 PNG 魔数）",
        ));
    }
    Ok(())
}

/// 目标路径是否就是源文件本身（防自覆盖）。
///
/// 目标通常还不存在，所以不能直接 `canonicalize` 目标 —— 取父目录的
/// canonical 形态再拼上文件名。父目录也不存在时退化为词法比较。
fn is_same_file(src_canon: &Path, dest: &Path) -> bool {
    let dest_abs = match dest.parent() {
        Some(parent) => match crate::path_guard::canonicalize(parent) {
            Ok(canon_parent) => match dest.file_name() {
                Some(name) => canon_parent.join(name),
                None => return false,
            },
            Err(_) => dest.to_path_buf(),
        },
        None => return false,
    };
    compare_key(src_canon).eq_ignore_ascii_case(&compare_key(&dest_abs))
}

/* ============================== 命令实现 ============================== */

/// 在工作区根之内才需要抑制自写回声（否则 watcher 根本看不到这个路径）。
fn note_self_write_if_watched(app: &AppHandle, dest: &Path) {
    let watched = app
        .state::<AppState>()
        .with_scope(|g| g.check(dest).is_ok());
    if watched {
        app.state::<AppState>()
            .with_watcher(|w| w.note_self_write(dest));
    }
}

/// 把 `blocking_save_file()` 的返回值转成可用路径。
fn take_save_path(picked: Option<tauri_plugin_dialog::FilePath>) -> AppResult<Option<PathBuf>> {
    match picked {
        None => Ok(None),
        Some(fp) => fp
            .into_path()
            .map(Some)
            .map_err(|e| AppError::other(format!("保存对话框返回的路径不可用：{e}"))),
    }
}

/// 导出文本（HTML / Markdown / SVG）到用户选定的路径。
///
/// 声明为 `async` 且把阻塞部分放进 `spawn_blocking`：`blocking_save_file()`
/// 会一直卡在这个线程上直到用户点确定或取消，跑在 Tauri 主线程上会让整个
/// 窗口（含菜单、拖拽、动画）冻结。
#[tauri::command]
pub async fn export_save_text(
    app: AppHandle,
    title: String,
    default_name: String,
    ext: String,
    content: String,
) -> AppResult<ExportSaveResult> {
    let ext = normalize_ext(&ext);
    if !text_ext_allowed(&ext) {
        return Err(AppError::InvalidPath(format!(
            "不支持导出成 .{ext}（只支持 html / md / svg）"
        )));
    }
    let file_name = sanitize_file_name(&default_name, "export");

    let app_for_task = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || -> AppResult<ExportSaveResult> {
        let picked = app_for_task
            .dialog()
            .file()
            .set_title(&title)
            .set_file_name(&file_name)
            .add_filter(filter_label(&ext), &[ext.as_str()])
            .blocking_save_file();
        let Some(picked) = take_save_path(picked)? else {
            return Ok(ExportSaveResult::cancelled());
        };
        let dest = ensure_ext(&picked, &ext);
        note_self_write_if_watched(&app_for_task, &dest);
        doc_io::atomic_write(&dest, content.as_bytes())?;
        Ok(ExportSaveResult::saved(&dest, content.len()))
    });
    joined
        .await
        .map_err(|e| AppError::other(format!("导出线程异常退出：{e}")))?
}

/// 导出二进制（目前只有 PNG）到用户选定的路径。
#[tauri::command]
pub async fn export_save_binary(
    app: AppHandle,
    title: String,
    default_name: String,
    ext: String,
    base64_data: String,
) -> AppResult<ExportSaveResult> {
    let ext = normalize_ext(&ext);
    if !binary_ext_allowed(&ext) {
        return Err(AppError::InvalidPath(format!(
            "不支持导出成 .{ext}（只支持 png）"
        )));
    }
    let file_name = sanitize_file_name(&default_name, "export");
    // 先解码再进阻塞线程：解码是纯计算，出错要立刻返回，没必要先弹框。
    let bytes = decode_base64(&base64_data)?;
    check_binary_magic(&ext, &bytes)?;

    let app_for_task = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || -> AppResult<ExportSaveResult> {
        let picked = app_for_task
            .dialog()
            .file()
            .set_title(&title)
            .set_file_name(&file_name)
            .add_filter(filter_label(&ext), &[ext.as_str()])
            .blocking_save_file();
        let Some(picked) = take_save_path(picked)? else {
            return Ok(ExportSaveResult::cancelled());
        };
        let dest = ensure_ext(&picked, &ext);
        note_self_write_if_watched(&app_for_task, &dest);
        doc_io::atomic_write(&dest, &bytes)?;
        Ok(ExportSaveResult::saved(&dest, bytes.len()))
    });
    joined
        .await
        .map_err(|e| AppError::other(format!("导出线程异常退出：{e}")))?
}

/// 把工作区里某个文件的**原始字节**另存到用户选定的路径。
///
/// 这是「导出 Markdown 原文」的实现：**逐字节拷贝**，绝不经过 `doc_read()`
/// 的 UTF-8 解码再编码 —— 那会把 GB18030 / Shift_JIS 的笔记洗成 UTF-8，
/// 把 UTF-16 的 BOM 丢掉，用户拿到的「原文」已经不是原文了。
///
/// 权限校验放在弹框**之前**：如果路径不在作用域内，用户连框都不该看到 ——
/// 看见了就会以为这个文件能导出，点完才报错是坏体验。
#[tauri::command]
pub async fn export_copy_source(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
    default_name: String,
    src_path: String,
) -> AppResult<ExportSaveResult> {
    let canon_src = state.with_scope(|g| g.check_file(Path::new(&src_path)))?;
    let file_name = sanitize_file_name(&default_name, "export");

    let app_for_task = app.clone();
    let joined = tauri::async_runtime::spawn_blocking(move || -> AppResult<ExportSaveResult> {
        let picked = app_for_task
            .dialog()
            .file()
            .set_title(&title)
            .set_file_name(&file_name)
            .add_filter("Markdown 文件", &["md", "markdown", "mdown", "mkd"])
            .blocking_save_file();
        let Some(picked) = take_save_path(picked)? else {
            return Ok(ExportSaveResult::cancelled());
        };

        // 防自覆盖：目标就是源文件时拒绝。
        //
        // 不是「反正内容一样，写了也无害」—— 写同一个文件会让 mtime 变化，
        // 而「Markdown 原文」导出时用户往往正开着这篇文档在编辑，mtime 一动
        // 下次保存就会撞冲突框，用户完全不知道是自己刚才那次导出造成的。
        if is_same_file(&canon_src, &picked) {
            return Err(AppError::other(
                "不能覆盖当前源文件本身，请换一个文件名或目录",
            ));
        }

        let raw = std::fs::read(&canon_src)?;
        note_self_write_if_watched(&app_for_task, &picked);
        doc_io::atomic_write(&picked, &raw)?;
        Ok(ExportSaveResult::saved(&picked, raw.len()))
    });
    joined
        .await
        .map_err(|e| AppError::other(format!("导出线程异常退出：{e}")))?
}

/// 原生对话框的过滤器名字（给用户看的）。
fn filter_label(ext: &str) -> &'static str {
    match ext {
        "html" => "HTML 文件",
        "md" => "Markdown 文件",
        "svg" => "SVG 图片",
        "png" => "PNG 图片",
        _ => "文件",
    }
}

/* ============================== 单测 ============================== */

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mdexport-{}-{}", std::process::id(), tag));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    /* ---------- 后缀白名单 ---------- */

    #[test]
    fn text_ext_whitelist_is_exactly_three() {
        for ok in ["html", "md", "svg"] {
            assert!(text_ext_allowed(ok), "{ok} 应当允许");
        }
        // 反向：任何可执行 / 脚本 / 配置后缀都不许。
        for bad in [
            "exe", "bat", "cmd", "ps1", "sh", "dll", "js", "vbs", "reg", "lnk", "json", "txt",
            "mdown", "svgz", "HTML ", "",
        ] {
            assert!(!text_ext_allowed(bad), "{bad} 不该允许");
        }
    }

    #[test]
    fn binary_ext_whitelist_is_exactly_png() {
        assert!(binary_ext_allowed("png"));
        for bad in ["exe", "zip", "jpg", "jpeg", "webp", "pdf", "bin", ""] {
            assert!(!binary_ext_allowed(bad), "{bad} 不该允许");
        }
    }

    #[test]
    fn normalize_ext_strips_dot_and_lowercases() {
        assert_eq!(normalize_ext(".HTML"), "html");
        assert_eq!(normalize_ext("  Md  "), "md");
        assert_eq!(normalize_ext("...png"), "png");
        assert_eq!(normalize_ext(""), "");
    }

    /* ---------- 文件名清洗 ---------- */

    #[test]
    fn sanitize_replaces_windows_forbidden_chars() {
        assert_eq!(
            sanitize_file_name("a<b>c:d\"e/f\\g|h?i*j.md", "x"),
            "a_b_c_d_e_f_g_h_i_j.md"
        );
    }

    #[test]
    fn sanitize_strips_control_chars_and_trailing_dots() {
        assert_eq!(sanitize_file_name("笔记\u{1}名.md", "x"), "笔记_名.md");
        // Windows 不允许文件名以点或空格结尾。
        assert_eq!(sanitize_file_name("名字...", "x"), "名字");
        assert_eq!(sanitize_file_name("名字   ", "x"), "名字");
    }

    #[test]
    fn sanitize_falls_back_when_empty() {
        assert_eq!(sanitize_file_name("", "export"), "export");
        assert_eq!(sanitize_file_name("   ", "export"), "export");
        assert_eq!(sanitize_file_name("...", "export"), "export");
    }

    #[test]
    fn sanitize_keeps_chinese_and_spaces_inside() {
        assert_eq!(
            sanitize_file_name("我的 笔记 v2.md", "x"),
            "我的 笔记 v2.md"
        );
    }

    /* ---------- 后缀补齐 ---------- */

    #[test]
    fn ensure_ext_appends_when_missing() {
        assert_eq!(
            ensure_ext(Path::new(r"D:\下载\笔记"), "html"),
            PathBuf::from(r"D:\下载\笔记.html")
        );
    }

    #[test]
    fn ensure_ext_appends_when_different() {
        // 保留用户输入，不悄悄替换 —— 见函数注释。
        assert_eq!(
            ensure_ext(Path::new(r"D:\下载\笔记.txt"), "svg"),
            PathBuf::from(r"D:\下载\笔记.txt.svg")
        );
    }

    #[test]
    fn ensure_ext_is_case_insensitive_and_idempotent() {
        assert_eq!(
            ensure_ext(Path::new(r"D:\下载\笔记.HTML"), "html"),
            PathBuf::from(r"D:\下载\笔记.HTML")
        );
        let once = ensure_ext(Path::new("a"), "md");
        assert_eq!(ensure_ext(&once, "md"), once);
    }

    /* ---------- Base64 解码 ---------- */

    #[test]
    fn base64_decodes_ascii() {
        assert_eq!(decode_base64("QUJD").unwrap(), b"ABC");
        assert_eq!(decode_base64("").unwrap(), Vec::<u8>::new());
    }

    #[test]
    fn base64_handles_all_padding_counts() {
        // 0 个 =：3 字节整组
        assert_eq!(decode_base64("QUJD").unwrap(), b"ABC");
        // 1 个 =：2 字节
        assert_eq!(decode_base64("QUI=").unwrap(), b"AB");
        // 2 个 =：1 字节
        assert_eq!(decode_base64("QQ==").unwrap(), b"A");
    }

    #[test]
    fn base64_decodes_utf8_chinese_payload() {
        // 「中文」的 UTF-8 是 E4B8AD E69687 → 6 字节，Base64 为 5Lit5paH
        assert_eq!(
            decode_base64("5Lit5paH").unwrap(),
            vec![0xe4, 0xb8, 0xad, 0xe6, 0x96, 0x87]
        );
    }

    #[test]
    fn base64_ignores_ascii_whitespace() {
        assert_eq!(decode_base64("QU JD").unwrap(), b"ABC");
        assert_eq!(decode_base64("QU\nJD\r\n").unwrap(), b"ABC");
        assert_eq!(decode_base64("\tQUJD ").unwrap(), b"ABC");
    }

    #[test]
    fn base64_rejects_illegal_characters() {
        let err = decode_base64("QU*D").unwrap_err();
        assert!(err.to_string().contains("不是合法的 Base64"), "{err}");
        // 中文肯定不是 Base64 字符。
        assert!(decode_base64("中文").is_err());
    }

    #[test]
    fn base64_rejects_data_after_padding() {
        assert!(decode_base64("QQ==QUJD").is_err());
    }

    #[test]
    fn base64_rejects_nonzero_trailing_bits() {
        // "QR" 的末尾填充位非零（标准 Base64 要求补零）。
        assert!(decode_base64("QR").is_err());
    }

    #[test]
    fn base64_rejects_oversize_payload() {
        // 构造一个必然超过 64 MiB 的合法 Base64：'A' 重复。
        // 88 MiB 个 'A' 解码后约 66 MiB > 64 MiB。
        let big = "A".repeat(88 * 1024 * 1024);
        let err = decode_base64(&big).unwrap_err();
        assert!(err.to_string().contains("上限"), "{err}");
    }

    /* ---------- PNG 魔数 ---------- */

    #[test]
    fn png_magic_accepts_real_header() {
        let mut data = vec![0u8; 16];
        data[..8].copy_from_slice(&PNG_MAGIC);
        assert!(check_binary_magic("png", &data).is_ok());
    }

    #[test]
    fn png_magic_rejects_other_content() {
        assert!(check_binary_magic("png", b"not a png at all").is_err());
        assert!(check_binary_magic("png", b"<svg xmlns").is_err());
        // 太短
        assert!(check_binary_magic("png", b"\x89PNG").is_err());
    }

    /* ---------- 防自覆盖 ---------- */

    #[test]
    fn same_file_detects_identical_path() {
        let dir = scratch_dir("same");
        let src = dir.join("笔记.md");
        std::fs::write(&src, b"x").unwrap();
        let canon = crate::path_guard::canonicalize(&dir)
            .unwrap()
            .join("笔记.md");
        assert!(is_same_file(&canon, &canon));
        // 目标文件此时还不存在，也要能判出来。
        assert!(is_same_file(&canon, &dir.join("笔记.md")));
    }

    #[test]
    fn same_file_rejects_neighbours() {
        let dir = scratch_dir("neighbour");
        let src = dir.join("笔记.md");
        std::fs::write(&src, b"x").unwrap();
        let canon = crate::path_guard::canonicalize(&src).unwrap();
        assert!(!is_same_file(&canon, &dir.join("笔记-副本.md")));
        assert!(!is_same_file(&canon, &dir.join("其它.md")));
    }

    #[test]
    fn same_file_ignores_separator_style_and_case() {
        let dir = scratch_dir("sepcase");
        let src = dir.join("Notes.md");
        std::fs::write(&src, b"x").unwrap();
        let canon = crate::path_guard::canonicalize(&src).unwrap();
        let same = PathBuf::from(canon.to_string_lossy().replace('\\', "/"));
        assert!(is_same_file(&canon, &same));
        let upper = PathBuf::from(canon.to_string_lossy().to_uppercase());
        assert!(is_same_file(&canon, &upper));
    }

    /* ---------- 结果结构 ---------- */

    #[test]
    fn cancelled_result_has_no_path() {
        let r = ExportSaveResult::cancelled();
        assert!(!r.saved);
        assert!(r.path.is_none());
        assert_eq!(r.bytes, 0);
    }

    #[test]
    fn saved_result_uses_display_path_form() {
        let r = ExportSaveResult::saved(Path::new(r"D:\下载\笔记.svg"), 42);
        assert!(r.saved);
        assert_eq!(r.path.as_deref(), Some("D:/下载/笔记.svg"));
        assert_eq!(r.bytes, 42);
    }

    #[test]
    fn saved_result_serializes_as_camel_case() {
        let json = serde_json::to_string(&ExportSaveResult::saved(Path::new("a.html"), 3)).unwrap();
        assert!(json.contains("\"saved\":true"), "{json}");
        assert!(json.contains("\"path\":\"a.html\""), "{json}");
        assert!(json.contains("\"bytes\":3"), "{json}");
    }
}
