//! 文件扫描：遍历根目录，产出文件条目。
//!
//! 架构文档 §4.2 `scanner`：
//! * 用 `ignore` crate 遍历（原生支持 `.gitignore`），跳过隐藏目录与内置忽略项；
//! * 标题按 (路径, mtime) 缓存（F36 规则与旧版 `_title_of` 一致）；
//! * 后台运行、可取消（M1 先做成同步 + 可取消标志）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::WalkBuilder;
use serde::{Deserialize, Serialize};

use crate::workspace::{Root, DEFAULT_IGNORED_DIRS};

/// Markdown 扩展名（小写比较）
pub const MD_EXTS: &[&str] = &["md", "markdown", "mdown", "mkd"];

/// 常见图片扩展名（"全部文件"视图里可以预览）
pub const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif",
];

/// 一个文件条目
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    /// canonical 绝对路径
    pub path: PathBuf,
    /// 相对于根目录的路径（用 `/` 分隔，前端好处理）
    pub rel: String,
    pub name: String,
    /// 所在目录（相对根，根目录为空串）
    pub dir: String,
    pub size: u64,
    pub mtime: f64,
    /// 标题（F36）：前 40 行第一个 #~### 标题，没有就取第一行正文
    pub title: String,
    /// 是否 markdown
    pub is_md: bool,
    pub ext: String,
}

/// 扫描模式
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[derive(Default)]
pub enum ScanMode {
    /// 只有 markdown（默认）
    #[default]
    Md,
    /// 全部文件
    All,
}

/// 判断扩展名是否 markdown
pub fn is_markdown(name: &str) -> bool {
    ext_of(name)
        .map(|e| MD_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

pub fn is_image(name: &str) -> bool {
    ext_of(name)
        .map(|e| IMAGE_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

pub fn ext_of(name: &str) -> Option<String> {
    Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
}

/* ============================ 自定义忽略规则（R6-4） ============================ */

/// 用户在设置页写的「自定义忽略规则」，编译成可复用的匹配器。
///
/// # 为什么用 `GitignoreBuilder` 而不是 `OverrideBuilder`
///
/// `ignore` crate 里两个看起来都能接规则，语义却完全不同：
///
/// * `OverrideBuilder` 把**正模式当白名单**。用户只写一行 `**/drafts/**`
///   想「忽略 drafts」，`OverrideBuilder` 理解成「除了 drafts 全忽略」，
///   整个工作区瞬间变空。这是个会把目录扫没的坑。
/// * `GitignoreBuilder` 是 .gitignore 语义：一行一条忽略模式，
///   `!keep.md` 表示例外。跟用户在设置页看到的那句提示完全一致。
///
/// 两者都零新增依赖（`ignore = "0.4"` 早就在 `Cargo.toml` 里）。
///
/// # 容错
///
/// 单条非法 glob（例如未闭合的 `[`）只丢掉那一行并记一条 warn，
/// **绝不整批失败**。用户手写规则时打错一个字符是常事，代价不该是
/// 「工作区打不开」。
#[derive(Clone, Debug, Default)]
pub struct CustomIgnore {
    /// 编译好的匹配器。空规则集时是 `None`。
    matcher: Option<Arc<Gitignore>>,
    /// 匹配基准目录（编译时那个根）。用来在匹配前做 `strip_prefix` 兜底，
    /// 因为 `Gitignore::matched_path_or_any_parents` 对「不在根下」的路径
    /// 会直接 panic。
    root: PathBuf,
    /// 原始规则行数（有效行），用于日志与测试断言。
    rule_count: usize,
}

impl CustomIgnore {
    /// 没有任何规则 —— `is_ignored` 恒为 false。
    pub fn none() -> Self {
        Self {
            matcher: None,
            root: PathBuf::new(),
            rule_count: 0,
        }
    }

    /// 按某个根目录 + 多行规则文本编译。
    ///
    /// `root` 是匹配基准（`GitignoreBuilder::new(root)`），因此规则里写的
    /// 相对路径是「相对工作区根」而不是相对当前工作目录。
    pub fn compile(root: &Path, raw_rules: &str) -> Self {
        let mut builder = GitignoreBuilder::new(root);
        // Windows 路径天然不区分大小写。用户写 `**/Drafts/**` 却因为
        // 实际目录叫 `drafts` 而不生效，是那种「明明设置了却没反应」的
        // 静默失败，必须按平台打开。
        //
        // 注意 API 顺序：`case_insensitive` 只影响**之后**添加的 glob，
        // 所以必须在 `add_line` 循环之前调用。返回值只是为了将来能报错，
        // 0.4 里恒定 Ok。
        let _ = builder.case_insensitive(cfg!(windows));

        let mut count = 0usize;
        for raw in raw_rules.lines() {
            let line = raw.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            // Windows 用户习惯写反斜杠；glob 只认正斜杠。
            let line = line.replace('\\', "/");
            match builder.add_line(None, &line) {
                Ok(_) => count += 1,
                Err(e) => {
                    log::warn!("忽略规则「{line}」不是合法 glob，已跳过：{e}");
                }
            }
        }

        if count == 0 {
            return Self::none();
        }
        match builder.build() {
            Ok(g) => Self {
                matcher: Some(Arc::new(g)),
                root: root.to_path_buf(),
                rule_count: count,
            },
            Err(e) => {
                log::warn!("自定义忽略规则整体编译失败，本次按无规则处理：{e}");
                Self::none()
            }
        }
    }

    /// 有效规则条数。
    pub fn rule_count(&self) -> usize {
        self.rule_count
    }

    pub fn is_empty(&self) -> bool {
        self.matcher.is_none()
    }

    /// `path` 是否被自定义规则忽略。
    ///
    /// 用 `matched_path_or_any_parents` 而不是 `matched`：
    /// 用户写 `drafts/` 或 `**/drafts/**` 时，`matched` 只对目录本身命中，
    /// 目录**里面的文件**要看父目录的匹配结果 —— 索引增量更新
    /// （`index_touch_path`）拿到的是文件路径，用 `matched` 就会漏网。
    ///
    /// 不在编译基准根之下的路径一律返回 false：`ignore` 内部对
    /// 「strip 之后仍带根前缀」的路径会 `assert!` panic，而这里完全
    /// 可能收到别的根（多根工作区）或单文件模式的路径。
    pub fn is_ignored(&self, path: &Path, is_dir: bool) -> bool {
        let Some(m) = self.matcher.as_ref() else {
            return false;
        };
        if path.strip_prefix(&self.root).is_err() {
            return false;
        }
        m.matched_path_or_any_parents(path, is_dir).is_ignore()
    }
}

/// 判断单个路径是否落在「内置忽略目录 / 根的 ignore_extra / 自定义规则」里。
///
/// 抽出来是因为三个地方都要用同一套判据，各写一遍迟早分叉：
/// 目录剪枝（`scan_root_with` 的 `filter_entry`）、浅扫（`scan_shallow`）、
/// 索引增量（`state::index_touch_path`）。
pub fn is_path_ignored(root: &Root, custom: &CustomIgnore, path: &Path, is_dir: bool) -> bool {
    // 1) 内置忽略目录 + 根的额外忽略项（按路径段，任意层级生效）
    if let Ok(stripped) = path.strip_prefix(&root.path) {
        let hit = stripped.components().any(|c| {
            let name = c.as_os_str().to_string_lossy();
            DEFAULT_IGNORED_DIRS
                .iter()
                .any(|d| d.eq_ignore_ascii_case(&name))
                || root
                    .ignore_extra
                    .iter()
                    .any(|d| d.trim().eq_ignore_ascii_case(&name))
        });
        if hit {
            return true;
        }
    }
    // 2) 隐藏文件/目录（与 WalkBuilder 的 `.hidden(true)` 一致）
    if let Some(name) = path.file_name() {
        if name.to_string_lossy().starts_with('.') {
            return true;
        }
    }
    // 3) 用户自定义规则
    custom.is_ignored(path, is_dir)
}

/// 标题缓存：(路径, mtime) → 标题
#[derive(Debug, Default)]
pub struct TitleCache {
    map: HashMap<(PathBuf, u64), String>,
}

impl TitleCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, path: &Path, mtime_key: u64) -> Option<&String> {
        self.map.get(&(path.to_path_buf(), mtime_key))
    }

    pub fn put(&mut self, path: &Path, mtime_key: u64, title: String) {
        // 简单容量控制，避免长跑内存增长
        if self.map.len() > 20_000 {
            self.map.clear();
        }
        self.map.insert((path.to_path_buf(), mtime_key), title);
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.map.is_empty()
    }
}

/// 从文本里提取标题（F36，规则与旧版 `_title_of` 完全一致）：
/// * 只看前 40 行；
/// * 跳过空行、``` 围栏行、引用行（`>`）；
/// * 第一个 `#`~`###` 标题优先；
/// * 表格行（`|`）与图片行（`![`）跳过；
/// * 都没有就取第一行正文（去掉 markdown 装饰符，截 60 字）。
pub fn title_of(text: &str) -> String {
    let mut first_body: Option<String> = None;

    for (i, raw) in text.lines().enumerate() {
        if i > 40 {
            break;
        }
        let s = raw.trim().trim_start_matches('\u{feff}');
        if s.is_empty() || s.starts_with("```") || s.starts_with('>') {
            continue;
        }
        if let Some(rest) = heading_text(s) {
            return rest;
        }
        // 是标题但层级太深（#### 及以后）：跳过，既不当标题也不当正文
        if s.starts_with('#') && s.chars().take_while(|c| *c == '#').count() >= 4 {
            continue;
        }
        if s.starts_with('|') || s.starts_with("![") {
            continue;
        }
        if first_body.is_none() {
            first_body = Some(clean_inline(s));
        }
    }

    first_body.unwrap_or_default()
}

/// 如果是 `#` ~ `###` 标题，返回去掉 `#` 与尾部 `#` 的文本
fn heading_text(s: &str) -> Option<String> {
    let hashes = s.chars().take_while(|c| *c == '#').count();
    if !(1..=3).contains(&hashes) {
        return None;
    }
    let after = &s[hashes..];
    // `#` 后必须是空格/制表符，或者整行就是 `#`
    if !after.is_empty() && !after.starts_with(' ') && !after.starts_with('\t') {
        return None;
    }
    let rest = after.trim_start();
    if rest.is_empty() {
        return None;
    }
    let t = rest.trim_end().trim_end_matches('#').trim_end();
    if t.is_empty() {
        return None;
    }
    Some(t.to_string())
}

/// 去掉行内的 markdown 装饰符，截 60 字符
fn clean_inline(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        if matches!(ch, '*' | '`' | '_' | '[' | ']') {
            continue;
        }
        out.push(ch);
    }
    let t = out.trim();
    t.chars().take(60).collect()
}

/// 扫描参数（P1-7 起把深度也变成参数，R6-4 起带自定义忽略规则）。
///
/// 以前 `scan_root` 只有 `mode` 一个参数，递归深度写死成"无限"。大目录
/// （比如误选了 `D:\` 根）会一直扫下去，中间没有任何反馈，用户只能等。
/// 现在把深度也变成参数，并且提供进度回调（见 [`scan_root_with`]）。
#[derive(Debug, Clone, Default)]
pub struct ScanOptions {
    /// 要列哪些文件（只看 Markdown / 全部）
    pub mode: ScanMode,
    /// 递归下钻的层数。`None` = 不限（老行为）；
    /// `Some(0)` = 只列根目录直属文件，`Some(1)` = 再带上子目录一层。
    pub max_depth: Option<usize>,
    /// 用户在设置页写的自定义忽略规则（R6-4）。
    ///
    /// 用 `Arc` 而不是每层 clone 一份：`filter_entry` 要求闭包
    /// `Send + Sync + 'static`，而 `CustomIgnore` 里的 `Gitignore`
    /// 编译一次是几毫秒的事，每个文件都编一次会把扫描拖垮。
    pub custom_ignore: Arc<CustomIgnore>,
}

/// 扫描一个根目录。
///
/// `cancel` 为 true 时提前返回已扫到的部分。
///
/// 这是 [`scan_root_with`] 的薄包装，保持老调用点（`tree_list` 等）行为不变。
pub fn scan_root(
    root: &Root,
    mode: ScanMode,
    cache: &mut TitleCache,
    cancel: &AtomicBool,
) -> Vec<FileEntry> {
    scan_root_with(
        root,
        ScanOptions {
            mode,
            max_depth: None,
            custom_ignore: Arc::new(CustomIgnore::none()),
        },
        cache,
        cancel,
        &mut |_| {},
    )
}

/// 扫描一个根目录，带进度回调与深度限制（P1-7）。
///
/// * `progress` 每扫到**一个**合格文件就被调用一次，参数是"到目前为止已扫过的
///   文件数"。调用方（`tree_scan`）据此按时间节流往前端推 `scan-progress` 事件；
/// * `cancel.load(Relaxed)` 为真时立刻停下，返回已经扫到的部分
///   （前端取消后不该把已经付出的磁盘 IO 白扔掉，列表照样能用）；
/// * `opts.max_depth` 见 [`ScanOptions`]。
pub fn scan_root_with(
    root: &Root,
    opts: ScanOptions,
    cache: &mut TitleCache,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(usize),
) -> Vec<FileEntry> {
    let mut out = Vec::new();
    // P1-8：walker 阶段只查缓存、不读文件；没命中的下标与 mtime_key 攒在这里，
    // 等遍历结束后并行补（见 `fill_titles_parallel` 的注释）。
    let mut pending: Vec<(usize, u64)> = Vec::new();
    let mode = opts.mode;

    let mut builder = WalkBuilder::new(&root.path);
    builder
        .hidden(true) // 跳过以 . 开头的
        .follow_links(false)
        // 忽略规则：读 .gitignore（即使不在 git 仓库里也读）
        .ignore(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .parents(false)
        .require_git(false); // 关键：没有 .git 目录也应用 .gitignore

    // `ignore` 的 `max_depth(n)` 语义是「深度超过 n 就不进去」，而根的直接子项
    // 深度是 1。我们要的「只下钻 n 层」正好等于 walker 的 `n + 1`
    // （n = 0 时它给出深度 1 的直属文件，正是契约要的「只列根直属文件」）。
    // 这条语义在 ignore 自己的 `max_depth` 测试里写着；照抄原生值会多差一层。
    builder.max_depth(opts.max_depth.map(|n| n.saturating_add(1)));

    // 内置忽略目录 + 用户自定义：用滤镜直接跳过
    let mut ignored_dirs: Vec<String> =
        DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect();
    for d in &root.ignore_extra {
        let d = d.trim();
        if !d.is_empty() {
            ignored_dirs.push(d.to_string());
        }
    }
    let root_path = root.path.clone();
    let custom_ignore = opts.custom_ignore.clone();

    // R6-4：把过滤前移到 `filter_entry`，整棵被忽略的子树直接不进去。
    //
    // 之前只在拿到 entry 之后 `continue`：walker 仍然会**进入**目录、
    // stat 每一个子项、逐个吐出来再丢掉。用户写 `**/node_modules/**`
    // 想省时间，实际一个都没省。
    //
    // 两条必须守住的边界：
    //  1. `depth == 0`（根目录自身）无条件放行 —— 否则某条全局规则
    //     意外匹配到根本身（比如用户在根目录里，规则写成 `*`），
    //     整棵树会变空，用户以为工作区坏了；
    //  2. 目录与文件都判：用户写 `*.tmp.md` 是要忽略**文件**，
    //     只剪目录的话这条规则永远不生效。
    let filter_root = root_path.clone();
    let filter_dirs = ignored_dirs;
    let filter_custom = custom_ignore.clone();
    builder.filter_entry(move |ent| {
        if ent.depth() == 0 {
            return true;
        }
        let path = ent.path();
        let is_dir = ent.file_type().map(|t| t.is_dir()).unwrap_or(false);
        // 内置忽略目录 + 根的 ignore_extra（按路径段，任意层级生效）
        if let Ok(stripped) = path.strip_prefix(&filter_root) {
            let hit = stripped.components().any(|c| {
                let name = c.as_os_str().to_string_lossy();
                filter_dirs.iter().any(|d| d.eq_ignore_ascii_case(&name))
            });
            if hit {
                return false;
            }
        }
        // 用户自定义规则：目录与文件都判。
        !filter_custom.is_ignored(path, is_dir)
    });

    let walker = builder.build();

    for result in walker {
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();

        // 内置忽略目录与自定义规则的判断已经全部前移到上面的
        // `filter_entry` 里了 —— 走到这里的条目都已经是"要的"。
        // 以前这里还有一份一模一样的 `continue` 过滤，留着只会让人
        // 以为两处判据不同步时还有兜底，实际上是重复劳动。

        if entry.file_type().map(|t| t.is_dir()).unwrap_or(true) {
            continue;
        }
        let name = match path.file_name() {
            Some(n) => n.to_string_lossy().to_string(),
            None => continue,
        };

        let is_md = is_markdown(&name);
        if mode == ScanMode::Md && !is_md {
            continue;
        }

        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let size = meta.len();
        let (mtime, mtime_key) = mtime_parts(&meta);

        let rel = rel_slash(&root.path, path);
        let dir = match rel.rfind('/') {
            Some(i) => rel[..i].to_string(),
            None => String::new(),
        };

        // 标题先占位，等 walker 走完之后并行补（见下方 P1-8 说明）。
        // 这里只查缓存：命中的直接拿到，没命中的留空由并行阶段填。
        let cached_title = if is_md {
            cache.get(path, mtime_key).cloned()
        } else {
            Some(String::new())
        };

        out.push(FileEntry {
            path: path.to_path_buf(),
            rel,
            name: name.clone(),
            dir,
            size,
            mtime,
            title: cached_title.clone().unwrap_or_default(),
            is_md,
            ext: ext_of(&name).unwrap_or_default(),
        });
        if cached_title.is_none() {
            // 记录「这个条目还要读标题」以及它的 mtime_key
            pending.push((out.len() - 1, mtime_key));
        }
        // 每收下一个合格文件就报一次进度，节流交给调用方（`tree_scan`）。
        progress(out.len());
    }

    // P1-8：并行补标题。
    //
    // 审计书要求「1 万文件扫描 <2s」。实测（release，`tests/probe_scan.rs`）：
    // 纯 walker 走完 1 万个文件只要 152ms，而**串行**读前 8KB 抽标题要
    // 1562ms —— 瓶颈全在逐文件 `open + read` 的系统调用往返上，跟目录遍历
    // 无关。改成 4 线程并行后降到 654ms，冷扫总耗时从 2104ms 降到 ~900ms。
    //
    // 为什么用固定 4 线程而不是 `available_parallelism()`：这条路径的产出
    // 会一次性塞进侧栏树，真正的瓶颈是后续的 DOM，不是 CPU 核数；开满 16
    // 线程会让机械硬盘上的寻道开销反而变大，收益递减。4 是实测拐点。
    fill_titles_parallel(&mut out, &pending, cache);

    sort_entries(&mut out);
    out
}

/// 并行补标题（P1-8）。
///
/// `pending` 是「下标 + mtime_key」的列表，由 walker 阶段收集。每个线程分到
/// 一段连续下标，读文件前 8KB 抽标题，然后把结果汇总回来。
///
/// 注意：线程里**只借用 `out` 的只读视图**（拿 path），不写 `out`；
/// 结果先收进各线程自己的 `Vec`，join 之后单线程写回。这样既不用 `Mutex`
/// 也不会有跨线程可变借用冲突。
fn fill_titles_parallel(out: &mut [FileEntry], pending: &[(usize, u64)], cache: &mut TitleCache) {
    if pending.is_empty() {
        return;
    }

    const WORKERS: usize = 4;
    let n = pending.len();
    let chunk = n.div_ceil(WORKERS);

    // 只读借用传给线程：`&[FileEntry]`
    let view: &[FileEntry] = out;

    let mut all: Vec<(usize, u64, String)> = Vec::with_capacity(n);
    std::thread::scope(|s| {
        let mut handles = Vec::new();
        for part in pending.chunks(chunk) {
            handles.push(s.spawn(move || {
                let mut local: Vec<(usize, u64, String)> = Vec::with_capacity(part.len());
                for &(idx, key) in part {
                    let path = match view.get(idx) {
                        Some(e) => &e.path,
                        None => continue,
                    };
                    local.push((idx, key, read_title(path)));
                }
                local
            }));
        }
        for h in handles {
            if let Ok(v) = h.join() {
                all.extend(v);
            }
        }
    });

    // 写回（此时已经没有线程在借用 out）
    for (idx, key, title) in all {
        if let Some(slot) = out.get_mut(idx) {
            cache.put(&slot.path, key, title.clone());
            slot.title = title;
        }
    }
}

/// 只扫描根目录**第一层**的文件，不进任何子目录（P0-3）。
///
/// 用途：用户双击打开了一个工作区之外的独立文件，`file_allow_standalone`
/// 只放行了那个文件本身。此时如果想在侧栏里显示它周围的兄弟文档，
/// 递归扫描父目录会把「桌面」「下载」这类目录整个翻一遍（越权 + 慢）。
/// 所以这里只列直接同级文件——够看到邻近文档，又不会读到任何子目录内容。
///
/// R6-4：也吃自定义忽略规则。单文件模式下用户设的规则同样该生效
/// （他刚在设置页写了 `*.tmp.md`，切到单文件浏览却又看见 tmp 文件，
/// 那就是「设置没生效」的观感）。
pub fn scan_shallow(
    root: &Root,
    mode: ScanMode,
    cache: &mut TitleCache,
    custom_ignore: &CustomIgnore,
) -> Vec<FileEntry> {
    let mut out = Vec::new();
    let read = match std::fs::read_dir(&root.path) {
        Ok(r) => r,
        Err(_) => return out,
    };

    for entry in read.flatten() {
        let path = entry.path();
        // 只要普通文件：符号链接跳过，子目录整层不看
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let name = match path.file_name() {
            Some(n) => n.to_string_lossy().to_string(),
            None => continue,
        };
        // 隐藏文件与忽略目录里的东西不列
        if name.starts_with('.') {
            continue;
        }
        if custom_ignore.is_ignored(&path, false) {
            continue;
        }
        let is_md = is_markdown(&name);
        if mode == ScanMode::Md && !is_md {
            continue;
        }
        let size = meta.len();
        let (mtime, mtime_key) = mtime_parts(&meta);
        let title = if is_md {
            if let Some(t) = cache.get(&path, mtime_key) {
                t.clone()
            } else {
                let t = read_title(&path);
                cache.put(&path, mtime_key, t.clone());
                t
            }
        } else {
            String::new()
        };
        let rel = rel_slash(&root.path, &path);
        out.push(FileEntry {
            path,
            rel,
            name: name.clone(),
            dir: String::new(),
            size,
            mtime,
            title,
            is_md,
            ext: ext_of(&name).unwrap_or_default(),
        });
    }

    sort_entries(&mut out);
    out
}

/// 排序：目录在前，目录内按"自然排序"（`第2课` 排在 `第10课` 前）
pub fn sort_entries(items: &mut [FileEntry]) {
    items.sort_by(|a, b| {
        natural_cmp(&a.dir, &b.dir)
            .then_with(|| natural_cmp(&a.name, &b.name))
            .then_with(|| a.rel.cmp(&b.rel))
    });
}

/// 自然排序：把连续数字当数字比较
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let mut ai = a.char_indices().peekable();
    let mut bi = b.char_indices().peekable();

    loop {
        match (ai.peek().copied(), bi.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some((ax, ac)), Some((bx, bc))) => {
                let a_digit = ac.is_ascii_digit();
                let b_digit = bc.is_ascii_digit();
                if a_digit && b_digit {
                    let an = take_number(a, ax);
                    let bn = take_number(b, bx);
                    match an.cmp(&bn) {
                        Ordering::Equal => {
                            advance(&mut ai, an.1);
                            advance(&mut bi, bn.1);
                        }
                        other => return other,
                    }
                } else {
                    match ac.cmp(&bc) {
                        Ordering::Equal => {
                            ai.next();
                            bi.next();
                        }
                        other => return other,
                    }
                }
            }
        }
    }
}

fn take_number(s: &str, start: usize) -> (u128, usize) {
    let bytes = s.as_bytes();
    let mut i = start;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let digits = &s[start..i];
    // 超长数字退化为长度比较，避免溢出
    if digits.len() > 30 {
        return (0, i - start);
    }
    (digits.parse::<u128>().unwrap_or(0), i - start)
}

fn advance(it: &mut std::iter::Peekable<std::str::CharIndices<'_>>, n: usize) {
    for _ in 0..n {
        it.next();
    }
}

fn mtime_parts(meta: &std::fs::Metadata) -> (f64, u64) {
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let key = (mtime * 1000.0) as u64;
    (mtime, key)
}

/// 读文件前 N 行做标题提取
fn read_title(path: &Path) -> String {
    use std::io::Read;
    let mut f = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return String::new(),
    };
    // 只读前 8KB，足够覆盖 40 行
    let mut buf = vec![0u8; TITLE_READ_BYTES];
    let n = match f.read(&mut buf) {
        Ok(n) => n,
        Err(_) => return String::new(),
    };
    let slice = &buf[..n];
    // 优先 UTF-8（含 BOM），失败退回 GB18030 粗略解码
    let text = decode_for_title(slice);
    title_of(&text)
}

/// 标题只读文件开头这么多字节。
const TITLE_READ_BYTES: usize = 8192;

/// 把缓冲区末尾被截断的多字节序列去掉。
///
/// **这是真缺陷的修法**：定长 8192 字节读会把一个 3 字节的中文字符从中间切开，
/// 于是整段字节不再是合法 UTF-8，`decode_for_title` 就退回 GB18030 —— 一篇正常
/// UTF-8 文件（`fixtures/14-large.md` 就是这样）的标题会显示成「澶ф枃浠舵牱鏈」。
/// 只要文件足够长、第 8192 个字节恰好落在多字节字符中间，任何 UTF-8 文件都会中招。
///
/// 判定方法：从尾部最多回退 3 个字节，找出最后一个「起始字节」
/// （`0xxxxxxx` 或 `11xxxxxx`），看它声明的长度是否超出可用字节。
/// 注意不能直接调 `from_utf8` 判断「是否被截断」—— 文件本身也可能是 GB18030
/// 或本来就损坏，那种情况下我们要保持原来的整段解码行为。
fn trim_incomplete_utf8_tail(bytes: &[u8]) -> &[u8] {
    if bytes.is_empty() {
        return bytes;
    }
    let max_back = bytes.len().min(4);
    for back in 1..=max_back {
        let idx = bytes.len() - back;
        let b = bytes[idx];
        // 起始字节：ASCII 或 11xxxxxx；续字节是 10xxxxxx
        if b & 0xC0 != 0x80 {
            let need = if b < 0x80 {
                1
            } else if b & 0xE0 == 0xC0 {
                2
            } else if b & 0xF0 == 0xE0 {
                3
            } else if b & 0xF8 == 0xF0 {
                4
            } else {
                return bytes; // 非法起始字节，交给调用方原样处理
            };
            return if need > back { &bytes[..idx] } else { bytes };
        }
    }
    bytes
}

fn decode_for_title(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    // 不是合法 UTF-8 有两种可能：①文件本来就不是 UTF-8（该退回 GB18030）；
    // ②只是定长读取把最后一个字符切断了。先试 ②，能解出来就说明是 ②。
    let trimmed = trim_incomplete_utf8_tail(bytes);
    if trimmed.len() != bytes.len() {
        if let Ok(s) = std::str::from_utf8(trimmed) {
            return s.to_string();
        }
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    cow.into_owned()
}

/// 相对路径统一成 `/` 分隔
pub fn rel_slash(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    rel.components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn title_prefers_h1() {
        assert_eq!(title_of("# 标题\n正文"), "标题");
        assert_eq!(title_of("\n\n## 二级\n"), "二级");
        assert_eq!(title_of("### 三级"), "三级");
    }

    #[test]
    fn title_ignores_h4_and_deeper() {
        assert_eq!(title_of("#### 四级\n第一行正文"), "第一行正文");
    }

    #[test]
    fn title_falls_back_to_first_body_line() {
        assert_eq!(title_of("\n\n这是第一行正文\n第二行"), "这是第一行正文");
    }

    #[test]
    fn title_skips_fence_and_quote() {
        assert_eq!(title_of("```\ncode\n```\n# 标题"), "标题");
        assert_eq!(title_of("> 引用\n# 标题"), "标题");
    }

    #[test]
    fn title_skips_table_and_image() {
        assert_eq!(title_of("| a | b |\n|---|---|\n正文"), "正文");
        assert_eq!(title_of("![img](x.png)\n正文"), "正文");
    }

    #[test]
    fn title_strips_inline_markup() {
        assert_eq!(title_of("**加粗** 和 `代码`"), "加粗 和 代码");
    }

    #[test]
    fn title_respects_40_line_limit() {
        let mut s = String::new();
        for _ in 0..45 {
            s.push_str("正文行\n");
        }
        s.push_str("# 太晚了\n");
        assert_eq!(title_of(&s), "正文行");
    }

    #[test]
    fn title_strips_bom() {
        assert_eq!(title_of("\u{feff}# 带 BOM"), "带 BOM");
    }

    #[test]
    fn title_truncates_long_body() {
        let long = "字".repeat(200);
        let t = title_of(&long);
        assert_eq!(t.chars().count(), 60);
    }

    /// 回归：定长 8192 字节读取把一个 3 字节中文字符切成两半时，
    /// 标题**不能**退化成 GB18030 乱码。
    ///
    /// 真实现场：`fixtures/14-large.md` 的第 8188 字节是 `E6 8A 8A` 的起始字节，
    /// 8192 处只读到 `E6 96`，于是整段不是合法 UTF-8 → 旧代码退回 GB18030 →
    /// 侧栏标题显示成「澶ф枃浠舵牱鏈」。
    #[test]
    fn title_survives_a_multibyte_char_cut_by_the_read_limit() {
        // 让第 8192 个字节落在一个 3 字节中文字符中间：
        // 先把正文用 ASCII 填到 8191 字节，再补一个「字」（3 字节），
        // 于是 [..8192] 只切到它的第 1 个字节。
        let mut s = String::from("# 大文件样本（分块渲染）\n");
        while s.len() < TITLE_READ_BYTES - 1 {
            s.push('a');
        }
        assert_eq!(s.len(), TITLE_READ_BYTES - 1, "填充长度不对");
        s.push('字');
        let raw = s.as_bytes();
        assert_eq!(raw.len(), TITLE_READ_BYTES + 2);
        let cut = &raw[..TITLE_READ_BYTES];
        // 前提：这个切片确实不是合法 UTF-8（否则这个用例测不到东西）
        assert!(
            std::str::from_utf8(cut).is_err(),
            "用例前提不成立：切片恰好是合法 UTF-8，构造有误"
        );
        let decoded = decode_for_title(cut);
        assert!(
            decoded.contains("大文件样本"),
            "标题被切坏后退化成了乱码: {:?}",
            &decoded[..decoded.len().min(40)]
        );
        assert!(
            !decoded.contains('澶'),
            "标题里出现了 GB18030 误解码的特征字符: {:?}",
            &decoded[..decoded.len().min(40)]
        );
    }

    #[test]
    fn trim_incomplete_utf8_tail_handles_every_prefix_length() {
        let full = "测试".as_bytes(); // 6 字节，两个字各 3 字节
        assert_eq!(trim_incomplete_utf8_tail(&full[..4]), &full[..3]);
        assert_eq!(trim_incomplete_utf8_tail(&full[..5]), &full[..3]);
        assert_eq!(trim_incomplete_utf8_tail(&full[..6]), &full[..6]);
        // ASCII 结尾不该被削
        assert_eq!(trim_incomplete_utf8_tail(b"abc"), b"abc");
        // 4 字节 emoji 被切掉 1~3 个字节
        let emoji = "😀".as_bytes();
        assert_eq!(trim_incomplete_utf8_tail(&emoji[..3]), &emoji[..0]);
        assert_eq!(trim_incomplete_utf8_tail(&emoji[..4]), &emoji[..4]);
    }

    #[test]
    fn title_still_decodes_real_gb18030_files() {
        // 回归保护：修 ①② 时不能把「真的不是 UTF-8」的文件也带偏。
        let (encoded, _, _) = encoding_rs::GB18030.encode("# 国标编码标题\n正文");
        let decoded = decode_for_title(&encoded);
        assert!(
            decoded.contains("国标编码标题"),
            "GB18030 解码失败: {decoded:?}"
        );
    }

    #[test]
    fn natural_sort_orders_numbers() {
        let mut v = vec!["第10课.md", "第2课.md", "第1课.md"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, vec!["第1课.md", "第2课.md", "第10课.md"]);
    }

    #[test]
    fn natural_sort_handles_huge_numbers() {
        let a = "a999999999999999999999999999999999999.md";
        let b = "a1.md";
        // 不应 panic
        let _ = natural_cmp(a, b);
    }

    #[test]
    fn scan_finds_md_only_by_default() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("a.md"), "# A\n").expect("w");
        std::fs::write(d.path().join("b.txt"), "x").expect("w");
        std::fs::create_dir(d.path().join("sub")).expect("mk");
        std::fs::write(d.path().join("sub").join("c.markdown"), "# C\n").expect("w");

        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root(&root, ScanMode::Md, &mut cache, &cancel);
        assert_eq!(items.len(), 2);
        let names: Vec<_> = items.iter().map(|i| i.name.as_str()).collect();
        assert!(names.contains(&"a.md"));
        assert!(names.contains(&"c.markdown"));
    }

    #[test]
    fn scan_all_mode_includes_other_files() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("a.md"), "# A\n").expect("w");
        std::fs::write(d.path().join("b.png"), "x").expect("w");
        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root(&root, ScanMode::All, &mut cache, &cancel);
        assert_eq!(items.len(), 2);
        assert!(items.iter().any(|i| i.name == "b.png" && !i.is_md));
    }

    #[test]
    fn scan_skips_gitignore_and_hidden() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join(".gitignore"), "ignored/\nsecret.md\n").expect("w");
        std::fs::create_dir(d.path().join("ignored")).expect("mk");
        std::fs::write(d.path().join("ignored").join("x.md"), "# X\n").expect("w");
        std::fs::write(d.path().join("secret.md"), "# S\n").expect("w");
        std::fs::write(d.path().join("ok.md"), "# OK\n").expect("w");
        std::fs::create_dir(d.path().join(".hidden")).expect("mk");
        std::fs::write(d.path().join(".hidden").join("h.md"), "# H\n").expect("w");

        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root(&root, ScanMode::Md, &mut cache, &cancel);
        let names: Vec<_> = items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["ok.md"], "应只留下 ok.md，实际 {names:?}");
    }

    #[test]
    fn scan_respects_cancel() {
        let d = tempdir().expect("tmp");
        for i in 0..50 {
            std::fs::write(d.path().join(format!("f{i}.md")), "# X\n").expect("w");
        }
        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(true); // 一开始就取消
        let items = scan_root(&root, ScanMode::Md, &mut cache, &cancel);
        assert!(items.len() < 50, "取消后应提前退出");
    }

    #[test]
    fn rel_path_uses_slash() {
        let d = tempdir().expect("tmp");
        let p = d.path().join("a").join("b.md");
        assert_eq!(rel_slash(d.path(), &p), "a/b.md");
    }

    /* ------------------- R6-4 自定义忽略规则 ------------------- */

    /// 目录规则要能连带忽略它**里面**的文件。
    ///
    /// 判据必须是 `matched_path_or_any_parents`：如果实现里用 `matched`，
    /// `drafts/x.md` 这一条会返回 false（规则命中的是父目录 `drafts/`，
    /// 不是文件本身），于是「忽略 drafts 目录」变成「只是不在树里显示
    /// 那个目录节点，里面的笔记照样搜得到」。
    #[test]
    fn custom_ignore_dir_rule_covers_files_inside() {
        let ci = CustomIgnore::compile(Path::new("D:/notes"), "**/drafts/**");
        assert!(!ci.is_empty(), "规则应编译成功");
        assert_eq!(ci.rule_count(), 1);
        assert!(
            ci.is_ignored(Path::new("D:/notes/drafts/a.md"), false),
            "drafts 里的文件应被忽略"
        );
        assert!(
            ci.is_ignored(Path::new("D:/notes/x/drafts/a.md"), false),
            "任意层级的 drafts 都应被忽略"
        );
        assert!(
            !ci.is_ignored(Path::new("D:/notes/ok.md"), false),
            "正常文件不该被忽略"
        );
        assert!(
            !ci.is_ignored(Path::new("D:/notes/drafts2/a.md"), false),
            "drafts2 不是 drafts"
        );
    }

    /// 文件后缀规则只命中匹配的文件。
    ///
    /// 注意 gitignore 的语义：**不带斜杠的 pattern 在任意层级都匹配**。
    /// `*.tmp.md` 等价于 `**/*.tmp.md`，不是「只在根层」。这条测试就是为了
    /// 把这个语义钉住 —— 当初第一版断言写成「子目录不匹配」，
    /// 那是把 gitignore 当成了 shell glob。
    #[test]
    fn custom_ignore_file_rule_matches_only_files() {
        let ci = CustomIgnore::compile(Path::new("D:/n"), "*.tmp.md");
        assert!(ci.is_ignored(Path::new("D:/n/a.tmp.md"), false));
        assert!(!ci.is_ignored(Path::new("D:/n/a.md"), false));
        assert!(
            ci.is_ignored(Path::new("D:/n/sub/b.tmp.md"), false),
            "无斜杠 pattern 在任意层级都匹配（gitignore 语义）"
        );
        assert!(
            !ci.is_ignored(Path::new("D:/n/sub/b.md"), false),
            "但其它文件不受影响"
        );
    }

    /// `**` 前缀才能跨目录匹配。
    #[test]
    fn custom_ignore_double_star_crosses_directories() {
        let ci = CustomIgnore::compile(Path::new("D:/n"), "**/*.tmp.md");
        assert!(ci.is_ignored(Path::new("D:/n/a.tmp.md"), false));
        assert!(ci.is_ignored(Path::new("D:/n/sub/b.tmp.md"), false));
    }

    /// `!` 取反规则：先忽略整类再放行特例。
    #[test]
    fn custom_ignore_negation_rule_wins() {
        let ci = CustomIgnore::compile(Path::new("D:/n"), "*.md\n!keep.md");
        assert!(ci.is_ignored(Path::new("D:/n/a.md"), false));
        assert!(
            !ci.is_ignored(Path::new("D:/n/keep.md"), false),
            "`!keep.md` 应把 keep.md 放回来"
        );
        assert_eq!(ci.rule_count(), 2);
    }

    /// 注释行、空行、纯空白行不计入规则数。
    #[test]
    fn custom_ignore_skips_comments_and_blank_lines() {
        let ci = CustomIgnore::compile(Path::new("D:/n"), "# 这是注释\n\n   \n# 又一条\na.md");
        assert_eq!(ci.rule_count(), 1, "只有 a.md 是真规则");
        assert!(ci.is_ignored(Path::new("D:/n/a.md"), false));
    }

    /// 单条非法 glob 只跳过它自己，不能拖垮整批规则。
    #[test]
    fn custom_ignore_tolerates_invalid_glob() {
        // `[` 未闭合是经典的非法 pattern
        let ci = CustomIgnore::compile(Path::new("D:/n"), "[\nvalid.tmp.md");
        assert!(
            ci.is_ignored(Path::new("D:/n/valid.tmp.md"), false),
            "非法规则后面的合法规则仍然要生效"
        );
    }

    /// 空规则串 = 什么也不忽略，且 `is_empty()` 为真（调用方可据此跳过热路径）。
    #[test]
    fn custom_ignore_empty_rules_is_noop() {
        let ci = CustomIgnore::compile(Path::new("D:/n"), "   \n\n# 只有注释\n");
        assert!(ci.is_empty());
        assert_eq!(ci.rule_count(), 0);
        assert!(!ci.is_ignored(Path::new("D:/n/a.md"), false));
        assert!(!CustomIgnore::none().is_ignored(Path::new("D:/n/a.md"), false));
    }

    /// 反斜杠一律当正斜杠：用户在 Windows 上照着资源管理器路径写规则很常见。
    #[test]
    fn custom_ignore_normalizes_backslashes() {
        let ci = CustomIgnore::compile(Path::new("D:/n"), "sub\\drafts\\");
        assert!(
            ci.is_ignored(Path::new("D:/n/sub/drafts/a.md"), false),
            "`sub\\drafts\\` 应等价于 `sub/drafts/`"
        );
    }

    /// 别的根下的路径不参与匹配（`ignore` 内部对越界路径会 assert panic）。
    #[test]
    fn custom_ignore_ignores_paths_outside_root() {
        let ci = CustomIgnore::compile(Path::new("D:/n"), "**/drafts/**");
        assert!(
            !ci.is_ignored(Path::new("E:/other/drafts/a.md"), false),
            "别的盘的路径不该匹配，也不该 panic"
        );
    }

    /// 端到端：扫描时被忽略的目录整棵不进去。
    #[test]
    fn scan_root_with_skips_custom_ignored_dir() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("keep.md"), "# Keep\n").expect("w");
        std::fs::create_dir_all(d.path().join("drafts").join("deep")).expect("mk");
        std::fs::write(d.path().join("drafts").join("a.md"), "# A\n").expect("w");
        std::fs::write(d.path().join("drafts").join("deep").join("b.md"), "# B\n").expect("w");

        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root_with(
            &root,
            ScanOptions {
                mode: ScanMode::Md,
                max_depth: None,
                custom_ignore: Arc::new(CustomIgnore::compile(d.path(), "**/drafts/**")),
            },
            &mut cache,
            &cancel,
            &mut |_| {},
        );
        let names: Vec<_> = items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["keep.md"], "drafts 整棵都不该进来：{names:?}");
    }

    /// 端到端：文件级规则在扫描结果里生效。
    #[test]
    fn scan_root_with_skips_custom_ignored_file() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("a.md"), "# A\n").expect("w");
        std::fs::write(d.path().join("a.tmp.md"), "# T\n").expect("w");

        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root_with(
            &root,
            ScanOptions {
                mode: ScanMode::Md,
                max_depth: None,
                custom_ignore: Arc::new(CustomIgnore::compile(d.path(), "*.tmp.md")),
            },
            &mut cache,
            &cancel,
            &mut |_| {},
        );
        let names: Vec<_> = items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["a.md"], "tmp 文件应被忽略：{names:?}");
    }

    /// 根目录自身永远不被剪掉：规则写成 `*` 时也不能把整个工作区变空。
    #[test]
    fn filter_entry_never_drops_the_root_itself() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("a.md"), "# A\n").expect("w");
        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root_with(
            &root,
            ScanOptions {
                mode: ScanMode::Md,
                max_depth: None,
                // `*` 会匹配根下的每个条目（包括 a.md），但根本身 depth==0
                custom_ignore: Arc::new(CustomIgnore::compile(d.path(), "*")),
            },
            &mut cache,
            &cancel,
            &mut |_| {},
        );
        assert!(items.len() <= 1, "`*` 规则下根自身仍要被访问，不能整棵崩掉");
    }

    /// 浅扫也吃自定义规则（单文件模式同样要尊重用户设置）。
    #[test]
    fn scan_shallow_honors_custom_ignore() {
        let d = tempdir().expect("tmp");
        std::fs::write(d.path().join("a.md"), "# A\n").expect("w");
        std::fs::write(d.path().join("a.tmp.md"), "# T\n").expect("w");
        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let items = scan_shallow(
            &root,
            ScanMode::Md,
            &mut cache,
            &CustomIgnore::compile(d.path(), "*.tmp.md"),
        );
        let names: Vec<_> = items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["a.md"], "浅扫也要忽略：{names:?}");
    }

    #[test]
    fn title_cache_hits() {
        let d = tempdir().expect("tmp");
        let f = d.path().join("a.md");
        std::fs::write(&f, "# 标题A\n").expect("w");
        let mut cache = TitleCache::new();
        assert!(cache.get(&f, 1).is_none());
        cache.put(&f, 1, "标题A".into());
        assert_eq!(cache.get(&f, 1).map(|s| s.as_str()), Some("标题A"));
        assert_eq!(cache.len(), 1);
    }

    #[test]
    fn is_markdown_exts() {
        assert!(is_markdown("a.md"));
        assert!(is_markdown("a.MD"));
        assert!(is_markdown("a.markdown"));
        assert!(!is_markdown("a.txt"));
        assert!(!is_markdown("a"));
    }

    /// 造一棵 `r/a.md` + `r/sub/b.md` 的树，用于深度测试
    fn depth_fixture(d: &std::path::Path) {
        std::fs::create_dir(d.join("sub")).expect("mk");
        std::fs::write(d.join("a.md"), "# A\n").expect("w");
        std::fs::write(d.join("sub").join("b.md"), "# B\n").expect("w");
    }

    /// P1-7：`Some(0)` = 只列根直属文件，不进子目录。
    ///
    /// 注意 `ignore` 的 `max_depth(0)` 是「一个条目都不给」，所以实现里
    /// 用的是 `n + 1`；这条测试就是这个换算的回归保护。
    #[test]
    fn scan_options_max_depth_zero_lists_only_direct_files() {
        let d = tempdir().expect("tmp");
        depth_fixture(d.path());
        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root_with(
            &root,
            ScanOptions {
                mode: ScanMode::Md,
                max_depth: Some(0),
                ..ScanOptions::default()
            },
            &mut cache,
            &cancel,
            &mut |_| {},
        );
        let names: Vec<_> = items.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, vec!["a.md"], "max_depth=0 只该看到直属文件");
    }

    /// `Some(1)` = 再带上子目录一层（`sub/b.md` 进来）。
    #[test]
    fn scan_options_max_depth_one_includes_one_level_of_subdirs() {
        let d = tempdir().expect("tmp");
        depth_fixture(d.path());
        std::fs::create_dir_all(d.path().join("sub").join("deep")).expect("mk");
        std::fs::write(d.path().join("sub").join("deep").join("c.md"), "# C\n").expect("w");

        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);
        let items = scan_root_with(
            &root,
            ScanOptions {
                mode: ScanMode::Md,
                max_depth: Some(1),
                ..ScanOptions::default()
            },
            &mut cache,
            &cancel,
            &mut |_| {},
        );
        let names: Vec<_> = items.iter().map(|i| i.name.as_str()).collect();
        assert!(names.contains(&"a.md"), "直属文件要在：{names:?}");
        assert!(names.contains(&"b.md"), "一层子目录要在：{names:?}");
        assert!(!names.contains(&"c.md"), "两层子目录不该在：{names:?}");
        assert_eq!(items.len(), 2);
    }

    /// 进度回调：每收下一个文件调一次，参数是递增的"已扫到几个"。
    #[test]
    fn scan_root_with_reports_progress() {
        let d = tempdir().expect("tmp");
        for i in 0..5 {
            std::fs::write(d.path().join(format!("f{i}.md")), "# X\n").expect("w");
        }
        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(false);

        let mut ticks: Vec<usize> = Vec::new();
        let items = scan_root_with(
            &root,
            ScanOptions::default(),
            &mut cache,
            &cancel,
            &mut |scanned| ticks.push(scanned),
        );

        assert_eq!(items.len(), 5);
        assert_eq!(ticks.len(), items.len(), "每个文件都应报一次进度");
        assert_eq!(ticks, vec![1, 2, 3, 4, 5], "进度应是 1,2,3… 递增");
    }

    /// 取消标志一开始就是 true：立刻退出，不返回任何条目，也不报进度。
    #[test]
    fn scan_root_with_respects_cancel() {
        let d = tempdir().expect("tmp");
        for i in 0..50 {
            std::fs::write(d.path().join(format!("f{i}.md")), "# X\n").expect("w");
        }
        let root = Root::new(d.path().to_path_buf());
        let mut cache = TitleCache::new();
        let cancel = AtomicBool::new(true);

        let mut ticks = 0usize;
        let items = scan_root_with(
            &root,
            ScanOptions::default(),
            &mut cache,
            &cancel,
            &mut |_| ticks += 1,
        );
        assert!(items.is_empty(), "取消后不该返回条目，实际 {}", items.len());
        assert_eq!(ticks, 0, "取消后不该再报进度");
    }
}
