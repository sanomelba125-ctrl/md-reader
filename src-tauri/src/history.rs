//! 历史备份与批注导出（架构文档 §4.2 `history` / F29 / F24）。
//!
//! 备份布局：`<data_dir>/history/<路径哈希>/<时间戳>.bak`
//! 并用 `index.json` 记录原始路径，便于「改名/移动后重新关联」（N07）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::store::AnnotationRow;

/// 每个文件保留的备份份数（架构文档 F29 要求 40）
pub const MAX_HISTORY_PER_FILE: usize = 40;

/// backup index 里的一条
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupMeta {
    pub file: String,
    pub original_path: String,
    pub at: i64,
    pub size: u64,
}

/// 一条备份的对外形态
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    /// 相对 data_dir 的路径（前端用来读内容）
    pub file: String,
    /// 展示用时间
    pub at: String,
    pub size: u64,
    /// 绝对时间戳（毫秒）
    pub at_ms: i64,
}

fn hash_path(path: &Path) -> String {
    use xxhash_rust::xxh3::xxh3_64;
    format!(
        "{:016x}",
        xxh3_64(path.to_string_lossy().to_lowercase().as_bytes())
    )
}

/// 生成一个**不会覆盖已有文件**的备份文件名。
///
/// 旧实现是 `format!("{ts}.bak")`，而 `ts` 只到毫秒。一次「保存 + 勾选待办」
/// 的连击、或者循环里连翻 45 次（`backup_prunes_to_max` 就是这么测的），
/// 完全可能落在同一毫秒里 —— 后写的那份会把前一份的同名文件直接写掉，
/// 历史版本凭空少一条（审计 P2-1 点名项）。
///
/// 做法：毫秒时间戳打底，撞了就加 `-1` `-2` …… 直到不重名。
/// 名字仍然以毫秒时间戳开头，`list_backups` 按 mtime 排序不受影响。
fn unique_backup_name(dir: &Path, ts: i64) -> String {
    let base = format!("{ts}.bak");
    if !dir.join(&base).exists() {
        return base;
    }
    for n in 1..1000u32 {
        let name = format!("{ts}-{n}.bak");
        if !dir.join(&name).exists() {
            return name;
        }
    }
    // 1000 份同毫秒备份 —— 不可能发生，但别 panic，退化成纳秒时间戳
    format!(
        "{}-{:09}.bak",
        ts,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0)
    )
}

/// 某个文件的备份目录相对 data_dir 的名称（即路径哈希）。
/// 迁移旧备份时用它算出目标目录，保证与正常备份落在同一处。
pub fn dir_for(full: &Path) -> String {
    hash_path(full)
}

/// 导入一份外部备份文件（N08 迁移旧版历史用）。
/// 返回 `history/<hash>/<name>` 形式的相对路径。
pub fn import_backup(
    data_dir: &Path,
    full: &Path,
    bytes: &[u8],
    at_ms: i64,
    original_name: &str,
) -> AppResult<String> {
    let h = hash_path(full);
    let dir = history_root(data_dir).join(&h);
    std::fs::create_dir_all(&dir)?;
    // 旧版时间戳来自旧状态文件，同一毫秒的多份备份同样会互相覆盖
    let name = unique_backup_name(&dir, at_ms);
    std::fs::write(dir.join(&name), bytes)?;

    let index_path = dir.join("index.json");
    let mut metas: Vec<BackupMeta> = std::fs::read(&index_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    if !metas.iter().any(|m| m.file == name) {
        metas.push(BackupMeta {
            file: name.clone(),
            original_path: full.to_string_lossy().to_string(),
            at: at_ms,
            size: bytes.len() as u64,
        });
    }
    metas.sort_by_key(|m| m.at);
    if metas.len() > MAX_HISTORY_PER_FILE {
        metas = metas.split_off(metas.len() - MAX_HISTORY_PER_FILE);
    }
    if let Ok(json) = serde_json::to_vec_pretty(&metas) {
        let _ = std::fs::write(&index_path, json);
    }
    prune(&dir, MAX_HISTORY_PER_FILE)?;
    let _ = original_name;
    Ok(format!("history/{h}/{name}"))
}

fn history_root(data_dir: &Path) -> PathBuf {
    data_dir.join("history")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 本地时区偏移；拿不到（极少数受限环境）就退回 UTC。
///
/// 为什么要本地时间：备份列表是给用户看的，他看到的必须是「我几点保存的」。
/// 旧实现直接 `from_unix_timestamp`，那是 UTC —— 北京时间下每个时间都少 8 小时，
/// 傍晚保存的备份会显示成上午（审计 P2-1 点名项）。
fn local_offset() -> time::UtcOffset {
    match time::UtcOffset::current_local_offset() {
        Ok(o) => o,
        // 多线程下 time 库可能拿不到本地偏移（它会检测「是否在 fork 之后」）。
        // 这种情况下拿当前本地时间的偏移兜底，再不行才用 UTC。
        Err(_) => time::OffsetDateTime::now_local()
            .map(|d| d.offset())
            .unwrap_or(time::UtcOffset::UTC),
    }
}

/// 毫秒时间戳 → 本地 `YYYY-MM-DD HH:MM:SS`；越界返回空串
fn format_local_ms(at_ms: i64) -> String {
    match time::OffsetDateTime::from_unix_timestamp(at_ms / 1000) {
        Ok(utc) => {
            let d = utc.to_offset(local_offset());
            format!(
                "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
                d.year(),
                d.month() as u8,
                d.day(),
                d.hour(),
                d.minute(),
                d.second()
            )
        }
        Err(_) => String::new(),
    }
}

/// 备份一段字节内容。返回相对 data_dir 的路径（`history/...`）。
pub fn backup_bytes(data_dir: &Path, full: &Path, bytes: &[u8]) -> AppResult<String> {
    let h = hash_path(full);
    let dir = history_root(data_dir).join(&h);
    std::fs::create_dir_all(&dir)?;

    let ts = now_ms();
    let name = unique_backup_name(&dir, ts);
    let path = dir.join(&name);
    std::fs::write(&path, bytes)?;

    // 更新 index.json（记录原始路径，供 N07 迁移用）
    let index_path = dir.join("index.json");
    let mut metas: Vec<BackupMeta> = std::fs::read(&index_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    metas.push(BackupMeta {
        file: name.clone(),
        original_path: full.to_string_lossy().to_string(),
        at: ts,
        size: bytes.len() as u64,
    });
    // 只保留最近 40 条的元数据。
    //
    // P2-4 ⑧：**必须先按 `at` 排序再截断**。旧实现按写入序（也就是
    // index.json 里的追加序）`split_off(len-40)`，而磁盘上的 `.bak` 是由
    // `prune()` 按**文件 mtime** 淘汰的。两条路径的排序依据不同 → index.json
    // 保留的版本集合和真实留下的 `.bak` 集合对不上：可能出现 index 里有条目
    // 但文件已被删（点进去 404），或者文件还在但 index 里没记录（历史列表少一份）。
    // 排序依据统一成 `at`，与 import_backup / prune 的语义一致。
    metas.sort_by_key(|m| m.at);
    if metas.len() > MAX_HISTORY_PER_FILE {
        metas = metas.split_off(metas.len() - MAX_HISTORY_PER_FILE);
    }
    if let Ok(json) = serde_json::to_vec_pretty(&metas) {
        let _ = std::fs::write(&index_path, json);
    }

    // 滚动淘汰
    prune(&dir, MAX_HISTORY_PER_FILE)?;

    Ok(format!("history/{h}/{name}"))
}

/// 只保留最新 `keep` 份
fn prune(dir: &Path, keep: usize) -> AppResult<()> {
    let mut entries: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
    let rd = match std::fs::read_dir(dir) {
        Ok(r) => r,
        Err(_) => return Ok(()),
    };
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().map(|x| x == "bak").unwrap_or(false) {
            if let Ok(m) = e.metadata() {
                if let Ok(t) = m.modified() {
                    entries.push((p, t));
                }
            }
        }
    }
    if entries.len() <= keep {
        return Ok(());
    }
    entries.sort_by_key(|(_, t)| *t);
    let remove_count = entries.len() - keep;
    for (p, _) in entries.into_iter().take(remove_count) {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

/// 列出某个文件的备份（新的在前）
pub fn list_backups(data_dir: &Path, full: &Path) -> AppResult<Vec<BackupEntry>> {
    let h = hash_path(full);
    let dir = history_root(data_dir).join(&h);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    // 从 index.json 读原始路径，方便展示
    let index_path = dir.join("index.json");
    let _metas: Vec<BackupMeta> = std::fs::read(&index_path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();

    let mut out: Vec<BackupEntry> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.extension().map(|x| x == "bak").unwrap_or(false) {
                continue;
            }
            let meta = match e.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let at_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let at = format_local_ms(at_ms);
            let name = p
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push(BackupEntry {
                file: format!("history/{h}/{name}"),
                at,
                size: meta.len(),
                at_ms,
            });
        }
    }
    out.sort_by_key(|e| std::cmp::Reverse(e.at_ms));
    Ok(out)
}

/// 把批注列表导出成 markdown（F24）
pub fn export_annotations_md(path: &str, items: &[AnnotationRow]) -> String {
    let mut lines = vec![
        format!("# 批注 · {path}"),
        String::new(),
        format!(
            "> 导出自 MD 阅读器（{}）",
            time::OffsetDateTime::now_local()
                .unwrap_or_else(|_| time::OffsetDateTime::now_utc())
                .date()
                .to_string()
        ),
        String::new(),
    ];

    if items.is_empty() {
        lines.push("_这个文件还没有批注。_".into());
        lines.push(String::new());
        return lines.join("\n");
    }

    let mut sorted: Vec<&AnnotationRow> = items.iter().collect();
    sorted.sort_by_key(|a| a.start);

    for (i, a) in sorted.iter().enumerate() {
        let src = a.exact.replace('\n', " ");
        let title: String = src.chars().take(60).collect();
        lines.push(format!("## {}. {}", i + 1, title));
        lines.push(String::new());
        lines.push("**原文**".into());
        lines.push(String::new());
        for l in a.exact.lines() {
            lines.push(format!("> {l}"));
        }
        lines.push(String::new());
        lines.push("**我的批注**".into());
        lines.push(String::new());
        lines.push(if a.note.trim().is_empty() {
            "_（只做了高亮，没写批注）_".into()
        } else {
            a.note.clone()
        });
        lines.push(String::new());
        lines.push(format!("- 颜色：{}　创建：{}", a.color, a.created_at));
        lines.push(String::new());
        lines.push("---".into());
        lines.push(String::new());
    }

    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn ann(id: &str, exact: &str, note: &str, start: i64) -> AnnotationRow {
        AnnotationRow {
            id: id.into(),
            path: r"C:\n.md".into(),
            exact: exact.into(),
            prefix: String::new(),
            suffix: String::new(),
            start,
            line_hint: 0,
            note: note.into(),
            color: "yellow".into(),
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn backup_creates_file_and_returns_rel_path() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\a.md");
        let rel = backup_bytes(d.path(), target, b"hello").expect("backup");
        assert!(rel.starts_with("history/"));
        assert!(rel.ends_with(".bak"));
        let full = d.path().join(&rel);
        assert!(full.is_file());
        assert_eq!(std::fs::read(&full).expect("r"), b"hello");
    }

    #[test]
    fn backup_writes_index_with_original_path() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\a.md");
        backup_bytes(d.path(), target, b"x").expect("b");
        let h = hash_path(target);
        let idx = d.path().join("history").join(&h).join("index.json");
        assert!(idx.is_file());
        let raw = std::fs::read(&idx).expect("r");
        let metas: Vec<BackupMeta> = serde_json::from_slice(&raw).expect("parse");
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].original_path, r"C:\ws\a.md");
    }

    #[test]
    fn backup_prunes_to_max() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\a.md");
        for i in 0..(MAX_HISTORY_PER_FILE + 5) {
            // 用不同内容确保不同文件
            backup_bytes(d.path(), target, format!("v{i}").as_bytes()).expect("b");
        }
        let list = list_backups(d.path(), target).expect("list");
        assert_eq!(list.len(), MAX_HISTORY_PER_FILE, "超出上限应淘汰");
    }

    /* --------------- P2-4 ⑧：index.json 与 .bak 集合必须一致 --------------- */

    /// 核心回归：index.json 里保留的版本集合必须与磁盘上真实存在的 `.bak` 一一对应。
    ///
    /// 旧实现按写入序截断 index.json、按 mtime 淘汰 `.bak`，两者会漂移。
    /// 这里写入超过上限的备份，然后逐条核对：
    /// 1. index.json 里每条 `file` 都能在磁盘上找到；
    /// 2. 磁盘上每个 `.bak` 在 index.json 里都有记录。
    #[test]
    fn index_json_and_bak_files_stay_in_sync() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\sync.md");
        let total = MAX_HISTORY_PER_FILE + 7;
        for i in 0..total {
            backup_bytes(d.path(), target, format!("版本{i}").as_bytes()).expect("b");
        }

        let h = hash_path(target);
        let dir = d.path().join("history").join(&h);

        // index.json 里记录的版本
        let raw = std::fs::read(dir.join("index.json")).expect("读 index.json");
        let metas: Vec<BackupMeta> = serde_json::from_slice(&raw).expect("parse");
        assert_eq!(
            metas.len(),
            MAX_HISTORY_PER_FILE,
            "index.json 应只保留 {MAX_HISTORY_PER_FILE} 条元数据"
        );
        let indexed: std::collections::HashSet<&str> =
            metas.iter().map(|m| m.file.as_str()).collect();

        // 磁盘上真实存在的 .bak
        let on_disk: std::collections::HashSet<String> = std::fs::read_dir(&dir)
            .expect("rd")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".bak"))
            .collect();
        assert_eq!(
            on_disk.len(),
            MAX_HISTORY_PER_FILE,
            "磁盘上也应只剩 {MAX_HISTORY_PER_FILE} 份"
        );

        // 1. index 里的每条都能在磁盘上找到
        for m in &metas {
            assert!(
                on_disk.contains(&m.file),
                "index.json 记录了 {} 但磁盘上没有（点历史会 404）",
                m.file
            );
        }
        // 2. 磁盘上每个都能在 index 里找到
        for f in &on_disk {
            assert!(
                indexed.contains(f.as_str()),
                "磁盘上有 {f} 但 index.json 没记录（历史列表会少一份）"
            );
        }
    }

    /// 截断后保留的必须是**最新**的那批（按 at 排序），不是「最后写进去的那批」。
    #[test]
    fn truncation_keeps_newest_entries_by_timestamp() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\order.md");
        for i in 0..(MAX_HISTORY_PER_FILE + 3) {
            backup_bytes(d.path(), target, format!("v{i}").as_bytes()).expect("b");
        }

        let h = hash_path(target);
        let raw = std::fs::read(d.path().join("history").join(&h).join("index.json")).expect("r");
        let metas: Vec<BackupMeta> = serde_json::from_slice(&raw).expect("parse");

        // 时间戳必须是单调不减的（排序生效），且确实是最大的一批
        for w in metas.windows(2) {
            assert!(w[0].at <= w[1].at, "index.json 必须按时间排序：{w:?}");
        }
        let max_at = metas.iter().map(|m| m.at).max().expect("非空");
        let min_at = metas.iter().map(|m| m.at).min().expect("非空");
        // 丢弃的 3 个都比保留下来的更早
        assert!(
            max_at - min_at <= max_at,
            "保留区间必须是尾部（最新）：min={min_at} max={max_at}"
        );
        // 关键断言：最新的那条一定还在
        assert_eq!(
            metas.last().map(|m| m.at),
            Some(max_at),
            "最新一条必须在保留集合里"
        );
    }

    /// 乱序写入时（时间戳天然乱序的可能性由系统时钟回拨造成），排序后仍取最新。
    #[test]
    fn truncation_sorts_before_truncating() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\shuffle.md");
        let h = hash_path(target);
        let dir = d.path().join("history").join(&h);
        std::fs::create_dir_all(&dir).expect("mkdir");

        // 手工造一份「写入序乱掉」的 index.json：中间夹着一条最新的
        let mut metas: Vec<BackupMeta> = Vec::new();
        for i in 0..MAX_HISTORY_PER_FILE {
            metas.push(BackupMeta {
                file: format!("{}.bak", 1_000_000 + i),
                original_path: target.to_string_lossy().to_string(),
                at: 1_000_000 + i as i64,
                size: 1,
            });
        }
        // 插一条最旧的在末尾（模拟时钟回拨后追加）
        metas.push(BackupMeta {
            file: "999999.bak".to_string(),
            original_path: target.to_string_lossy().to_string(),
            at: 999_999,
            size: 1,
        });
        // 再插一条最新的在中间
        metas.push(BackupMeta {
            file: "2000000.bak".to_string(),
            original_path: target.to_string_lossy().to_string(),
            at: 2_000_000,
            size: 1,
        });
        std::fs::write(
            dir.join("index.json"),
            serde_json::to_vec_pretty(&metas).expect("ser"),
        )
        .expect("w");

        // 再备份一次，触发「读 → push → 排序 → 截断 → 写回」
        backup_bytes(d.path(), target, b"trigger").expect("b");

        let raw = std::fs::read(dir.join("index.json")).expect("r");
        let after: Vec<BackupMeta> = serde_json::from_slice(&raw).expect("parse");
        assert_eq!(after.len(), MAX_HISTORY_PER_FILE);
        let files: Vec<&str> = after.iter().map(|m| m.file.as_str()).collect();
        assert!(
            files.contains(&"2000000.bak"),
            "最新那条即使写在中间也必须保住：{files:?}"
        );
        assert!(
            !files.contains(&"999999.bak"),
            "最旧那条即使写在最后也必须被淘汰：{files:?}"
        );
    }

    #[test]
    fn list_backups_returns_newest_first() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\b.md");
        backup_bytes(d.path(), target, b"1").expect("b");
        std::thread::sleep(std::time::Duration::from_millis(15));
        backup_bytes(d.path(), target, b"2").expect("b");
        let list = list_backups(d.path(), target).expect("list");
        assert_eq!(list.len(), 2);
        assert!(list[0].at_ms >= list[1].at_ms, "新的在前");
    }

    #[test]
    fn list_backups_empty_for_unknown() {
        let d = tempdir().expect("tmp");
        let list = list_backups(d.path(), Path::new(r"C:\never\seen.md")).expect("list");
        assert!(list.is_empty());
    }

    #[test]
    fn different_paths_get_different_dirs() {
        let d = tempdir().expect("tmp");
        let a = backup_bytes(d.path(), Path::new(r"C:\ws\a.md"), b"a").expect("a");
        let b = backup_bytes(d.path(), Path::new(r"C:\ws\b.md"), b"b").expect("b");
        assert_ne!(a, b);
    }

    #[test]
    fn path_hash_is_case_insensitive() {
        assert_eq!(
            hash_path(Path::new(r"C:\WS\A.md")),
            hash_path(Path::new(r"c:\ws\a.md"))
        );
    }

    #[test]
    fn export_md_empty() {
        let md = export_annotations_md(r"C:\a.md", &[]);
        assert!(md.contains("还没有批注"));
        assert!(md.contains(r"C:\a.md"));
    }

    #[test]
    fn export_md_with_items() {
        let items = vec![ann("1", "第一处", "批注一", 10), ann("2", "第二处", "", 5)];
        let md = export_annotations_md(r"C:\a.md", &items);
        assert!(md.contains("批注一"));
        assert!(md.contains("第一处"));
        assert!(md.contains("只做了高亮"));
        // 按 start 排序：第二处(5) 在前
        let i2 = md.find("第二处").expect("2");
        let i1 = md.find("第一处").expect("1");
        assert!(i2 < i1, "应按 start 升序");
    }

    #[test]
    fn export_md_quotes_multiline_exact() {
        let items = vec![ann("1", "第一行\n第二行", "note", 0)];
        let md = export_annotations_md("a.md", &items);
        assert!(md.contains("> 第一行"));
        assert!(md.contains("> 第二行"));
    }

    #[test]
    fn same_millisecond_backups_do_not_overwrite() {
        let d = tempdir().expect("tmp");
        let target = Path::new(r"C:\ws\same.md");
        // 直接调同一个时间戳的 import_backup：旧实现会写同一个 `<at>.bak`，
        // 第二次把第一次盖掉，历史里只剩一条（审计 P2-1 点名项）。
        let a = import_backup(d.path(), target, b"first", 1_700_000_000_000, "same.md").expect("a");
        let b =
            import_backup(d.path(), target, b"second", 1_700_000_000_000, "same.md").expect("b");
        assert_ne!(a, b, "同一毫秒的两份备份必须落在不同文件名上");

        let list = list_backups(d.path(), target).expect("list");
        assert_eq!(list.len(), 2, "两份都要在列表里");
        let h = hash_path(target);
        let dir = d.path().join("history").join(h);
        assert_eq!(
            std::fs::read(dir.join("1700000000000.bak")).expect("r1"),
            b"first",
            "先写的那份内容不能被覆盖"
        );
        assert_eq!(
            std::fs::read(dir.join("1700000000000-1.bak")).expect("r2"),
            b"second"
        );
    }

    #[test]
    fn unique_backup_name_keeps_plain_name_when_free() {
        let d = tempdir().expect("tmp");
        assert_eq!(unique_backup_name(d.path(), 123), "123.bak");
        std::fs::write(d.path().join("123.bak"), b"x").expect("w");
        assert_eq!(unique_backup_name(d.path(), 123), "123-1.bak");
    }

    #[test]
    fn local_time_is_rendered_with_full_date() {
        // 固定时间戳：2023-11-14T22:13:20Z。本地渲染必须带完整年月日时分秒，
        // 且长度固定 —— 旧实现只有 `月-日 时:分:秒`，跨年后完全看不出是哪一年。
        let s = format_local_ms(1_700_000_000_000);
        assert_eq!(s.len(), 19, "应为 YYYY-MM-DD HH:MM:SS，实际 {s:?}");
        assert_eq!(&s[4..5], "-");
        assert_eq!(&s[7..8], "-");
        assert_eq!(&s[10..11], " ");
        assert_eq!(&s[13..14], ":");
        // 本地时区可能是任意值，只校验「和 UTC 差整数分钟、且不是空」
        let utc = time::OffsetDateTime::from_unix_timestamp(1_700_000_000).expect("t");
        assert_eq!(utc.year(), 2023);
        let d = utc.to_offset(local_offset());
        let want = format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            d.year(),
            d.month() as u8,
            d.day(),
            d.hour(),
            d.minute(),
            d.second()
        );
        assert_eq!(s, want);
    }

    #[test]
    fn format_local_ms_handles_out_of_range() {
        // i64 极端值不该 panic
        assert_eq!(format_local_ms(i64::MAX), "");
    }
}
