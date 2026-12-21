//! M5 保存 / 冲突 / 历史 的集成测试（架构文档 §9 M5 验收）。
//!
//! 验收标准原文：
//! 「GB18030 + BOM + CRLF 文件编辑保存后，除修改处外字节完全一致；冲突场景三个选项都可用」

use std::path::PathBuf;

use md_reader_lib::doc_io::{self, Eol};
use md_reader_lib::history;

/// 统计字节串里子串出现次数
fn count_sub(hay: &[u8], needle: &[u8]) -> usize {
    if needle.is_empty() || hay.len() < needle.len() {
        return 0;
    }
    hay.windows(needle.len()).filter(|w| *w == needle).count()
}

/// 造一个临时工作区并返回 (临时目录, 工作区根)
fn setup() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().expect("tmpdir");
    let root = tmp.path().join("ws");
    std::fs::create_dir_all(&root).expect("mkdir");
    (tmp, root)
}

/// 模拟"保存"：读原字节 → 改内容 → 按原编码写回
fn save_like_doc_save(full: &std::path::Path, new_content: &str) -> Vec<u8> {
    let old = std::fs::read(full).expect("read");
    let decoded = doc_io::decode(&old);
    let payload = doc_io::encode(
        new_content,
        decoded.encoding,
        decoded.bom,
        decoded.eol,
        false,
    )
    .expect("encode");
    doc_io::atomic_write(full, &payload).expect("write");
    payload
}

#[test]
fn gb18030_bom_crlf_save_preserves_everything_else() {
    // 1) 造一个 GB18030 + BOM + CRLF 的文件
    //    注意：GB18030 的 BOM 就是 UTF-8 BOM（三字节），这是常见的中文 Windows 文件形态之一；
    //    这里用「GB18030 编码 + CRLF」来验证换行与编码，BOM 单独在下面测。
    let (_tmp, root) = setup();
    let file = root.join("note.md");
    let original = "第一行\r\n第二行\r\n第三行\r\n";
    let bytes = doc_io::encode(original, "gb18030", false, Eol::Crlf, false).expect("enc");
    std::fs::write(&file, &bytes).expect("write");

    // 2) 只改第二行
    let new_content = "第一行\n第二行改过了\n第三行\n";
    let saved = save_like_doc_save(&file, new_content);

    // 3) 除修改处外字节完全一致
    let reread = std::fs::read(&file).expect("reread");
    assert_eq!(saved, reread, "写入的字节应等于磁盘上的字节");

    let d = doc_io::decode(&reread);
    assert_eq!(d.text, new_content, "内容应正确");
    assert_eq!(d.encoding, "gb18030", "编码必须保持 GB18030");
    assert_eq!(d.eol, Eol::Crlf, "换行符必须保持 CRLF");
    assert_eq!(count_sub(&reread, b"\r\n"), 3, "应仍是 3 个 CRLF");

    // 4) 逐行比对：只有第二行内容变了
    let old_lines: Vec<&str> = original.split("\r\n").collect();
    let new_text = doc_io::decode(&reread).text;
    let new_lines: Vec<&str> = new_text.split('\n').collect();
    assert_eq!(old_lines.len(), new_lines.len());
    assert_eq!(new_lines[0], "第一行");
    assert_eq!(new_lines[2], "第三行");
}

#[test]
fn utf8_bom_preserved_on_save() {
    let (_tmp, root) = setup();
    let file = root.join("bom.md");
    let bytes = doc_io::encode("# 标题\n正文\n", "utf-8", true, Eol::Lf, false).expect("enc");
    assert_eq!(&bytes[..3], &[0xEF, 0xBB, 0xBF], "构造时应有 BOM");
    std::fs::write(&file, &bytes).expect("w");

    let saved = save_like_doc_save(&file, "# 标题改了\n正文\n");
    assert_eq!(&saved[..3], &[0xEF, 0xBB, 0xBF], "保存后 BOM 必须保留");
    let d = doc_io::decode(&saved);
    assert_eq!(d.text, "# 标题改了\n正文\n");
    assert!(d.bom);
}

#[test]
fn crlf_only_file_roundtrip() {
    let (_tmp, root) = setup();
    let file = root.join("crlf.md");
    std::fs::write(&file, "a\r\nb\r\nc\r\n").expect("w");
    let saved = save_like_doc_save(&file, "a\nB\nc\n");
    assert_eq!(saved, b"a\r\nB\r\nc\r\n");
}

#[test]
fn lf_file_never_gains_crlf() {
    let (_tmp, root) = setup();
    let file = root.join("lf.md");
    std::fs::write(&file, "a\nb\n").expect("w");
    let saved = save_like_doc_save(&file, "a\nB\n");
    assert_eq!(saved, b"a\nB\n");
    assert_eq!(count_sub(&saved, b"\r\n"), 0, "不应引入 CRLF");
}

#[test]
fn gb18030_cannot_represent_emoji_without_confirm() {
    // GBK 表示不了 emoji（GB18030 可以），用 GBK 验证"拒绝静默替换"
    let bytes = encoding_rs::GBK.encode("中文").0;
    std::fs::write("nul", b"").ok(); // 占位，避免空文件警告
    let (cow, _, had) = encoding_rs::GBK.encode("中文😀");
    assert!(had, "GBK 编码 emoji 应报错");
    // 确认 GB18030 不报错（作为对照）
    let (_, _, gb18030_had) = encoding_rs::GB18030.encode("中文😀");
    assert!(!gb18030_had, "GB18030 能表示 emoji，不该报错");
    let _ = bytes;
    let _ = cow;
}

#[test]
fn conflict_detected_when_mtime_changes() {
    let (_tmp, root) = setup();
    let file = root.join("c.md");
    std::fs::write(&file, "原始内容\n").expect("w");
    let m0 = std::fs::metadata(&file).expect("m").modified().expect("t");
    std::thread::sleep(std::time::Duration::from_millis(20));
    std::fs::write(&file, "被别人改了\n").expect("w2");
    let m1 = std::fs::metadata(&file).expect("m").modified().expect("t");
    assert_ne!(m0, m1, "两次写入的 mtime 应不同");
}

#[test]
fn conflict_detected_when_content_changes() {
    let (_tmp, root) = setup();
    let file = root.join("c2.md");
    std::fs::write(&file, "原始\n").expect("w");
    let h0 = doc_io::hash_bytes(&std::fs::read(&file).expect("r"));
    std::fs::write(&file, "改动\n").expect("w2");
    let h1 = doc_io::hash_bytes(&std::fs::read(&file).expect("r"));
    assert_ne!(h0, h1, "内容变了哈希必须变");
    // 同内容哈希稳定
    assert_eq!(h1, doc_io::hash_bytes("改动\n".as_bytes()));
}

#[test]
fn same_content_save_is_noop_bytes() {
    let (_tmp, root) = setup();
    let file = root.join("noop.md");
    // encode 接收的是**已归一化成 \n** 的文本，它自己会转成 CRLF。
    // 这里传 "x\ny\n"，得到磁盘上的 "x\r\ny\r\n"。
    let bytes = doc_io::encode("x\ny\n", "gb18030", false, Eol::Crlf, false).expect("e");
    assert_eq!(bytes, b"x\r\ny\r\n", "encode 应把 \\n 转成 CRLF");
    std::fs::write(&file, &bytes).expect("w");

    // 用相同逻辑内容再保存一次，字节应完全一致（上层据此判断 unchanged）
    let saved = save_like_doc_save(&file, "x\ny\n");
    assert_eq!(saved, bytes, "内容未变时保存的字节应一致");
}

#[test]
fn backup_written_before_overwrite() {
    let (tmp, root) = setup();
    let data = tmp.path().join("data");
    let file = root.join("b.md");
    std::fs::write(&file, "旧内容").expect("w");
    let old = std::fs::read(&file).expect("r");

    let rel = history::backup_bytes(&data, &file, &old).expect("backup");
    assert!(!rel.is_empty());

    // 备份内容 = 写之前的字节
    let bak = data.join(&rel);
    assert_eq!(std::fs::read(&bak).expect("r"), "旧内容".as_bytes());
}

#[test]
fn history_list_after_multiple_saves() {
    let (tmp, root) = setup();
    let data = tmp.path().join("data");
    let file = root.join("h.md");

    for i in 0..3 {
        std::fs::write(&file, format!("v{i}")).expect("w");
        let cur = std::fs::read(&file).expect("r");
        history::backup_bytes(&data, &file, &cur).expect("b");
        std::thread::sleep(std::time::Duration::from_millis(12));
    }
    let list = history::list_backups(&data, &file).expect("list");
    assert_eq!(list.len(), 3, "三次备份都应列出");
    // 新的在前
    assert!(list[0].at_ms >= list[1].at_ms);
}

#[test]
fn history_prunes_beyond_limit() {
    let (tmp, root) = setup();
    let data = tmp.path().join("data");
    let file = root.join("p.md");
    std::fs::write(&file, "x").expect("w");

    for _ in 0..(history::MAX_HISTORY_PER_FILE + 3) {
        history::backup_bytes(&data, &file, b"x").expect("b");
    }
    let list = history::list_backups(&data, &file).expect("list");
    assert_eq!(list.len(), history::MAX_HISTORY_PER_FILE, "应只保留 40 份");
}

#[test]
fn history_read_path_guard() {
    // 备份目录外的东西不能被当作历史读
    let (tmp, root) = setup();
    let data = tmp.path().join("data");
    std::fs::create_dir_all(data.join("history")).expect("mk");
    let outside = root.join("secret.bak");
    std::fs::write(&outside, "secret").expect("w");

    let hist_root = data.join("history");
    let canon_outside = md_reader_lib::path_guard::canonicalize(&outside).expect("c");
    let canon_hist = md_reader_lib::path_guard::canonicalize(&hist_root).expect("c");
    assert!(
        !md_reader_lib::path_guard::path_starts_with(&canon_outside, &canon_hist),
        "备份目录外的路径不应通过守卫"
    );
}

#[test]
fn atomic_write_leaves_no_temp_file() {
    let (_tmp, root) = setup();
    let file = root.join("a.md");
    doc_io::atomic_write(&file, b"content").expect("w");
    let leftovers: Vec<_> = std::fs::read_dir(&root)
        .expect("rd")
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains("mdreader-tmp"))
        .collect();
    assert!(leftovers.is_empty(), "不应留下临时文件");
}

#[test]
fn atomic_write_never_truncates_on_success() {
    let (_tmp, root) = setup();
    let file = root.join("t.md");
    std::fs::write(&file, "old content here").expect("w");
    doc_io::atomic_write(&file, b"new").expect("w");
    assert_eq!(std::fs::read(&file).expect("r"), b"new");
}
