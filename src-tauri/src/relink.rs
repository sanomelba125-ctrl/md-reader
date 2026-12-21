//! N07：文件改名/移动后的批注与进度重新关联。
//!
//! 场景：用户在资源管理器里把 `第01课.md` 改名成 `第01课_面向对象.md`。
//! 新路径在数据库里没有任何记录，但旧路径的记录还在——那就成了孤儿。
//!
//! 策略（架构文档 §功能 N07）：
//!   打开文件时如果该路径没有记录，就按「文件名 + 内容指纹」在孤立记录里找候选，
//!   询问用户是否迁移进度和批注。
//!
//! 关键设计：**绝不自动迁移**。改名可能只是巧合（两个文件都叫 `note.md`），
//! 自动合并会把两个不相干文件的批注搅在一起。所以这里只负责「找候选」，
//! 由前端弹窗让用户确认。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::error::AppResult;
use crate::store::{AnnotationRow, Store};

/// 一个可能属于当前文件的旧记录。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelinkCandidate {
    /// 旧记录的路径（完整路径或旧版相对路径）
    pub old_path: String,
    /// 旧路径的文件名（展示给用户看）
    pub old_name: String,
    /// 该路径下有几条批注
    pub ann_count: i64,
    /// 是否有进度记录
    pub has_progress: bool,
    /// 旧进度（没记录时为 0）
    pub ratio: f64,
    /// 内容指纹是否与当前文件一致
    pub fingerprint_match: bool,
    /// 匹配依据，给用户解释为什么推荐它
    pub reason: RelinkReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RelinkReason {
    /// 文件名相同且内容指纹一致——最可信
    SameNameAndContent,
    /// 文件名相同，但内容指纹不同（可能只是改了内容）
    SameName,
    /// 文件名不同，但内容指纹一致（几乎肯定是同一次改名）
    SameContent,
}

impl RelinkReason {
    /// 给用户看的中文说明
    pub fn describe(self) -> &'static str {
        match self {
            Self::SameNameAndContent => "文件名和内容都一致",
            Self::SameName => "文件名相同",
            Self::SameContent => "内容完全一致",
        }
    }
}

/// 从路径里取文件名（同时兼容 `/` 和 `\`，旧版记录可能是相对路径）
pub fn file_name_of(p: &str) -> String {
    let last = p.rsplit(['/', '\\']).next().unwrap_or(p);
    last.to_string()
}

/// 去掉 `.md` / `.markdown` 后缀，用于比较「改名前后主干是否一样」
pub fn stem_of(name: &str) -> &str {
    let lower = name.to_ascii_lowercase();
    // P1-4：扩展名要和全应用的「什么算 markdown」对齐。
    // 以前只认 .md / .markdown，`.mdown` / `.mkd` 的笔记被改名后
    // 连不上旧记录（stem 里带着扩展名，和别的写法永远比不相等）。
    for ext in [".markdown", ".mdown", ".mkd", ".md"] {
        if lower.ends_with(ext) {
            return &name[..name.len() - ext.len()];
        }
    }
    name
}

/// 判断两个名字是不是「明显同一个文件」（去掉 .md 后完全相同）
fn stem_eq(a: &str, b: &str) -> bool {
    stem_of(a).eq_ignore_ascii_case(stem_of(b))
}

/// 把路径归一化成可比较的 key。
///
/// **这个函数是整个 N07 正确性的地基。**
///
/// 同一个文件在不同来源里写法不一样：
/// - 工作区索引（`SearchIndex`）里是 `D:\dir\a.md`（反斜杠）
/// - 前端传下来的、`state.json` 里存的常常是 `D:/dir/a.md`（正斜杠）
/// - 大小写也可能不同（Windows 不区分）
///
/// 直接字符串比较会认为它们是两个文件——后果是「所有文件都被当成孤儿」，
/// 于是改名提示会对着任意一个正常文件弹出来，非常扰民。必须统一。
pub fn path_key(p: &str) -> String {
    p.replace('\\', "/").to_lowercase()
}

/// 找出 `target_key` 的候选旧记录。
///
/// - `target_key`：当前要打开的文件完整路径
/// - `target_fp`：当前文件内容指纹（可为空，为空时不做内容匹配）
/// - `_known_md`：搜索索引里的 md 路径。**保留但不参与判定**：
///   索引是懒建的、而且会陈旧（用户改名后索引要等下一次扫描才更新）。
///   "文件是否还在"一律以磁盘为准，否则改名后旧路径仍被当作活着，候选永远出不来。
pub fn find_candidates(
    store: &Store,
    target_key: &str,
    target_fp: &str,
    _known_md: &[PathBuf],
) -> AppResult<Vec<RelinkCandidate>> {
    let target_name = file_name_of(target_key);
    let target_stem = stem_of(&target_name);

    // 批注数量索引
    let counts: HashMap<String, i64> = store.ann_counts()?.into_iter().collect();

    // 候选池 = 有批注的路径 ∪ 有进度的路径
    let mut pool: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for p in counts.keys() {
        if seen.insert(path_key(p)) {
            pool.push(p.clone());
        }
    }
    for p in store.progress_paths()? {
        if seen.insert(path_key(&p)) {
            pool.push(p);
        }
    }

    let target_path_key = path_key(target_key);
    let mut out: Vec<RelinkCandidate> = Vec::new();

    for old_path in pool {
        let old_key = path_key(&old_path);
        // 自己不算
        if old_key == target_path_key {
            continue;
        }
        // 文件还在就不算孤儿。
        //
        // 以**磁盘**为准，索引只当加速线索：搜索索引是懒建的、还可能陈旧
        // （用户刚改名或删文件、索引还没跟上）。若只看索引，改名后的旧路径
        // 仍会被当作"活着"，候选永远出不来——N07 就彻底失效了。
        if Path::new(&old_path).exists() {
            continue;
        }

        let old_name = file_name_of(&old_path);
        let same_name = stem_eq(&old_name, &target_name);
        // 名字连主干都不同，且没有内容指纹可依——不可能是改名
        let old_stem = stem_of(&old_name);
        let _ = old_stem;
        let _ = target_stem;

        let prog = store.get_progress(&old_path)?;
        let old_fp = prog
            .as_ref()
            .map(|p| p.fingerprint.clone())
            .unwrap_or_default();
        let same_content = !target_fp.is_empty() && !old_fp.is_empty() && target_fp == old_fp;

        let reason = if same_name && same_content {
            RelinkReason::SameNameAndContent
        } else if same_name {
            RelinkReason::SameName
        } else if same_content {
            RelinkReason::SameContent
        } else {
            // 两个都不匹配，跳过
            continue;
        };

        out.push(RelinkCandidate {
            ann_count: counts.get(&old_path).copied().unwrap_or(0),
            has_progress: prog.is_some(),
            ratio: prog.as_ref().map(|p| p.ratio).unwrap_or(0.0),
            fingerprint_match: same_content,
            old_name,
            old_path,
            reason,
        });
    }

    // 排序：可信度高的在前，其次批注多的在前
    out.sort_by(|a, b| {
        let rank = |r: RelinkReason| match r {
            RelinkReason::SameNameAndContent => 0,
            RelinkReason::SameContent => 1,
            RelinkReason::SameName => 2,
        };
        rank(a.reason)
            .cmp(&rank(b.reason))
            .then(b.ann_count.cmp(&a.ann_count))
            .then(a.old_path.cmp(&b.old_path))
    });

    Ok(out)
}

/// 执行迁移：把 `from` 的批注和进度挂到 `to` 上。
///
/// 返回 (迁移的批注数, 是否迁移了进度)。
/// 这是**用户确认后**才该调用的——不做任何自动判断。
pub fn apply_relink(store: &mut Store, from: &str, to: &str) -> AppResult<(usize, bool)> {
    let moved = store.ann_repath(from, to)?;
    let had_progress = store.get_progress(from)?.is_some();
    if had_progress {
        store.progress_repath(from, to)?;
    }
    Ok((moved, had_progress))
}

/// 计算一段文本的内容指纹。
///
/// 和 doc_io / progress 用的指纹算法保持一致（xxh3 64 位，取十六进制），
/// 但这里只用于 N07 比较，允许调用方传入已算好的值。
pub fn fingerprint_of(bytes: &[u8]) -> String {
    format!("{:016x}", xxhash_rust::xxh3::xxh3_64(bytes))
}

/// 读取文件并算指纹（读不到就返回空串，调用方按「无指纹」处理）
pub fn fingerprint_file(path: &Path) -> String {
    std::fs::read(path)
        .map(|b| fingerprint_of(&b))
        .unwrap_or_default()
}

/// 把所有批注按路径分组（给前端做「孤立批注」统计用）
pub fn ann_by_path(store: &Store) -> AppResult<HashMap<String, Vec<AnnotationRow>>> {
    let mut out: HashMap<String, Vec<AnnotationRow>> = HashMap::new();
    for (path, _) in store.ann_counts()? {
        let list = store.ann_list(&path)?;
        out.insert(path, list);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::AnnotationRow;
    use xxhash_rust::xxh3::xxh3_64;

    fn ann(id: &str, path: &str, exact: &str) -> AnnotationRow {
        AnnotationRow {
            id: id.to_string(),
            path: path.to_string(),
            exact: exact.to_string(),
            prefix: String::new(),
            suffix: String::new(),
            start: 0,
            line_hint: 0,
            note: String::new(),
            color: "yellow".to_string(),
            created_at: "2026-11-16T00:00:00Z".to_string(),
            updated_at: "2026-11-16T00:00:00Z".to_string(),
        }
    }

    fn fp(s: &str) -> String {
        format!("{:016x}", xxh3_64(s.as_bytes()))
    }

    /// 造一个临时目录，返回它的路径。调用方自己负责清理。
    ///
    /// 为什么必须用真目录：`find_candidates` 判断「文件还在不在」以磁盘为准
    /// （索引会陈旧，见函数注释）。用虚构路径 `old/note.md` 写测试，
    /// 在磁盘上当然不存在——那样根本测不出「文件还在，不该产出候选」。
    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "mdreader-relink-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn file_name_and_stem() {
        assert_eq!(file_name_of("a/b/c.md"), "c.md");
        assert_eq!(file_name_of(r"a\b\c.md"), "c.md");
        assert_eq!(file_name_of("c.md"), "c.md");
        assert_eq!(stem_of("c.md"), "c");
        assert_eq!(stem_of("c.markdown"), "c");
        assert_eq!(stem_of("c"), "c");
        assert_eq!(stem_of("C.MD"), "C");
    }

    /// P1-4：扩展名要和全应用「什么算 markdown」对齐。
    ///
    /// 以前 `stem_of` 只认 `.md` / `.markdown`，于是 `.mdown` / `.mkd` 的笔记
    /// 被改名后 stem 里还带着扩展名，和别的写法永远比不相等 ——
    /// 结果就是「文件名完全没变」却拿不到 `SameName` 候选。
    #[test]
    fn stem_covers_every_markdown_extension() {
        for name in ["c.md", "c.markdown", "c.mdown", "c.mkd"] {
            assert_eq!(stem_of(name), "c", "{name} 的 stem 应该是 c");
            assert_eq!(stem_of(&name.to_uppercase()), "C", "{name} 大写后也应该认");
        }
        // 只是名字里含有关键字，不是扩展名，不能被削
        assert_eq!(stem_of("cmd"), "cmd");
        assert_eq!(stem_of("a.mdown.bak"), "a.mdown.bak");
        // 和候选匹配配套：两种写法说同一门课，得算同名
        assert!(stem_eq("第01课.mkd", "第01课.md"));
        assert!(stem_eq("第01课.mdown", "第01课.markdown"));
    }

    #[test]
    fn finds_same_name_candidate() {
        let mut store = Store::open_memory().unwrap();
        store
            .ann_insert(&ann("a1", "old/第01课.md", "被批注的文字"))
            .unwrap();
        // 新路径，旧路径已不存在
        let known = vec![PathBuf::from("new/第01课.md")];
        let c = find_candidates(&store, "new/第01课.md", "", &known).unwrap();
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].old_path, "old/第01课.md");
        assert_eq!(c[0].ann_count, 1);
        assert_eq!(c[0].reason, RelinkReason::SameName);
    }

    #[test]
    fn finds_same_content_candidate_with_different_name() {
        let mut store = Store::open_memory().unwrap();
        let content_fp = fp("文件内容");
        store
            .patch_progress(
                "old/旧名字.md",
                Some(0.5),
                Some(false),
                false,
                Some(&content_fp),
                None,
                1,
            )
            .unwrap();
        store
            .ann_insert(&ann("a1", "old/旧名字.md", "文字"))
            .unwrap();

        let known = vec![PathBuf::from("new/新名字.md")];
        let c = find_candidates(&store, "new/新名字.md", &content_fp, &known).unwrap();
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].reason, RelinkReason::SameContent);
        assert!(c[0].fingerprint_match);
    }

    #[test]
    fn prefers_same_name_and_content() {
        let mut store = Store::open_memory().unwrap();
        let content_fp = fp("内容");
        // 只有文件名相同
        store.ann_insert(&ann("a1", "old1/note.md", "x")).unwrap();
        // 文件名 + 内容都相同
        store.ann_insert(&ann("a2", "old2/note.md", "y")).unwrap();
        store
            .patch_progress(
                "old2/note.md",
                Some(0.8),
                None,
                false,
                Some(&content_fp),
                None,
                10,
            )
            .unwrap();

        let known = vec![PathBuf::from("new/note.md")];
        let c = find_candidates(&store, "new/note.md", &content_fp, &known).unwrap();
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].old_path, "old2/note.md", "最可信的排第一");
        assert_eq!(c[0].reason, RelinkReason::SameNameAndContent);
    }

    #[test]
    fn skips_files_that_still_exist() {
        let dir = temp_dir("still-exist");
        // a/note.md 真的存在，b/note.md 不存在
        let a_dir = dir.join("a");
        std::fs::create_dir_all(&a_dir).unwrap();
        let a_file = a_dir.join("note.md");
        std::fs::write(&a_file, "还在").unwrap();

        let old_a = a_file.to_string_lossy().to_string();
        let old_b = dir.join("b").join("note.md").to_string_lossy().to_string();

        let mut store = Store::open_memory().unwrap();
        store.ann_insert(&ann("a1", &old_a, "x")).unwrap();
        store.ann_insert(&ann("a2", &old_b, "y")).unwrap();

        let new_file = dir.join("c").join("note.md").to_string_lossy().to_string();
        let known = vec![a_file.clone()];
        let c = find_candidates(&store, &new_file, "", &known).unwrap();
        assert_eq!(c.len(), 1, "只该有孤儿 b 一个候选: {c:?}");
        assert_eq!(path_key(&c[0].old_path), path_key(&old_b));

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 真实踩过的坑（第一版）：索引里是反斜杠、旧记录里是正斜杠，
    /// 用原始字符串比较会把工作区里**每一个**文件都判成孤儿。
    #[test]
    fn path_separators_do_not_create_phantom_orphans() {
        let dir = temp_dir("sep");
        let real = dir.join("still-here.md");
        std::fs::write(&real, "内容").unwrap();

        // 旧记录用正斜杠写法
        let slash_form = real.to_string_lossy().replace('\\', "/");
        let mut store = Store::open_memory().unwrap();
        store.ann_insert(&ann("a1", &slash_form, "x")).unwrap();
        store
            .patch_progress(&slash_form, Some(0.5), None, false, None, None, 1_000)
            .unwrap();

        let other = dir.join("other.md").to_string_lossy().to_string();
        let known = vec![real.clone()];
        let c = find_candidates(&store, &other, "", &known).unwrap();
        assert!(
            c.is_empty(),
            "同一个文件只是分隔符不同，不该被当成孤儿候选: {c:?}"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 真实踩过的坑（第二版）：改名后旧路径在索引里还"活着"，
    /// 如果只看索引就会跳过它，候选永远出不来，N07 彻底失效。
    /// 判定必须以磁盘为准。
    #[test]
    fn renamed_file_is_candidate_even_if_index_is_stale() {
        let dir = temp_dir("stale");
        let new_file = dir.join("新名字.md");
        std::fs::write(&new_file, "同样的内容").unwrap();
        let old_path = dir.join("原名字.md");
        let old_str = old_path.to_string_lossy().to_string();

        // 名字不同，只能靠内容指纹认出来（正是"改名"的典型场景）
        let content_fp = fp("同样的内容");
        let mut store = Store::open_memory().unwrap();
        store.ann_insert(&ann("a1", &old_str, "批注")).unwrap();
        store
            .patch_progress(&old_str, Some(0.4), None, false, Some(&content_fp), None, 5)
            .unwrap();

        // stale 索引里仍然列着旧路径（文件其实已经没了）
        let stale_known = vec![old_path.clone(), new_file.clone()];
        let c = find_candidates(
            &store,
            &new_file.to_string_lossy(),
            &content_fp,
            &stale_known,
        )
        .unwrap();
        assert_eq!(c.len(), 1, "陈旧索引不该掩盖候选: {c:?}");
        assert_eq!(path_key(&c[0].old_path), path_key(&old_str));
        assert_eq!(c[0].reason, RelinkReason::SameContent);

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 大小写不同也是同一个文件（Windows 不区分大小写）
    #[test]
    fn path_case_does_not_create_phantom_orphans() {
        let dir = temp_dir("case");
        let real = dir.join("README.md");
        std::fs::write(&real, "内容").unwrap();

        let upper = real.to_string_lossy().to_uppercase();
        let mut store = Store::open_memory().unwrap();
        store.ann_insert(&ann("a1", &upper, "x")).unwrap();

        let other = dir.join("other.md").to_string_lossy().to_string();
        let known = vec![real.clone()];
        let c = find_candidates(&store, &other, "", &known).unwrap();
        assert!(c.is_empty(), "大小写不同不该算孤儿: {c:?}");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// 归一化函数本身的行为要锁死
    #[test]
    fn path_key_normalizes_separators_and_case() {
        assert_eq!(path_key("D:\\a\\b.md"), path_key("D:/a/b.md"));
        assert_eq!(path_key("D:/A/B.MD"), path_key("d:/a/b.md"));
        assert_eq!(path_key("a\\b\\c.md"), "a/b/c.md");
        // 不同文件不能归一化成同一个
        assert_ne!(path_key("a/b.md"), path_key("a/c.md"));
    }

    #[test]
    fn skips_unrelated_paths() {
        let mut store = Store::open_memory().unwrap();
        store
            .ann_insert(&ann("a1", "old/完全无关.md", "x"))
            .unwrap();
        let known = vec![PathBuf::from("new/note.md")];
        let c = find_candidates(&store, "new/note.md", "", &known).unwrap();
        assert!(c.is_empty(), "名字和内容都不匹配的不该出现");
    }

    #[test]
    fn apply_relink_moves_annotations() {
        let mut store = Store::open_memory().unwrap();
        store.ann_insert(&ann("a1", "old/x.md", "一")).unwrap();
        store.ann_insert(&ann("a2", "old/x.md", "二")).unwrap();

        let (n, had_prog) = apply_relink(&mut store, "old/x.md", "new/x.md").unwrap();
        assert_eq!(n, 2);
        assert!(!had_prog);
        assert!(store.ann_list("old/x.md").unwrap().is_empty());
        assert_eq!(store.ann_list("new/x.md").unwrap().len(), 2);
    }

    #[test]
    fn apply_relink_moves_progress() {
        let mut store = Store::open_memory().unwrap();
        store
            .patch_progress("old/x.md", Some(0.42), Some(true), false, None, None, 777)
            .unwrap();
        let (_, had_prog) = apply_relink(&mut store, "old/x.md", "new/x.md").unwrap();
        assert!(had_prog);
        assert!(store.get_progress("old/x.md").unwrap().is_none());
        let p = store.get_progress("new/x.md").unwrap().unwrap();
        assert!((p.ratio - 0.42).abs() < 1e-9);
        assert!(p.read);
        assert_eq!(p.last_at, 777);
    }

    #[test]
    fn progress_repath_merges_when_target_exists() {
        let mut store = Store::open_memory().unwrap();
        store
            .patch_progress("old/x.md", Some(0.6), None, false, None, None, 100)
            .unwrap();
        // 新路径已经有记录（读得少）
        store
            .patch_progress("new/x.md", Some(0.2), Some(true), false, None, None, 200)
            .unwrap();

        store.progress_repath("old/x.md", "new/x.md").unwrap();
        let p = store.get_progress("new/x.md").unwrap().unwrap();
        assert!((p.ratio - 0.2).abs() < 1e-9, "已验证的进度优先");
        assert!(p.read);
        assert_eq!(p.last_at, 200, "时间取较新");
        assert!(store.get_progress("old/x.md").unwrap().is_none());
    }

    #[test]
    fn reason_descriptions_are_user_facing() {
        assert_eq!(
            RelinkReason::SameNameAndContent.describe(),
            "文件名和内容都一致"
        );
        assert_eq!(RelinkReason::SameName.describe(), "文件名相同");
        assert_eq!(RelinkReason::SameContent.describe(), "内容完全一致");
    }

    #[test]
    fn fingerprint_is_stable_and_distinct() {
        let a = fingerprint_of(b"hello");
        let b = fingerprint_of(b"hello");
        let c = fingerprint_of(b"world");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), 16);
    }

    #[test]
    fn fingerprint_file_on_missing_returns_empty() {
        assert_eq!(fingerprint_file(Path::new("D:/no/such/file.md")), "");
    }
}
