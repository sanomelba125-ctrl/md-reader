//! 全文搜索索引（架构文档 §4.2 `search`）。
//!
//! 设计：
//! * 每个根目录一份内存索引：小写行（用于匹配）+ 出链关系；
//! * 命中行的**原文**不再常驻内存（第三轮审计 P2-4 ⑥），需要时按行号回读文件；
//! * 查询支持多词 AND、正则、全词匹配、范围限定；
//! * 性能目标：5000 个文件 / 50MB 文本下单次查询 < 200ms；
//! * 提供反向链接反查（N10 用）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 单个文件参与索引的最大字节数（第三轮审计 P2-4 ⑥）。
///
/// 超过这个体量的文件只索引前 2 MB 并打上 [`IndexedFile::truncated`] 标记：
/// 一个 200 MB 的日志/剪贴板文件足以把整个进程的内存翻几倍，而用户
/// 在写 markdown 笔记时几乎不可能在 2 MB 之后还需要全文搜索。
/// 截断而不是跳过，是因为「前 2 MB 能搜到」比「这个文件完全搜不到」有用。
pub const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;

/// 命中行原文在回读文件时最多读这么多（避免为一个片段去解码超大文件）。
const SNIPPET_READ_LIMIT: usize = 8 * 1024 * 1024;

/// 单个文件在索引里的形态
#[derive(Debug, Clone)]
pub struct IndexedFile {
    pub path: PathBuf,
    /// 相对根目录的路径（/ 分隔）
    pub rel: String,
    pub name: String,
    pub title: String,
    /// 小写行（用于匹配）。
    ///
    /// 第三轮审计 P2-4 ⑥：这里原来还有一份 `lines: Vec<String>` 存原文行，
    /// 同时常驻 `lines + lower` 两份，常驻内存约为文件文本的 2–3 倍
    /// （中文 UTF-8 三字节 + `to_lowercase` 的额外分配）。
    /// 现在只留 `lower`，命中行的原文在出结果时按行号回读文件
    /// （见 [`IndexedFile::snippets`]），失败则退回小写行。
    pub lower: Vec<String>,
    /// 出链：其他 md 的相对路径
    pub outlinks: Vec<OutLink>,
    pub mtime: f64,
    /// 是否因为超过 [`MAX_INDEX_BYTES`] 而被截断（P2-4 ⑥）
    pub truncated: bool,
}

/// 一条出链
#[derive(Debug, Clone)]
pub struct OutLink {
    /// 目标相对路径（已解析成 root 下的相对路径）
    pub target: String,
    /// 出现在第几行（0 基）
    pub line: usize,
    /// `md` 普通链接 / `wiki` [[双链]]
    pub kind: LinkKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkKind {
    Md,
    Wiki,
}

/// 搜索范围
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SearchScope {
    /// 整个工作区（所有根）
    Workspace,
    /// 当前根目录
    Root,
    /// 当前文件
    File,
}

/// 搜索选项
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    #[serde(default)]
    pub regex: bool,
    /// 全词匹配（对中文意义有限，对英文有用）
    #[serde(default)]
    pub whole_word: bool,
    /// 最大返回文件数
    #[serde(default)]
    pub limit: Option<usize>,
    /// 最大每文件命中数
    #[serde(default)]
    pub per_file: Option<usize>,
}

/// 一条命中
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    /// 1 基行号
    pub line: usize,
    pub text: String,
    /// 命中字符区间（供前端高亮），[start, end) 的字节位置
    pub ranges: Vec<[usize; 2]>,
}

/// 命中文件
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHits {
    pub path: String,
    pub rel: String,
    pub name: String,
    pub title: String,
    pub name_hit: bool,
    pub count: usize,
    pub hits: Vec<SearchHit>,
}

/// 搜索结果
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub q: String,
    pub total: usize,
    pub truncated: bool,
    pub files: Vec<FileHits>,
    /// 拆分后的检索词（供前端高亮）
    pub terms: Vec<String>,
}

pub const DEFAULT_LIMIT: usize = 200;
const DEFAULT_PER_FILE: usize = 50;

/// 索引容器（每根一份）
#[derive(Debug, Default)]
pub struct SearchIndex {
    files: Vec<IndexedFile>,
    /// rel -> 下标
    by_rel: HashMap<String, usize>,
    /// 上次构建的耗时（调试用）
    pub last_build_ms: f64,
}

impl SearchIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.files.len()
    }

    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    pub fn clear(&mut self) {
        self.files.clear();
        self.by_rel.clear();
    }

    /// 整体重建索引
    pub fn build(&mut self, entries: Vec<(PathBuf, String, String, String, f64, String)>) {
        let t0 = std::time::Instant::now();
        self.clear();
        for (path, rel, name, title, mtime, content) in entries {
            let idx = self.files.len();
            self.by_rel.insert(rel.clone(), idx);
            self.files
                .push(make_indexed_file(path, rel, name, title, mtime, &content));
        }
        self.last_build_ms = t0.elapsed().as_secs_f64() * 1000.0;
    }

    /// 单文件增量更新（文件被修改时）
    pub fn upsert(
        &mut self,
        path: PathBuf,
        rel: String,
        name: String,
        title: String,
        mtime: f64,
        content: String,
    ) {
        let entry = make_indexed_file(path, rel, name, title, mtime, &content);

        if let Some(&i) = self.by_rel.get(&entry.rel) {
            if let Some(slot) = self.files.get_mut(i) {
                *slot = entry;
                return;
            }
        }
        let i = self.files.len();
        self.by_rel.insert(entry.rel.clone(), i);
        self.files.push(entry);
    }

    /// 从磁盘读一个文件并增量更新索引（watcher 推送路径专用）。
    ///
    /// 第三轮审计 P2-4 ⑥ / P1-4 ④：文件新增或修改后，搜索索引必须**立刻**
    /// 跟上，否则用户新建的文件要等 30s TTL 过期才搜得到（`ensure_index`
    /// 的兜底重建）。这里把「读文件 + 解码 + 推导标题 + upsert」收成一步，
    /// 让 watcher 推送线程只需要拿路径调用它。
    ///
    /// 返回 `false` 表示文件读不出来（刚被删、没权限、不是 md）——
    /// 调用方据此决定是否退化成 [`Self::remove_file`]。
    pub fn upsert_file(&mut self, path: &Path, rel: &str, mtime: f64) -> bool {
        let bytes = match std::fs::read(path) {
            Ok(b) => b,
            Err(_) => return false,
        };
        let decoded = crate::doc_io::decode(&bytes);
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| rel.rsplit('/').next().unwrap_or(rel).to_string());
        let title = crate::scanner::title_of(&decoded.text);
        self.upsert(
            path.to_path_buf(),
            rel.to_string(),
            name,
            title,
            mtime,
            decoded.text,
        );
        true
    }

    /// 从索引里移除一个文件（watcher 推送路径专用）。
    ///
    /// 返回 `true` 表示原本在索引里、这次真的移除了。与 [`Self::remove`]
    /// 的区别只是返回值语义（审计 P1-4 ④ 要求能判断"是否需要通知前端"）。
    pub fn remove_file(&mut self, rel: &str) -> bool {
        if self.by_rel.contains_key(rel) {
            self.remove(rel);
            true
        } else {
            false
        }
    }

    /// 删除文件
    pub fn remove(&mut self, rel: &str) {
        if let Some(i) = self.by_rel.remove(rel) {
            self.files.remove(i);
            // 下标全变了，重建映射
            self.by_rel.clear();
            for (idx, f) in self.files.iter().enumerate() {
                self.by_rel.insert(f.rel.clone(), idx);
            }
        }
    }

    /// 执行搜索
    pub fn query(
        &self,
        q: &str,
        opts: &SearchOptions,
        scope: SearchScope,
        current: Option<&str>,
    ) -> SearchResult {
        let q = q.trim().to_string();
        if q.is_empty() {
            return SearchResult {
                q,
                total: 0,
                truncated: false,
                files: Vec::new(),
                terms: Vec::new(),
            };
        }

        let limit = opts.limit.unwrap_or(DEFAULT_LIMIT);
        let per_file = opts.per_file.unwrap_or(DEFAULT_PER_FILE);

        // 构造匹配器
        let matcher = match build_matcher(&q, opts) {
            Ok(m) => m,
            Err(e) => {
                return SearchResult {
                    q,
                    total: 0,
                    truncated: false,
                    files: Vec::new(),
                    terms: vec![format!("正则不合法：{e}")],
                }
            }
        };

        let mut out: Vec<FileHits> = Vec::new();
        // 与 `out` 一一对应的「待回读原文的命中行」。
        //
        // 第三轮审计 P0-4：旧实现在**遍历时**就调 `IndexedFile::snippets()`
        // 回读原文，也就是每命中一个文件就把整篇重新打开、解码一遍。
        // 宽命中查询（「要点一」在 5000 篇里都有）付出 5000 次 `open` +
        // `decode`（54 MB 语料读满一遍），可结果集随后被 `limit`
        // （默认 `DEFAULT_LIMIT = 200`）截掉 96% —— 4800 次读盘全白干。
        // 实测 release 下宽命中 2020ms，而唯一词查询（不读盘）只有 59ms。
        //
        // 现在先只记行号与区间，等排序 + 截断之后再给**活着的那批**文件
        // 回读原文。默认路径下读盘次数从 5000 降到 200。
        let mut pending: Vec<Vec<(usize, Vec<[usize; 2]>)>> = Vec::new();
        // `out[k]` 来自 `self.files[owner[k]]`，用于截断后回读。
        let mut owner: Vec<usize> = Vec::new();
        let mut total = 0usize;

        for (fi, f) in self.files.iter().enumerate() {
            if scope == SearchScope::File {
                // `current` 可能是绝对路径（前端传的），也可能是相对路径（老测试传的）。
                // 只比 f.rel 会让绝对路径永远匹配不上，导致「当前文件内搜索」返回空。
                let want = match current {
                    Some(c) => c,
                    None => continue,
                };
                // 第三轮审计 P0-2：Windows 路径大小写不敏感。用户从资源管理器
                // 双击进来是 `D:\notes\README.md`，索引里存的是扫描时拿到的
                // `d:\Notes\readme.md` 原样字符 —— 逐字节比就永远不等，
                // 「在当前文件内搜索」直接返回空结果。两边统一小写再比。
                let want_norm = want.replace('\\', "/").to_lowercase();
                let rel_norm = f.rel.replace('\\', "/").to_lowercase();
                let path_norm = f.path.to_string_lossy().replace('\\', "/").to_lowercase();
                let hit_self = rel_norm == want_norm
                    || path_norm == want_norm
                    || path_norm.ends_with(&format!("/{want_norm}"))
                    || rel_norm.ends_with(&format!("/{want_norm}"));
                if !hit_self {
                    continue;
                }
            }

            let name_hit =
                matcher.matches(&f.name.to_lowercase()) || matcher.matches(&f.title.to_lowercase());

            // 第三轮审计 P2-4 ⑥：索引里不再常驻原文行，先只记下命中行号与区间，
            // 再对这个文件**一次性**回读原文取片段（每个命中文件最多读一遍盘）。
            let mut matched: Vec<(usize, Vec<[usize; 2]>)> = Vec::new();
            for (i, line) in f.lower.iter().enumerate() {
                if let Some(ranges) = matcher.find_ranges(line) {
                    matched.push((i, ranges));
                    if matched.len() >= per_file {
                        break;
                    }
                }
            }

            if matched.is_empty() && !name_hit {
                continue;
            }

            // `text` 先留空，等截断之后再补（见上面 `pending` 的注释）。
            let hits: Vec<SearchHit> = matched
                .iter()
                .map(|(i, ranges)| SearchHit {
                    line: i + 1,
                    text: String::new(),
                    ranges: ranges.clone(),
                })
                .collect();

            total += hits.len();
            out.push(FileHits {
                // P1-2：与 FileEntryView / DocRead / 数据库键统一成「正斜杠 + 大写盘符」。
                // 前端拿这个 path 去 openDoc()，回来还要和 files[i].path 比对。
                path: crate::path_guard::display_path(&f.path),
                rel: f.rel.clone(),
                name: f.name.clone(),
                title: f.title.clone(),
                name_hit,
                count: hits.len(),
                hits,
            });
            pending.push(matched);
            owner.push(fi);
        }

        // 排序：文件名命中的在前，其次按命中数降序。
        //
        // 对**下标**排序而不是对 `out` 本身排序，是因为 `pending`/`owner` 按下标
        // 与 `out` 对齐 —— 三个 vec 一起搬比给 `FileHits` 塞临时字段干净。
        // `rel` 兜底保证是全序，稳定与非稳定排序结果一致。
        let mut order: Vec<usize> = (0..out.len()).collect();
        order.sort_by(|&a, &b| {
            let (x, y) = (&out[a], &out[b]);
            y.name_hit
                .cmp(&x.name_hit)
                .then_with(|| y.count.cmp(&x.count))
                .then_with(|| x.rel.cmp(&y.rel))
        });

        let truncated = order.len() > limit;
        order.truncate(limit);

        // 到这里 `order` 就是最终要返回的那批文件（默认最多 200 个），
        // 只给它们回读原文取命中行片段。
        let mut files: Vec<FileHits> = Vec::with_capacity(order.len());
        for &oi in &order {
            let want: Vec<usize> = pending[oi].iter().map(|(i, _)| *i).collect();
            let snippets = self.files[owner[oi]].snippets(&want);
            let mut fh = out[oi].clone();
            for h in &mut fh.hits {
                let i = h.line - 1;
                h.text = snippets
                    .get(&i)
                    .map(|s| s.chars().take(400).collect::<String>())
                    .unwrap_or_default();
            }
            files.push(fh);
        }

        SearchResult {
            q,
            total,
            truncated,
            files,
            terms: matcher.terms(),
        }
    }

    /// 反向链接：谁链接到了 `target_rel`
    ///
    /// 匹配规则（架构文档 N04 / N10）：
    /// * 普通 md 链接：直接用解析后的相对路径比对；
    /// * wiki 双链：**按文件名解析**，所以 `[[b]]`、`[[b.md]]`、
    ///   `[[notes/b]]` 都能指到 `notes/b.md`。
    pub fn backlinks(&self, target_rel: &str) -> Vec<BacklinkRef> {
        let target_name = target_rel.rsplit('/').next().unwrap_or(target_rel);

        let mut out = Vec::new();
        for f in &self.files {
            if f.rel == target_rel {
                continue;
            }
            for link in &f.outlinks {
                let hit = match link.kind {
                    LinkKind::Md => link.target == target_rel,
                    LinkKind::Wiki => wiki_resolves_to(&link.target, target_rel, target_name),
                };
                if !hit {
                    continue;
                }
                // 第三轮审计 P2-4 ⑥：原文行不在索引里，按行号回读（单个文件可能有多条反链，
                // 用 snippets 一次读盘取全部需要的行）。
                let snippets = f.snippets(&[link.line]);
                let text = snippets.get(&link.line).cloned().unwrap_or_default();
                out.push(BacklinkRef {
                    // P1-2：同上，反链面板点条目会把这个 path 直接传给 openDoc()。
                    source_path: crate::path_guard::display_path(&f.path),
                    source_rel: f.rel.clone(),
                    source_name: f.name.clone(),
                    title: f.title.clone(),
                    line: link.line + 1,
                    text: text.chars().take(300).collect(),
                    kind: link.kind,
                });
            }
        }
        out.sort_by(|a, b| a.source_rel.cmp(&b.source_rel).then(a.line.cmp(&b.line)));
        out
    }

    /// 取某个文件的索引数据（供测试）
    pub fn get(&self, rel: &str) -> Option<&IndexedFile> {
        self.by_rel.get(rel).and_then(|&i| self.files.get(i))
    }

    /// 遍历当前索引里的所有文件（N07 判断孤儿记录要用）。
    pub fn all_files(&self) -> Vec<&IndexedFile> {
        self.files.iter().collect()
    }
}

/// 命中行原文的回读缓存（行下标 -> 该行原文）。
type Snippets = HashMap<usize, String>;

impl IndexedFile {
    /// 按行号回读原文行（第三轮审计 P2-4 ⑥）。
    ///
    /// 索引里只留小写行以省掉「原文 + 小写」两份常驻内存，出结果时才回磁盘
    /// 取命中行的**原文**（前端要高亮原文，不能拿小写行糊弄）。
    ///
    /// 三条退路，保证永远不返回空、也永远不会把进程撑爆：
    /// 1. 文件读不出来（被删/没权限）→ 退回小写行，至少不是空白；
    /// 2. 文件大于 [`SNIPPET_READ_LIMIT`]（8 MB）→ 不为一两行片段去解码巨文件，
    ///    退回小写行；
    /// 3. 行号越界（文件在索引后被截短）→ 该行直接不出现在返回值里。
    ///
    /// `want` 允许重复与乱序，内部只读一次盘。
    fn snippets(&self, want: &[usize]) -> Snippets {
        let mut out: Snippets = HashMap::new();
        if want.is_empty() {
            return out;
        }
        let fallback = |out: &mut Snippets| {
            for &i in want {
                if let Some(line) = self.lower.get(i) {
                    out.entry(i).or_insert_with(|| line.clone());
                }
            }
        };

        // 先按大小上限判一次，避免为一个小片段去读 200 MB 的日志文件
        match std::fs::metadata(&self.path) {
            Ok(meta) if meta.len() as usize <= SNIPPET_READ_LIMIT => {}
            _ => {
                fallback(&mut out);
                return out;
            }
        }

        let bytes = match std::fs::read(&self.path) {
            Ok(b) => b,
            Err(_) => {
                fallback(&mut out);
                return out;
            }
        };
        let text = crate::doc_io::decode(&bytes).text;
        let lines: Vec<&str> = text.split('\n').collect();
        for &i in want {
            if let Some(line) = lines.get(i) {
                out.insert(i, (*line).to_string());
            }
        }
        // 一个都没取到（索引比文件新/行号全越界）时退回小写行
        if out.is_empty() {
            fallback(&mut out);
        }
        out
    }
}

/// 由一个文件的完整正文构造索引项（第三轮审计 P2-4 ⑥）。
///
/// 只保留 `lower`（小写行）用于匹配，不再同时留一份原文行；出结果时由
/// [`IndexedFile::snippets`] 回读原文。超过 [`MAX_INDEX_BYTES`] 的正文
/// 只取前 2 MB（按字符边界切，绝不切在第一个汉字的中间），并置
/// `truncated = true` 让上层知道「这个文件的搜索结果不完整」。
fn make_indexed_file(
    path: PathBuf,
    rel: String,
    name: String,
    title: String,
    mtime: f64,
    content: &str,
) -> IndexedFile {
    // 按字符边界截断：直接 &content[..MAX_INDEX_BYTES] 会 panic（还可能 abort 整个应用）
    let truncated = content.len() > MAX_INDEX_BYTES;
    let body = if truncated {
        let mut cut = MAX_INDEX_BYTES;
        while cut > 0 && !content.is_char_boundary(cut) {
            cut -= 1;
        }
        &content[..cut]
    } else {
        content
    };

    let lower: Vec<String> = body.split('\n').map(|s| s.to_lowercase()).collect();
    // 出链仍然从**完整正文**里抽：链接多在正文里，
    // 只为截断掉的尾部丢反链不值得（抽链接不占常驻内存）。
    let outlinks = extract_outlinks(&rel, content);

    IndexedFile {
        path,
        rel,
        name,
        title,
        lower,
        outlinks,
        mtime,
        truncated,
    }
}

/// 判断一条 wiki 链接是否指向某个目标文件。
///
/// wiki 链接是**按文件名**解析的（Obsidian 语义）：
/// `[[b]]` 与 `[[b.md]]` 都指向 `b.md`；带目录的 `[[notes/b]]` 也成立。
fn wiki_resolves_to(link_target: &str, target_rel: &str, target_name: &str) -> bool {
    let t = link_target.trim();
    if t.is_empty() {
        return false;
    }
    // 带路径的直接比
    if t == target_rel {
        return true;
    }
    // 去掉 .md 后缀再比
    let strip = |s: &str| -> String {
        let lower = s.to_lowercase();
        for ext in [".markdown", ".mdown", ".mkd", ".md"] {
            if lower.ends_with(ext) {
                return s[..s.len() - ext.len()].to_string();
            }
        }
        s.to_string()
    };
    let t_noext = strip(t);
    let tr_noext = strip(target_rel);
    if t_noext == tr_noext {
        return true;
    }
    // 只写了文件名（不含目录）
    if !t.contains('/') {
        let tn = strip(target_name);
        if t_noext == tn {
            return true;
        }
    }
    false
}

/// 反向链接条目
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkRef {
    pub source_path: String,
    pub source_rel: String,
    pub source_name: String,
    pub title: String,
    pub line: usize,
    pub text: String,
    pub kind: LinkKind,
}

/* ============================== 匹配器 ============================== */

enum Matcher {
    /// 多词 AND（每行都要包含所有词）
    And { terms: Vec<String> },
    /// 正则
    Regex {
        re: regex_lite::Regex,
        src: String,
        /// 预筛用字面量（见 `required_prefix_literal`）。
        ///
        /// 正则遍历 50 MB 正文在 `regex_lite` 上要 800ms 量级，而同一个查询
        /// 去掉正则只要 80ms 左右 —— 差的全是逐字符回溯的开销。用户最常写的
        /// 无非是「字面量 + 通配」（`TODO\d+`、`needle4\d{3}`），这类模式一定
        /// 包含一段固定前缀，先用 `str::contains` 把不可能命中的行筛掉，
        /// 剩下的才交给正则。`None` 表示证明不出安全前缀，退回纯正则。
        needle: Option<String>,
    },
}

impl Matcher {
    fn matches(&self, lower: &str) -> bool {
        self.find_ranges(lower).is_some()
    }

    fn find_ranges(&self, lower: &str) -> Option<Vec<[usize; 2]>> {
        match self {
            Matcher::And { terms } => {
                let mut ranges = Vec::new();
                for t in terms {
                    if t.is_empty() {
                        continue;
                    }
                    {
                        let pos = lower.find(t)?;
                        ranges.push([pos, pos + t.len()])
                    }
                }
                if ranges.is_empty() {
                    None
                } else {
                    Some(ranges)
                }
            }
            Matcher::Regex { re, needle, .. } => {
                // 预筛：这一行连固定前缀都没有，正则必然不命中，直接跳过。
                // 这是 800ms → 100ms 量级差距的来源，见 `needle` 字段的注释。
                if let Some(n) = needle {
                    if !lower.contains(n.as_str()) {
                        return None;
                    }
                }
                let mut ranges = Vec::new();
                for m in re.find_iter(lower) {
                    if m.start() == m.end() {
                        continue;
                    }
                    ranges.push([m.start(), m.end()]);
                    if ranges.len() > 50 {
                        break;
                    }
                }
                if ranges.is_empty() {
                    None
                } else {
                    Some(ranges)
                }
            }
        }
    }

    fn terms(&self) -> Vec<String> {
        match self {
            Matcher::And { terms } => terms.clone(),
            Matcher::Regex { src, .. } => vec![src.clone()],
        }
    }
}

/// 紧跟在前缀后面的那个字符，是不是一个「可以匹配零次」的量词？
///
/// 第三轮审计 P0-2：这是预筛最隐蔽的假阴性来源。`required_prefix_literal`
/// 只读到第一个元字符为止，但**紧挨着量词的那个字面量字符并不一定是必需的**：
/// `foo*` 能匹配 `fo`、`colou?r` 能匹配 `color`、`ab{0,2}c` 能匹配 `ac`。
/// 拿完整的 `foo`/`colou`/`ab` 当 needle，这三种命中全被 `str::contains`
/// 筛掉，用户看到的是「明明有却搜不到」。
fn zero_repeat_quantifier(rest: &str) -> bool {
    match rest.chars().next() {
        Some('*') | Some('?') => true,
        Some('{') => {
            // `{n}` / `{n,}` / `{n,m}` 里的 n。解析不出来（含 `{,3}` 这种
            // regex_lite 未必接受的写法）就按「可能匹配零次」处理 —— 退回一个
            // 字符只会让预筛变弱，不会让结果变错。
            let inner = rest[1..].split('}').next().unwrap_or("");
            let min = inner.split(',').next().unwrap_or("").trim();
            !matches!(min.parse::<u32>(), Ok(n) if n >= 1)
        }
        _ => false,
    }
}

/// 从正则源码里抽出「任何命中都必须包含」的一段字面量前缀。
///
/// 只认最简单也最常见的一类：模式以普通字面量字符开头（可带一个 `^` 锚点），
/// 一路读到第一个元字符或反斜杠为止；只有这段（≥2 个字符、且全是
/// 字母/数字/汉字这类不需要转义的字符）才拿来当预筛条件。
/// 证明不出来就返回 `None`，宁可退回全量正则，也不能因为筛错了漏掉结果。
///
/// 为什么不追求更聪明的分析：预筛只是加速手段，正确性必须零风险。
/// 只接受「任何命中都必须以这段字面量开头」这种一目了然的结论 ——
/// 遇到 `\b`/`\d` 这类转义一律收手（`\bfoo` 的 `\b` 不是字面量，
/// 当成字面量筛会把行全筛掉，正好筛反）。
fn required_prefix_literal(src: &str) -> Option<String> {
    let body = src.strip_prefix('^').unwrap_or(src);
    // 有**任何**分支就收手：`foo|bar` 的前缀虽然是 `foo`，但命中可能只有
    // `bar`，拿 `foo` 去筛会把正确答案筛掉。
    if body.contains('|') {
        return None;
    }
    let mut end = 0usize;
    for (i, c) in body.char_indices() {
        // 只收「本身就是字面量」的字符：字母、数字、汉字、下划线以外的
        // 标点一律当作可能被正则赋予含义，见到就停。
        let literal = c.is_alphanumeric() || c == '_';
        if !literal {
            break;
        }
        end = i + c.len_utf8();
    }
    let mut prefix = &body[..end];
    // 第三轮审计 P0-2：量词可能匹配零次时，前缀最后一个字符不是必需的。
    if zero_repeat_quantifier(&body[end..]) {
        if let Some((last, _)) = prefix.char_indices().last() {
            prefix = &prefix[..last];
        }
    }
    // 单字符预筛几乎筛不掉东西，还平白多一次扫描；两个字符起才有意义。
    if prefix.chars().count() >= 2 {
        Some(prefix.to_lowercase())
    } else {
        None
    }
}

fn build_matcher(q: &str, opts: &SearchOptions) -> Result<Matcher, String> {
    // 全词匹配只在正则模式下实现过 \b 边界。普通搜索里 whole_word 曾经
    // 被完全忽略——用户勾了「全词」却还是搜出 JavaScript，属于功能失效。
    // 这里让 whole_word 单独也能生效：把查询当字面量转义后套 \b。
    if opts.regex || opts.whole_word {
        let src = if opts.whole_word {
            if opts.regex {
                format!(r"\b(?:{q})\b")
            } else {
                // 普通搜索 + 全词：查询是字面量，必须先转义，
                // 否则用户输入 "a.b" 会被当正则。
                format!(r"\b{}\b", regex_lite::escape(q))
            }
        } else {
            q.to_string()
        };
        // 大小写不敏感 + 多行
        // 预筛只在「证明得出固定前缀」时启用，见 `required_prefix_literal`。
        // 注意大小写：正则按 case_insensitive 编译，而待查文本用的也是
        // `f.lower`（已小写），所以两边都小写才可比。
        let needle = required_prefix_literal(&src);
        let re = regex_lite::RegexBuilder::new(&src)
            .case_insensitive(true)
            .build()
            .map_err(|e| e.to_string())?;
        return Ok(Matcher::Regex {
            re,
            src: q.to_string(),
            needle,
        });
    }

    let terms: Vec<String> = q
        .split_whitespace()
        .map(|t| t.to_lowercase())
        .filter(|t| !t.is_empty())
        .collect();
    Ok(Matcher::And { terms })
}

/* ============================== 出链提取 ============================== */

/// 从一个文档里提取所有出链（普通 md 链接 + wiki 双链）
pub fn extract_outlinks(rel: &str, content: &str) -> Vec<OutLink> {
    let dir = rel.rfind('/').map(|i| &rel[..i + 1]).unwrap_or("");
    let mut out = Vec::new();
    let mut in_fence: Option<char> = None;

    for (i, line) in content.split('\n').enumerate() {
        // 跳过围栏代码
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let mark = if trimmed.starts_with("```") { '`' } else { '~' };
            match in_fence {
                None => {
                    in_fence = Some(mark);
                    continue;
                }
                Some(m) if m == mark => {
                    in_fence = None;
                    continue;
                }
                _ => continue,
            }
        }
        if in_fence.is_some() {
            continue;
        }

        // [[wiki 链接]]
        for cap in find_wiki_links(line) {
            out.push(OutLink {
                target: resolve_rel(dir, &cap),
                line: i,
                kind: LinkKind::Wiki,
            });
        }

        // [text](path.md) / [text](path.md#anchor)
        for target in find_md_links(line) {
            out.push(OutLink {
                target: resolve_rel(dir, &target),
                line: i,
                kind: LinkKind::Md,
            });
        }
    }
    out
}

fn find_wiki_links(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some(end) = line[i + 2..].find("]]") {
                let inner = &line[i + 2..i + 2 + end];
                // 支持 [[目标|别名]]，取目标部分
                let target = inner.split('|').next().unwrap_or(inner).trim();
                if !target.is_empty() {
                    out.push(target.to_string());
                }
                i = i + 2 + end + 2;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn find_md_links(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b']' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            // 找配对括号内的目标
            if let Some(end) = line[i + 2..].find(')') {
                let raw = &line[i + 2..i + 2 + end];
                let target = raw.split(' ').next().unwrap_or(raw);
                let target = target.split('#').next().unwrap_or(target);
                let target = target.trim();
                if !target.is_empty()
                    && !target.starts_with("http")
                    && !target.starts_with("//")
                    && !target.starts_with("mailto:")
                    && (target.to_lowercase().ends_with(".md")
                        || target.to_lowercase().ends_with(".markdown")
                        || target.to_lowercase().ends_with(".mdown")
                        || target.to_lowercase().ends_with(".mkd"))
                {
                    out.push(decode_pct(target));
                }
                i = i + 2 + end + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// 解码 URL 编码（只处理 %XX）
fn decode_pct(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = &s[i + 1..i + 3];
            if let Ok(v) = u8::from_str_radix(h, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 把相对路径解析成 root 下的相对路径
pub fn resolve_rel(dir: &str, rel: &str) -> String {
    let joined = format!("{dir}{rel}");
    let mut stack: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            ".." => {
                stack.pop();
            }
            "." | "" => {}
            p => stack.push(p),
        }
    }
    stack.join("/")
}

/// 判断路径是否是 markdown
pub fn is_md_path(p: &Path) -> bool {
    p.extension()
        .map(|e| {
            let e = e.to_string_lossy().to_lowercase();
            matches!(e.as_str(), "md" | "markdown" | "mdown" | "mkd")
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(
        rel: &str,
        title: &str,
        content: &str,
    ) -> (PathBuf, String, String, String, f64, String) {
        (
            PathBuf::from(format!(r"D:\ws\{rel}")),
            rel.to_string(),
            rel.rsplit('/').next().unwrap_or(rel).to_string(),
            title.to_string(),
            1.0,
            content.to_string(),
        )
    }

    fn build_index() -> SearchIndex {
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file(
                "a.md",
                "A 笔记",
                "# A\n\nThreadLocal 泄漏要看 ThreadLocalMap。\n第二行也有 ThreadLocal。\n",
            ),
            file(
                "b.md",
                "B 笔记",
                "# B\n\n这里讲 epoll 和 ThreadLocal 的关系。\n",
            ),
            file("notes/c.md", "C 笔记", "# C\n\n只有 HashMap 的内容。\n"),
        ]);
        idx
    }

    #[test]
    fn build_indexes_lines_and_lower() {
        let idx = build_index();
        assert_eq!(idx.len(), 3);
        let a = idx.get("a.md").expect("a");
        // "# A\n\nThreadLocal...\n第二行...\n" 用 split('\n') 得到 5 段（末尾换行产生空段）
        //
        // 第三轮审计 P2-4 ⑥：原文行 `lines` 已经不在索引里常驻了，
        // 这里改断言 `lower`（它才是唯一常驻的行数组），
        // 另外断言 `lower` 确实是小写的、原文没有被顺手存进来。
        assert_eq!(a.lower.len(), 5, "lower={:?}", a.lower);
        assert_eq!(a.lower[2], "threadlocal 泄漏要看 threadlocalmap。");
        assert!(!a.truncated, "小文件不该被截断");
    }

    #[test]
    fn snippets_read_original_text_back_from_disk() {
        // P2-4 ⑥ 回归：索引只存小写行，命中行的 text 必须是**原文**（保留大小写），
        // 否则前端把「threadlocal」原样显示，用户会觉得搜索把正文改了。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("a.md");
        std::fs::write(&path, "# A\n\nThreadLocal 泄漏要看 ThreadLocalMap。\n").expect("write");

        let mut idx = SearchIndex::new();
        idx.upsert(
            path.clone(),
            "a.md".to_string(),
            "a.md".to_string(),
            "A".to_string(),
            1.0,
            std::fs::read_to_string(&path).expect("read"),
        );

        let r = idx.query(
            "threadlocal",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.files.len(), 1);
        let hit = &r.files[0].hits[0];
        assert_eq!(hit.line, 3, "命中在第三行（1 基）");
        assert_eq!(
            hit.text, "ThreadLocal 泄漏要看 ThreadLocalMap。",
            "回读的必须是原文大小写，不是小写行"
        );
    }

    #[test]
    fn snippets_fall_back_to_lower_when_file_is_gone() {
        // P2-4 ⑥ 退路 1：文件被删/读不出来时不能返回空串，退回小写行。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("gone.md");
        std::fs::write(&path, "Hello World\n").expect("write");

        let mut idx = SearchIndex::new();
        idx.upsert(
            path.clone(),
            "gone.md".to_string(),
            "gone.md".to_string(),
            "G".to_string(),
            1.0,
            "Hello World\n".to_string(),
        );
        std::fs::remove_file(&path).expect("remove");

        let r = idx.query("hello", &SearchOptions::default(), SearchScope::Root, None);
        assert_eq!(r.files.len(), 1, "索引还在，仍然要能搜到");
        assert_eq!(
            r.files[0].hits[0].text, "hello world",
            "文件没了就退回小写行，不能是空串"
        );
    }

    #[test]
    fn large_file_is_truncated_and_flagged() {
        // P2-4 ⑥：超过 MAX_INDEX_BYTES 的文件只索引前 2 MB，并打标记。
        let big_marker = "尾部标记不该被索引";
        let mut content = String::with_capacity(MAX_INDEX_BYTES + 64);
        // 用汉字填充，顺便验证截断点不会切在汉字中间（切错会 panic → abort）
        while content.len() < MAX_INDEX_BYTES {
            content.push_str("一行填充的中文内容\n");
        }
        content.push_str(big_marker);
        content.push('\n');

        let mut idx = SearchIndex::new();
        idx.upsert(
            PathBuf::from(r"D:\ws\big.md"),
            "big.md".to_string(),
            "big.md".to_string(),
            "Big".to_string(),
            1.0,
            content.clone(),
        );

        let f = idx.get("big.md").expect("big.md");
        assert!(f.truncated, "超过 2 MB 必须标记 truncated");
        assert!(
            f.lower.iter().map(|s| s.len()).sum::<usize>() <= MAX_INDEX_BYTES,
            "常驻的小写行不该超过 2 MB"
        );

        // 截断带外的内容搜不到
        let r = idx.query(
            big_marker,
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.files.len(), 0, "2 MB 之后的内容不参与搜索");

        // 截断带内的内容照样搜得到
        let r2 = idx.query(
            "填充的中文",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r2.files.len(), 1, "前 2 MB 仍然可搜");
    }

    #[test]
    fn upsert_file_and_remove_file_keep_index_in_sync() {
        // P1-4 ④ / P2-4 ⑥：watcher 推送路径要用 upsert_file/remove_file 做增量，
        // 新建的文件必须**立刻**能搜到，删掉的文件必须立刻搜不到。
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("新笔记.md");
        std::fs::write(&path, "# 新笔记\n\n里面提到了 quokka 这个词。\n").expect("write");

        let mut idx = SearchIndex::new();
        assert!(
            idx.upsert_file(&path, "新笔记.md", 1.0),
            "首次 upsert 应成功"
        );
        assert_eq!(idx.len(), 1);
        assert_eq!(
            idx.get("新笔记.md").map(|f| f.title.as_str()),
            Some("新笔记"),
            "标题要由内容推导出来"
        );
        let r = idx.query("quokka", &SearchOptions::default(), SearchScope::Root, None);
        assert_eq!(r.files.len(), 1, "新建文件立刻可搜");

        // 改内容后再 upsert：旧词搜不到、新词搜得到（是替换而不是追加）
        std::fs::write(&path, "# 新笔记\n\n换成了 wombat。\n").expect("write");
        assert!(idx.upsert_file(&path, "新笔记.md", 2.0));
        assert_eq!(idx.len(), 1, "upsert 不能把文件变成两条");
        assert_eq!(
            idx.query("quokka", &SearchOptions::default(), SearchScope::Root, None)
                .files
                .len(),
            0,
            "旧内容必须被替换掉"
        );
        assert_eq!(
            idx.query("wombat", &SearchOptions::default(), SearchScope::Root, None)
                .files
                .len(),
            1
        );

        // 文件被删后 upsert_file 返回 false（调用方据此走 remove_file）
        std::fs::remove_file(&path).expect("remove");
        assert!(
            !idx.upsert_file(&path, "新笔记.md", 3.0),
            "文件没了 upsert 应失败"
        );
        assert!(idx.remove_file("新笔记.md"), "原本在索引里 → 返回 true");
        assert_eq!(idx.len(), 0);
        assert!(!idx.remove_file("新笔记.md"), "再删一次应返回 false");
        assert!(!idx.remove_file("从来没有过的.md"));
    }

    #[test]
    fn query_single_term() {
        let idx = build_index();
        let r = idx.query(
            "threadlocal",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.files.len(), 2, "a.md 和 b.md");
        assert!(r.total >= 3);
    }

    #[test]
    fn query_is_case_insensitive() {
        let idx = build_index();
        let r = idx.query(
            "THREADLOCAL",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.files.len(), 2);
    }

    #[test]
    fn query_multi_term_is_and() {
        let idx = build_index();
        let r = idx.query(
            "epoll threadlocal",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.files.len(), 1, "只有 b.md 同时含两词");
        assert_eq!(r.files[0].rel, "b.md");
    }

    #[test]
    fn query_no_match() {
        let idx = build_index();
        let r = idx.query(
            "不存在的词",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.total, 0);
        assert!(r.files.is_empty());
    }

    #[test]
    fn query_empty_returns_zero() {
        let idx = build_index();
        let r = idx.query("   ", &SearchOptions::default(), SearchScope::Root, None);
        assert_eq!(r.total, 0);
    }

    #[test]
    fn name_hit_sorted_first() {
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file(
                "x.md",
                "普通标题",
                "# 普通标题\n\n内容里有 Redis 这个词。\n",
            ),
            file(
                "redis-notes.md",
                "Redis 专题",
                "# Redis 专题\n\n没有正文命中。\n",
            ),
        ]);
        let r = idx.query("redis", &SearchOptions::default(), SearchScope::Root, None);
        assert_eq!(r.files.len(), 2);
        assert!(r.files[0].name_hit, "文件名命中的应排前面");
        assert_eq!(r.files[0].rel, "redis-notes.md");
    }

    #[test]
    fn hits_carry_line_numbers_and_ranges() {
        let idx = build_index();
        let r = idx.query(
            "threadlocal",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        let a = r.files.iter().find(|f| f.rel == "a.md").expect("a.md 命中");
        assert!(a.hits.iter().all(|h| h.line >= 1));
        let h = &a.hits[0];
        assert!(!h.ranges.is_empty());
        let [s, e] = h.ranges[0];
        assert!(e > s);
    }

    #[test]
    fn regex_mode() {
        let opts = SearchOptions {
            regex: true,
            ..Default::default()
        };
        let idx = build_index();
        let r = idx.query("thread.*?map", &opts, SearchScope::Root, None);
        assert_eq!(r.files.len(), 1);
        assert_eq!(r.files[0].rel, "a.md");
    }

    #[test]
    fn regex_invalid_returns_message() {
        let opts = SearchOptions {
            regex: true,
            ..Default::default()
        };
        let idx = build_index();
        let r = idx.query("[unclosed", &opts, SearchScope::Root, None);
        assert_eq!(r.total, 0);
        assert!(r.terms[0].contains("正则不合法"));
    }

    #[test]
    fn whole_word_mode() {
        let opts = SearchOptions {
            regex: true,
            whole_word: true,
            ..Default::default()
        };
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file("a.md", "A", "hello world\n"),
            file("b.md", "B", "helloworld\n"),
        ]);
        let r = idx.query("hello", &opts, SearchScope::Root, None);
        assert_eq!(r.files.len(), 1);
        assert_eq!(r.files[0].rel, "a.md");
    }

    /// 只勾「全词」不勾「正则」也要生效。
    ///
    /// 早期实现里 `whole_word` 只在 `regex` 为真时才被读到，
    /// 用户只勾全词时完全没效果（搜 Java 仍然命中 JavaScript）。
    #[test]
    fn whole_word_works_without_regex_mode() {
        let opts = SearchOptions {
            regex: false,
            whole_word: true,
            ..Default::default()
        };
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file("a.md", "A", "Java 是一门语言。\n"),
            file("b.md", "B", "JavaScript 是另一门语言。\n"),
        ]);
        let r = idx.query("Java", &opts, SearchScope::Root, None);
        assert_eq!(r.files.len(), 1, "全词应该排除 JavaScript: {r:?}");
        assert_eq!(r.files[0].rel, "a.md");
    }

    /// 普通搜索 + 全词时，查询里的正则元字符必须当字面量处理。
    #[test]
    fn whole_word_escapes_literal_special_chars() {
        let opts = SearchOptions {
            regex: false,
            whole_word: true,
            ..Default::default()
        };
        let mut idx = SearchIndex::new();
        idx.build(vec![file("a.md", "A", "版本 v1.0 发布了\n")]);
        // "1.0" 里的 . 是正则元字符；转义后应能匹配到真实文本
        let r = idx.query("v1.0", &opts, SearchScope::Root, None);
        assert_eq!(r.files.len(), 1, "字面量应能匹配: {r:?}");
    }

    /// `file` 作用域必须同时认得绝对路径和相对路径。
    ///
    /// 前端传的是绝对路径（`D:\...\a.md`），而索引里存的是相对路径（`a.md`）。
    /// 只比 rel 会让「当前文件内搜索」永远返回空。
    #[test]
    fn file_scope_accepts_absolute_path() {
        let opts = SearchOptions::default();
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file("a.md", "A", "needle here\n"),
            file("b.md", "B", "needle here\n"),
        ]);

        // 相对路径（老行为）
        let r = idx.query("needle", &opts, SearchScope::File, Some("a.md"));
        assert_eq!(r.files.len(), 1);
        assert_eq!(r.files[0].rel, "a.md");

        // 绝对路径（前端真实传法）。注意索引里 f.path 是 D:\ws\a.md，
        // 测试要用同一个前缀才能验证路径比较逻辑。
        let abs = r"D:\ws\a.md";
        let r2 = idx.query("needle", &opts, SearchScope::File, Some(abs));
        assert_eq!(r2.files.len(), 1, "绝对路径也要能定位到当前文件");
        assert_eq!(r2.files[0].rel, "a.md");
    }

    #[test]
    fn scope_file_limits_to_current() {
        let idx = build_index();
        let r = idx.query(
            "threadlocal",
            &SearchOptions::default(),
            SearchScope::File,
            Some("b.md"),
        );
        assert_eq!(r.files.len(), 1);
        assert_eq!(r.files[0].rel, "b.md");
    }

    #[test]
    fn limit_truncates() {
        let mut idx = SearchIndex::new();
        let entries: Vec<_> = (0..10)
            .map(|i| file(&format!("f{i}.md"), "T", "关键词 target\n"))
            .collect();
        idx.build(entries);
        let opts = SearchOptions {
            limit: Some(3),
            ..Default::default()
        };
        let r = idx.query("target", &opts, SearchScope::Root, None);
        assert_eq!(r.files.len(), 3);
        assert!(r.truncated);
    }

    #[test]
    fn upsert_updates_existing() {
        let mut idx = build_index();
        idx.upsert(
            PathBuf::from(r"D:\ws\a.md"),
            "a.md".into(),
            "a.md".into(),
            "A 新".into(),
            2.0,
            "# A 新\n\n换了内容。\n".into(),
        );
        assert_eq!(idx.len(), 3, "不应重复插入");
        let r = idx.query(
            "threadlocal",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.files.len(), 1, "a.md 已不含该词");
    }

    #[test]
    fn upsert_inserts_new() {
        let mut idx = build_index();
        idx.upsert(
            PathBuf::from(r"D:\ws\d.md"),
            "d.md".into(),
            "d.md".into(),
            "D".into(),
            3.0,
            "新内容 unique_marker\n".into(),
        );
        assert_eq!(idx.len(), 4);
        let r = idx.query(
            "unique_marker",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r.files.len(), 1);
    }

    #[test]
    fn remove_deletes_and_fixes_index() {
        let mut idx = build_index();
        idx.remove("b.md");
        assert_eq!(idx.len(), 2);
        let r = idx.query("epoll", &SearchOptions::default(), SearchScope::Root, None);
        assert_eq!(r.total, 0);
        // 其他文件仍可命中
        let r2 = idx.query(
            "hashmap",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        assert_eq!(r2.files.len(), 1);
    }

    #[test]
    fn outlinks_extracted_from_md_and_wiki() {
        let content = "链接 [目标](../b.md#sec)\n\n还有 [[wiki目标]]\n\n```\n[fake](x.md)\n```\n";
        let links = extract_outlinks("notes/a.md", content);
        assert_eq!(links.len(), 2, "围栏里的不算：{links:?}");
        assert_eq!(links[0].target, "b.md");
        assert_eq!(links[0].kind, LinkKind::Md);
        assert_eq!(links[1].target, "notes/wiki目标");
        assert_eq!(links[1].kind, LinkKind::Wiki);
    }

    #[test]
    fn outlinks_skip_external_and_non_md() {
        let content = "[外链](https://x/a.md) [图片](a.png) [别的](b.md)\n";
        let links = extract_outlinks("a.md", content);
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].target, "b.md");
    }

    #[test]
    fn outlinks_decode_percent_encoding() {
        let content = "[中文](%E4%B8%AD%E6%96%87.md)\n";
        let links = extract_outlinks("a.md", content);
        assert_eq!(links[0].target, "中文.md");
    }

    #[test]
    fn wiki_link_with_alias() {
        let links = extract_outlinks("a.md", "看 [[目标|显示名]] 这里\n");
        assert_eq!(links[0].target, "目标");
    }

    #[test]
    fn backlinks_work() {
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file("a.md", "A", "见 [B](b.md) 和 [[b]]\n"),
            file("b.md", "B", "# B\n"),
            file("c.md", "C", "无关内容\n"),
        ]);
        let refs = idx.backlinks("b.md");
        assert_eq!(refs.len(), 2, "普通链接 + wiki 各一条: {refs:?}");
        assert!(refs.iter().all(|r| r.source_rel == "a.md"));
    }

    #[test]
    fn backlinks_empty_when_none() {
        let idx = build_index();
        assert!(idx.backlinks("c.md").is_empty());
    }

    #[test]
    fn resolve_rel_handles_dotdot() {
        assert_eq!(resolve_rel("notes/", "../a.md"), "a.md");
        assert_eq!(resolve_rel("a/b/", "../../c.md"), "c.md");
        assert_eq!(resolve_rel("", "x.md"), "x.md");
        assert_eq!(resolve_rel("a/", "./b/../c.md"), "a/c.md");
    }

    #[test]
    fn is_md_path_check() {
        assert!(is_md_path(Path::new("a.md")));
        assert!(is_md_path(Path::new("a.MARKDOWN")));
        assert!(!is_md_path(Path::new("a.txt")));
    }

    /* ---------- 正则预筛（`required_prefix_literal`） ---------- */

    #[test]
    fn prefix_literal_is_extracted_from_plain_regex() {
        // 最常见的一类：字面量开头 + 通配
        assert_eq!(
            required_prefix_literal("needle4\\d{3}").as_deref(),
            Some("needle4")
        );
        assert_eq!(
            required_prefix_literal("TODO.*done").as_deref(),
            Some("todo")
        );
        // `^` 锚点不影响前缀本身
        assert_eq!(
            required_prefix_literal("^Hello.*").as_deref(),
            Some("hello")
        );
        // 中文也是字面量
        assert_eq!(
            required_prefix_literal("要点[一二]").as_deref(),
            Some("要点")
        );
    }

    #[test]
    fn prefix_literal_gives_up_on_anything_risky() {
        // 分支：命中可能只有 `bar`，用 `foo` 筛会把正确答案筛掉
        assert_eq!(required_prefix_literal("foo|bar"), None);
        assert_eq!(required_prefix_literal("a.*x|y"), None);
        // 转义开头：`\bfoo` 的 `\b` 不是字面量
        assert_eq!(required_prefix_literal("\\bfoo"), None);
        // 纯元字符 / 分组开头
        assert_eq!(required_prefix_literal(".*foo"), None);
        assert_eq!(required_prefix_literal("\\d+"), None);
        assert_eq!(required_prefix_literal("(a)b"), None);
        // 单字符前缀筛不掉东西，不值得多扫一遍
        assert_eq!(required_prefix_literal("a.*"), None);
    }

    #[test]
    fn zero_repeat_quantifier_shrinks_the_needle() {
        // 第三轮审计 P0-2 点名的三个假阴性：量词能匹配零次时，
        // 前缀最后一个字符不是必需的，必须退掉一个字符。
        assert_eq!(required_prefix_literal("foo*").as_deref(), Some("fo"));
        assert_eq!(required_prefix_literal("colou?r").as_deref(), Some("colo"));
        // `ab{0,2}c` 退掉 `b` 之后只剩单字符，达不到两字符门槛 → 整段预筛关掉。
        // 关掉只是变慢，不会漏结果。
        assert_eq!(required_prefix_literal("ab{0,2}c"), None);
        assert!(zero_repeat_quantifier("*"));
        assert!(zero_repeat_quantifier("?"));
        assert!(zero_repeat_quantifier("{0,2}"));
        assert!(zero_repeat_quantifier("{0}"));
        assert!(zero_repeat_quantifier("{,2}"));
        // 至少一次的重复：前缀仍然必需，不缩短
        assert!(!zero_repeat_quantifier("{1,3}"));
        assert!(!zero_repeat_quantifier("{4}"));
        assert!(!zero_repeat_quantifier("+"));
        assert!(!zero_repeat_quantifier(""));
        assert_eq!(
            required_prefix_literal("foobar{1,3}").as_deref(),
            Some("foobar")
        );
    }

    #[test]
    fn zero_repeat_quantifier_does_not_lose_matches() {
        // 预筛是加速手段，改弱只能变慢，绝不能改变结果集合。
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file("a.md", "A", "这是 fo 的短写法\n"),
            file("b.md", "B", "这是 foo 的长写法\n"),
            file("c.md", "C", "完全无关\n"),
        ]);
        let opts = SearchOptions {
            regex: true,
            limit: Some(10),
            ..Default::default()
        };
        let r = idx.query("foo*", &opts, SearchScope::Workspace, None);
        assert_eq!(r.files.len(), 2, "`fo` 与 `foo` 都该命中: {:?}", r.files);

        let mut idx2 = SearchIndex::new();
        idx2.build(vec![
            file("d.md", "D", "color 美式拼写\n"),
            file("e.md", "E", "colour 英式拼写\n"),
        ]);
        let r2 = idx2.query("colou?r", &opts, SearchScope::Workspace, None);
        assert_eq!(r2.files.len(), 2, "两种拼写都该命中: {:?}", r2.files);

        let mut idx3 = SearchIndex::new();
        idx3.build(vec![
            file("f.md", "F", "这里是 ac\n"),
            file("g.md", "G", "这里是 abbc\n"),
            file("h.md", "H", "这里是 abbbc 不该命中\n"),
        ]);
        let r3 = idx3.query("ab{0,2}c", &opts, SearchScope::Workspace, None);
        assert_eq!(
            r3.files.len(),
            2,
            "ac 与 abbc 命中、abbbc 不命中: {:?}",
            r3.files
        );
    }

    #[test]
    fn file_scope_matches_case_insensitively() {
        // 第三轮审计 P0-2：Windows 路径大小写不敏感，逐字节比会让
        // 「在当前文件内搜索」返回空结果。
        let mut idx = SearchIndex::new();
        idx.build(vec![(
            std::path::PathBuf::from(r"D:\Notes\README.md"),
            "Notes/README.md".to_string(),
            "README.md".to_string(),
            "README".to_string(),
            1.0,
            "唯一命中 needle 的一行\n".to_string(),
        )]);

        let opts = SearchOptions::default();
        // 用户从资源管理器双击进来拿到的是另一种大小写
        let r = idx.query(
            "needle",
            &opts,
            SearchScope::File,
            Some(r"d:\notes\readme.md"),
        );
        assert_eq!(r.files.len(), 1, "大小写不同也要认作同一篇: {:?}", r.files);

        // 反斜杠 / 正斜杠混用同样要认得
        let r2 = idx.query(
            "needle",
            &opts,
            SearchScope::File,
            Some("D:/Notes/README.md"),
        );
        assert_eq!(r2.files.len(), 1, "正斜杠绝对路径也要认: {:?}", r2.files);
    }

    #[test]
    fn regex_prefilter_keeps_results_correct() {
        // 预筛是加速手段，绝不能改变结果集合。
        let mut idx = SearchIndex::new();
        idx.build(vec![
            file("a.md", "A", "第一行 needle4001\n第二行无关键\n"),
            file("b.md", "B", "needle9999 在这里\n"),
            file("c.md", "C", "完全无关的内容\n"),
        ]);
        let opts = SearchOptions {
            regex: true,
            limit: Some(10),
            ..Default::default()
        };
        let r = idx.query("needle\\d{4}", &opts, SearchScope::Workspace, None);
        assert_eq!(r.files.len(), 2, "a 与 b 都该命中: {:?}", r.files);
        // 大小写不敏感 + 预筛小写化不能互相打架
        let opts_up = SearchOptions {
            regex: true,
            limit: Some(10),
            ..Default::default()
        };
        let r2 = idx.query("NEEDLE\\d{4}", &opts_up, SearchScope::Workspace, None);
        assert_eq!(r2.files.len(), 2, "大写查询也该命中两篇: {:?}", r2.files);
    }

    #[test]
    fn perf_2000_files_under_200ms() {
        // 模拟 2000 个文件、每个约 60 行的规模
        let mut idx = SearchIndex::new();
        let entries: Vec<_> = (0..2000)
            .map(|i| {
                let mut content = String::new();
                for j in 0..60 {
                    content.push_str(&format!("第 {j} 行 内容 keyword{i} 一些中文解释文字\n"));
                }
                file(&format!("dir{}f{i}.md", i % 20), "标题", &content)
            })
            .collect();
        let t0 = std::time::Instant::now();
        idx.build(entries);
        let build_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = std::time::Instant::now();
        let r = idx.query(
            "keyword1999",
            &SearchOptions::default(),
            SearchScope::Root,
            None,
        );
        let query_ms = t1.elapsed().as_secs_f64() * 1000.0;

        println!("2000 文件: 建索引 {build_ms:.1}ms, 查询 {query_ms:.1}ms");
        assert_eq!(r.files.len(), 1);
        assert!(query_ms < 200.0, "查询必须 < 200ms，实际 {query_ms:.1}ms");
    }
}
