//! 路径规范化与作用域守卫。
//!
//! 架构文档 §4.2 `workspace` / §6 安全模型要求：
//! * 所有路径参数必须 canonicalize；
//! * 必须位于某个已打开的根目录内，或在"单独打开的文件白名单"里；
//! * 防 `..` 穿越、符号链接 / 联接点逃逸、UNC 和 `\\?\` 前缀；
//! * Windows 下路径比较**不区分大小写**。

use std::path::{Component, Path, PathBuf};

use crate::error::{AppError, AppResult};

/// 把用户给的路径规范化成"唯一形态"，用于比较。
///
/// 规则：
/// 1. 反斜杠统一（Windows 原生就是 `\`，这里保持平台默认）；
/// 2. 去掉 `\\?\` 前缀（canonicalize 会加上）；
/// 3. 用 `dunce::canonicalize` 解析 `..` 和符号链接；路径不存在时退回到
///    **最近一个存在的祖先**（见 [`resolve_existing_ancestor`]）；
/// 4. Windows 下盘符转大写。
pub fn canonicalize(path: &Path) -> AppResult<PathBuf> {
    if path.as_os_str().is_empty() {
        return Err(AppError::InvalidPath("路径是空的".into()));
    }
    // 先做一次纯字面规范化，处理 `..` 和 `.`，同时校验没有非法成分
    let literal = lexical_normalize(path)?;

    // 真正解析符号链接 / 联接点（要求目标存在）
    match dunce::canonicalize(&literal) {
        Ok(p) => Ok(normalize_for_compare(&p)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // 目标不存在是常见情况（要新建文件、或者笔记刚被删）。
            //
            // P1-8 修复：以前这里直接返回 `literal`，也就是**没解析符号链接**。
            // 后果是「根目录本身是个联接点」时全盘失灵：根 `C:\笔记` 其实指向
            // `D:\资料\笔记`，canonicalize(根) 得到 `D:\资料\笔记`，而
            // `C:\笔记\新文件.md` 因文件还不存在只能拿到字面量
            // `C:\笔记\新文件.md` —— 两者前缀当然对不上，于是**在链接根里
            // 新建/保存文件一律被判成「超出工作区」**。
            //
            // 现在向上找到最近一个存在的祖先做 canonicalize，再把缺失的尾部
            // 接回去：既解析掉了前缀里的链接，也保留了「文件还不存在」这个事实。
            Ok(normalize_for_compare(&resolve_existing_ancestor(&literal)))
        }
        Err(e) => Err(AppError::from(e)),
    }
}

/// 对一个（可能不存在的）路径做 canonicalize：向上找到**最近一个存在的祖先**
/// 真正解析它（顺带解析前缀里的符号链接 / 联接点），再把缺失的尾部原样接回。
///
/// 例：`D:\资料\笔记\新章\还没写.md`，其中 `D:\资料\笔记` 存在 →
/// 返回 `canonicalize(D:\资料\笔记) + 新章 + 还没写.md`。
///
/// 全程只用 `PathBuf::pop` / `push`（按路径组件操作），不做字符串切片，
/// 所以中文目录名、emoji 都不会踩到字符边界。
fn resolve_existing_ancestor(path: &Path) -> PathBuf {
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cur: PathBuf = path.to_path_buf();

    loop {
        if let Ok(p) = dunce::canonicalize(&cur) {
            let mut out = p;
            // tail 是自下而上收集的，接回去要反序
            for name in tail.iter().rev() {
                out.push(name);
            }
            return out;
        }
        // 这一层不存在，剥掉最后一段继续往上找
        match cur.file_name().map(std::ffi::OsString::from) {
            Some(name) => {
                tail.push(name);
                if !cur.pop() {
                    // 已经到根还是不行（比如整个盘符都不存在），如实返回
                    return path.to_path_buf();
                }
            }
            // 没有 file_name 说明已经是根 / 空路径，再无祖先可退
            None => return path.to_path_buf(),
        }
    }
}

/// 纯字面规范化：不碰文件系统，只处理 `.` / `..`，并拒绝明显非法的形态。
pub fn lexical_normalize(path: &Path) -> AppResult<PathBuf> {
    let s = path.to_string_lossy();
    let s = s.as_ref();

    if s.trim().is_empty() {
        return Err(AppError::InvalidPath("路径是空的".into()));
    }
    if s.contains('\0') {
        return Err(AppError::InvalidPath("路径里含有非法字符".into()));
    }

    let mut out = PathBuf::new();
    let mut depth: i32 = 0;

    for comp in path.components() {
        match comp {
            Component::Prefix(p) => {
                out.push(p.as_os_str());
            }
            Component::RootDir => {
                out.push(Component::RootDir.as_os_str());
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if depth <= 0 {
                    return Err(AppError::InvalidPath(
                        "路径里出现了越界的「..」，可能是想访问工作区之外的文件".into(),
                    ));
                }
                out.pop();
                depth -= 1;
            }
            Component::Normal(name) => {
                out.push(name);
                depth += 1;
            }
        }
    }

    Ok(out)
}

/// 判断一个原始字符串是不是 UNC / 设备路径。
///
/// 覆盖 `\\server\share\x`、`//server/share/x`、`\/server\share`、`/\server/share`
/// 这些斜杠混写形态，以及 `\\?\UNC\...`、`\\?\C:\...`、`\\.\COM1` 这类前缀路径。
///
/// 为什么不直接用 `Path::is_absolute()`：**Windows 上 `//server/share/x` 的
/// `is_absolute()` 返回 `true`**（内核把它解析成 `VerbatimUNC` 前缀）。于是
/// 「只拦 `\\` 开头」的写法会把正斜杠 UNC 整条放过去，后面的 `canonicalize`
/// 就真的去连网络主机 —— 一是慢（不可达主机上可能卡十几秒），二是它绕开了
/// 盘符，行为因系统配置而异。
///
/// 判据分两层，缺一不可：
/// 1. 字符层：把 `/` 归一成 `\` 后看是否以 `\\` 开头，覆盖各种混写；
/// 2. 组件层：看首个组件是不是 UNC / VerbatimUNC / Verbatim / DeviceNS 前缀。
pub fn is_unc_like(raw: &str) -> bool {
    if raw.replace('/', "\\").starts_with(r"\\") {
        return true;
    }
    matches!(
        Path::new(raw).components().next(),
        Some(Component::Prefix(p))
            if matches!(
                p.kind(),
                std::path::Prefix::UNC(..)
                    | std::path::Prefix::VerbatimUNC(..)
                    | std::path::Prefix::Verbatim(_)
                    | std::path::Prefix::DeviceNS(..)
            )
    )
}

/// 统一成可比较的形式：去 `\\?\`、盘符大写、分隔符统一。
pub fn normalize_for_compare(p: &Path) -> PathBuf {
    let raw = p.to_string_lossy();
    // 去掉 \\?\ 与 \\?\UNC\ 前缀
    let s = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    };

    // 盘符大写：c:\x -> C:\x
    let s = if s.len() >= 2 && s.as_bytes()[1] == b':' {
        let mut t = s.clone();
        let upper = s[..1].to_uppercase();
        t.replace_range(..1, &upper);
        t
    } else {
        s
    };

    PathBuf::from(s)
}

/// 比较用的字符串形式：在 [`normalize_for_compare`] 基础上把分隔符统一成 `/`。
///
/// 为什么必须统一：Windows 上 `D:/a/b` 和 `D:\a\b` 指向同一个目录，但纯字符串
/// 比较会判成两个不同路径。实际踩到的坑是**同一个根目录在 `roots` 里出现两次**
/// （前端用 `/`、canonicalize 用 `\`），于是侧栏出现两个同名工作区，扫描也做两遍。
///
/// 这个函数是**全应用的规范路径字符串形式**：`store::path_key` 直接委托给它，
/// 所以库里存的主键与 [`display_path`] 的输出逐字节相同。保持这个不变式很重要：
/// 前端拿 `display_path` 的值当 map 键去查库里读出来的 `path` 字段。
pub(crate) fn compare_key(p: &Path) -> String {
    normalize_for_compare(p)
        .to_string_lossy()
        .replace('\\', "/")
}

/// 两个路径是否相同（Windows 下不区分大小写，且忽略末尾分隔符与分隔符种类）。
pub fn path_eq(a: &Path, b: &Path) -> bool {
    let sa = trim_trailing_sep(&compare_key(a));
    let sb = trim_trailing_sep(&compare_key(b));
    if cfg!(windows) {
        sa.eq_ignore_ascii_case(&sb)
    } else {
        sa == sb
    }
}

/// **IPC 与数据库统一使用的路径字符串形式**（P1-2）。
///
/// 为什么必须有这么一个出口函数：`PathBuf::to_string_lossy()` 原样保留构造时的分隔符，
/// 于是同一个文件在不同代码路径下会得到不同字符串——`root.path.join(name)` 产生
/// `D:/工作区\笔记.md`（前半段是前端传的正斜杠，后半段是 `join` 补的反斜杠），
/// 而数据库里的键经过 [`crate::store::path_key`] 已经全是正斜杠。
/// 前端拿 `files[i].path` 去查 `progress[path]`，键对不上，于是：
/// * 侧栏的「已读 ✓ / 复习次数 / 批注数」角标**永远不显示**；
/// * 先把当前文档换了再按 ← 想回去时，找不到原文件在列表里的位置。
///
/// 统一成**正斜杠 + 大写盘符**：数据库里已有的历史行本来就是正斜杠
/// （`store::path_key` 一直如此），所以这样不需要写数据迁移；
/// 而 Windows 的 `PathBuf`/`canonicalize` 都接受正斜杠，回读没问题。
pub fn display_path(p: &Path) -> String {
    compare_key(p)
}

/// `child` 是否位于 `parent` 之内（含相等）。
///
/// P1-8 修复：旧实现在 `cfg!(windows)` 分支里先比较
/// `cs.to_lowercase().starts_with(&ps.to_lowercase())`，然后拿
/// **原串** `cs` 按 `ps.len()` 字节切 `&cs[ps.len()..]`。两个问题叠在一起：
///
/// 1. `to_lowercase()` 对某些字符会改变字节长度（`İ` → `i̇` 从 2 字节变 3 字节），
///    小写后前缀成立不代表原串在 `ps.len()` 处是字符边界；
/// 2. 中文/emoji 这类多字节字符，字节下标本来就极可能落在字符中间。
///
/// 一旦切在非边界上，Rust 直接 panic；而 `Cargo.toml` 里有
/// `panic = "abort"`，等于**整个应用被一个路径判断杀掉**。
/// 这里改成全程按字符（char）比较，绝不做字节切片。
pub fn path_starts_with(child: &Path, parent: &Path) -> bool {
    let cs = trim_trailing_sep(&compare_key(child));
    let ps = trim_trailing_sep(&compare_key(parent));

    if ps.is_empty() {
        return false;
    }

    // 按字符迭代比较前缀，拿到的剩余部分一定是合法的字符边界
    let mut rest = None;
    let mut ci = cs.chars();
    let mut ok = true;
    for pc in ps.chars() {
        match ci.next() {
            Some(cc) if char_eq(cc, pc) => {}
            _ => {
                ok = false;
                break;
            }
        }
    }
    if ok {
        rest = Some(ci.as_str());
    }

    match rest {
        Some(r) => r.is_empty() || r.starts_with('\\') || r.starts_with('/'),
        None => false,
    }
}

/// 路径的「深度」度量：规范化之后去掉尾部分隔符的字符数。
///
/// 第三轮审计 P1-4 ②：嵌套根必须归属**最深**的那个根。用字符数而不是
/// 段数来做度量，是因为同一层级的 `D:/a/verylongname` 与 `D:/a/b` 之间
/// 段数相同、但前者显然更具体；而「谁更长谁更深」在同一条祖先链上
/// （只有同链上的根才可能同时命中同一个文件）恰好等价于「谁段数更多」，
/// 所以字符数是更简单也足够正确的度量。
///
/// 用 `compare_key` 的结果来数：那一步已经把分隔符统一成 `/`
/// 并把盘符大写，避免 `D:\a\` 与 `d:/a` 数出不同的长度。
pub fn depth_key(p: &Path) -> usize {
    trim_trailing_sep(&compare_key(p)).chars().count()
}

/// 在一组根里找出容纳 `path` 的**最深**（最长前缀）的那个根。
///
/// 第三轮审计 P1-4 ②：旧实现是 `roots.iter().find(|r| path_starts_with(..))`，
/// 即「插入序第一个匹配」。当一个文件同时落在 `D:\笔记` 与 `D:\笔记\子目录`
/// 两个根下时，结果取决于用户先添加哪个根 —— 侧栏可能刷错根，
/// 反向链接也会算到外层根头上。这里改成显式取最长前缀。
///
/// 三个根命中同一个文件只可能发生在同一条祖先链上（互不包含的目录
/// 不可能同时是某个路径的前缀），所以按前缀长度比较不会出现
/// "长度相同但都命中" 的歧义；真要相等（只可能是同一个根被重复添加），
/// `max_by_key` 保留第一个，行为稳定。
pub fn deepest_root(path: &Path, roots: &[PathBuf]) -> Option<usize> {
    roots
        .iter()
        .enumerate()
        .filter(|(_, r)| path_starts_with(path, r))
        .max_by_key(|(_, r)| depth_key(r))
        .map(|(i, _)| i)
}

/// 单字符比较：Windows 路径不区分大小写，其他平台严格相等。
///
/// 用 `to_lowercase()` 逐个字符比较而不是 `eq_ignore_ascii_case`——
/// 后者只折叠 ASCII，`Ä`/`ä` 这类会漏掉。逐个字符比较还有个好处：
/// 折叠结果变长时（`İ` → `i̇`）也只影响单字符判定，不会错位。
#[inline]
fn char_eq(a: char, b: char) -> bool {
    if a == b {
        return true;
    }
    if !cfg!(windows) {
        return false;
    }
    let mut la = a.to_lowercase();
    let mut lb = b.to_lowercase();
    match (la.next(), lb.next()) {
        (Some(x), Some(y)) => x == y && la.next().is_none() && lb.next().is_none(),
        _ => false,
    }
}

fn trim_trailing_sep(s: &str) -> String {
    let t = s.trim_end_matches(['\\', '/']);
    if t.is_empty() {
        s.to_string()
    } else {
        t.to_string()
    }
}

/// 一个作用域守卫：包含若干根目录 + 若干单独打开的文件。
#[derive(Debug, Default, Clone)]
pub struct ScopeGuard {
    /// 已规整化、已 canonicalize 的根目录
    pub roots: Vec<PathBuf>,
    /// 单独打开的文件（不在任何根目录下也允许读写）
    pub standalone: Vec<PathBuf>,
}

impl ScopeGuard {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_root(&mut self, p: PathBuf) {
        if !self.roots.iter().any(|r| path_eq(r, &p)) {
            self.roots.push(p);
        }
    }

    pub fn remove_root(&mut self, p: &Path) {
        self.roots.retain(|r| !path_eq(r, p));
    }

    pub fn allow_standalone(&mut self, p: PathBuf) {
        if !self.standalone.iter().any(|x| path_eq(x, &p)) {
            self.standalone.push(p);
        }
    }

    /// 收回一个单独打开文件的授权（第三轮审计 P0-1 的生命周期吊销）。
    ///
    /// 返回 `true` 表示这个文件确实在名单里、已经被移除。调用方据此决定是否
    /// 连带收回它的父目录（父目录若还有别的独立文件在用，就不能收）。
    pub fn revoke_standalone(&mut self, p: &Path) -> bool {
        let before = self.standalone.len();
        self.standalone.retain(|x| !path_eq(x, p));
        self.standalone.len() != before
    }

    /// 某个目录下还有没有别的独立打开文件（用于判断能否收回目录授权）。
    pub fn standalone_in_dir(&self, dir: &Path) -> usize {
        self.standalone
            .iter()
            .filter(|s| s.parent().is_some_and(|d| path_eq(d, dir)))
            .count()
    }

    /// 校验路径是否允许访问；返回 **canonicalize 后的** 路径。
    pub fn check(&self, raw: &Path) -> AppResult<PathBuf> {
        let canon = canonicalize(raw)?;

        if self.standalone.iter().any(|s| path_eq(s, &canon)) {
            return Ok(canon);
        }
        for root in &self.roots {
            if path_starts_with(&canon, root) {
                return Ok(canon);
            }
        }
        Err(AppError::OutsideWorkspace(
            canon.to_string_lossy().to_string(),
        ))
    }

    /// 校验并确保是一个已存在的目录
    pub fn check_dir(&self, raw: &Path) -> AppResult<PathBuf> {
        let p = self.check(raw)?;
        if !p.is_dir() {
            return Err(AppError::NotFound(format!(
                "{}（这应该是一个文件夹）",
                p.to_string_lossy()
            )));
        }
        Ok(p)
    }

    /// 校验并确保是一个已存在的文件
    pub fn check_file(&self, raw: &Path) -> AppResult<PathBuf> {
        let p = self.check(raw)?;
        if !p.is_file() {
            return Err(AppError::NotFound(format!(
                "{}（这应该是一个文件）",
                p.to_string_lossy()
            )));
        }
        Ok(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_parent_escape() {
        let r = lexical_normalize(Path::new(r"C:\a\..\..\windows\system32"));
        assert!(r.is_err(), "越界 .. 必须被拒绝");
    }

    #[test]
    fn allows_inner_parent() {
        let r = lexical_normalize(Path::new(r"C:\a\b\..\c")).expect("ok");
        assert_eq!(r.to_string_lossy(), r"C:\a\c");
    }

    #[test]
    fn strips_verbatim_prefix() {
        let p = normalize_for_compare(Path::new(r"\\?\C:\dev\md-reader"));
        assert_eq!(p.to_string_lossy(), r"C:\dev\md-reader");
    }

    #[test]
    fn strips_verbatim_unc_prefix() {
        let p = normalize_for_compare(Path::new(r"\\?\UNC\server\share\x"));
        assert_eq!(p.to_string_lossy(), r"\\server\share\x");
    }

    #[test]
    fn uppercases_drive_letter() {
        let p = normalize_for_compare(Path::new(r"d:\dev\x"));
        assert_eq!(p.to_string_lossy(), r"D:\dev\x");
    }

    #[test]
    fn prefix_check_is_segment_aware() {
        assert!(path_starts_with(
            Path::new(r"C:\dev\md-reader\src"),
            Path::new(r"C:\dev\md-reader")
        ));
        // 不能把 C:\dev\md-reader2 当成在 C:\dev\md-reader 里面
        assert!(!path_starts_with(
            Path::new(r"C:\dev\md-reader2\x"),
            Path::new(r"C:\dev\md-reader")
        ));
        // 大小写不敏感
        assert!(path_starts_with(
            Path::new(r"c:\DEV\MD-READER\a.txt"),
            Path::new(r"C:\dev\md-reader")
        ));
    }

    #[test]
    fn path_eq_ignores_separator_style() {
        // 前端传正斜杠（来自 JSON / URL），后端 canonicalize 出来是反斜杠。
        // 曾经因为没统一分隔符，同一个根目录被 add_root 两次，侧栏出现两个同名工作区。
        assert!(path_eq(
            Path::new("D:/sample/notes"),
            Path::new(r"D:\sample\notes")
        ));
        assert!(path_starts_with(
            Path::new("D:/sample/notes/a.md"),
            Path::new(r"D:\sample\notes")
        ));
        assert!(path_starts_with(
            Path::new(r"D:\sample\notes\a.md"),
            Path::new("D:/sample/notes")
        ));
        // 统一分隔符之后仍要保证 segment-aware
        assert!(!path_starts_with(
            Path::new("D:/sample/notes2/a.md"),
            Path::new(r"D:\sample\notes")
        ));
    }

    #[test]
    fn display_path_unifies_separators_and_drive_letter() {
        // P1-2：这是 IPC 出口的规范形态。前端拿 `files[i].path` 去查数据库来的
        // `progress[path]` / `annCounts[path]`，两边必须逐字节相同，
        // 否则侧栏角标永远是空的（F12）、按 ← 回上一篇会跳到列表第一个（F14）。
        assert_eq!(
            display_path(Path::new(r"D:\sample\notes\a.md")),
            "D:/sample/notes/a.md"
        );
        // 混合分隔符是最常见的实际形态：前端传正斜杠的根 + join 补的反斜杠。
        assert_eq!(
            display_path(Path::new(r"D:/sample/notes\a.md")),
            "D:/sample/notes/a.md"
        );
        // 小写盘符也要变大写（数据库键一直是 compare_key 形态）。
        assert_eq!(display_path(Path::new("d:/notes/b.md")), "D:/notes/b.md");
        // 数据库里的键走的是 store::path_key（只换分隔符、不动大小写），
        // 而盘符在 Windows 上永远来自 canonicalize（已经大写），所以两者一致。
        assert_eq!(
            crate::store::path_key(&display_path(Path::new(r"D:\notes\c.md"))),
            "D:/notes/c.md"
        );
    }

    #[test]
    fn nested_roots_allowed() {
        let mut g = ScopeGuard::new();
        g.add_root(PathBuf::from(r"C:\dev\md-reader"));
        // 字面路径即可（文件不必真的存在时走 lexical 分支）
        assert!(g.check(Path::new(r"C:\dev\md-reader\a\b.md")).is_ok());
        assert!(g.check(Path::new(r"C:\dev\other\b.md")).is_err());
    }

    #[test]
    fn standalone_file_allowed() {
        let mut g = ScopeGuard::new();
        g.allow_standalone(PathBuf::from(r"D:\notes\single.md"));
        assert!(g.check(Path::new(r"D:\notes\single.md")).is_ok());
        // 同目录的另一个文件不允许（不是它的根）
        assert!(g.check(Path::new(r"D:\notes\other.md")).is_err());
    }

    #[test]
    fn rejects_empty_and_nul() {
        assert!(lexical_normalize(Path::new("")).is_err());
        assert!(lexical_normalize(Path::new("a\0b")).is_err());
    }

    // ---- P1-8：变长 Unicode 切片 panic 加固的回归测试 ----
    //
    // 旧实现按字节切 `&cs[ps.len()..]`，只要父路径长度落在子路径某个
    // 多字节字符中间就会 panic。`panic = "abort"` 下等于进程被杀。
    // 这几个用例在旧代码上会直接崩，现在必须全部返回 bool。

    #[test]
    fn prefix_check_survives_cjk_boundaries() {
        // 父路径 6 个字符 = 18 字节（中文 3 字节/字）。
        // 子路径在同样字符数处是「中文」的第 2 个字节位置之一。
        assert!(path_starts_with(
            Path::new("C:\\文档\\读书笔记\\第一章.md"),
            Path::new("C:\\文档\\读书笔记")
        ));
        // 只共享前两个汉字，第三个汉字不同 → 不是子路径
        assert!(!path_starts_with(
            Path::new("C:\\文档\\读书报告\\第一章.md"),
            Path::new("C:\\文档\\读书笔记")
        ));
    }

    #[test]
    fn prefix_check_survives_emoji() {
        // emoji 是 4 字节，且很多是代理对组合，最容易踩字符边界
        assert!(path_starts_with(
            Path::new("C:\\笔记📚\\二章.md"),
            Path::new("C:\\笔记📚")
        ));
        assert!(!path_starts_with(
            Path::new("C:\\笔记📕\\二章.md"),
            Path::new("C:\\笔记📚")
        ));
    }

    #[test]
    fn prefix_check_survives_length_changing_lowercase() {
        // `İ`(U+0130) 的 to_lowercase 是 `i̇`（2 个字符），字节数也变了。
        // 旧实现小写后前缀成立、却拿原串按 ps.len() 切，必 panic。
        let parent = "C:\\İstanbul";
        let child = "C:\\İstanbul\\a.md";
        // 只要不 panic、且结论是「在里面」就够了
        assert!(path_starts_with(Path::new(child), Path::new(parent)));
    }

    #[test]
    fn prefix_check_with_chinese_parent_is_exact() {
        // 父路径含中文、子路径更长：确认不会把「读书笔记2」当成子目录
        assert!(!path_starts_with(
            Path::new("C:\\文档\\读书笔记2\\a.md"),
            Path::new("C:\\文档\\读书笔记")
        ));
    }

    // ---- P1-8：不存在的路径要溯源到最近存在的祖先 ----

    #[test]
    fn missing_file_resolves_through_existing_ancestor() {
        // 造一个真实存在的目录树：<tmp>/深层/更深处/，再问一个不存在的文件。
        let tmp = std::env::temp_dir().join(format!(
            "mdr-pg-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let deep = tmp.join("深层").join("更深处");
        std::fs::create_dir_all(&deep).expect("建夹具目录");

        // 1) 不存在的文件：前缀要走真实的 canonicalize（去掉 `\\?\`、解析链接）
        let ghost = deep.join("还没写的笔记.md");
        let got = canonicalize(&ghost).expect("不存在的文件也要能规范化");
        assert!(got.to_string_lossy().ends_with("还没写的笔记.md"));
        assert!(
            !got.to_string_lossy().starts_with(r"\\?"),
            "必须去掉 verbatim 前缀"
        );

        // 2) 关键断言：它必须仍被判为「在根里面」。
        // 旧实现直接返回字面量，联接点根下会与 canonicalize 过的根前缀对不上。
        let mut g = ScopeGuard::new();
        g.add_root(canonicalize(&tmp).expect("根要能规范化"));
        assert!(
            g.check(&ghost).is_ok(),
            "不存在的文件只要父目录在根里就应该放行（新建笔记/另存为要用）"
        );

        // 3) 中间层目录也不存在时要能一路剥回去
        let deeper = deep.join("新章").join("第二节").join("草稿.md");
        let got2 = canonicalize(&deeper).expect("多层缺失也要能规范化");
        assert!(got2.to_string_lossy().contains("新章"));
        assert!(g.check(&deeper).is_ok());

        // 4) 但真的在根外面的不存在路径仍要拒绝
        assert!(g.check(Path::new(r"C:\绝对不在根里\x.md")).is_err());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn existing_ancestor_keeps_tail_order() {
        // resolve_existing_ancestor 的 tail 是自下而上收集的，必须反序接回，
        // 否则 `a/b/c.md` 会变成 `c.md/a/b`。
        let tmp = std::env::temp_dir().join(format!("mdr-pg-order-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).expect("建夹具目录");
        let want = tmp.join("甲").join("乙").join("丙.md");
        let got = canonicalize(&want).expect("ok");
        let gs = got.to_string_lossy().replace('/', "\\");
        assert!(gs.ends_with(r"甲\乙\丙.md"), "尾部顺序被打乱了：{gs}");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    // ---- 第三轮审计 P1-4 ②：嵌套根按最长前缀归属 ----

    #[test]
    fn deepest_root_prefers_the_nested_one() {
        // 旧实现 `roots.iter().find(..)` 按插入序取第一个匹配，
        // 结果取决于用户先加了哪个目录。这里把外层根放在前面，
        // 断言仍然选到更深的内层根。
        let outer = PathBuf::from(r"D:\笔记");
        let inner = PathBuf::from(r"D:\笔记\项目甲");
        let file = Path::new(r"D:\笔记\项目甲\一号.md");

        let roots = vec![outer.clone(), inner.clone()];
        assert_eq!(
            deepest_root(file, &roots),
            Some(1),
            "同一条祖先链上必须归属最深的根"
        );

        // 反过来插入也不能改变结论
        let roots_rev = vec![inner, outer];
        assert_eq!(deepest_root(file, &roots_rev), Some(0));
    }

    #[test]
    fn deepest_root_ignores_non_containing_roots() {
        // 兄弟目录不是前缀，不能因为路径里恰好有相同的字符串就被判进来
        let roots = vec![
            PathBuf::from(r"D:\笔记"),
            PathBuf::from(r"D:\笔记备份"),
            PathBuf::from(r"D:\别的"),
        ];
        assert_eq!(
            deepest_root(Path::new(r"D:\笔记备份\旧.md"), &roots),
            Some(1),
            "`D:\\笔记` 不是 `D:\\笔记备份\\旧.md` 的前缀"
        );
        assert_eq!(deepest_root(Path::new(r"D:\外部\x.md"), &roots), None);
    }

    #[test]
    fn deepest_root_is_case_and_separator_insensitive() {
        // 盘符大小写、分隔符风格都不该影响归属判定
        let roots = vec![PathBuf::from(r"d:/笔记"), PathBuf::from(r"D:\笔记\Sub")];
        assert_eq!(
            deepest_root(Path::new(r"D:\笔记\SUB\a.md"), &roots),
            Some(1),
            "大小写混写时仍要选到更深的那个"
        );
    }

    #[test]
    fn depth_key_counts_normalized_chars_not_raw_bytes() {
        // 分隔符风格与重复尾斜杠不能改变深度度量
        assert_eq!(
            depth_key(Path::new(r"D:\a\b")),
            depth_key(Path::new("d:/a/b/")),
            "同一目录的两种写法必须量出相同深度"
        );
        // 深层确实比浅层大
        assert!(depth_key(Path::new(r"D:\a\b\c")) > depth_key(Path::new(r"D:\a\b")));
    }

    #[test]
    fn unc_like_catches_every_separator_style() {
        // 反斜杠原型
        assert!(is_unc_like(r"\\server\share\x"));
        assert!(is_unc_like(r"\\192.168.1.2\pub\a.md"));
        // 正斜杠与混写：这几个才是 R13-P2-4 要补的洞 ——
        // `Path::is_absolute()` 对它们返回 true，「只拦 \\ 开头」的写法全部放行。
        assert!(is_unc_like("//server/share/x"));
        assert!(is_unc_like(r"\/server\share"));
        assert!(is_unc_like(r"/\server/share"));
        assert!(is_unc_like("\\/server/share"));
        // 前缀 / 设备路径
        assert!(is_unc_like(r"\\?\UNC\server\share\x"));
        assert!(is_unc_like(r"\\?\C:\a\b"));
        assert!(is_unc_like(r"\\.\COM1"));
    }

    #[test]
    fn unc_like_does_not_misfire_on_normal_paths() {
        assert!(!is_unc_like(r"D:\笔记\a.md"));
        assert!(!is_unc_like("D:/笔记/a.md"));
        assert!(!is_unc_like("d:\\"));
        assert!(!is_unc_like(r"D:\a\b\\"));
        assert!(!is_unc_like("a.md"));
        assert!(!is_unc_like(r"..\a.md"));
        assert!(!is_unc_like(""));
    }
}
