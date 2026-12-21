//! `fixtures/` 的自检：这些样本必须真的能被识别成 README 里写的样子。
//!
//! 为什么值得单独一个测试文件：`fixtures/` 是手工复核（`docs/MANUAL_QA.md`）
//! 与回归测试的输入。如果一份样本本身就被 git / 编辑器悄悄改坏了
//! （CRLF 变 LF、BOM 被吞、编码被转成 UTF-8），那么按 MANUAL_QA 复核时
//! 测的就不是它声称测的东西 —— 而人眼很难看出「这份 UTF-16 文件其实是
//! UTF-8」。这里用代码把它钉住。
//!
//! 样本由 `scripts/make-fixtures.mjs` 生成。改样本时这里必须同步。

use std::path::{Path, PathBuf};

use md_reader_lib::doc_io::{self, Eol};

/// `fixtures/` 的绝对路径。
///
/// 用 `CARGO_MANIFEST_DIR`（= `src-tauri/`）往上退一级，而不是
/// `env::current_dir()` —— cargo test 的工作目录是包根，但别的调用方式
/// 未必如此，相对路径在测试里是隐患。
fn fixtures_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("src-tauri 必须有上级目录")
        .join("fixtures")
}

fn read(name: &str) -> Vec<u8> {
    let p = fixtures_dir().join(name);
    std::fs::read(&p).unwrap_or_else(|e| panic!("读不到 {}: {e}", p.display()))
}

#[test]
fn fixtures_directory_exists_and_is_not_empty() {
    let dir = fixtures_dir();
    assert!(
        dir.is_dir(),
        "{} 不存在，先跑 node scripts/make-fixtures.mjs",
        dir.display()
    );
    let count = std::fs::read_dir(&dir)
        .expect("read_dir")
        .filter_map(|e| e.ok())
        .filter(|e| e.path().is_file())
        .count();
    // 顶层至少要有 README 加十几份样本；具体数字不钉死，免得加样本就红。
    assert!(count >= 10, "顶层只有 {count} 个文件，样本不全");
}

#[test]
fn plain_utf8_lf() {
    let d = doc_io::decode(&read("01-basic.md"));
    assert_eq!(d.encoding, "utf-8");
    assert!(!d.bom, "01-basic 不该有 BOM");
    assert_eq!(d.eol, Eol::Lf);
    assert!(d.text.starts_with("# 基础样本"));
    assert!(d.text.contains("**粗体**"));
}

#[test]
fn crlf_is_detected_and_kept() {
    let raw = read("03-crlf.md");
    // 原始字节里必须真的有 \r\n，否则这份样本没意义。
    assert!(
        raw.windows(2).any(|w| w == b"\r\n"),
        "03-crlf.md 里没有 CRLF —— 它被 git 或编辑器改成 LF 了"
    );
    let d = doc_io::decode(&raw);
    assert_eq!(d.encoding, "utf-8");
    assert_eq!(d.eol, Eol::Crlf, "CRLF 必须被识别出来");
    // decode 会把换行统一成 \n，正文里不该残留 \r
    assert!(!d.text.contains('\r'), "正文里残留了 \\r");
}

#[test]
fn utf8_bom_is_detected_and_stripped() {
    let raw = read("04-utf8-bom.md");
    assert_eq!(
        &raw[..3],
        &[0xEF, 0xBB, 0xBF],
        "04 文件开头必须是 UTF-8 BOM"
    );
    let d = doc_io::decode(&raw);
    assert_eq!(d.encoding, "utf-8");
    assert!(d.bom, "必须识别出 BOM");
    // BOM 不能留在正文里（否则阅读区第一行会多一个不可见字符）
    assert!(!d.text.starts_with('\u{feff}'), "BOM 漏进正文了");
    assert!(d.text.starts_with("# UTF-8 BOM 样本"));
}

#[test]
fn utf16le_is_detected() {
    let raw = read("05-utf16le.md");
    assert_eq!(&raw[..2], &[0xFF, 0xFE], "05 文件开头必须是 UTF-16LE BOM");
    let d = doc_io::decode(&raw);
    assert_eq!(d.encoding, "utf-16le");
    assert!(d.bom);
    assert!(d.text.contains("UTF-16LE 样本"));
    assert!(
        d.text.contains("复习材料"),
        "中文没解出来：{}",
        &d.text[..40.min(d.text.len())]
    );
}

#[test]
fn utf16be_is_detected() {
    let raw = read("06-utf16be.md");
    assert_eq!(&raw[..2], &[0xFE, 0xFF], "06 文件开头必须是 UTF-16BE BOM");
    let d = doc_io::decode(&raw);
    assert_eq!(d.encoding, "utf-16be");
    assert!(d.bom);
    assert!(d.text.contains("UTF-16BE 样本"));
}

#[test]
fn gb18030_is_detected() {
    let d = doc_io::decode(&read("07-gb18030.md"));
    // chardetng 对纯中文 GB18030 通常给 gb18030 或 gbk，都归一化成 gb18030。
    assert_eq!(
        d.encoding, "gb18030",
        "GB18030 样本被识别成了 {}",
        d.encoding
    );
    assert!(!d.bom);
    assert_eq!(d.eol, Eol::Crlf);
    assert!(d.text.contains("GB18030 编码样本"));
    assert!(d.text.contains("复习材料"), "中文没解出来");
    // 关键：不能出现替换字符（U+FFFD），否则就是解错了
    assert!(!d.text.contains('\u{fffd}'), "解出了替换字符，编码识别错了");
}

#[test]
fn shift_jis_is_detected() {
    // 第二轮审计追加优化 3：N06「另存为 UTF-8 时字符表示不了」要靠一个
    // **真的装不下目标字符** 的窄编码来触发。GB18030 覆盖全量 Unicode，
    // 往里写 emoji 永远不会丢字（审计 MAJOR-8 ② 点名的错误指引）。
    let raw = read("07b-shift-jis.md");
    let d = doc_io::decode(&raw);
    // chardetng 对日文样本通常给 shift_jis 或 windows-1252 误判，
    // 这里断言它必须认出是日文编码族，并且内容解对了。
    assert!(
        d.encoding == "shift_jis" || d.encoding == "windows-1252",
        "Shift_JIS 样本被识别成了 {}",
        d.encoding
    );
    if d.encoding == "shift_jis" {
        assert!(d.text.contains("こんにちは"), "日文没解出来");
        assert!(d.text.contains("漢字"), "汉字没解出来");
        assert!(!d.text.contains('\u{fffd}'), "解出了替换字符");
    }
    assert!(!d.bom);
    assert_eq!(d.eol, Eol::Lf);
}

#[test]
fn every_encoding_fixture_round_trips_byte_for_byte() {
    // 纯文本类样本：解码再按原编码编码回去，字节必须完全一致。
    // 这是「保存不改动无关内容」的底线 —— 一份没被编辑的文件
    // 保存后不该有任何字节变化。
    for name in [
        "01-basic.md",
        "03-crlf.md",
        "04-utf8-bom.md",
        "05-utf16le.md",
        "06-utf16be.md",
        "07-gb18030.md",
        "07b-shift-jis.md",
    ] {
        let raw = read(name);
        let d = doc_io::decode(&raw);
        let back = doc_io::encode(&d.text, d.encoding, d.bom, d.eol, false)
            .unwrap_or_else(|e| panic!("{name} 编码失败: {e}"));
        assert_eq!(
            back,
            raw,
            "{name} 往返后字节变了（{} -> {} 字节）",
            raw.len(),
            back.len()
        );
    }
}

#[test]
fn large_fixture_exceeds_chunk_threshold() {
    // 分块渲染阈值是 src/render/chunk.ts 的 CHUNK_THRESHOLD_BYTES = 300 KB。
    // 样本必须超过它，否则手工复核时根本走不到分块路径。
    let raw = read("14-large.md");
    assert!(
        raw.len() > 300 * 1024,
        "14-large.md 只有 {} 字节，没超过 300KB 阈值",
        raw.len()
    );
    let d = doc_io::decode(&raw);
    assert!(d.text.contains("# 大文件样本"));
    assert!(d.text.contains("## 第 800 节"), "最后一节应该是 800");
}

#[test]
fn nested_fence_fixture_has_both_kinds() {
    let raw = read("08-nested-fence.md");
    let text = doc_io::decode(&raw).text;
    assert!(text.contains("````markdown"), "缺少四反引号围栏");
    assert!(text.contains("~~~text"), "缺少波浪号围栏");
    assert!(text.contains("```ts"), "缺少 ts 代码块");
    assert!(text.contains("```c"), "缺少 c 代码块");
}

#[test]
fn math_fixture_covers_both_delimiters() {
    let text = doc_io::decode(&read("11-math.md")).text;
    assert!(text.contains("$E = mc^2$"), "缺少行内公式");
    assert!(text.contains("$$"), "缺少块级公式");
    // 必须留着「单美元被转义」的用例，否则测不到误判
    assert!(text.contains("\\$5"), "缺少转义美元符号的用例");
}

#[test]
fn alerts_fixture_covers_five_kinds_and_a_negative_case() {
    let text = doc_io::decode(&read("12-alerts.md")).text;
    for kind in ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] {
        assert!(text.contains(&format!("[!{kind}]")), "缺少 {kind}");
    }
    // 负例：小写不该识别
    assert!(text.contains("[!note]"), "缺少小写负例");
}

#[test]
fn chinese_path_fixture_really_sits_in_a_chinese_directory() {
    let p = fixtures_dir()
        .join("02-中文目录")
        .join("笔记")
        .join("第一篇 笔记.md");
    assert!(p.is_file(), "中文路径样本不存在：{}", p.display());
    // 文件名里同时有中文和空格，两者都是常见踩坑点
    let name = p.file_name().and_then(|s| s.to_str()).expect("文件名");
    assert!(name.contains(' '), "文件名应当含空格");
    let text = std::fs::read_to_string(&p).expect("读取中文路径样本");
    assert!(text.contains("中文路径样本"));
}

#[test]
fn png_fixture_is_a_real_png() {
    let raw = read("02-中文目录/笔记/图片/像素.png");
    assert_eq!(&raw[..8], b"\x89PNG\r\n\x1a\n", "不是合法 PNG");
    // 1x1 透明图，固定字节
    assert!(
        raw.len() > 60 && raw.len() < 200,
        "PNG 大小异常: {}",
        raw.len()
    );
}

/// 三个非 `.md` 的 Markdown 扩展名都必须有真样本。
///
/// 审计 P2-1 之前只有 `.md` / `.markdown` 被当文档，`.mdown` / `.mkd` 会被踢去
/// 「用系统默认程序打开」。`src/app/paths.ts` 的 `MD_EXTS` 修好之后，这三份样本
/// 是「侧栏能列出来 + 双击能渲染」的复核输入（`docs/MANUAL_QA.md` 1.5）。
#[test]
fn every_markdown_extension_has_a_fixture() {
    for (name, marker) in [
        ("17-mdown.mdown", "Mdown 扩展名样本"),
        ("18-mkd.mkd", "Mkd 扩展名样本"),
        ("19-markdown.markdown", "Markdown 扩展名样本"),
    ] {
        let p = fixtures_dir().join(name);
        assert!(
            p.is_file(),
            "缺少 {name}，先跑 node scripts/make-fixtures.mjs"
        );
        let text = std::fs::read_to_string(&p).expect("读取样本");
        assert!(
            text.starts_with(&format!("# {marker}")),
            "{name} 的首行应是「# {marker}」，实际是 {:?}",
            text.lines().next()
        );
        // 扩展名本身要真的不是 .md，否则这个测试没测到东西
        let ext = p.extension().and_then(|s| s.to_str()).expect("ext");
        assert_ne!(ext, "md", "{name} 的扩展名应当是 mdown/mkd/markdown");
    }
}

#[test]
fn raw_html_fixture_contains_the_dangerous_bits() {
    let text = doc_io::decode(&read("16-raw-html.md")).text;
    // 这些是净化器必须处理掉的
    assert!(text.contains("<script>"), "缺少 script 注入用例");
    assert!(text.contains("onerror="), "缺少 onerror 注入用例");
    assert!(text.contains("javascript:"), "缺少 javascript 伪协议用例");
    assert!(text.contains("<iframe"), "缺少 iframe 用例");
    // 而这些是无害的，必须留下来
    assert!(text.contains("<details>"), "缺少无害 HTML 用例");
}
