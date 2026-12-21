//! 统一错误类型。
//!
//! 设计要点（对照架构文档 §4.4 / §6）：
//! * 所有错误最终都会变成 `{ code, message }` 交给前端；
//! * `message` 必须是**中文、用户可读、说清"发生了什么 + 怎么办"**；
//! * 生产代码禁止 `unwrap()`，一律走 `Result`。

use serde::ser::SerializeStruct as _;
use serde::Serialize;

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("找不到这个路径：{0}")]
    NotFound(String),

    #[error("这个路径不在已打开的工作区里，出于安全考虑被拒绝：{0}")]
    OutsideWorkspace(String),

    #[error("路径不合法：{0}")]
    InvalidPath(String),

    #[error("没有权限访问：{0}")]
    Forbidden(String),

    #[error("读写文件失败：{0}")]
    Io(String),

    #[error("文件编码无法识别，可能不是文本文件：{0}")]
    Encoding(String),

    #[error("这个文件在磁盘上被改过了")]
    Conflict(Box<ConflictInfo>),

    #[error("数据库出错：{0}")]
    Db(String),

    #[error("文件内容已变化，请刷新后重试")]
    Stale,

    #[error("这个操作需要先确认才能继续")]
    NeedsConfirm {
        kind: ConfirmKind,
        /// P1-7：确认框需要的结构化信息（比如大目录要显示"共约多少文件"）。
        /// 只有 `largeDirectory` 会带；其他 kind 保持 `None`，序列化时字段直接不出现。
        detail: Option<Box<ConfirmDetail>>,
    },

    #[error("{0}")]
    Other(String),
}

/// 保存冲突时，磁盘上那份文件的现状。
///
/// P1-5：以前这里是 `AppError::Other(serde_json::to_string(&SaveConflict{..}))`，
/// 前端只能拿 `message` 去正则抠 JSON —— 报错文本里出现别的花括号就解析失败，
/// 而且它和真正的"其他错误"共用一个 `other` 错误码，前端没法区分"该弹冲突对话框"
/// 还是"该弹错误提示"。现在它是 `conflict` 错误码的正式载荷，字段直接给前端用。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictInfo {
    /// 磁盘上那份文件的修改时间（秒，浮点以便和前端 JS 的 Date 对齐）
    pub current_mtime: f64,
    /// 磁盘上那份文件的内容哈希
    pub current_hash: String,
    /// 磁盘上当前的完整内容（供"查看差异"用）。超过 200KB 时给 None，
    /// 因为把几十兆正文塞进 IPC 只为了画个 diff 不值得，前端会提示"文件太大，无法预览差异"。
    pub current_content: Option<String>,
    /// 磁盘上那份文件的编码名（如 "utf-8"、"gb18030"）
    pub encoding: String,
    /// 磁盘上那份文件的换行符（"lf" / "crlf" / "cr"）
    pub eol: String,
}

/// 需要用户二次确认的操作类型（前端据此弹不同的对话框）
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConfirmKind {
    /// 执行危险扩展名的脚本
    DangerousFile,
    /// 扫描到大目录，询问是否继续
    LargeDirectory,
    /// 保存时字符无法用原编码表示，询问是否改成 UTF-8
    EncodingLossy,
}

/// 二次确认对话框需要的结构化信息（P1-7）。
///
/// 以前 `needs_confirm` 只有一个 `kind`，前端弹「这个大目录文件很多，是否继续？」
/// 却说不出"到底有多少个"，用户没法判断该不该点确定。现在把估算结果作为
/// `detail` 一起交给前端，`{ fileCount, path }` 直接可显示。
///
/// 两个字段都是可选的：`dangerousFile` / `encodingLossy` 不需要任何附加信息，
/// 它们的载荷里根本不会出现 `detail`（不是 null）。
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmDetail {
    /// 估算的文件数量（大目录用；这是个**估算值**，可能小于真实值）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_count: Option<usize>,
    /// 出问题的那个路径（已转成前端好显示的形态）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

impl AppError {
    /// 需要一个**没有附加信息**的二次确认。
    pub fn needs_confirm(kind: ConfirmKind) -> Self {
        AppError::NeedsConfirm { kind, detail: None }
    }

    /// 需要一个**带附加信息**的二次确认（目前只有大目录会用到）。
    pub fn needs_confirm_detail(kind: ConfirmKind, detail: ConfirmDetail) -> Self {
        AppError::NeedsConfirm {
            kind,
            detail: Some(Box::new(detail)),
        }
    }

    /// 稳定的错误码，前端可以按码做特殊处理。
    pub fn code(&self) -> &'static str {
        match self {
            AppError::NotFound(_) => "not_found",
            AppError::OutsideWorkspace(_) => "outside_workspace",
            AppError::InvalidPath(_) => "invalid_path",
            AppError::Forbidden(_) => "forbidden",
            AppError::Io(_) => "io",
            AppError::Encoding(_) => "encoding",
            AppError::Conflict(_) => "conflict",
            AppError::Db(_) => "db",
            AppError::Stale => "stale",
            AppError::NeedsConfirm { .. } => "needs_confirm",
            AppError::Other(_) => "other",
        }
    }

    pub fn io(e: impl std::fmt::Display) -> Self {
        AppError::Io(e.to_string())
    }

    pub fn other(e: impl std::fmt::Display) -> Self {
        AppError::Other(e.to_string())
    }

    pub fn db(e: impl std::fmt::Display) -> Self {
        AppError::Db(e.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        match e.kind() {
            std::io::ErrorKind::NotFound => AppError::NotFound(e.to_string()),
            std::io::ErrorKind::PermissionDenied => AppError::Forbidden(e.to_string()),
            _ => AppError::Io(e.to_string()),
        }
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        AppError::Db(e.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::Other(format!("数据格式出错：{e}"))
    }
}

/// 给前端用的错误载荷
#[derive(Debug, Serialize)]
pub struct ErrorPayload {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<ConfirmKind>,
}

impl serde::Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        // 五个字段：code / message 人人都有，kind 只有 NeedsConfirm 用，
        // detail 只有带附加信息的 NeedsConfirm 用，conflict 只有 Conflict 用。
        // 没用到的那些走 skip_field 而不是序列化成 null，
        // 前端 `'conflict' in e` / `'detail' in e` 就能判断载荷里有没有。
        let mut st = s.serialize_struct("AppError", 5)?;
        st.serialize_field("code", self.code())?;
        st.serialize_field("message", &self.to_string())?;
        match self {
            AppError::NeedsConfirm { kind, .. } => st.serialize_field("kind", kind)?,
            _ => st.serialize_field("kind", &Option::<ConfirmKind>::None)?,
        }
        match self {
            AppError::NeedsConfirm {
                detail: Some(detail),
                ..
            } => st.serialize_field("detail", detail)?,
            _ => st.skip_field("detail")?,
        }
        match self {
            AppError::Conflict(info) => st.serialize_field("conflict", info)?,
            _ => st.skip_field("conflict")?,
        }
        st.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn io_error_maps_to_friendly_chinese() {
        let e = std::io::Error::new(std::io::ErrorKind::NotFound, "boom");
        let app: AppError = e.into();
        assert_eq!(app.code(), "not_found");
        assert!(app.to_string().contains("找不到这个路径"));
    }

    #[test]
    fn permission_denied_maps_to_forbidden() {
        let e = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "nope");
        let app: AppError = e.into();
        assert_eq!(app.code(), "forbidden");
    }

    #[test]
    fn serializes_code_and_message() {
        let e = AppError::Conflict(Box::new(ConflictInfo {
            current_mtime: 1.5,
            current_hash: "abc".into(),
            current_content: None,
            encoding: "utf-8".into(),
            eol: "lf".into(),
        }));
        let v = serde_json::to_value(&e).expect("serialize");
        assert_eq!(v["code"], "conflict");
        assert!(v["message"].as_str().unwrap_or("").contains("被改过"));
    }

    /// P1-5：冲突详情必须是**独立字段**，不能混在 message 里让前端抠 JSON。
    #[test]
    fn conflict_carries_structured_payload() {
        let e = AppError::Conflict(Box::new(ConflictInfo {
            current_mtime: 1700000000.25,
            current_hash: "deadbeef".into(),
            current_content: Some("# 磁盘版本".into()),
            encoding: "gb18030".into(),
            eol: "crlf".into(),
        }));
        let v = serde_json::to_value(&e).expect("serialize");
        assert_eq!(v["code"], "conflict");
        // camelCase：前端拿到的就是 currentMtime 这些字段名
        assert_eq!(v["conflict"]["currentHash"], "deadbeef");
        assert_eq!(v["conflict"]["encoding"], "gb18030");
        assert_eq!(v["conflict"]["eol"], "crlf");
        assert!(
            (v["conflict"]["currentMtime"].as_f64().unwrap_or(0.0) - 1700000000.25).abs() < 1e-6,
            "mtime 精度不能丢"
        );
        assert_eq!(v["conflict"]["currentContent"], "# 磁盘版本");
        // message 里不该有 JSON 花括号了
        let msg = v["message"].as_str().unwrap_or("");
        assert!(!msg.contains('{'), "message 应为纯中文提示，实际：{msg}");
    }

    /// 其他错误不该带 `conflict` 字段（前端靠字段存在与否判断）。
    #[test]
    fn non_conflict_errors_have_no_conflict_field() {
        let e = AppError::other("磁盘满了");
        let v = serde_json::to_value(&e).expect("serialize");
        assert_eq!(v["code"], "other");
        assert!(
            v.get("conflict").is_none(),
            "普通错误不该有 conflict 字段：{v}"
        );
    }

    /// 需要确认的操作仍然带 kind（P1-5 改 Serialize 时不能把这个丢了）。
    #[test]
    fn needs_confirm_still_carries_kind() {
        let e = AppError::needs_confirm(ConfirmKind::EncodingLossy);
        let v = serde_json::to_value(&e).expect("serialize");
        assert_eq!(v["code"], "needs_confirm");
        assert_eq!(v["kind"], "encodingLossy");
    }

    /// P1-7：大目录确认必须把**文件数量**带给前端，否则对话框只能空口说"很多"。
    #[test]
    fn large_directory_carries_file_count() {
        let e = AppError::needs_confirm_detail(
            ConfirmKind::LargeDirectory,
            ConfirmDetail {
                file_count: Some(12_834),
                path: Some("D:/".to_string()),
            },
        );
        let v = serde_json::to_value(&e).expect("serialize");
        assert_eq!(v["code"], "needs_confirm");
        assert_eq!(v["kind"], "largeDirectory");
        // camelCase：前端读 detail.fileCount
        assert_eq!(v["detail"]["fileCount"], 12_834);
        assert_eq!(v["detail"]["path"], "D:/");
    }

    /// 不带附加信息的确认（危险文件 / 编码丢失）**不能**出现 detail 字段，
    /// 连 `detail: null` 都不行 —— 前端用 `'detail' in e` 判断。
    #[test]
    fn non_large_confirm_has_no_detail_field() {
        for kind in [ConfirmKind::EncodingLossy, ConfirmKind::DangerousFile] {
            let e = AppError::needs_confirm(kind);
            let v = serde_json::to_value(&e).expect("serialize");
            assert_eq!(v["code"], "needs_confirm");
            assert!(
                v.get("detail").is_none(),
                "{kind:?} 不该带 detail 字段：{v}"
            );
            // kind 本身还在
            assert!(v["kind"].is_string(), "{kind:?} 的 kind 丢了：{v}");
        }
    }

    /// 普通错误也不该凭空多出 detail 字段。
    #[test]
    fn non_confirm_errors_have_no_detail_field() {
        let v = serde_json::to_value(AppError::other("磁盘满了")).expect("serialize");
        assert!(v.get("detail").is_none(), "普通错误不该有 detail 字段：{v}");
    }
}
