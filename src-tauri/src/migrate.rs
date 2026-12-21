//! 旧版状态迁移（N08）。
//!
//! 只读旧版的 `_tools/state/state.json` 与 `_tools/state/history/`，
//! 把相对路径换算成绝对路径后写入 SQLite。**绝不修改或删除旧文件**——
//! 用户可能还想用旧的 `.bat` 打开旧版，迁移必须是可逆的、无损的。
//!
//! 旧版 state.json 结构（version 2）：
//! ```json
//! {
//!   "version": 2,
//!   "progress": { "<rel>": { "reads": 3, "at": 1794714828752, "ratio": 0.531, "read": true } },
//!   "recent": ["<rel>", ...],
//!   "ui": { ... },
//!   "annt": { "<rel>": [ { "id","text","prefix","suffix","start","note","color","at","updated" } ] }
//! }
//! ```
//!
//! 迁移策略：
//! * 已存在的记录**不覆盖**——用户可能已经在新版里读过这个文件，
//!   新版数据一定比旧版新，覆盖会丢进度。只在目标不存在时写入。
//! * 相对路径按根目录逐个拼绝对路径；文件确实存在才迁移，
//!   避免把已删除文件的幽灵记录塞进数据库。
//! * 单个条目失败不影响整体，最后汇总 `skipped` 明细返回给前端展示。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::store::{AnnotationRow, Store};

/// 旧版相对路径里的目录分隔符是 `/`，转成绝对路径时要按平台拼。
#[derive(Debug, Deserialize)]
struct OldState {
    #[serde(default)]
    progress: serde_json::Map<String, serde_json::Value>,
    #[serde(default)]
    recent: Vec<String>,
    #[serde(default)]
    annt: serde_json::Map<String, serde_json::Value>,
}

/// 迁移结果，前端用来告诉用户「导入了多少、跳过多少、为什么」。
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrateReport {
    /// 是否找到了旧状态文件
    pub found: bool,
    /// 旧状态文件路径（给用户看）
    pub source: String,
    pub progress_imported: usize,
    pub recent_imported: usize,
    pub annotations_imported: usize,
    pub history_files_copied: usize,
    /// 进度里跳过的条数（文件已不存在）
    pub progress_skipped: usize,
    pub annotations_skipped: usize,
    /// 主要跳过原因，最多列几条
    pub notes: Vec<String>,
}

impl MigrateReport {
    fn note(&mut self, s: impl Into<String>) {
        if self.notes.len() < 8 {
            self.notes.push(s.into());
        }
    }
}

/// 找出旧版 state.json：根目录下 `_tools/state/state.json`。
pub fn find_old_state(roots: &[PathBuf]) -> Option<PathBuf> {
    for r in roots {
        let p = r.join("_tools").join("state").join("state.json");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// 同 [`find_old_state`]，但同时返回 `(state.json, 它所属的根目录)`。
///
/// 光有路径不够：迁移时要把旧记录里的相对路径拼成绝对路径（`resolve_existing`），
/// 所以调用方必须知道「这条记录是相对于哪个根目录写的」。
pub fn find_old_state_rooted(roots: &[PathBuf]) -> Option<(PathBuf, PathBuf)> {
    for r in roots {
        let p = r.join("_tools").join("state").join("state.json");
        if p.is_file() {
            return Some((p, r.clone()));
        }
    }
    None
}

/// 每个候选目录往下找几层（`_tools` 通常直接躺在笔记根目录里）
const PROBE_DEPTH: usize = 2;
/// 一层里最多看多少个子目录（防止在 `C:\` 或用户主目录这种地方卡住）
const PROBE_MAX_SUBDIRS: usize = 300;

/// 没有打开工作区时，去这些「常见位置」找旧版数据。
///
/// 审计 P2-1：旧版 `migrate_probe` 只扫已打开的工作区根目录，于是
/// **全新安装、还没打开任何文件夹的用户永远探测不到旧版数据** ——
/// 而那正是最需要提示的时刻（用户刚换到新版，之前用旧 `.bat` 读过书）。
///
/// 顺序即优先级：
/// 1. 程序自己所在目录及其上一级（便携版常被直接丢进笔记文件夹里）
/// 2. 当前工作目录
/// 3. 用户主目录、文档、桌面（以及它们往下 `PROBE_DEPTH` 层）
pub fn default_probe_roots() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.to_path_buf());
            if let Some(up) = dir.parent() {
                out.push(up.to_path_buf());
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd);
    }
    if let Ok(home) = std::env::var("USERPROFILE") {
        let h = PathBuf::from(home);
        out.push(h.join("Documents"));
        out.push(h.join("Desktop"));
        out.push(h.clone());
    }

    // 去重（exe 目录和 cwd 经常是同一个）
    let mut seen: Vec<String> = Vec::new();
    out.retain(|p| {
        let k = p.to_string_lossy().to_lowercase();
        if seen.contains(&k) {
            false
        } else {
            seen.push(k);
            true
        }
    });
    out
}

/// 在候选目录及其子目录里找 `_tools/state/state.json`。
///
/// 只做「看这个文件在不在」的探测，不读内容、不递归进 `_tools` 自己，
/// 所以单次开销是「几个目录的 stat」。找到第一个就返回。
pub fn probe_under(candidates: &[PathBuf]) -> Option<(PathBuf, PathBuf)> {
    for c in candidates {
        if let Some(hit) = probe_dir(c, 0) {
            return Some(hit);
        }
    }
    None
}

fn probe_dir(dir: &Path, depth: usize) -> Option<(PathBuf, PathBuf)> {
    let state = dir.join("_tools").join("state").join("state.json");
    if state.is_file() {
        return Some((state, dir.to_path_buf()));
    }
    if depth >= PROBE_DEPTH {
        return None;
    }
    let rd = match std::fs::read_dir(dir) {
        Ok(r) => r,
        // 权限不足/路径不存在都是正常情况，继续看下一个候选
        Err(_) => return None,
    };
    let mut n = 0usize;
    for e in rd.flatten() {
        if n >= PROBE_MAX_SUBDIRS {
            break;
        }
        let p = e.path();
        // 跳过隐藏目录（`AppData`、`.git` 之类）与 `_tools` 自身
        let name = match p.file_name().and_then(|s| s.to_str()) {
            Some(s) => s,
            None => continue,
        };
        if name.starts_with('.') || name.starts_with('_') {
            continue;
        }
        // 只往下走目录；`is_dir` 在这里会跟一次 stat，可以接受
        if !p.is_dir() {
            continue;
        }
        n += 1;
        if let Some(hit) = probe_dir(&p, depth + 1) {
            return Some(hit);
        }
    }
    None
}

/// 把旧版相对路径拼到某个根目录下，返回存在的绝对路径。
fn resolve_existing(roots: &[PathBuf], rel: &str) -> Option<PathBuf> {
    // 旧版用 `/` 分隔；也兼容 `\`
    let normalized = rel.replace('\\', "/");
    let cleaned = normalized.trim_start_matches("./");
    for r in roots {
        let mut p = r.clone();
        for seg in cleaned.split('/') {
            if seg.is_empty() || seg == "." {
                continue;
            }
            // 防御：旧状态文件理论上不会带 `..`，但不信任它
            if seg == ".." {
                return None;
            }
            p.push(seg);
        }
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// 旧版时间戳是毫秒。个别记录可能没有 at，用 0。
fn old_at(v: &serde_json::Value) -> i64 {
    v.get("at").and_then(|x| x.as_i64()).unwrap_or(0)
}

/// 执行迁移。`roots` 是当前已打开的工作区根目录。
///
/// 返回报告；旧文件不存在时 `found=false`，不报错（首次启动的正常路径）。
pub fn run(store: &mut Store, data_dir: &Path, roots: &[PathBuf]) -> MigrateReport {
    let mut report = MigrateReport::default();

    let Some(state_path) = find_old_state(roots) else {
        return report;
    };
    report.found = true;
    report.source = state_path.to_string_lossy().to_string();

    let raw = match std::fs::read(&state_path) {
        Ok(b) => b,
        Err(e) => {
            report.note(format!("读不到旧状态文件：{e}"));
            return report;
        }
    };
    let old: OldState = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(e) => {
            report.note(format!("旧状态文件格式无法识别：{e}"));
            return report;
        }
    };

    // —— 进度 ——
    for (rel, v) in &old.progress {
        let Some(full) = resolve_existing(roots, rel) else {
            report.progress_skipped += 1;
            continue;
        };
        let path = full.to_string_lossy().to_string();
        let ratio = v.get("ratio").and_then(|x| x.as_f64()).unwrap_or(0.0);
        let read = v.get("read").and_then(|x| x.as_bool()).unwrap_or(false);
        let reads = v.get("reads").and_then(|x| x.as_i64()).unwrap_or(0);
        // 逐字段合并：新版打开过但还没读（ratio=0）时，旧版的 53% 要补上；
        // 新版已经读得更远时，不能被旧版拉回去。
        match store.merge_imported_progress(&path, ratio, read, reads, old_at(v)) {
            Ok(true) => report.progress_imported += 1,
            Ok(false) => report.progress_skipped += 1,
            Err(_) => report.progress_skipped += 1,
        }
    }

    // —— 最近记录 ——
    for rel in &old.recent {
        let Some(full) = resolve_existing(roots, rel) else {
            continue;
        };
        let path = full.to_string_lossy().to_string();
        // kind=file；at 用当前时间倒推，保持顺序
        let at = 0;
        if store.recent_push("file", &path, at).is_ok() {
            report.recent_imported += 1;
        }
    }

    // —— 批注 ——
    for (rel, v) in &old.annt {
        let Some(full) = resolve_existing(roots, rel) else {
            report.annotations_skipped += 1;
            continue;
        };
        let path = full.to_string_lossy().to_string();
        let Some(items) = v.as_array() else {
            continue;
        };
        for item in items {
            let Some(text) = item.get("text").and_then(|x| x.as_str()) else {
                report.annotations_skipped += 1;
                continue;
            };
            let id = item
                .get("id")
                .and_then(|x| x.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| {
                    // 旧记录没 id 时按「路径+文字+位置」生成，稳定且可去重
                    format!(
                        "a{:016x}",
                        xxhash_rust::xxh3::xxh3_64(
                            format!(
                                "{path}|{text}|{}",
                                item.get("start").and_then(|x| x.as_i64()).unwrap_or(0)
                            )
                            .as_bytes()
                        )
                    )
                });
            let at = item
                .get("at")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let row = AnnotationRow {
                id,
                path: path.clone(),
                exact: text.to_string(),
                prefix: item
                    .get("prefix")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                suffix: item
                    .get("suffix")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                start: item.get("start").and_then(|x| x.as_i64()).unwrap_or(0),
                line_hint: 0,
                note: item
                    .get("note")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                color: item
                    .get("color")
                    .and_then(|x| x.as_str())
                    .unwrap_or("yellow")
                    .to_string(),
                created_at: at.clone(),
                updated_at: item
                    .get("updated")
                    .and_then(|x| x.as_str())
                    .unwrap_or(&at)
                    .to_string(),
            };
            // 同 id 已存在就跳过，避免重复导入
            if matches!(store.ann_find(&row.id), Ok(Some(_))) {
                report.annotations_skipped += 1;
                continue;
            }
            if store.ann_insert(&row).is_ok() {
                report.annotations_imported += 1;
            } else {
                report.annotations_skipped += 1;
            }
        }
    }

    // —— 历史备份 ——
    if let Some(root) = roots.iter().find(|r| r.join("_tools").is_dir()) {
        let old_hist = root.join("_tools").join("state").join("history");
        if old_hist.is_dir() {
            report.history_files_copied = copy_history(data_dir, roots, &old_hist);
        }
    }

    report
}

/// 把旧历史备份复制进新布局 `history/<路径哈希>/<时间戳>.bak`。
///
/// 旧目录名是「相对路径把 `/` 换成 `__`」。文件名本身也可能含 `__`，
/// 所以不能简单拆分；这里用「试探还原」：先在磁盘上验证还原出的
/// 绝对路径确实存在，才认为映射正确。还原不出来就跳过——
/// 宁可不迁移，也不能把备份挂到错误的文件上。
fn copy_history(data_dir: &Path, roots: &[PathBuf], old_hist: &Path) -> usize {
    let rd = match std::fs::read_dir(old_hist) {
        Ok(r) => r,
        Err(_) => return 0,
    };
    let mut copied = 0usize;
    for entry in rd.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(dir_name) = dir.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(full) = restore_rel(roots, dir_name) else {
            continue;
        };
        let files = match std::fs::read_dir(&dir) {
            Ok(f) => f,
            Err(_) => continue,
        };
        for f in files.flatten() {
            let p = f.path();
            if !p.extension().map(|x| x == "bak").unwrap_or(false) {
                continue;
            }
            let Ok(bytes) = std::fs::read(&p) else {
                continue;
            };
            // 旧文件名形如 `20261116-012345-678.bak`，用它解析时间戳
            let at_ms = p
                .file_stem()
                .and_then(|s| s.to_str())
                .and_then(parse_old_stamp)
                .unwrap_or(0);
            let name = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("imported.bak");
            if crate::history::import_backup(data_dir, &full, &bytes, at_ms, name).is_ok() {
                copied += 1;
            }
        }
    }
    copied
}

/// 解析旧备份文件名里的时间戳 `YYYYMMDD-HHMMSS-mmm` → 毫秒。
fn parse_old_stamp(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 19 {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> { s.get(r)?.parse::<i64>().ok() };
    let (y, mo, d) = (num(0..4)?, num(4..6)?, num(6..8)?);
    let (h, mi, se) = (num(9..11)?, num(11..13)?, num(13..15)?);
    let ms = num(16..19)?;
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    Some(days_from_civil(y, mo, d) * 86_400_000 + (h * 3600 + mi * 60 + se) * 1000 + ms)
}

/// 公历日期 → 1970-01-01 起的天数（Howard Hinnant 算法）。
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// 把旧版的 `a__b__c.md` 还原成根目录下的真实路径。
fn restore_rel(roots: &[PathBuf], flat: &str) -> Option<PathBuf> {
    // 逐个把 `__` 换回分隔符来试探。段数不多（笔记目录最多 3~4 层），
    // 用贪心：从最长的可能性开始试。
    let parts: Vec<&str> = flat.split("__").collect();
    if parts.is_empty() {
        return None;
    }
    // 只有一种还原（最常见）
    let joined = parts.join("/");
    for r in roots {
        let mut p = r.clone();
        for seg in joined.split('/') {
            p.push(seg);
        }
        if p.is_file() {
            return Some(p);
        }
    }
    // 文件名本身含 `__` 的情况：尝试把相邻段合并回去
    for i in 1..parts.len() {
        let mut merged: Vec<String> = Vec::new();
        for (k, s) in parts.iter().enumerate() {
            if k == i {
                if let Some(last) = merged.last_mut() {
                    last.push_str("__");
                    last.push_str(s);
                }
            } else {
                merged.push(s.to_string());
            }
        }
        let j = merged.join("/");
        for r in roots {
            let mut p = r.clone();
            for seg in j.split('/') {
                p.push(seg);
            }
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_roots() -> (PathBuf, Vec<PathBuf>) {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let base = std::env::temp_dir().join(format!("mdmig-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        (base.clone(), vec![base])
    }

    /// 只要一个独立临时目录（probe 相关用例不关心根列表）
    fn tmp_dir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let p = std::env::temp_dir().join(format!("mdprobe-{tag}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn resolve_existing_handles_slash_paths() {
        let (base, roots) = tmp_roots();
        let f = base.join("sub").join("a.md");
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(&f, b"x").unwrap();
        let got = resolve_existing(&roots, "sub/a.md").unwrap();
        assert_eq!(got, f);
    }

    #[test]
    fn resolve_existing_rejects_parent_escape() {
        let (_base, roots) = tmp_roots();
        assert!(resolve_existing(&roots, "../evil.md").is_none());
    }

    #[test]
    fn resolve_existing_missing_returns_none() {
        let (_base, roots) = tmp_roots();
        assert!(resolve_existing(&roots, "nope.md").is_none());
    }

    /// 造一个「根目录 + 旧版 state.json + 两个 md」的环境
    fn seed(base: &Path, state_json: &str, files: &[&str]) {
        let st = base.join("_tools").join("state");
        std::fs::create_dir_all(&st).unwrap();
        std::fs::write(st.join("state.json"), state_json.as_bytes()).unwrap();
        for f in files {
            let p = base.join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"# t\n").unwrap();
        }
    }

    #[test]
    fn find_old_state_locates_tools_state() {
        let (base, roots) = tmp_roots();
        seed(&base, r#"{"version":2}"#, &[]);
        let got = find_old_state(&roots).unwrap();
        assert!(got.ends_with("state.json"));
    }

    #[test]
    fn find_old_state_none_without_tools() {
        let (_base, roots) = tmp_roots();
        assert!(find_old_state(&roots).is_none());
    }

    #[test]
    fn find_old_state_rooted_returns_the_matching_root() {
        let (base, roots) = tmp_roots();
        seed(&base, r#"{"version":2}"#, &[]);
        let (state, root) = find_old_state_rooted(&roots).expect("应找到");
        assert!(state.ends_with("state.json"));
        // 返回的根必须就是那个含 `_tools` 的目录，否则相对路径拼不对
        assert_eq!(
            root.canonicalize().unwrap(),
            base.canonicalize().unwrap(),
            "根目录必须是 state.json 所属的那个"
        );
    }

    #[test]
    fn probe_under_finds_nested_tools_state() {
        // 审计 P2-1：没打开工作区时要能自己找出来。
        // 模拟「便携版被丢进笔记文件夹」，`_tools` 在子目录里。
        let tmp = tmp_dir("nested");
        let notes = tmp.join("我的笔记");
        std::fs::create_dir_all(&notes).unwrap();
        seed(&notes, r#"{"version":2}"#, &["note.md"]);

        let hit = probe_under(std::slice::from_ref(&tmp)).expect("应能探测到");
        assert!(hit.0.ends_with("state.json"));
        assert_eq!(
            hit.1.canonicalize().unwrap(),
            notes.canonicalize().unwrap(),
            "第二个返回值必须是含 _tools 的那个目录"
        );
    }

    #[test]
    fn probe_under_returns_none_when_absent() {
        let tmp = tmp_dir("absent");
        std::fs::create_dir_all(tmp.join("空目录")).unwrap();
        assert!(probe_under(std::slice::from_ref(&tmp)).is_none());
    }

    #[test]
    fn probe_under_skips_hidden_and_underscore_dirs() {
        // `_tools`、`.git` 这类目录不该被当候选往下钻：
        // 一是慢，二是 `_tools` 里再放一份 state.json 会造成循环误判。
        let tmp = tmp_dir("skip");
        let hidden = tmp.join("_private");
        std::fs::create_dir_all(&hidden).unwrap();
        seed(&hidden, r#"{"version":2}"#, &[]);
        assert!(
            probe_under(std::slice::from_ref(&tmp)).is_none(),
            "下划线开头的目录应被跳过"
        );
    }

    #[test]
    fn probe_under_respects_depth_limit() {
        // 超过 PROBE_DEPTH 层的要放弃，否则在用户主目录下会扫穿整个盘
        let tmp = tmp_dir("deep");
        let mut deep = tmp.clone();
        for i in 0..(PROBE_DEPTH + 2) {
            deep = deep.join(format!("lvl{i}"));
        }
        std::fs::create_dir_all(&deep).unwrap();
        seed(&deep, r#"{"version":2}"#, &[]);
        assert!(
            probe_under(std::slice::from_ref(&tmp)).is_none(),
            "超出深度上限应放弃"
        );
    }

    #[test]
    fn default_probe_roots_are_deduped_and_nonempty() {
        let roots = default_probe_roots();
        assert!(!roots.is_empty(), "至少要给出当前目录");
        let keys: Vec<String> = roots
            .iter()
            .map(|p| p.to_string_lossy().to_lowercase())
            .collect();
        let mut uniq = keys.clone();
        uniq.sort();
        uniq.dedup();
        assert_eq!(keys.len(), uniq.len(), "候选目录不能重复: {keys:?}");
    }

    #[test]
    fn run_imports_progress_and_skips_missing_files() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(
            &base,
            r#"{"version":2,"progress":{
                 "_课程/第01课.md":{"reads":3,"at":1794714828752,"ratio":0.531,"read":true},
                 "不存在.md":{"reads":9,"at":1,"ratio":0.9}
               }}"#,
            &["_课程/第01课.md"],
        );
        let mut store = Store::open_memory().unwrap();
        let rep = run(&mut store, &data, &roots);

        assert!(rep.found);
        assert_eq!(rep.progress_imported, 1);
        assert_eq!(rep.progress_skipped, 1);

        let full = base.join("_课程").join("第01课.md");
        let rec = store
            .get_progress(&full.to_string_lossy())
            .unwrap()
            .expect("进度应已导入");
        assert!((rec.ratio - 0.531).abs() < 1e-9);
        assert!(rec.read);
        assert_eq!(rec.reads, 3);
        assert_eq!(rec.last_at, 1794714828752);
    }

    #[test]
    fn run_fills_in_ratio_when_new_side_only_opened() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(
            &base,
            r#"{"version":2,"progress":{"a.md":{"ratio":0.531,"reads":3,"read":true}}}"#,
            &["a.md"],
        );
        let full = base.join("a.md");
        let key = full.to_string_lossy().to_string();

        let mut store = Store::open_memory().unwrap();
        // 新版只是「打开过」：ratio=0、没读、reads=1
        store
            .patch_progress(&key, Some(0.0), Some(false), true, None, None, 1_000)
            .unwrap();

        let rep = run(&mut store, &data, &roots);
        assert_eq!(rep.progress_imported, 1, "旧版的 53% 必须补进来");
        let rec = store.get_progress(&key).unwrap().unwrap();
        assert!((rec.ratio - 0.531).abs() < 1e-9, "ratio 应被旧值补上");
        assert!(rec.read, "旧版已读标记应合并");
        assert_eq!(rec.reads, 3, "reads 取较大值");
    }

    #[test]
    fn run_does_not_roll_back_further_progress() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        // 旧版哪一项都不如新版：ratio 更低、没读、reads 更少、时间更早
        seed(
            &base,
            r#"{"version":2,"progress":{"a.md":{"ratio":0.1,"reads":0,"read":false,"at":500}}}"#,
            &["a.md"],
        );
        let full = base.join("a.md");
        let key = full.to_string_lossy().to_string();

        let mut store = Store::open_memory().unwrap();
        // 新版读得比旧版远
        store
            .patch_progress(&key, Some(0.9), Some(true), false, None, None, 2_000)
            .unwrap();

        let rep = run(&mut store, &data, &roots);
        assert_eq!(rep.progress_imported, 0, "没有新信息可补");
        assert_eq!(rep.progress_skipped, 1);
        let rec = store.get_progress(&key).unwrap().unwrap();
        assert!(
            (rec.ratio - 0.9).abs() < 1e-9,
            "新版进度不能被旧版拉回，实际 {}",
            rec.ratio
        );
        assert!(rec.read);
        assert_eq!(rec.last_at, 2_000, "时间不能倒退");
    }

    #[test]
    fn run_merges_read_flag_without_touching_ratio() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(
            &base,
            r#"{"version":2,"progress":{"a.md":{"ratio":0.0,"reads":2,"read":true}}}"#,
            &["a.md"],
        );
        let full = base.join("a.md");
        let key = full.to_string_lossy().to_string();
        let mut store = Store::open_memory().unwrap();
        store
            .patch_progress(&key, Some(0.5), Some(false), false, None, None, 1_000)
            .unwrap();

        let rep = run(&mut store, &data, &roots);
        assert_eq!(rep.progress_imported, 1, "已读标记是新增信息");
        let rec = store.get_progress(&key).unwrap().unwrap();
        assert!((rec.ratio - 0.5).abs() < 1e-9, "ratio 不该被 0 覆盖");
        assert!(rec.read, "已读标记应合并为真");
    }

    #[test]
    fn merge_is_idempotent() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(
            &base,
            r#"{"version":2,"progress":{"a.md":{"ratio":0.4,"reads":5,"read":true}}}"#,
            &["a.md"],
        );
        let mut store = Store::open_memory().unwrap();
        let first = run(&mut store, &data, &roots);
        assert_eq!(first.progress_imported, 1);
        let key = base.join("a.md").to_string_lossy().to_string();
        let snap = store.get_progress(&key).unwrap().unwrap();

        let second = run(&mut store, &data, &roots);
        assert_eq!(second.progress_imported, 0, "第二次不该再有改动");
        let after = store.get_progress(&key).unwrap().unwrap();
        assert!((after.ratio - snap.ratio).abs() < 1e-9);
        assert_eq!(after.reads, snap.reads);
        assert_eq!(after.last_at, snap.last_at);
    }

    #[test]
    fn run_imports_annotations_with_text_and_color() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(
            &base,
            r#"{"version":2,"annt":{"a.md":[
                 {"id":"old1","text":"重点","prefix":"前","suffix":"后","start":12,
                  "note":"记住这个","color":"green","at":"2026-11-16T01:00:00"}
               ]}}"#,
            &["a.md"],
        );
        let mut store = Store::open_memory().unwrap();
        let rep = run(&mut store, &data, &roots);

        assert_eq!(rep.annotations_imported, 1);
        let full = base.join("a.md").to_string_lossy().to_string();
        let list = store.ann_list(&full).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].exact, "重点");
        assert_eq!(list[0].note, "记住这个");
        assert_eq!(list[0].color, "green");
        assert_eq!(list[0].start, 12);
    }

    #[test]
    fn run_is_idempotent_for_annotations() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(
            &base,
            r#"{"version":2,"annt":{"a.md":[{"id":"x1","text":"t"}]}}"#,
            &["a.md"],
        );
        let mut store = Store::open_memory().unwrap();
        let first = run(&mut store, &data, &roots);
        let second = run(&mut store, &data, &roots);
        assert_eq!(first.annotations_imported, 1);
        assert_eq!(second.annotations_imported, 0, "重复迁移不能产生副本");
        let full = base.join("a.md").to_string_lossy().to_string();
        assert_eq!(store.ann_list(&full).unwrap().len(), 1);
    }

    #[test]
    fn run_imports_recent_entries() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(
            &base,
            r#"{"version":2,"recent":["a.md","ghost.md"]}"#,
            &["a.md"],
        );
        let mut store = Store::open_memory().unwrap();
        let rep = run(&mut store, &data, &roots);
        assert_eq!(rep.recent_imported, 1, "不存在的文件不进最近列表");
    }

    #[test]
    fn run_without_old_state_is_noop() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let mut store = Store::open_memory().unwrap();
        let rep = run(&mut store, &data, &roots);
        assert!(!rep.found);
        assert_eq!(rep.progress_imported, 0);
    }

    #[test]
    fn run_survives_broken_json() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(&base, "{ this is not json", &[]);
        let mut store = Store::open_memory().unwrap();
        let rep = run(&mut store, &data, &roots);
        assert!(rep.found);
        assert_eq!(rep.progress_imported, 0);
        assert!(!rep.notes.is_empty(), "应告诉用户文件读不了");
    }

    #[test]
    fn run_never_modifies_old_state_file() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        let json = r#"{"version":2,"progress":{"a.md":{"ratio":0.5,"reads":2}}}"#;
        seed(&base, json, &["a.md"]);
        let old = base.join("_tools").join("state").join("state.json");
        let before = std::fs::read(&old).unwrap();
        let mut store = Store::open_memory().unwrap();
        run(&mut store, &data, &roots);
        let after = std::fs::read(&old).unwrap();
        assert_eq!(before, after, "迁移只读旧文件，绝不改写");
    }

    #[test]
    fn run_copies_old_history_backups() {
        let (base, roots) = tmp_roots();
        let data = base.join("data");
        std::fs::create_dir_all(&data).unwrap();
        seed(&base, r#"{"version":2}"#, &["sub/a.md"]);
        // 旧备份目录：相对路径把 / 换成 __
        let old_dir = base
            .join("_tools")
            .join("state")
            .join("history")
            .join("sub__a.md");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::write(old_dir.join("20261116-012345-678.bak"), b"old content").unwrap();

        let mut store = Store::open_memory().unwrap();
        let rep = run(&mut store, &data, &roots);
        assert_eq!(rep.history_files_copied, 1);

        // 新布局下能被 history 模块读到
        let full = base.join("sub").join("a.md");
        let list = crate::history::list_backups(&data, &full).unwrap();
        assert_eq!(list.len(), 1);
    }

    #[test]
    fn restore_rel_handles_double_underscore_in_name() {
        let (base, roots) = tmp_roots();
        let f = base.join("a__b.md");
        std::fs::write(&f, b"x").unwrap();
        // 目录名 `a__b.md` 既可能是 `a/b.md` 也可能是 `a__b.md`
        let got = restore_rel(&roots, "a__b.md").unwrap();
        assert_eq!(got, f);
    }

    #[test]
    fn parse_old_stamp_converts_to_millis() {
        // 2026-11-16T01:23:45.678Z
        let ms = parse_old_stamp("20261116-012345-678").unwrap();
        let secs = ms / 1000;
        assert_eq!(secs % 86400, 3600 + 23 * 60 + 45);
        assert_eq!(ms % 1000, 678);
        assert!(parse_old_stamp("bad").is_none());
        assert!(parse_old_stamp("20261116-012345-67").is_none());
    }

    #[test]
    fn parse_old_stamp_rejects_impossible_dates() {
        assert!(parse_old_stamp("20261316-012345-678").is_none(), "13 月");
        assert!(parse_old_stamp("20261132-012345-678").is_none(), "32 日");
        assert!(parse_old_stamp("20261116-252345-678").is_none(), "25 点");
    }
}
