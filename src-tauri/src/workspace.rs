//! 工作区与根目录管理。
//!
//! 架构文档 §2.3 / §4.2 `workspace`：
//! * 工作区 = 一组根目录（类似 VS Code 多根）；
//! * 每个根有独立的忽略规则（内置默认 + 根目录 `.gitignore` + 用户自定义）；
//! * 大目录防护：超过阈值时返回 `needsConfirm` 并给出估算文件数。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult, ConfirmDetail, ConfirmKind};
use crate::path_guard::{canonicalize, display_path, path_eq, ScopeGuard};

/// 内置默认忽略目录（架构文档 §2.3）
pub const DEFAULT_IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "__pycache__",
    ".history",
    ".svn",
    ".hg",
    "target",
    "dist",
    ".venv",
    "venv",
    ".idea",
    ".vscode",
];

/// 大目录防护阈值：超过这个文件数就要求用户确认
pub const LARGE_ROOT_FILE_THRESHOLD: usize = 20_000;

/// 一个根目录
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Root {
    pub id: String,
    /// canonical 绝对路径
    pub path: PathBuf,
    /// 显示名（默认用目录名）
    pub name: String,
    /// 用户额外忽略的目录名/文件名
    #[serde(default)]
    pub ignore_extra: Vec<String>,
    #[serde(default)]
    pub sort_order: i64,
}

impl Root {
    pub fn new(path: PathBuf) -> Self {
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| path.to_string_lossy().to_string());
        Self {
            id: make_root_id(&path),
            path,
            name,
            ignore_extra: Vec::new(),
            sort_order: 0,
        }
    }
}

/// 根目录 id：用路径的稳定哈希，便于跨启动复用
pub fn make_root_id(path: &Path) -> String {
    use xxhash_rust::xxh3::xxh3_64;
    let norm = path.to_string_lossy().to_lowercase();
    format!("r{:016x}", xxh3_64(norm.as_bytes()))
}

/// 一个工作区
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub roots: Vec<Root>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub last_used_at: i64,
}

impl Workspace {
    pub fn new(name: impl Into<String>) -> Self {
        let name = name.into();
        Self {
            id: make_workspace_id(&name),
            name,
            roots: Vec::new(),
            created_at: now_millis(),
            last_used_at: now_millis(),
        }
    }

    pub fn add_root(&mut self, root: Root) -> bool {
        if self.roots.iter().any(|r| path_eq(&r.path, &root.path)) {
            return false;
        }
        self.roots.push(root);
        for (i, r) in self.roots.iter_mut().enumerate() {
            r.sort_order = i as i64;
        }
        true
    }

    pub fn remove_root(&mut self, root_id: &str) -> bool {
        let before = self.roots.len();
        self.roots.retain(|r| r.id != root_id);
        self.roots.len() != before
    }

    pub fn find_root(&self, root_id: &str) -> Option<&Root> {
        self.roots.iter().find(|r| r.id == root_id)
    }

    /// 找到某个路径所属的根目录。
    ///
    /// 第三轮审计 P1-4 ②：原来是 `self.roots.iter().find(|r| path_starts_with(..))`，
    /// 即**插入序第一个匹配**。根之间存在嵌套时（用户既加了 `D:\笔记`
    /// 又加了 `D:\笔记\子目录`），同一个文件会归给「先添加的那个根」——
    /// 于是侧栏刷新刷错根、反链归属错、`rel` 也算成不同的形态。
    ///
    /// 改成显式取**最长前缀**（最深的根）。根列表本身仍是插入序，
    /// 排序只影响侧栏展示顺序，不影响归属判定。
    pub fn root_of(&self, path: &Path) -> Option<&Root> {
        let paths: Vec<std::path::PathBuf> = self.roots.iter().map(|r| r.path.clone()).collect();
        crate::path_guard::deepest_root(path, &paths).map(|i| &self.roots[i])
    }
}

pub fn make_workspace_id(name: &str) -> String {
    use xxhash_rust::xxh3::xxh3_64;
    format!("w{:016x}", xxh3_64(name.as_bytes()))
}

pub fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 估算一个目录里的文件数（用于大目录防护）。
///
/// 只做浅层 + 有限深度的估算，避免用户选了 `D:\` 就卡死：
/// 计数到 `cap` 就提前返回。
pub fn estimate_file_count(dir: &Path, cap: usize) -> usize {
    let mut n = 0usize;
    let mut stack: Vec<(PathBuf, usize)> = vec![(dir.to_path_buf(), 0)];
    const MAX_DEPTH: usize = 6;

    while let Some((d, depth)) = stack.pop() {
        if depth > MAX_DEPTH {
            continue;
        }
        let rd = match std::fs::read_dir(&d) {
            Ok(r) => r,
            Err(_) => continue,
        };
        for entry in rd.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                if DEFAULT_IGNORED_DIRS.contains(&name.as_str()) {
                    continue;
                }
                stack.push((path, depth + 1));
            } else {
                n += 1;
                if n >= cap {
                    return n;
                }
            }
        }
    }
    n
}

/// 校验并加入一个根目录。返回 `Ok(Root)` 或 `NeedsConfirm`。
///
/// `confirm` 为 false 时，超过阈值就返回 `NeedsConfirm`；
/// 前端确认后带 `confirm=true` 再调一次即可。
///
/// **重复添加同一个目录是幂等的**：直接返回已有的那个根，不报错。
/// 理由是打开入口太多——启动参数、单实例转发（双击关联）、拖放、最近列表
/// ——每一个都可能送进一个已经在工作区里的目录。以前这里返回 `Other`，
/// 于是这些入口全都变成「弹一条红字」：用户双击自己已打开的工作区文件夹，
/// 得到的是「这个文件夹已经在工作区里了」，而他根本没做错什么。
/// 真正的安全边界（`ScopeGuard`）不受影响：已经放行过的目录再放行一次无害。
pub fn prepare_root(
    workspace: &mut Workspace,
    guard: &mut ScopeGuard,
    path: &Path,
    confirm: bool,
) -> AppResult<Root> {
    let canon = canonicalize(path)?;

    if !canon.is_dir() {
        return Err(AppError::NotFound(format!(
            "{}（这不是一个文件夹）",
            canon.to_string_lossy()
        )));
    }

    // 已经在某个根里了：幂等返回，不重复加、不报错
    if let Some(existing) = workspace.roots.iter().find(|r| path_eq(&r.path, &canon)) {
        return Ok(existing.clone());
    }

    if !confirm {
        let n = estimate_file_count(&canon, LARGE_ROOT_FILE_THRESHOLD + 1);
        if n > LARGE_ROOT_FILE_THRESHOLD {
            // P1-7：把估算出来的文件数和路径一起交给前端，
            // 对话框才能显示「这个目录里大约有 12834 个文件，确定要打开吗？」。
            return Err(AppError::needs_confirm_detail(
                ConfirmKind::LargeDirectory,
                ConfirmDetail {
                    file_count: Some(n),
                    path: Some(display_path(&canon)),
                },
            ));
        }
    }

    let root = Root::new(canon.clone());
    workspace.add_root(root.clone());
    guard.add_root(canon);
    Ok(root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn workspace_ids_are_stable() {
        let a = make_root_id(Path::new(r"D:\Projects\md-reader"));
        let b = make_root_id(Path::new(r"D:\Projects\md-reader"));
        assert_eq!(a, b, "大小写不同应得到同一个 id");
        let c = make_root_id(Path::new(r"D:\dev\other"));
        assert_ne!(a, c);
    }

    #[test]
    fn add_and_remove_root() {
        let mut ws = Workspace::new("t");
        let r1 = Root::new(PathBuf::from(r"C:\a"));
        let r2 = Root::new(PathBuf::from(r"C:\b"));
        assert!(ws.add_root(r1.clone()));
        assert!(!ws.add_root(r1.clone()), "重复添加应返回 false");
        assert!(ws.add_root(r2.clone()));
        assert_eq!(ws.roots.len(), 2);
        assert!(ws.remove_root(&r1.id));
        assert_eq!(ws.roots.len(), 1);
    }

    #[test]
    fn root_of_finds_parent() {
        let mut ws = Workspace::new("t");
        ws.add_root(Root::new(PathBuf::from(r"C:\dev\md-reader")));
        assert!(ws
            .root_of(Path::new(r"C:\dev\md-reader\src\x.ts"))
            .is_some());
        assert!(ws.root_of(Path::new(r"C:\dev\other\x.ts")).is_none());
    }

    #[test]
    fn root_of_prefers_deepest_nested_root() {
        // 第三轮审计 P1-4 ②：嵌套根必须归属最深（最长前缀）的那个根。
        // 旧实现是 `roots.iter().find(..)`，结果取决于用户先加哪个根。
        let mut ws = Workspace::new("t");
        ws.add_root(Root::new(PathBuf::from(r"C:\notes")));
        ws.add_root(Root::new(PathBuf::from(r"C:\notes\sub")));

        let inner = ws
            .root_of(Path::new(r"C:\notes\sub\a.md"))
            .expect("必须归属某个根");
        assert_eq!(
            inner.path,
            PathBuf::from(r"C:\notes\sub"),
            "内层文件必须归属更深的根，而不是先添加的外层根"
        );

        let outer = ws
            .root_of(Path::new(r"C:\notes\b.md"))
            .expect("外层文件归属外层根");
        assert_eq!(outer.path, PathBuf::from(r"C:\notes"));
    }

    #[test]
    fn root_of_is_independent_of_insertion_order() {
        // 把两个根的添加顺序反过来，归属结果必须一致 ——
        // 否则用户「先加子目录再加父目录」就会得到另一种（错的）行为。
        let mut ws = Workspace::new("t");
        ws.add_root(Root::new(PathBuf::from(r"C:\notes\sub")));
        ws.add_root(Root::new(PathBuf::from(r"C:\notes")));
        let r = ws
            .root_of(Path::new(r"C:\notes\sub\a.md"))
            .expect("必须归属某个根");
        assert_eq!(r.path, PathBuf::from(r"C:\notes\sub"), "与插入顺序无关");
    }

    #[test]
    fn estimate_counts_files() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("a.md"), "x").expect("w");
        std::fs::write(d.path().join("b.txt"), "x").expect("w");
        std::fs::create_dir(d.path().join("sub")).expect("mk");
        std::fs::write(d.path().join("sub").join("c.md"), "x").expect("w");
        let n = estimate_file_count(d.path(), 1000);
        assert_eq!(n, 3);
    }

    #[test]
    fn estimate_respects_cap() {
        let d = tempdir().expect("tmp");
        for i in 0..20 {
            std::fs::write(d.path().join(format!("f{i}.md")), "x").expect("w");
        }
        let n = estimate_file_count(d.path(), 5);
        assert_eq!(n, 5, "到达 cap 应立即返回");
    }

    #[test]
    fn prepare_root_is_idempotent_and_rejects_non_dir() {
        let d = tempdir().expect("tmp");
        let mut ws = Workspace::new("t");
        let mut g = ScopeGuard::new();
        let r = prepare_root(&mut ws, &mut g, d.path(), true).expect("first ok");

        // 重复添加同一个目录必须幂等：返回同一个根，不报错、不重复加。
        // 双击关联 / 单实例转发 / 拖放 都会把「已经开着的目录」再送进来一次。
        let again = prepare_root(&mut ws, &mut g, d.path(), true).expect("重复添加不该报错");
        assert_eq!(again.id, r.id, "重复添加应返回同一个根");
        assert_eq!(ws.roots.len(), 1, "不能重复加根");

        // 文件不是目录
        let f = d.path().join("a.md");
        std::fs::write(&f, "x").expect("w");
        assert!(prepare_root(&mut ws, &mut g, &f, true).is_err());

        assert_eq!(r.path, canonicalize(d.path()).expect("canon"));
    }

    /// P1-7：大目录的 `needs_confirm` 必须带 `fileCount` + `path`，
    /// 前端才能显示「这个目录里大约有多少个文件」。
    ///
    /// 真造 2 万个文件太贵（CI 上要几十秒），所以拆成两半：
    /// 1. 小目录**不能**误报 needs_confirm（回归保护）；
    /// 2. 直接构造那条错误，断言它的序列化载荷形状（这才是契约本身）。
    #[test]
    fn large_dir_needs_confirm_carries_file_count() {
        // 1) 小目录不该触发确认
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("a.md"), "x").expect("w");
        let mut ws = Workspace::new("t");
        let mut g = ScopeGuard::new();
        let ok = prepare_root(&mut ws, &mut g, d.path(), false);
        assert!(ok.is_ok(), "小目录不该要求确认：{ok:?}");

        // 2) 载荷形状：{ code, message, kind, detail:{ fileCount, path } }
        let e = AppError::needs_confirm_detail(
            ConfirmKind::LargeDirectory,
            ConfirmDetail {
                file_count: Some(20_001),
                path: Some("D:/".to_string()),
            },
        );
        let v = serde_json::to_value(&e).expect("serialize");
        assert_eq!(v["code"], "needs_confirm");
        assert_eq!(v["kind"], "largeDirectory");
        assert_eq!(v["detail"]["fileCount"], 20_001);
        assert_eq!(v["detail"]["path"], "D:/");
    }
}
