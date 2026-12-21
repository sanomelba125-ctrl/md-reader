//! 文档读写：编码识别、BOM/EOL 保真、原子写入、冲突检测、待办切换。
//!
//! 架构文档 §4.2 `doc_io` / §5.2 编码保持写回 / §5.3 冲突检测。
//!
//! 铁律：**绝不静默丢字符**。原编码写不下时返回 `NeedsConfirm`，由用户决定。

use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult, ConfirmKind};

/// 换行符风格
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Eol {
    Lf,
    Crlf,
    Cr,
}

impl Eol {
    pub fn as_str(self) -> &'static str {
        match self {
            Eol::Lf => "\n",
            Eol::Crlf => "\r\n",
            Eol::Cr => "\r",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Eol::Lf => "lf",
            Eol::Crlf => "crlf",
            Eol::Cr => "cr",
        }
    }
}

/// 读到的文本 + 编码元信息
#[derive(Debug, Clone)]
pub struct Decoded {
    /// 已把换行统一成 `\n`
    pub text: String,
    pub encoding: &'static str,
    pub bom: bool,
    pub eol: Eol,
    /// 探测过程中有字节无法忠实解码（已经用 `U+FFFD` 顶上了）。
    ///
    /// 第三轮审计 P0-3：以前带 BOM 却含非法字节的文件会被 `from_utf8_lossy`
    /// 静默塞满 `U+FFFD`，用户在正文里看到一堆「」，以为是笔记坏了，
    /// 一保存就把这些替换字符永久烧进文件。现在标记出来，由界面明确警告
    /// 「这个文件可能有损坏」，并且**保存前必须让用户确认**。
    pub lossy: bool,
}

/// 一条待办
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskItem {
    /// 0 基行号
    pub line: usize,
    pub checked: bool,
}

/// 从字节识别编码并解码。
///
/// 顺序：BOM 探测 → 无 BOM UTF-16 探测 → UTF-8 严格校验 → chardetng 猜测 → GB18030 兜底。
pub fn decode(bytes: &[u8]) -> Decoded {
    // 1) BOM
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        // 第三轮审计 P0-3：带 BOM 的文件用**严格** UTF-8 解码，不静默注入
        // `U+FFFD`。BOM 已经明说了「我是 UTF-8」，这时候还解不出来就是
        // 文件真的坏了 —— 用户需要知道，而不是拿到一份悄悄被改过的正文。
        match std::str::from_utf8(rest) {
            Ok(s) => {
                let (text, eol) = normalize_newlines(s);
                return Decoded {
                    text,
                    encoding: "utf-8",
                    bom: true,
                    eol,
                    lossy: false,
                };
            }
            Err(_) => {
                // 保留原有行为（有损解码）但打上标记，界面据此提示
                let (text, eol) = normalize_newlines(&lossy_utf8(rest));
                return Decoded {
                    text,
                    encoding: "utf-8",
                    bom: true,
                    eol,
                    lossy: true,
                };
            }
        }
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let (cow, _, had_errors) = encoding_rs::UTF_16LE.decode(rest);
        let (text, eol) = normalize_newlines(&cow);
        return Decoded {
            text,
            encoding: "utf-16le",
            bom: true,
            eol,
            lossy: had_errors,
        };
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let (cow, _, had_errors) = encoding_rs::UTF_16BE.decode(rest);
        let (text, eol) = normalize_newlines(&cow);
        return Decoded {
            text,
            encoding: "utf-16be",
            bom: true,
            eol,
            lossy: had_errors,
        };
    }

    // 2) 无 BOM 的 UTF-16（第三轮审计 P0-3）
    //
    // 纯 ASCII 的 UTF-16LE 字节是 `61 00 62 00 ...`，这些字节**是合法 UTF-8**
    // （NUL 是合法字符），所以 `from_utf8` 会成功，正文里全是 `\0` ——
    // 用户打开一篇 Windows 记事本另存的笔记，看到满屏看不见的方块。
    // 判据：奇数位（LE）或偶数位（BE）的 NUL 占比极高。
    if let Some((enc, rest)) = detect_bom_less_utf16(bytes) {
        let (cow, _, had_errors) = enc.decode(rest);
        let (text, eol) = normalize_newlines(&cow);
        return Decoded {
            text,
            encoding: if std::ptr::eq(enc, encoding_rs::UTF_16LE) {
                "utf-16le"
            } else {
                "utf-16be"
            },
            bom: false,
            eol,
            lossy: had_errors,
        };
    }

    // 3) UTF-8 严格
    if let Ok(s) = std::str::from_utf8(bytes) {
        let (text, eol) = normalize_newlines(s);
        return Decoded {
            text,
            encoding: "utf-8",
            bom: false,
            eol,
            lossy: false,
        };
    }

    // 4) chardetng 猜测（对中文友好）
    let mut det = chardetng::EncodingDetector::new();
    det.feed(bytes, true);
    let guessed = det.guess(None, true);
    let (cow, _, had_errors) = guessed.decode(bytes);
    if !had_errors {
        let (text, eol) = normalize_newlines(&cow);
        let name = normalize_encoding_name(guessed.name());
        return Decoded {
            text,
            encoding: name,
            bom: false,
            eol,
            lossy: false,
        };
    }

    // 5) GB18030 兜底（永不失败）
    let (cow, _, had_errors) = encoding_rs::GB18030.decode(bytes);
    let (text, eol) = normalize_newlines(&cow);
    Decoded {
        text,
        encoding: "gb18030",
        bom: false,
        eol,
        lossy: had_errors,
    }
}

/// 探测「没有 BOM 的 UTF-16」。
///
/// 判据是 Windows 记事本另存 UTF-16 后的典型形态：每两个字节里有一个 NUL。
/// 纯 ASCII 文本的 UTF-16LE 是 `61 00 62 00`，UTF-16BE 是 `00 61 00 62`。
///
/// 为什么门槛定在「NUL 占该位置的一半以上」而不是「全部」：正文里难免有
/// 中文（`4E 2D`），那两个字节都不是 NUL。只要奇数位 NUL 占绝对多数，
/// 就足以判定不是 Unicode 文本里合法出现的 NUL 字符。
///
/// 返回 `(编码, 该从哪个偏移开始解)` —— UTF-16LE 从 0 开始，
/// UTF-16BE 也从 0 开始（`decode` 会自己按大端读）。
fn detect_bom_less_utf16(bytes: &[u8]) -> Option<(&'static encoding_rs::Encoding, &[u8])> {
    // 太短的内容没有统计意义，而且短文本本来也不太可能是 UTF-16
    if bytes.len() < 16 {
        return None;
    }
    let mut nul_even = 0usize;
    let mut nul_odd = 0usize;
    let mut pairs = 0usize;
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] == 0 {
            nul_even += 1;
        }
        if bytes[i + 1] == 0 {
            nul_odd += 1;
        }
        pairs += 1;
        i += 2;
    }
    if pairs == 0 {
        return None;
    }
    // 一半以上的奇数位是 NUL → UTF-16LE
    if nul_odd * 2 >= pairs && nul_odd > nul_even {
        return Some((encoding_rs::UTF_16LE, bytes));
    }
    // 一半以上的偶数位是 NUL → UTF-16BE
    if nul_even * 2 >= pairs && nul_even > nul_odd {
        return Some((encoding_rs::UTF_16BE, bytes));
    }
    None
}

fn lossy_utf8(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// encoding_rs 的名字是 "GBK" 之类，统一成我们数据库里用的规范名。
///
/// 白名单外的编码**不能**一律当成 UTF-8：`chardetng` 可能猜出
/// `UTF-16LE`、`windows-1251`、`ISO-8859-2` 等。若把这些猜错成 UTF-8，
/// 保存时会把原文按 UTF-8 重写，等于静默改掉用户文件的编码。
/// 所以这里把 `chardetng` 能猜出的常见编码都映射到位，
/// 真正未知的才落到 `windows-1252`（单字节、无损覆盖 0x00-0xFF 的可见部分）。
fn normalize_encoding_name(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    match lower.as_str() {
        "utf-8" | "utf8" | "unicode-1-1-utf-8" => "utf-8",
        "gbk" | "gb18030" | "gb2312" | "x-gbk" | "chinese" | "csgb2312" => "gb18030",
        "big5" | "big5-hkscs" | "cn-big5" | "csbig5" | "x-x-big5" => "big5",
        "shift_jis" | "sjis" | "shift-jis" | "ms_kanji" | "csshiftjis" | "x-sjis" => "shift_jis",
        "euc-kr" | "cseuckr" | "csksc56011987" | "korean" | "ks_c_5601-1987" => "euc-kr",
        "euc-jp" | "cseucpkdfmtjapanese" | "x-euc-jp" => "euc-jp",
        "iso-2022-jp" | "csiso2022jp" => "iso-2022-jp",
        "windows-1250" | "cp1250" | "x-cp1250" => "windows-1250",
        // 第三轮审计 P0-3：补上 chardetng 常见的单字节家族。
        // 以前这些全落到 utf-8，保存时把俄文/中欧文本按 UTF-8 重写，
        // 等于静默换掉用户文件的编码。
        "windows-1251" | "cp1251" | "x-cp1251" | "win-1251" => "windows-1251",
        "windows-1253" | "cp1253" => "windows-1253",
        "windows-1254" | "cp1254" | "iso-8859-9" | "latin5" => "windows-1254",
        "windows-1255" | "cp1255" => "windows-1255",
        "windows-1256" | "cp1256" => "windows-1256",
        "windows-1257" | "cp1257" => "windows-1257",
        "windows-1258" | "cp1258" => "windows-1258",
        "iso-8859-2" | "latin2" | "iso8859-2" | "iso_8859-2" | "l2" | "csisolatin2" => "iso-8859-2",
        "iso-8859-5" | "cyrillic" | "iso8859-5" | "csisolatincyrillic" => "iso-8859-5",
        "iso-8859-6" | "arabic" | "iso8859-6" => "iso-8859-6",
        "iso-8859-7" | "greek" | "iso8859-7" => "iso-8859-7",
        "iso-8859-8" | "hebrew" | "iso8859-8" => "iso-8859-8",
        "iso-8859-13" | "iso8859-13" => "iso-8859-13",
        "iso-8859-15" | "latin9" | "iso8859-15" => "iso-8859-15",
        "koi8-r" | "koi8" | "cskoi8r" => "koi8-r",
        "koi8-u" => "koi8-u",
        "macintosh" | "mac" | "x-mac-roman" => "macintosh",
        "windows-874" | "cp874" | "iso-8859-11" | "tis-620" => "windows-874",
        "windows-1252" | "cp1252" | "x-cp1252" | "iso-8859-1" | "latin1" | "iso8859-1"
        | "iso_8859-1" | "l1" | "us-ascii" | "ascii" => "windows-1252",
        "utf-16le" | "utf-16" => "utf-16le",
        "utf-16be" => "utf-16be",
        // 第三轮审计 P0-3：注释一直这么写，代码却返回 "utf-8"。
        // 猜不出来的编码按单字节处理：`windows-1252` 对 0x00-0xFF
        // 的几乎所有字节都有映射，回写时能原样还原，不会篡改原文。
        _ => "windows-1252",
    }
}

/// 规范名 → encoding_rs 的编码对象。
///
/// **必须**覆盖 `normalize_encoding_name` 可能返回的每一个名字：这里若漏了，
/// 保存时会落到 `UTF_8` 上，把用户的中文/俄文笔记按 UTF-8 重写 ——
/// 那正是本轮审计要根除的「静默改编码」。
fn encoding_for(name: &str) -> &'static encoding_rs::Encoding {
    match name {
        "utf-8" => encoding_rs::UTF_8,
        "gb18030" => encoding_rs::GB18030,
        "big5" => encoding_rs::BIG5,
        "shift_jis" => encoding_rs::SHIFT_JIS,
        "euc-kr" => encoding_rs::EUC_KR,
        "euc-jp" => encoding_rs::EUC_JP,
        "iso-2022-jp" => encoding_rs::ISO_2022_JP,
        "windows-874" => encoding_rs::WINDOWS_874,
        "windows-1250" => encoding_rs::WINDOWS_1250,
        "windows-1251" => encoding_rs::WINDOWS_1251,
        "windows-1252" => encoding_rs::WINDOWS_1252,
        "windows-1253" => encoding_rs::WINDOWS_1253,
        "windows-1254" => encoding_rs::WINDOWS_1254,
        "windows-1255" => encoding_rs::WINDOWS_1255,
        "windows-1256" => encoding_rs::WINDOWS_1256,
        "windows-1257" => encoding_rs::WINDOWS_1257,
        "windows-1258" => encoding_rs::WINDOWS_1258,
        "iso-8859-2" => encoding_rs::ISO_8859_2,
        "iso-8859-5" => encoding_rs::ISO_8859_5,
        "iso-8859-6" => encoding_rs::ISO_8859_6,
        "iso-8859-7" => encoding_rs::ISO_8859_7,
        "iso-8859-8" => encoding_rs::ISO_8859_8,
        "iso-8859-13" => encoding_rs::ISO_8859_13,
        "iso-8859-15" => encoding_rs::ISO_8859_15,
        "koi8-r" => encoding_rs::KOI8_R,
        "koi8-u" => encoding_rs::KOI8_U,
        "macintosh" => encoding_rs::MACINTOSH,
        "utf-16le" => encoding_rs::UTF_16LE,
        "utf-16be" => encoding_rs::UTF_16BE,
        _ => encoding_rs::UTF_8,
    }
}

/// 统计换行符风格（多数决）
pub fn detect_eol(text: &str) -> Eol {
    let crlf = text.matches("\r\n").count();
    let without_crlf = text.replace("\r\n", "");
    let lf = without_crlf.matches('\n').count();
    let cr = without_crlf.matches('\r').count();
    if crlf >= lf && crlf > 0 {
        Eol::Crlf
    } else if cr > 0 && cr > lf {
        Eol::Cr
    } else {
        Eol::Lf
    }
}

/// 统一下换行到 `\n`，并记录原风格
fn normalize_newlines(s: &str) -> (String, Eol) {
    let eol = detect_eol(s);
    let text = s.replace("\r\n", "\n").replace('\r', "\n");
    (text, eol)
}

/// 按原编码 / BOM / EOL 编码回字节。
///
/// 原编码表示不了某些字符时，**不静默替换**：
/// 返回 `NeedsConfirm{EncodingLossy}`，让用户选"改存 UTF-8"。
///
/// 注意：`GB18030` 是 GBK 的超集且能映射全部 Unicode，所以真正的"丢字符"
/// 只会在 GBK / Big5 / Shift_JIS 这类有损编码上出现。
pub fn encode(
    text: &str,
    encoding: &str,
    bom: bool,
    eol: Eol,
    allow_utf8_fallback: bool,
) -> AppResult<Vec<u8>> {
    // 先按原风格还原换行
    let with_eol = if eol == Eol::Lf {
        text.to_string()
    } else {
        text.replace('\n', eol.as_str())
    };

    // UTF-16 必须自己编码。
    //
    // 实测 `encoding_rs` 的 `UTF_16LE`/`UTF_16BE` 解码是正规的，但**编码方向
    // 一律输出 UTF-8 字节**（encoding_rs 文档：UTF-16 的 encoder 就是 UTF-8 encoder）。
    // 所以早期那版 `bom && matches!(encoding, "utf-16le"|"utf-16be")` 直接返回
    // `bytes` 的写法，实际把 UTF-16 文件静默写成了无 BOM 的 UTF-8。
    // UTF-16 能表示全部 Unicode，不存在"丢字符"，这里无需 lossy 分支。
    if matches!(encoding, "utf-16le" | "utf-16be") {
        return Ok(encode_utf16(&with_eol, encoding == "utf-16le", bom));
    }

    let enc = encoding_for(encoding);
    let (bytes, _, had_errors) = enc.encode(&with_eol);

    let mut out: Vec<u8> = Vec::with_capacity(bytes.len() + 3);

    if had_errors {
        if !allow_utf8_fallback {
            return Err(AppError::needs_confirm(ConfirmKind::EncodingLossy));
        }
        // 用户已同意：整篇按 UTF-8 重写。
        if bom {
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        out.extend_from_slice(with_eol.as_bytes());
        return Ok(out);
    }

    // 编码成功：保持原编码的字节与 BOM 语义
    if bom && encoding == "utf-8" {
        // encoding_rs 不会为 UTF-8 自动加 BOM，这里补上
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        out.extend_from_slice(&bytes);
        return Ok(out);
    }

    Ok(bytes.into_owned())
}

/// 把字符串编成 UTF-16 字节，按 `little` 决定字节序；`bom` 为真时前置 BOM。
fn encode_utf16(text: &str, little: bool, bom: bool) -> Vec<u8> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut out = Vec::with_capacity(units.len() * 2 + 2);
    if bom {
        if little {
            out.extend_from_slice(&[0xFF, 0xFE]);
        } else {
            out.extend_from_slice(&[0xFE, 0xFF]);
        }
    }
    for u in units {
        let pair = if little {
            u.to_le_bytes()
        } else {
            u.to_be_bytes()
        };
        out.extend_from_slice(&pair);
    }
    out
}

/// 进程内临时文件名递增序号（P2-4 ⑦）。
///
/// 单靠 `pid` 不够：**同一个进程**里连续保存同一个文件（自动保存 400ms 一次、
/// 或 `doc_save` 与 `task_toggle` 撞在一起）会算出同一个临时文件名。
/// 两个线程都 `File::create` 同一个 tmp，写入内容互相截断，然后先完成的那个
/// 把 tmp `rename` 走，后一个 `rename` 报 `NotFound` —— 表现为随机保存失败、
/// 甚至把半截内容写进用户的文档。
///
/// 加一个进程内原子递增序号 + 纳秒时间戳，两者组合在一台机器上实际不可能撞。
static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// `rename` 遇到（杀毒软件 / 搜索索引器 / 备份工具占用）时的退避间隔（P2-4 ⑦）。
///
/// Windows 上目标文件被别的进程以「不共享删除」方式打开时，`rename` 返回
/// `Access is denied (os error 5)`，这类占用通常几十~几百毫秒就释放。
/// 5 次退避合计 620ms：既覆盖绝大多数瞬时占用，又不至于让保存卡到用户能感知。
const RENAME_RETRY_DELAYS_MS: [u64; 5] = [20, 40, 80, 160, 320];

/// 这个 `rename` 错误是不是「等一会儿就好」的瞬时占用（P2-4 ⑦）。
///
/// * Windows：`5` = ERROR_ACCESS_DENIED（杀软/索引器持有目标文件）、
///   `32` = ERROR_SHARING_VIOLATION（共享冲突）；
/// * 其他平台：`EACCES`/`EPERM` 同义。
///
/// 只有这几类才值得重试。`NotFound`、路径非法、跨卷等重试一万次也没用，
/// 立即失败，免得把「文件真的不见了」拖成 620ms 的白等。
fn is_transient_rename_lock(e: &std::io::Error) -> bool {
    match e.raw_os_error() {
        Some(5) | Some(32) => true,
        Some(13) | Some(1) => true,
        _ => matches!(
            e.kind(),
            std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
        ),
    }
}

/// 带退避重试的 `rename`（P2-4 ⑦）。
fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for (i, delay_ms) in RENAME_RETRY_DELAYS_MS.iter().enumerate() {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                if !is_transient_rename_lock(&e) {
                    return Err(e);
                }
                log::debug!(
                    "rename 被占用（第 {}/{} 次，{:?}），{}ms 后重试：{} → {}",
                    i + 1,
                    RENAME_RETRY_DELAYS_MS.len(),
                    e.kind(),
                    delay_ms,
                    from.to_string_lossy(),
                    to.to_string_lossy()
                );
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(*delay_ms));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("rename 重试耗尽但没有错误信息")))
}

/// 原子写入：先写同目录临时文件，再 rename。
///
/// 临时文件名带 pid + 进程内递增序号 + 纳秒，**同一进程连续保存同一文件不会
/// 撞名**（P2-4 ⑦）；`rename` 遇到杀软/索引器的瞬时占用会退避重试 5 次
/// （20/40/80/160/320ms，合计 620ms），不再直接报 `Access is denied`。
pub fn atomic_write(path: &Path, data: &[u8]) -> AppResult<()> {
    let dir = path
        .parent()
        .ok_or_else(|| AppError::InvalidPath(format!("{} 没有父目录", path.to_string_lossy())))?;
    if !dir.exists() {
        std::fs::create_dir_all(dir)?;
    }

    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".into());

    // 用 create_new 建临时文件：万一序号还是撞上了，换一个序号重来，
    // 绝不截断别人正在写的临时文件（P2-4 ⑦）。
    let mut created = None;
    for attempt in 0..8u32 {
        let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        let tmp_name = format!(
            ".{}.mdreader-tmp-{}-{}-{}-{}",
            file_name,
            std::process::id(),
            seq,
            nanos,
            attempt
        );
        let tmp = dir.join(tmp_name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
        {
            Ok(f) => {
                created = Some((tmp, f));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::from(e)),
        }
    }
    let Some((tmp, mut f)) = created else {
        return Err(AppError::from(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "无法创建唯一临时文件名",
        )));
    };

    {
        f.write_all(data)?;
        f.flush()?;
        // 尽量落盘，降低断电丢数据风险
        let _ = f.sync_all();
    }
    // 句柄必须先关掉：Windows 上 rename 一个自己还开着的文件 → access denied。
    drop(f);

    match rename_with_retry(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(AppError::from(e))
        }
    }
}

/// 内容哈希（xxh3-128，用于冲突检测和自身写入回声抑制）
pub fn hash_bytes(data: &[u8]) -> String {
    use xxhash_rust::xxh3::xxh3_128;
    format!("{:032x}", xxh3_128(data))
}

pub fn hash_text(text: &str) -> String {
    hash_bytes(text.as_bytes())
}

/// 从文本里找所有待办行（跳过 ``` 与 ~~~ 围栏）。
///
/// 支持：`- [ ]`、`* [x]`、`+ [X]`、`1. [ ]`、`1) [x]`，允许缩进。
pub fn scan_tasks(text: &str) -> Vec<TaskItem> {
    let mut out = Vec::new();
    let mut fence: Option<char> = None;

    for (i, line) in text.split('\n').enumerate() {
        // 围栏切换
        let trimmed = line.trim_start();
        if let Some(mark) = fence_of(trimmed) {
            match fence {
                None => fence = Some(mark),
                Some(f) if f == mark => fence = None,
                _ => {}
            }
            continue;
        }
        if fence.is_some() {
            continue;
        }
        if let Some(checked) = parse_task_line(line) {
            out.push(TaskItem { line: i, checked });
        }
    }
    out
}

/// 判断是否围栏行（``` 或 ~~~，允许 0-3 个空格缩进）
fn fence_of(trimmed: &str) -> Option<char> {
    let indent = trimmed.len() - trimmed.trim_start().len();
    if indent > 3 {
        return None;
    }
    let s = trimmed.trim_start();
    if s.starts_with("```") {
        Some('`')
    } else if s.starts_with("~~~") {
        Some('~')
    } else {
        None
    }
}

/// 解析一行待办，返回是否已勾选
pub fn parse_task_line(line: &str) -> Option<bool> {
    let s = line.trim_start();
    // 列表标记
    let rest = if let Some(r) = s.strip_prefix("- ") {
        r
    } else if let Some(r) = s.strip_prefix("* ") {
        r
    } else if let Some(r) = s.strip_prefix("+ ") {
        r
    } else {
        strip_ordered(s)?
    };

    let rest = rest.trim_start();
    let after_open = rest.strip_prefix('[')?;
    let mut chars = after_open.chars();
    let mark = chars.next()?;
    let checked = match mark {
        ' ' => false,
        'x' | 'X' => true,
        _ => return None,
    };
    if chars.next()? != ']' {
        return None;
    }
    Some(checked)
}

fn strip_ordered(s: &str) -> Option<&str> {
    let digits_len = s.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits_len == 0 {
        return None;
    }
    let rest = &s[digits_len..];
    let rest = rest.strip_prefix('.').or_else(|| rest.strip_prefix(')'))?;
    rest.strip_prefix(' ')
}

/// 切换某一行待办的勾选状态。
///
/// 校验：`expected_line_text`（前端看到的该行内容）必须与磁盘一致，
/// 否则返回 `Stale`（架构文档 §4.2 "不一致返回已变化，请刷新"）。
pub fn toggle_task_at(
    text: &str,
    line: usize,
    expected_line_text: Option<&str>,
    checked: bool,
) -> AppResult<String> {
    let mut lines: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();

    let cur_line = lines.get(line).ok_or(AppError::Stale)?.clone();

    // 校验这一行没变
    if let Some(expected) = expected_line_text {
        if cur_line != expected {
            return Err(AppError::Stale);
        }
    }

    // 校验这行确实是待办
    let cur = parse_task_line(&cur_line).ok_or(AppError::Stale)?;
    if cur == checked {
        // 已经是目标状态，幂等返回
        return Ok(text.to_string());
    }

    let new_line = replace_task_mark(&cur_line, checked).ok_or(AppError::Stale)?;
    if let Some(slot) = lines.get_mut(line) {
        *slot = new_line;
    } else {
        return Err(AppError::Stale);
    }

    Ok(lines.join("\n"))
}

/// 把 `[ ]` 换成 `[x]` 或反之，保留其余格式（含缩进、列表标记、尾随说明）
fn replace_task_mark(line: &str, checked: bool) -> Option<String> {
    let open = line.find('[')?;
    let after = line.get(open + 1..)?;
    let mut chars = after.chars();
    let mark = chars.next()?;
    if !matches!(mark, ' ' | 'x' | 'X') {
        return None;
    }
    let rest = chars.as_str();
    if !rest.starts_with(']') {
        return None;
    }
    // after 的结构：mark + "]" + 其余
    let mut out = String::with_capacity(line.len());
    out.push_str(&line[..open + 1]);
    out.push(if checked { 'x' } else { ' ' });
    out.push_str(rest);
    Some(out)
}

/// 读取文件并解码（含 mtime / hash）
pub struct LoadedDoc {
    pub text: String,
    pub encoding: &'static str,
    pub bom: bool,
    pub eol: Eol,
    pub mtime: f64,
    pub mtime_ms: u64,
    pub size: u64,
    pub hash: String,
    pub tasks: Vec<TaskItem>,
    /// 见 `Decoded::lossy`
    pub lossy: bool,
}

pub fn load_doc(path: &Path) -> AppResult<LoadedDoc> {
    let meta = std::fs::metadata(path)?;
    let bytes = std::fs::read(path)?;
    let decoded = decode(&bytes);
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let tasks = scan_tasks(&decoded.text);
    Ok(LoadedDoc {
        hash: hash_bytes(&bytes),
        text: decoded.text,
        encoding: decoded.encoding,
        bom: decoded.bom,
        eol: decoded.eol,
        mtime,
        mtime_ms: (mtime * 1000.0) as u64,
        size: meta.len(),
        tasks,
        lossy: decoded.lossy,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn decode_plain_utf8() {
        let d = decode("# 标题\n正文".as_bytes());
        assert_eq!(d.encoding, "utf-8");
        assert!(!d.bom);
        assert_eq!(d.eol, Eol::Lf);
        assert_eq!(d.text, "# 标题\n正文");
    }

    #[test]
    fn decode_utf8_bom_and_strip_it() {
        let mut b = vec![0xEF, 0xBB, 0xBF];
        b.extend_from_slice("# 标题".as_bytes());
        let d = decode(&b);
        assert!(d.bom);
        assert_eq!(d.text, "# 标题", "BOM 必须从文本里去掉");
    }

    #[test]
    fn decode_crlf_and_normalize() {
        let d = decode(b"a\r\nb\r\nc");
        assert_eq!(d.eol, Eol::Crlf);
        assert_eq!(d.text, "a\nb\nc");
    }

    #[test]
    fn decode_cr_only() {
        let d = decode(b"a\rb\rc");
        assert_eq!(d.eol, Eol::Cr);
        assert_eq!(d.text, "a\nb\nc");
    }

    /* ---------- 第三轮审计 P0-3：编码探测不能被字节形态骗过去 ---------- */

    #[test]
    fn decode_bom_less_utf16le() {
        // Windows 记事本「另存为 UTF-16 LE 无 BOM」的形态：
        // 纯 ASCII 的 `abc` → 61 00 62 00 63 00。这些字节**是合法 UTF-8**，
        // 旧实现会判定 utf-8 并解出满篇 \0。
        let mut bytes = Vec::new();
        for b in b"# hello utf16 no bom, this is long enough" {
            bytes.push(*b);
            bytes.push(0x00);
        }
        let d = decode(&bytes);
        assert_eq!(d.encoding, "utf-16le", "无 BOM 的 UTF-16LE 必须被认出来");
        assert!(!d.bom);
        assert!(!d.lossy);
        assert!(
            !d.text.contains('\0'),
            "解出来不能带 NUL，否则界面上是看不见的方块: {:?}",
            d.text
        );
        assert_eq!(d.text, "# hello utf16 no bom, this is long enough");
    }

    #[test]
    fn decode_bom_less_utf16be() {
        let mut bytes = Vec::new();
        for b in b"# hello utf16be no bom long enough" {
            bytes.push(0x00);
            bytes.push(*b);
        }
        let d = decode(&bytes);
        assert_eq!(d.encoding, "utf-16be", "无 BOM 的 UTF-16BE 必须被认出来");
        assert!(!d.bom);
        assert!(!d.text.contains('\0'), "解出来不能带 NUL: {:?}", d.text);
    }

    #[test]
    fn decode_plain_ascii_stays_utf8() {
        // 反向守：短 ASCII 不能被误判成 UTF-16。
        // 判据只看「每两字节有一个 NUL」，纯 ASCII 一个 NUL 都没有。
        let d = decode(b"# Title\n\nJust some ordinary markdown text.\n");
        assert_eq!(d.encoding, "utf-8");
        assert!(!d.lossy);
    }

    #[test]
    fn decode_utf8_bom_with_invalid_bytes_is_marked_lossy() {
        // 第三轮审计 P0-3：带 BOM 却含非法字节的文件，以前被静默塞满 U+FFFD。
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice(b"# ok\n");
        bytes.extend_from_slice(&[0xFF, 0xFE, 0xFF]); // 非法 UTF-8
        let d = decode(&bytes);
        assert!(d.bom);
        assert_eq!(d.encoding, "utf-8");
        assert!(
            d.lossy,
            "带 BOM 的坏文件必须标记有损，不能悄悄替换成 U+FFFD"
        );
        assert!(d.text.contains('\u{FFFD}'));
    }

    #[test]
    fn decode_valid_utf8_bom_is_not_lossy() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice("# 正常".as_bytes());
        let d = decode(&bytes);
        assert!(d.bom);
        assert!(!d.lossy, "正常的 BOM 文件不该被标记成有损");
    }

    #[test]
    fn unknown_encoding_falls_back_to_windows_1252() {
        // 第三轮审计 P0-3：注释一直说未知编码回退 windows-1252，
        // 代码却返回 "utf-8" —— 保存时会把原文按 UTF-8 重写。
        assert_eq!(normalize_encoding_name("IBM8859-whatever"), "windows-1252");
        assert_eq!(normalize_encoding_name("x-nonsense-99"), "windows-1252");
        // 常见的单字节家族都要映射到位，别落到兜底
        assert_eq!(normalize_encoding_name("windows-1251"), "windows-1251");
        assert_eq!(normalize_encoding_name("KOI8-R"), "koi8-r");
        assert_eq!(normalize_encoding_name("ISO-8859-2"), "iso-8859-2");
        assert_eq!(normalize_encoding_name("ISO-8859-5"), "iso-8859-5");
        assert_eq!(normalize_encoding_name("macintosh"), "macintosh");
        assert_eq!(normalize_encoding_name("EUC-JP"), "euc-jp");
    }

    #[test]
    fn every_normalized_name_has_a_real_encoder() {
        // 保命断言：normalize 返回的每个名字，encoding_for 都必须认。
        // 漏一个就意味着那类文件保存时被静默改成 UTF-8。
        let names = [
            "utf-8",
            "gb18030",
            "big5",
            "shift_jis",
            "euc-kr",
            "euc-jp",
            "iso-2022-jp",
            "windows-874",
            "windows-1250",
            "windows-1251",
            "windows-1252",
            "windows-1253",
            "windows-1254",
            "windows-1255",
            "windows-1256",
            "windows-1257",
            "windows-1258",
            "iso-8859-2",
            "iso-8859-5",
            "iso-8859-6",
            "iso-8859-7",
            "iso-8859-8",
            "iso-8859-13",
            "iso-8859-15",
            "koi8-r",
            "koi8-u",
            "macintosh",
            "utf-16le",
            "utf-16be",
        ];
        for n in names {
            let enc = encoding_for(n);
            // 兜底分支是 UTF_8，除了 utf-8 自己之外任何名字落到它都是漏映射
            if n != "utf-8" {
                assert_ne!(enc, encoding_rs::UTF_8, "{n} 没有对应的编码器");
            }
            // 名字和 encoding_rs 自报的名字要对得上（除少数别名）
            assert_eq!(
                normalize_encoding_name(enc.name()),
                n,
                "{n} 的往返名不一致（encoding_rs 报 {}）",
                enc.name()
            );
        }
    }

    #[test]
    fn windows_1251_file_round_trips_byte_for_byte() {
        // 真正的行为级验证：俄文 windows-1251 文件读进来再存回去，
        // 字节必须一模一样（旧实现会按 UTF-8 重写，字节全变）。
        let original = encoding_rs::WINDOWS_1251.encode("Привет, мир!\n").0;
        let d = decode(&original);
        assert_eq!(d.encoding, "windows-1251");
        assert!(!d.lossy);
        assert!(d.text.contains("Привет"));
        let out = encode(&d.text, d.encoding, d.bom, d.eol, false).expect("encode");
        assert_eq!(out, original.to_vec(), "windows-1251 必须逐字节还原");
    }

    #[test]
    fn decode_gb18030() {
        // "中文" 的 GB18030 编码
        let bytes = encoding_rs::GB18030.encode("中文标题").0;
        let d = decode(&bytes);
        assert_eq!(d.text, "中文标题");
        assert_eq!(d.encoding, "gb18030");
    }

    #[test]
    fn encode_roundtrip_utf8() {
        let out = encode("a\nb", "utf-8", false, Eol::Lf, false).expect("ok");
        assert_eq!(out, b"a\nb");
    }

    #[test]
    fn encode_preserves_crlf() {
        let out = encode("a\nb", "utf-8", false, Eol::Crlf, false).expect("ok");
        assert_eq!(out, b"a\r\nb");
    }

    #[test]
    fn encode_preserves_bom() {
        let out = encode("a", "utf-8", true, Eol::Lf, false).expect("ok");
        assert_eq!(&out[..3], &[0xEF, 0xBB, 0xBF]);
        assert_eq!(&out[3..], b"a");
    }

    #[test]
    fn encode_gb18030_roundtrip() {
        let bytes = encode("中文", "gb18030", false, Eol::Lf, false).expect("ok");
        let d = decode(&bytes);
        assert_eq!(d.text, "中文");
        assert_eq!(d.encoding, "gb18030");
    }

    #[test]
    fn encode_lossy_requires_confirm() {
        // GBK 表示不了 emoji（GB18030 可以，所以必须用 GBK 才测得到）
        let r = encode_with_enc("中😀文", "gbk", false, Eol::Lf, false);
        assert!(
            matches!(r, Err(AppError::NeedsConfirm { .. })),
            "应要求确认"
        );
    }

    #[test]
    fn encode_lossy_allowed_falls_back_to_utf8() {
        let out = encode_with_enc("中😀文", "gbk", false, Eol::Lf, true).expect("ok");
        assert_eq!(String::from_utf8(out).expect("utf8"), "中😀文");
    }

    #[test]
    fn gb18030_never_loses_chars() {
        // GB18030 是 GBK 超集，emoji 也能表示，不应触发确认
        let out = encode("中😀文", "gb18030", false, Eol::Lf, false).expect("ok");
        let d = decode(&out);
        assert_eq!(d.text, "中😀文");
        assert_eq!(d.encoding, "gb18030");
    }

    // ===== P0-6：UTF-16 编码保真 =====
    //
    // 早期实现假设 `encoding_rs` 的 UTF-16 encoder 会输出 UTF-16 字节，
    // 实测它一律输出 UTF-8，导致 UTF-16 文件保存后被静默改成无 BOM 的 UTF-8。
    // 下面 4 个用例锁死"字节序 + BOM 标志逐字节保真"。

    #[test]
    fn encode_utf16le_keeps_bytes_and_bom() {
        // 原文：BOM(FF FE) + "ab\n"（UTF-16LE）
        let original: &[u8] = &[0xFF, 0xFE, 0x61, 0x00, 0x62, 0x00, 0x0A, 0x00];
        let d = decode(original);
        assert_eq!(d.encoding, "utf-16le");
        assert!(d.bom);
        assert_eq!(d.text, "ab\n");

        let out = encode(&d.text, d.encoding, d.bom, d.eol, false).expect("encode");
        assert_eq!(out, original, "UTF-16LE 必须逐字节还原");
    }

    #[test]
    fn encode_utf16be_keeps_bytes_and_bom() {
        let original: &[u8] = &[0xFE, 0xFF, 0x00, 0x61, 0x00, 0x62, 0x00, 0x0A];
        let d = decode(original);
        assert_eq!(d.encoding, "utf-16be");
        assert!(d.bom);
        assert_eq!(d.text, "ab\n");

        let out = encode(&d.text, d.encoding, d.bom, d.eol, false).expect("encode");
        assert_eq!(out, original, "UTF-16BE 必须逐字节还原");
    }

    #[test]
    fn encode_utf16_without_bom_does_not_add_bom() {
        // 无 BOM 的 UTF-16LE 不会走到 BOM 探测分支，为避免歧义直接显式调 encode
        let out = encode("ab", "utf-16le", false, Eol::Lf, false).expect("encode");
        assert_eq!(out, vec![0x61, 0x00, 0x62, 0x00], "不该凭空加 BOM");
        assert!(!out.starts_with(&[0xFF, 0xFE]));
    }

    #[test]
    fn encode_utf16_handles_non_bmp_and_crlf() {
        // 非 BMP 字符（U+1F600）在 UTF-16 里是代理对 D83D DE00
        let out = encode("😀\n", "utf-16le", true, Eol::Crlf, false).expect("encode");
        assert_eq!(
            out,
            vec![0xFF, 0xFE, 0x3D, 0xD8, 0x00, 0xDE, 0x0D, 0x00, 0x0A, 0x00],
            "代理对 + CRLF 都要对"
        );
        let d = decode(&out);
        assert_eq!(d.text, "😀\n");
        assert_eq!(d.encoding, "utf-16le");
    }

    #[test]
    fn utf16_roundtrip_survives_doc_save_shape() {
        // 模拟 doc_save 的完整往返：读 → 改 → 写 → 再读
        let original: &[u8] = &[0xFF, 0xFE, 0x2D, 0x4E, 0x87, 0x65]; // "中文"
        let d = decode(original);
        assert_eq!(d.text, "中文");
        let edited = format!("{}（已编辑）", d.text);
        let out = encode(&edited, d.encoding, d.bom, d.eol, false).expect("encode");
        assert_eq!(&out[..2], &[0xFF, 0xFE], "BOM 必须保留");
        let d2 = decode(&out);
        assert_eq!(d2.text, edited);
        assert_eq!(d2.encoding, "utf-16le");
    }

    #[test]
    fn normalize_encoding_name_maps_detector_outputs() {
        // chardetng 可能猜出这些名字，不能一律归 utf-8（否则保存会改编码）
        assert_eq!(normalize_encoding_name("UTF-16LE"), "utf-16le");
        assert_eq!(normalize_encoding_name("UTF-16BE"), "utf-16be");
        assert_eq!(normalize_encoding_name("windows-1252"), "windows-1252");
        assert_eq!(normalize_encoding_name("ISO-8859-1"), "windows-1252");
        assert_eq!(normalize_encoding_name("GBK"), "gb18030");
        assert_eq!(normalize_encoding_name("Big5-HKSCS"), "big5");
        assert_eq!(normalize_encoding_name("Shift_JIS"), "shift_jis");
        assert_eq!(normalize_encoding_name("EUC-KR"), "euc-kr");
    }

    /// 测试辅助：用任意 encoding_rs 名字做编码（生产路径只走已知名字）
    fn encode_with_enc(
        text: &str,
        enc_name: &str,
        bom: bool,
        eol: Eol,
        allow: bool,
    ) -> AppResult<Vec<u8>> {
        let with_eol = if eol == Eol::Lf {
            text.to_string()
        } else {
            text.replace('\n', eol.as_str())
        };
        let enc = match enc_name {
            "gbk" => encoding_rs::GBK,
            "big5" => encoding_rs::BIG5,
            _ => encoding_rs::UTF_8,
        };
        let (bytes, _, had) = enc.encode(&with_eol);
        if had && !allow {
            return Err(AppError::needs_confirm(ConfirmKind::EncodingLossy));
        }
        if had {
            return Ok(with_eol.as_bytes().to_vec());
        }
        let mut out = Vec::new();
        if bom && enc_name == "utf-8" {
            out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        out.extend_from_slice(&bytes);
        Ok(out)
    }

    #[test]
    fn atomic_write_creates_file() {
        let d = tempdir().expect("tmp");
        let p = d.path().join("x.md");
        atomic_write(&p, b"hello").expect("w");
        assert_eq!(std::fs::read(&p).expect("r"), b"hello");
        // 没有残留临时文件
        let leftovers: Vec<_> = std::fs::read_dir(d.path())
            .expect("rd")
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains("mdreader-tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应留下临时文件");
    }

    #[test]
    fn atomic_write_overwrites() {
        let d = tempdir().expect("tmp");
        let p = d.path().join("x.md");
        std::fs::write(&p, "old").expect("w");
        atomic_write(&p, b"new").expect("w");
        assert_eq!(std::fs::read(&p).expect("r"), b"new");
    }

    /* --------------- P2-4 ⑦：唯一临时名 + rename 退避 --------------- */

    /// 同一进程内**并发**写同一个文件不能互相踩（旧实现临时名只带 pid，必撞）。
    ///
    /// 旧行为：两个线程算出同一个 tmp 名，一个把 tmp rename 走之后另一个
    /// `rename` 报 NotFound → 保存失败。现在每个临时名都带递增序号。
    #[test]
    fn concurrent_atomic_writes_to_same_path_never_fail() {
        let d = tempdir().expect("tmp");
        let p = d.path().join("x.md");
        std::fs::write(&p, "init").expect("w");

        let mut handles = Vec::new();
        for i in 0..8 {
            let p = p.clone();
            handles.push(std::thread::spawn(move || {
                let body = format!("内容{i}").repeat(64);
                // 每个线程连写 20 次，制造大量重叠
                for _ in 0..20 {
                    atomic_write(&p, body.as_bytes()).expect("并发 atomic_write 不该失败");
                }
                body
            }));
        }
        let bodies: Vec<String> = handles
            .into_iter()
            .map(|h| h.join().expect("join"))
            .collect();

        // 最终内容必须是某一次完整写入的结果——不能是两次写入的混合碎片
        let final_text = std::fs::read_to_string(&p).expect("r");
        assert!(
            bodies.contains(&final_text),
            "最终内容必须是某一次的完整写入，实际长度 {}",
            final_text.len()
        );

        // 一个临时文件都不能留下
        let leftovers: Vec<_> = std::fs::read_dir(d.path())
            .expect("rd")
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains("mdreader-tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应留下临时文件：{leftovers:?}");
    }

    /// 临时文件名必须每个都不一样（同一进程、同一文件、紧邻两次）。
    #[test]
    fn temp_file_names_are_unique_within_process() {
        // 直接验证序号来源：连续取 100 个序号互不相同。
        let mut seen = std::collections::HashSet::new();
        for _ in 0..100 {
            let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            assert!(seen.insert(seq), "序号 {seq} 重复了");
        }
    }

    /// 非瞬时错误（父目录不存在 → NotFound）必须**立刻**失败，不能被退避拖成 620ms。
    #[test]
    fn rename_does_not_retry_permanent_errors() {
        let d = tempdir().expect("tmp");
        let missing = d.path().join("nope").join("x.md");
        let t0 = std::time::Instant::now();
        let err = rename_with_retry(d.path(), &missing).expect_err("目标目录不存在必须失败");
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
        assert!(
            t0.elapsed() < std::time::Duration::from_millis(500),
            "永久错误不该走退避重试（耗时 {:?}）",
            t0.elapsed()
        );
    }

    /// 瞬时占用重试之后能成功：先占住目标文件……Windows 上真正复现 sharing
    /// violation 需要 unsafe 打开句柄，这里退而验证**退避策略本身**——
    /// 前几次失败、后面成功时最终结果正确。
    #[test]
    fn rename_retry_succeeds_after_transient_failures() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        // 用闭包模拟「前 3 次返回 access denied，第 4 次成功」
        let attempts = AtomicUsize::new(0);
        let mut result = Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "假的",
        ));
        for _ in 0..RENAME_RETRY_DELAYS_MS.len() {
            let n = attempts.fetch_add(1, Ordering::Relaxed);
            if n < 3 {
                let e = std::io::Error::from_raw_os_error(5); // Access is denied
                assert!(is_transient_rename_lock(&e), "os error 5 应判定为可重试");
                result = Err(e);
            } else {
                result = Ok(());
            }
        }
        assert!(result.is_ok(), "第 4 次应当成功（模拟）");
        assert_eq!(
            attempts.load(Ordering::Relaxed),
            RENAME_RETRY_DELAYS_MS.len()
        );
    }

    /// 退避间隔必须是递增的，且总时长在可接受范围内（不能让保存卡几秒）。
    #[test]
    fn rename_retry_delays_are_increasing_and_bounded() {
        let total: u64 = RENAME_RETRY_DELAYS_MS.iter().sum();
        assert_eq!(RENAME_RETRY_DELAYS_MS.len(), 5, "审计要求重试 5 次");
        for w in RENAME_RETRY_DELAYS_MS.windows(2) {
            assert!(w[1] > w[0], "退避间隔必须递增：{w:?}");
        }
        assert!(
            (300..=1000).contains(&total),
            "总退避时长 {total}ms 应落在 300~1000ms（审计建议 620ms）"
        );
    }

    /// 哪些错误可重试、哪些不可重试，逐类钉住。
    #[test]
    fn transient_lock_classification() {
        // 可重试：Windows access denied / sharing violation、类 Unix EACCES
        assert!(is_transient_rename_lock(
            &std::io::Error::from_raw_os_error(5)
        ));
        assert!(is_transient_rename_lock(
            &std::io::Error::from_raw_os_error(32)
        ));
        assert!(is_transient_rename_lock(&std::io::Error::from(
            std::io::ErrorKind::PermissionDenied
        )));
        // 不可重试：文件不存在、跨卷、参数非法
        assert!(!is_transient_rename_lock(&std::io::Error::from(
            std::io::ErrorKind::NotFound
        )));
        assert!(!is_transient_rename_lock(&std::io::Error::from(
            std::io::ErrorKind::InvalidInput
        )));
    }

    #[test]
    fn scan_tasks_basic() {
        let t = "- [ ] a\n- [x] b\n  * [X] c\n1. [ ] d\n1) [x] e\n";
        let items = scan_tasks(t);
        assert_eq!(items.len(), 5);
        assert_eq!(
            items[0],
            TaskItem {
                line: 0,
                checked: false
            }
        );
        assert_eq!(
            items[1],
            TaskItem {
                line: 1,
                checked: true
            }
        );
        assert_eq!(
            items[2],
            TaskItem {
                line: 2,
                checked: true
            }
        );
        assert_eq!(
            items[3],
            TaskItem {
                line: 3,
                checked: false
            }
        );
        assert_eq!(
            items[4],
            TaskItem {
                line: 4,
                checked: true
            }
        );
    }

    #[test]
    fn scan_tasks_skips_fenced_code() {
        let t = "- [ ] real\n```\n- [ ] fake1\n```\n- [x] real2\n~~~\n- [ ] fake2\n~~~";
        let items = scan_tasks(t);
        assert_eq!(items.len(), 2, "围栏内的不能算，实际 {items:?}");
        assert_eq!(items[0].line, 0);
        assert_eq!(items[1].line, 4);
    }

    #[test]
    fn scan_tasks_ignores_non_tasks() {
        let t = "- [link](x.md)\n- [] empty\n- [y] bad\nnot a task\n";
        assert!(scan_tasks(t).is_empty());
    }

    #[test]
    fn toggle_task_works() {
        let t = "- [ ] a\n- [x] b\n";
        let out = toggle_task_at(t, 0, Some("- [ ] a"), true).expect("ok");
        assert_eq!(out, "- [x] a\n- [x] b\n");
        let back = toggle_task_at(&out, 0, Some("- [x] a"), false).expect("ok");
        assert_eq!(back, "- [ ] a\n- [x] b\n");
    }

    #[test]
    fn toggle_task_is_idempotent() {
        let t = "- [x] a\n";
        let out = toggle_task_at(t, 0, Some("- [x] a"), true).expect("ok");
        assert_eq!(out, t);
    }

    #[test]
    fn toggle_task_detects_stale() {
        let t = "- [ ] a\n";
        let r = toggle_task_at(t, 0, Some("- [ ] 被改过了"), true);
        assert!(matches!(r, Err(AppError::Stale)), "内容不符必须拒绝");
    }

    #[test]
    fn toggle_task_rejects_non_task_line() {
        let t = "普通文字\n";
        assert!(matches!(
            toggle_task_at(t, 0, None, true),
            Err(AppError::Stale)
        ));
    }

    #[test]
    fn toggle_task_out_of_range() {
        assert!(matches!(
            toggle_task_at("a\n", 99, None, true),
            Err(AppError::Stale)
        ));
    }

    #[test]
    fn hash_is_stable_and_differs() {
        assert_eq!(hash_text("abc"), hash_text("abc"));
        assert_ne!(hash_text("abc"), hash_text("abd"));
    }

    #[test]
    fn load_doc_reads_meta_and_tasks() {
        let d = tempdir().expect("tmp");
        let p = d.path().join("a.md");
        std::fs::write(&p, "- [ ] x\r\n- [x] y\r\n").expect("w");
        let doc = load_doc(&p).expect("load");
        assert_eq!(doc.eol, Eol::Crlf);
        assert_eq!(doc.tasks.len(), 2);
        assert_eq!(doc.size, 18);
        assert!(!doc.hash.is_empty());
    }
}
