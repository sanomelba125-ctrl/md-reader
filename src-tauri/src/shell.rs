//! P0-1：系统级「打开」与「在文件夹中显示」。
//!
//! 设计要点（对照架构文档 §6 安全约束）：
//! * 本地路径**先过 `ScopeGuard`**，只有已打开的工作区目录 / 白名单单文件才放行。
//!   这样即使渲染层被投毒，也构造不出一个能打开盘上任意文件的链接。
//! * 外链只允许 `http` / `https` / `mailto` / `tel`。
//!   `javascript:` / `vbscript:` / `data:` / `file:` 以及任何自定义协议一律拒绝——
//!   后者会被系统当成「协议处理程序」调用，等于把命令执行权交出去。
//! * 危险扩展名（脚本 / 可执行 / 安装包）**必须二次确认**，由前端弹红字警告后
//!   带 `confirmed=true` 重调。这是最后一道闸门：用户点开一份别人的笔记，
//!   笔记里写着 `[点我](evil.bat)`，那一下点击不该直接跑起一个批处理。
//!
//! 为什么不用 `@tauri-apps/plugin-opener` 的 JS 侧 API：
//! 那套 API 由 capability 的全局 scope 管，粒度和我们的 `ScopeGuard` 对不上，
//! 等于在安全模型上开第二个口子。这里只用 Rust 侧的库函数，权限收在
//! `capabilities/default.json`（已移除 `opener:default`）。

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use crate::error::{AppError, AppResult, ConfirmKind};
use crate::state::AppState;

/// 危险扩展名：执行/安装前必须让用户二次确认。
///
/// 与前端 `src/render/enhancers/link.ts` 的 `DANGEROUS_EXTS` 保持一致，
/// 但这里是**权威**那份：前端那份只用于决定要不要提前弹警告，
/// 真正的拦截在后端。前端被改坏也绕不过去。
pub const DANGEROUS_EXTS: &[&str] = &[
    // 批处理 / 脚本
    "bat",
    "cmd",
    "ps1",
    "ps1xml",
    "ps2",
    "psc1",
    "psc2",
    "vbs",
    "vbe",
    "vb",
    "wsf",
    "wsh",
    "js",
    "jse",
    "mjs",
    "hta",
    "sh",
    "bash",
    "zsh",
    "py",
    "rb",
    "pl", // 可执行 / 安装包
    "exe",
    "com",
    "scr",
    "pif",
    "msi",
    "msp",
    "msix",
    "appx",
    "jar",
    "application",
    "cpl",
    "msc",
    // 注册表 / 系统配置
    "reg",
    "inf",
    "scf",
    "gpedit",
    // 快捷方式（可指向任意目标）
    "lnk",
    "url",
];

/// 允许交给系统浏览器的协议（小写、含冒号）
const SAFE_SCHEMES: &[&str] = &["http:", "https:", "mailto:", "tel:"];

/// 明确拒绝的协议（比白名单更早命中，给出更清楚的提示）
const DENIED_SCHEMES: &[&str] = &[
    "javascript:",
    "vbscript:",
    "data:",
    "file:",
    "blob:",
    "about:",
];

/// 取小写扩展名（不含点）。没有扩展名返回空串。
pub fn ext_of(path: &str) -> String {
    let trimmed = path.trim().trim_matches('"');
    let name = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    match name.rsplit_once('.') {
        // `.gitignore` 这种「点开头无主名」的不算扩展名
        Some((stem, ext)) if !stem.is_empty() => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// 这个路径是不是危险类型
pub fn is_dangerous(path: &str) -> bool {
    let ext = ext_of(path);
    !ext.is_empty() && DANGEROUS_EXTS.contains(&ext.as_str())
}

/// 分类结果：要么是外链，要么是本地路径
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenTarget {
    Url(String),
    File(PathBuf),
}

/// 把用户/文档给出的目标分类成「外链」或「本地路径」，并挡掉危险协议。
pub fn classify(raw: &str) -> AppResult<OpenTarget> {
    // 去掉首尾空白与包住整个串的引号（有些 markdown 会写成 <...>）
    let s = raw.trim();
    let s = s
        .strip_prefix('<')
        .and_then(|x| x.strip_suffix('>'))
        .map(|x| x.trim())
        .unwrap_or(s);

    if s.is_empty() {
        return Err(AppError::InvalidPath("要打开的目标是空的".into()));
    }

    let lower = s.to_ascii_lowercase();

    for bad in DENIED_SCHEMES {
        if lower.starts_with(bad) {
            return Err(AppError::Other(format!(
                "出于安全考虑，不允许打开这种链接：{}",
                &s[..bad.len().min(s.len())]
            )));
        }
    }

    for ok in SAFE_SCHEMES {
        if lower.starts_with(ok) {
            return Ok(OpenTarget::Url(s.to_string()));
        }
    }

    // 协议相对写法 `//example.com/a`：按 https 打开
    if let Some(rest) = s.strip_prefix("//") {
        if !rest.is_empty() {
            return Ok(OpenTarget::Url(format!("https://{rest}")));
        }
    }

    // 走到这里还带「scheme:」的，说明是没被允许的协议。
    // 注意 Windows 盘符 `C:\x` 的冒号在下标 1，必须排除，否则整个功能不可用。
    if let Some(pos) = s.find(':') {
        if pos > 1 {
            let scheme = &s[..pos];
            let looks_like_scheme = scheme
                .chars()
                .next()
                .map(|c| c.is_ascii_alphabetic())
                .unwrap_or(false)
                && scheme
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
            if looks_like_scheme {
                return Err(AppError::Other(format!(
                    "不支持的链接协议：{scheme}（只允许 http / https / mailto / tel）"
                )));
            }
        }
    }

    Ok(OpenTarget::File(PathBuf::from(s)))
}

/// 打开外链或本地文件。返回给用户看的一句话说明。
///
/// `confirmed` 为真表示用户已经在红字警告里点过「仍然打开」。
pub fn open(app: &AppHandle, raw: &str, confirmed: bool) -> AppResult<String> {
    match classify(raw)? {
        OpenTarget::Url(url) => {
            tauri_plugin_opener::open_url(&url, None::<&str>)
                .map_err(|e| AppError::other(format!("系统浏览器打不开这个链接：{e}")))?;
            Ok(format!("已用系统浏览器打开：{url}"))
        }
        OpenTarget::File(p) => {
            let state = app.state::<AppState>();
            // ScopeGuard 是权威边界：工作区外的路径在这里就被拒了
            let full = state.with_scope(|g| g.check(&p))?;
            if !full.exists() {
                return Err(AppError::NotFound(full.to_string_lossy().to_string()));
            }
            let shown = full.to_string_lossy().to_string();

            if !confirmed && is_dangerous(&shown) {
                return Err(AppError::needs_confirm(ConfirmKind::DangerousFile));
            }

            tauri_plugin_opener::open_path(&full, None::<&str>)
                .map_err(|e| AppError::other(format!("系统打不开这个文件：{e}")))?;
            Ok(format!("已用默认程序打开：{shown}"))
        }
    }
}

/// 在资源管理器里选中这个文件/文件夹。
///
/// v3.2：Android 上没有「资源管理器」这个概念（`tauri_plugin_opener` 的
/// `reveal_item_in_dir` 也不是每个平台都有实现），直接给明确的不支持错误，
/// 而不是让插件在内部返回一个用户看不懂的 IO 错误。
pub fn reveal(app: &AppHandle, raw: &str) -> AppResult<String> {
    let p = PathBuf::from(raw.trim());
    let state = app.state::<AppState>();
    let full = state.with_scope(|g| g.check(&p))?;
    if !full.exists() {
        return Err(AppError::NotFound(full.to_string_lossy().to_string()));
    }
    #[cfg(target_os = "android")]
    {
        let _ = full;
        return Err(AppError::other(
            "当前平台没有「在文件夹中显示」这个概念，请在文件管理器里打开",
        ));
    }
    #[cfg(not(target_os = "android"))]
    {
        tauri_plugin_opener::reveal_item_in_dir(&full)
            .map_err(|e| AppError::other(format!("打不开资源管理器：{e}")))?;
        Ok(format!("已在文件夹中显示：{}", full.to_string_lossy()))
    }
}

/* ===================== 第十一轮 S6：用指定程序打开 ===================== */

/// 编辑器路径里绝不允许出现的字符。
///
/// 这里**不拼命令行**（用 `Command::arg` 逐参传递，Windows 的参数转义由
/// 标准库负责），但编辑器路径本身是用户手填的，含这些字符只可能是笔误
/// 或者有人想塞东西进来。直接拒掉比事后解释清楚容易。
const BAD_EDITOR_CHARS: &[char] = &['\0', '&', '|', '>', '<', ';', '\n', '\r', '"'];

/// 校验并返回「可执行程序」的路径，供 `shell_open_with` 用。**纯函数**。
///
/// 允许三种写法：绝对路径（`D:\Tools\np\notepad++.exe`）、带扩展名的裸程序名
/// （`code.cmd`）、以及不带任何分隔符的命令名（`notepad`，交给 `PATH` 解析）。
/// **带分隔符但又不是绝对路径**的（`..\evil.exe`、`tools\x.exe`）一律拒绝 ——
/// 它相对于「进程当前目录」，而那个目录用户无从得知，行为不可预测。
pub fn editor_program(editor: &str) -> AppResult<String> {
    let e = editor.trim();
    if e.is_empty() {
        return Err(AppError::InvalidPath("程序名是空的".into()));
    }
    if e.len() > 520 {
        return Err(AppError::InvalidPath("程序路径太长了".into()));
    }
    if let Some(bad) = e.chars().find(|c| BAD_EDITOR_CHARS.contains(c)) {
        return Err(AppError::InvalidPath(format!(
            "程序路径里不能有 {} 这样的字符",
            bad.escape_default()
        )));
    }
    let has_sep = e.contains('\\') || e.contains('/');
    if has_sep && !Path::new(e).is_absolute() {
        return Err(AppError::InvalidPath(format!(
            "请填完整路径（例如 D:\\Tools\\Notepad++\\notepad++.exe），收到的是：{e}"
        )));
    }
    if crate::path_guard::is_unc_like(e) {
        return Err(AppError::InvalidPath(
            "不支持网络路径（UNC）上的程序".into(),
        ));
    }
    Ok(e.to_string())
}

/// 用指定程序（或系统「打开方式」对话框）打开一个文件。
///
/// 与 [`open`] 的分工：`open` 走系统默认关联程序；这里让用户自己指定，
/// 用于「我的 .md 想用 Typora 打开」这类需求。
///
/// 三道闸门，一道都不省，全部在 [`validate_open_target`] 里：
/// 1. 路径校验与 [`crate::browse::reveal_target`] 同级（**不是** `ScopeGuard`）；
/// 2. 必须真实存在且是**普通文件**（目录交给 explorer，不该进这里）；
/// 3. 危险扩展名（`.bat` / `.exe` / `.ps1` …）**一律拒绝**，不给二次确认的机会 ——
///    用指定程序打开一个脚本，等于让它跑起来，这个动作没有正当用途。
///
/// R12-P1-4：第一道闸门原来写的是 `state.with_scope(|g| g.check(&p))?`，
/// 于是「最近打开」里一篇早先读过、但现在不在任何工作区根里的笔记，点
/// 「用外部程序打开」直接报 `OutsideWorkspace` —— 用户无法理解：文件就在
/// 那儿，阅读器刚才还读过它。`ScopeGuard` 守的是「阅读器能读到哪些内容」，
/// 不该管「用户想用哪个程序看一个他自己能打开的文件」。
///
/// 「用其他程序打开」的路径校验（抽成纯函数以便单测 —— 真去启动进程没法测）。
///
/// 边界与 [`crate::browse::reveal_target`] 同级：
/// * 拒空串、拒 UNC（`\\server\share`）、拒相对路径；
/// * `canonicalize`（吃掉 `..` 与符号链接，防止绕过）；
/// * 必须真实存在、且是**普通文件**；
/// * **危险扩展名一律拒绝** —— 这条才是本命令的真正攻击面：用指定程序打开
///   一个 `.bat`/`.exe` 等于让它跑起来，而「打开一篇笔记」没有这种风险。
pub fn validate_open_target(raw: &str) -> AppResult<PathBuf> {
    let full = crate::browse::reveal_target(raw)?;
    let shown = full.to_string_lossy().to_string();
    if !full.is_file() {
        return Err(AppError::InvalidPath(
            "「用其他程序打开」只对文件有用，文件夹请在资源管理器里打开".into(),
        ));
    }
    if is_dangerous(&shown) {
        return Err(AppError::Other(
            "出于安全考虑，不允许用其他程序打开可执行/脚本类文件".into(),
        ));
    }
    Ok(full)
}

/// 用指定程序（或系统「打开方式」对话框）打开一个文件。
///
/// 与 [`open`] 的分工：`open` 走系统默认关联程序；这里让用户自己指定，
/// 用于「我的 .md 想用 Typora 打开」这类需求。
///
/// 路径校验见 [`validate_open_target`]（与 `browse::reveal_target` 同级，
/// **不是** `ScopeGuard` —— 理由写在那里）。
pub fn open_with(_app: &AppHandle, raw: &str, editor: Option<&str>) -> AppResult<String> {
    let full = validate_open_target(raw)?;
    let shown = full.to_string_lossy().to_string();

    let Some(editor) = editor.map(str::trim).filter(|e| !e.is_empty()) else {
        // 没填程序名 → 弹系统「打开方式」对话框，让用户自己挑。
        #[cfg(target_os = "windows")]
        {
            std::process::Command::new("rundll32.exe")
                .arg("shell32.dll,OpenAs_RunDLL")
                .arg(&full)
                .spawn()
                .map_err(|e| AppError::other(format!("打不开「打开方式」对话框：{e}")))?;
        }
        #[cfg(not(target_os = "windows"))]
        {
            // 非 Windows 没有等价物：直接走默认程序，别让按钮点了没反应。
            tauri_plugin_opener::open_path(&full, None::<&str>)
                .map_err(|e| AppError::other(format!("系统打不开这个文件：{e}")))?;
        }
        return Ok(format!("已弹出「打开方式」对话框：{shown}"));
    };

    let program = editor_program(editor)?;
    // v3.2：Android 上没有「用指定程序打开」这条路 —— 沙箱里只有系统
    // 允许的那几个 Activity，随便 spawn 一个可执行文件既不合法也不会成功。
    // 明确拒绝，避免抛出一个底层 IO 错误让用户以为程序路径填错了。
    #[cfg(target_os = "android")]
    {
        let _ = program;
        let _ = &full;
        return Err(AppError::other(
            "当前平台不支持「用其他程序打开」，请用系统分享或文件管理器",
        ));
    }
    // 逐参传递，绝不拼字符串。`&full` 是 PathBuf，Windows 上的引号与空格
    // 转义由 `std::process::Command` 负责，注入面为零。
    #[cfg(not(target_os = "android"))]
    {
        std::process::Command::new(&program)
            .arg(&full)
            .spawn()
            .map_err(|e| {
                AppError::other(format!(
                    "启动 {program} 失败：{e}（程序名或路径可能填错了）"
                ))
            })?;
        Ok(format!("已用 {program} 打开：{shown}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ext_of_handles_windows_and_posix_paths() {
        assert_eq!(ext_of(r"D:\a\b.TXT"), "txt");
        assert_eq!(ext_of("D:/a/b/c.Mdown"), "mdown");
        assert_eq!(ext_of("/tmp/x.tar.gz"), "gz");
        assert_eq!(ext_of("README"), "");
        assert_eq!(ext_of(r"D:\a\.gitignore"), "");
    }

    #[test]
    fn dangerous_covers_audit_list() {
        // 审计特别点名的 9 个必须在名单里
        for e in [
            "bat", "cmd", "ps1", "exe", "vbs", "msi", "com", "scr", "jar",
        ] {
            assert!(is_dangerous(&format!("x.{e}")), "{e} 应该在危险名单里");
        }
        // 常规文档不算危险
        for e in ["md", "txt", "png", "pdf", "json"] {
            assert!(!is_dangerous(&format!("x.{e}")), "{e} 不该算危险");
        }
    }

    #[test]
    fn classify_extracts_http_and_mailto() {
        assert_eq!(
            classify("https://example.com/a?b=1").expect("https"),
            OpenTarget::Url("https://example.com/a?b=1".into())
        );
        assert_eq!(
            classify("HTTP://EXAMPLE.COM").expect("大小写不敏感"),
            OpenTarget::Url("HTTP://EXAMPLE.COM".into())
        );
        assert_eq!(
            classify("mailto:a@b.c").expect("mailto"),
            OpenTarget::Url("mailto:a@b.c".into())
        );
    }

    #[test]
    fn classify_treats_drive_letter_as_path() {
        // 盘符的冒号在下标 1，不能被当成协议
        assert_eq!(
            classify(r"D:\notes\a.md").expect("Windows 路径"),
            OpenTarget::File(PathBuf::from(r"D:\notes\a.md"))
        );
        assert_eq!(
            classify("D:/notes/a.md").expect("正斜杠路径"),
            OpenTarget::File(PathBuf::from("D:/notes/a.md"))
        );
    }

    #[test]
    fn classify_strips_angle_brackets() {
        assert_eq!(
            classify("<https://example.com>").expect("尖括号包裹"),
            OpenTarget::Url("https://example.com".into())
        );
    }

    #[test]
    fn classify_rejects_dangerous_schemes() {
        for bad in [
            "javascript:alert(1)",
            "vbscript:msgbox",
            "data:text/html,<script>",
            "file:///C:/Windows/System32/calc.exe",
            "blob:http://x/y",
            "about:blank",
        ] {
            let e = classify(bad).expect_err(bad);
            assert_eq!(e.code(), "other", "{bad} 应被拒绝");
        }
    }

    #[test]
    fn classify_rejects_unknown_scheme() {
        // 自定义协议会被系统当成「协议处理程序」调用，必须挡
        let e = classify("ms-settings:privacy").expect_err("应拒绝");
        assert!(e.to_string().contains("不支持的链接协议"), "{e}");
    }

    #[test]
    fn classify_rejects_empty() {
        assert_eq!(classify("   ").expect_err("空").code(), "invalid_path");
    }

    #[test]
    fn classify_protocol_relative_becomes_https() {
        assert_eq!(
            classify("//cdn.example.com/x.png").expect("协议相对"),
            OpenTarget::Url("https://cdn.example.com/x.png".into())
        );
    }

    #[test]
    fn dangerous_scheme_matched_case_insensitively() {
        assert_eq!(
            classify("JavaScript:alert(1)").expect_err("应拒绝").code(),
            "other"
        );
    }

    /* ------------------ 第十一轮 S6：shell_open_with 的纯逻辑 ------------------ */

    #[test]
    fn editor_program_accepts_absolute_bare_and_plain_names() {
        // 绝对路径
        assert_eq!(
            editor_program(r"D:\Tools\Notepad++\notepad++.exe").expect("绝对路径"),
            r"D:\Tools\Notepad++\notepad++.exe"
        );
        // 正斜杠的绝对路径也认
        assert_eq!(
            editor_program("D:/Tools/code.cmd").expect("正斜杠绝对路径"),
            "D:/Tools/code.cmd"
        );
        // 裸程序名：交给 PATH 解析
        assert_eq!(editor_program("notepad").expect("裸名"), "notepad");
        assert_eq!(
            editor_program("code.cmd").expect("带扩展名的裸名"),
            "code.cmd"
        );
        // 前后空白被吃掉
        assert_eq!(
            editor_program("  notepad.exe  ").expect("空白"),
            "notepad.exe"
        );
    }

    #[test]
    fn editor_program_rejects_injection_characters() {
        // 这些字符只可能来自笔误或注入尝试。逐参传递已经让注入无效，
        // 但仍然拒掉：给用户一个明确的错，比让它安静地跑起来好。
        for bad in [
            r"D:\a&b\notepad.exe",
            r"D:\a|b\notepad.exe",
            r"D:\a>b\notepad.exe",
            r"D:\a<b\notepad.exe",
            r"D:\a;b\notepad.exe",
            "D:\\a\nb\\notepad.exe",
            "D:\\a\rb\\notepad.exe",
            r#"D:\a"b\notepad.exe"#,
        ] {
            let e = editor_program(bad).expect_err(&format!("{bad:?} 应被拒绝"));
            assert_eq!(e.code(), "invalid_path", "{bad:?}");
        }
        // NUL 单独测（字符串字面量里不好写）
        let with_nul = format!("notepad{}", '\0');
        assert!(editor_program(&with_nul).is_err());
    }

    #[test]
    fn editor_program_rejects_relative_with_separator_and_unc() {
        // 带分隔符却不是绝对路径：相对「进程当前目录」，行为不可预测
        for bad in [r"..\evil.exe", r"tools\notepad.exe", "./x", "../x"] {
            let e = editor_program(bad).expect_err(&format!("{bad:?} 应被拒绝"));
            assert_eq!(e.code(), "invalid_path", "{bad:?}");
        }
        // UNC
        assert_eq!(
            editor_program(r"\\server\share\notepad.exe")
                .expect_err("UNC")
                .code(),
            "invalid_path"
        );
        // R13-P2-4：正斜杠 / 混写斜杠 UNC 与设备路径前缀也要拦。
        // 这些形态 `Path::is_absolute()` 在 Windows 上为 true，上面那道
        // 「带分隔符但不是绝对路径」拦不住，只判 `\\` 开头同样漏。
        for bad in [
            "//server/share/notepad.exe",
            r"\/server\share\notepad.exe",
            r"/\server/share/notepad.exe",
            r"\\?\UNC\server\share\notepad.exe",
            r"\\?\C:\Tools\notepad.exe",
            r"\\.\COM1",
        ] {
            assert_eq!(
                editor_program(bad)
                    .expect_err(&format!("{bad:?} 应被拒绝"))
                    .code(),
                "invalid_path",
                "{bad:?}"
            );
        }
    }

    #[test]
    fn editor_program_rejects_empty_and_overlong() {
        assert_eq!(editor_program("").expect_err("空").code(), "invalid_path");
        assert_eq!(
            editor_program("   ").expect_err("全空白").code(),
            "invalid_path"
        );
        let long = "a".repeat(600);
        assert_eq!(
            editor_program(&long).expect_err("太长").code(),
            "invalid_path"
        );
    }

    /*
     * R12-P1-4：「用其他程序打开」不再要求文件在 ScopeGuard 白名单里。
     *
     * 这是本轮最容易被后人「顺手改回去」的一处 —— 看到 `open_with` 不做
     * `with_scope` 检查，很容易以为是漏了。所以这里把判据固定下来：
     * 真正该拦的是**危险扩展名**，不是「不在工作区」。
     */
    #[test]
    fn open_target_rejects_empty_relative_and_unc() {
        for bad in ["", "   ", "a.md", r"..\a.md", "./a.md"] {
            let e = validate_open_target(bad).expect_err(&format!("{bad:?} 应被拒绝"));
            assert_eq!(e.code(), "invalid_path", "{bad:?}");
        }
        assert_eq!(
            validate_open_target(r"\\server\share\a.md")
                .expect_err("UNC")
                .code(),
            "invalid_path"
        );
    }

    #[test]
    fn open_target_requires_existence_and_a_regular_file() {
        let missing = std::env::temp_dir().join("md-reader-no-such-file-r12.md");
        let _ = std::fs::remove_file(&missing);
        assert_eq!(
            validate_open_target(&missing.to_string_lossy())
                .expect_err("不存在")
                .code(),
            "not_found"
        );
        // 目录也不行：这是「打开文件」，目录该交给资源管理器
        let dir = std::env::temp_dir();
        assert_eq!(
            validate_open_target(&dir.to_string_lossy())
                .expect_err("目录")
                .code(),
            "invalid_path"
        );
    }

    #[test]
    fn open_target_rejects_dangerous_extensions_even_when_they_exist() {
        // 关键回归：文件**存在**、路径**合法**，但扩展名危险 —— 必须拒绝。
        // 这条如果被删掉，「用外部程序打开」就变成了任意代码执行入口。
        let dir = std::env::temp_dir().join("md-reader-r12-danger");
        std::fs::create_dir_all(&dir).expect("建临时目录");
        for name in ["evil.bat", "evil.ps1", "evil.exe", "evil.cmd"] {
            let p = dir.join(name);
            std::fs::write(&p, b"x").expect("写临时文件");
            let r = validate_open_target(&p.to_string_lossy());
            assert!(r.is_err(), "{name} 必须被危险扩展名闸门拒绝");
            assert_eq!(r.expect_err("上面已断言").code(), "other", "{name}");
        }
        // 普通笔记照旧放行
        let ok = dir.join("note.md");
        std::fs::write(&ok, b"# hi").expect("写笔记");
        assert!(
            validate_open_target(&ok.to_string_lossy()).is_ok(),
            "普通 md 必须放行（这正是 P1-4 要修的：不在工作区也能用外部程序打开）"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
