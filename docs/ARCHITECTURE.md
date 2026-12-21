# 架构说明

> 本文描述 **v3（Tauri 2 桌面应用）** 的实际结构。旧版 `_tools/reader.py`
> 是历史包袱，本文只在新旧交接处提它。
>
> 写作原则：每个断言都能在仓库里指到实物（文件、函数、命令名）。
> 数字来自最近一次实测，测量方法与日期写在第 9 节。

## 1. 为什么是 v3

旧版是「一个 `.bat` + 一个 Python 脚本 + 一个本地 HTTP 服务 + 浏览器」。
它能把 Markdown 渲染出来，但几件事做不到：

| 旧版的问题 | v3 的做法 |
| --- | --- |
| 每次启动要拉起 Python，冷启动 1 秒以上 | 原生窗口，release 冷启动 ~0.5s（第 9 节实测） |
| 用浏览器打开，用户的标签页/插件/快捷键全混进来 | 独立 WebView2 窗口，键盘与焦点都是自己的 |
| 文件监听靠轮询目录，大目录拖死 UI | `notify` + 增量索引，扫描在后台线程 |
| 批注/进度存在 JSON 里，几万条后读写全量 | SQLite + 事务，单条增删改 |
| 双开同一个文件夹会互相覆盖状态 | 单实例 + 第二次启动把路径转交给已有实例 |

**旧数据不丢**：v3 提供一次性迁移（第 8 节），并且对旧文件**只读**。

## 2. 进程与线程模型

```
┌─────────────────────────────────────────────────────────────┐
│ md-reader.exe（Rust，单实例）                                 │
│                                                             │
│  主线程        Tauri 事件循环 + 窗口                          │
│   ├─ IPC 层    #[tauri::command] fn（同步，快）               │
│   ├─ spawn_blocking  扫描 / 大文件读写 / 索引重建             │
│   └─ 后台线程  notify watcher → 去抖 → emit 'fs-changed'      │
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ WebView2（渲染进程）                                    │  │
│  │   React 19 + Zustand + markdown-it + CodeMirror 6      │  │
│  └───────────────────────────────────────────────────────┘  │
│                          ▲ IPC（invoke / event）             │
│                          ▼                                   │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ AppState（进程内单例，Mutex 保护）                       │  │
│  │   workspace · 索引 · ScopeGuard · 嵌入式 SQLite         │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### 关键取舍

**为什么扫描走 `spawn_blocking` 而不是 async**：`ignore` crate 的遍历是同步阻塞的，
真正的 I/O 并行由它内部的线程池完成。把它塞进 `async fn` 只会占住 tokio worker，
反而拖慢其它 IPC。Rust 侧只有 `tree_scan` 需要这样处理，其它命令都是纯内存操作。

**为什么 watcher 要「自己去抖」而不是直接用 notify 的事件**：Windows 上一次保存
会连发 3~5 个事件（写临时文件、重命名、改属性）。`notify-debouncer-full` 收拢成
一次，再用 `WriteEcho` 把「自己刚写的」过滤掉 —— 见第 6 节。

**为什么前端只认一个后端接口**：`src/backend/` 是唯一 import `@tauri-apps/api` 的地方
（架构硬规矩 §4.3）。这样：

* 浏览器里 `npm run dev` 能跑（自动降级到 mock 后端），调试界面不用起 Tauri；
* 换 IPC 协议时只改一层；
* Playwright 能测（`VITE_BACKEND=mock`）。

## 3. 目录结构

### Rust 侧（`src-tauri/src/`）

| 文件 | 职责 |
| --- | --- |
| `lib.rs` | 模块声明 + 81 个 IPC 命令注册 + 单实例插件 |
| `main.rs` | 只调 `md_reader_lib::run()` |
| `commands.rs` | 所有 `#[tauri::command]` 的实现（薄，逻辑在下面各模块） |
| `state.rs` | `AppState` 单例：工作区、索引、扫描作业、数据目录 |
| `workspace.rs` | 工作区/根目录，大目录探测（>20000 文件要用户确认） |
| `scanner.rs` | 目录遍历、标题提取（4 线程并行）、忽略规则 |
| `search.rs` | 全文索引（`needle` 风格两字索引）+ 正则/全词 + 反链扫描 |
| `store.rs` | SQLite：进度、批注、最近、UI 偏好、会话、工作区 |
| `doc_io.rs` | 编码识别（BOM → UTF-8 → chardetng → GB18030）、换行、原子写 |
| `history.rs` | 保存前的备份（`{ms}.bak`，同毫秒加 `-N` 序号） |
| `watcher.rs` | `notify` 去抖 + `WriteEcho` 自写抑制 + 攒批 |
| `watcher_push.rs` | 后台推送线程（400ms 一拍 `emit("fs-changed")`），`watch_pump` / `watch_poll` 降为兜底 |
| `migrate.rs` | 旧版 `_tools/state/` 只读迁移 |
| `relink.rs` | 文件改名后批注/进度重新挂钩（只建议，不自动迁移） |
| `path_guard.rs` | 路径规范化：去 `\\?\`、盘符大写、统一正斜杠 |
| `asset.rs` | 自定义 `asset://` 协议 + 白名单（替换 Tauri 内置实现） |
| `shell.rs` | 外部链接分流 + 40 项危险脚本扩展名二次确认 |
| `shellmenu.rs` | Explorer 右键菜单（只写 HKCU） |
| `fileassoc.rs` | 文件关联（只写 HKCU，不抢默认） |
| `error.rs` | `AppError` 统一错误码 + 结构化载荷（`needs_confirm` / `conflict`） |

> 这张表**不列行数**：上一轮审计写的行数在第二轮开始时已经全部过期（Rust 正被并行
> 改动），写死的数字只会立刻再烂一次。要行数自己数（`wc -l src-tauri/src/*.rs`
> 或 PowerShell 的 `(Get-Content $f).Count`）。
>
> 「81 个 IPC 命令」是可以核对的硬数字：`lib.rs` 里 `generate_handler!` 的
> `commands::` 条目 75 条 + `export::` 条目 3 条 + `browse::` 条目 3 条 = 81。
> 三个文件的 `#[tauri::command]` 计数分别必须等于 71 / 3 / 3。

### 前端（`src/`）

```
src/
  backend/        ← 唯一 import @tauri-apps/api 的地方
    types.ts        Backend 接口（约 70 个方法）+ 错误类型
    tauri.ts        invoke 实现
    mock.ts         浏览器/mock 后端（单测与 Playwright 用）
    index.ts        运行时探测选择实现
  render/          ← Markdown 渲染管线
    index.ts        markdown-it 实例 + 净化器 + 行号注入
    pipeline.ts     renderMarkdown 的编排（mermaid/katex/code/任务/wiki 链接）
    extended.ts     Alerts / ==高亮== / wiki 双链 / front-matter
    math.ts         KaTeX 占位符渲染
    chunk.ts        顶层块切分（>300KB 文档分块）
    chunkScheduler.ts  渐进插入
    lineIndex.ts    行号 ↔ DOM 块
  features/        ← 按功能分的 UI 模块（reader/editor/sidebar/...）
    reader/scrollAnchor.ts  内容块锚点（滚动手感）—— 跟着阅读器走，不在 render/ 下
  stores/          ← Zustand
    doc / tabs / workspace / ui / search / progress / annotations / find
  styles/          ← 按里程碑分文件：global/m1/doc/m3/m4/m5/m7/m8
```

**样式为什么按里程碑分文件而不是按组件**：一个功能常常要同时改正文、侧栏、面板，
按组件切会把一次改动散到五六个文件里。按「这一批功能一起加的样式」分，删功能时
整块删干净。代价是新人找不到某个类名在哪 —— 用 `grep` 而不是靠目录结构。

## 4. 启动流程

```
main()
 └─ lib::run()
     ├─ 建 AppState（解析数据目录，见 §7）
     ├─ 单实例插件：已有实例则把 argv 转交给它然后退出
     ├─ setup：
     │   ├─ 打开/迁移 SQLite（user_version → 建表/升级）
     │   ├─ 恢复工作区（`workspace_list` 里上次的那个）
     │   ├─ 重建全文索引（后台，不阻塞窗口）
     │   └─ 启动 watcher（如果工作区已恢复）
     └─ 窗口出现
         └─ 前端：
             ├─ backend.detect() → tauri / mock
             ├─ uiGetAll() → hydrateUi（主题、字号、面板宽度…）
             ├─ sessionGet() → restoreTabs（读书位置靠 progress，不靠 session）
             ├─ startupPaths() → 命令行/双击带来的文件夹或 .md
             └─ 首帧渲染完成 → 隐藏启动遮罩
```

**为什么 `restoreTabs` 在 `startupPaths` 之前**：用户从命令行双击一个 `.md` 时，
期望是「新开/切到这个文件」，而不是「先恢复上次的 8 个标签然后被挤掉」。
`startupPaths` 拿到路径后会走 `openDoc`，那是同一个入口。

**恢复标签时必须能容忍死标签**：session 里可能存着早就删掉的临时文件。
`restore()` 会按「活动标签 → 往后 → 往前」的顺序试着读，读不出来的标签直接摘掉；
全部读不出来才清空标签栏。**绝不能让一个死标签把所有活标签一起拖下水** ——
这在审计 P2-2 里被当真实缺陷修过。

## 5. IPC 命令分类

完整清单共 81 条，按前缀分组，注册在 `lib.rs`。命名即分组，找实现用 `grep 'fn <name>'`。

> 怎么核这个 81：`lib.rs` 的 `generate_handler!` 列表里 `commands::` 开头 75 条 +
> `export::` 开头 3 条 + `browse::` 开头 3 条，合计 81。三个源文件的
> `#[tauri::command]` 计数必须分别是 75 / 3 / 3（第六轮 R6-1 把三个导出保存命令挪进
> 独立的 `export.rs`；第七轮 R7-3 把本机浏览的两条挪进独立的 `browse.rs`，
> 第十五轮把 `browse_reveal` 一并归到那里，并新增 5 条收藏/文件管理/粘贴图片命令；
> 第十六轮新增 `draft_save` / `draft_get` / `draft_delete` / `fs_create_dir` 四条）。
> **`handle_second_instance` 不算**：它是单实例插件的回调（在 `lib.rs` 里直接注册），
> 没有 `#[tauri::command]`，也不走 IPC。

| 前缀 | 数量 | 说明 |
| --- | ---: | --- |
| `root_` / `workspace_` / `tree_` | 11 | 工作区与文件树 |
| `doc_` | 3 | 读（含编码识别）与写（含冲突检测）；`doc_save_pasted_image` 是第十五轮 F4 的粘贴截图落盘 |
| `search_` / `backlinks_` | 2 | 全文搜索与反向链接 |
| `progress_` / `recent_` | 7 | 阅读进度（含 `starred` 收藏）与最近列表 |
| `ann_` | 8 | 批注增删改查与导出；`ann_list_all` 是第十五轮 F3 的全库聚合 |
| `task_` | 1 | 待办勾选（直接改磁盘） |
| `history_` | 2 | 历史版本 |
| `watch_` | 6 | 文件监听（`watcher_push.rs` 主动推；`watch_pump` / `watch_poll` 留作兜底） |
| `ui_` / `session_` | 5 | 偏好与会话 |
| `migrate_` / `relink_` | 7 | 旧数据迁移与改名重挂 |
| `file_assoc_` / `shell_context_menu_` | 6 | 文件关联与右键菜单 |
| `shell_` | 4 | 外部打开 / 资源管理器定位 / 危险扩展名表 / 用指定程序打开 |
| `export_` | 3 | 安全导出通道（`export_save_text` / `export_save_binary` / `export_copy_source`），见 6.6 |
| `fs_browse_` + `browse_reveal` | 3 | 本机文件夹只读浏览与在资源管理器中定位，见 6.8 |
| `fs_` | 4 | 第十五轮 F1 的写操作：`fs_create_file` / `fs_rename_file` / `fs_trash_file`（移入回收站，非硬删）；第十六轮 R16-6 新增 `fs_create_dir` |
| `draft_` | 3 | 第十六轮 R16-5 的防崩溃草稿：`draft_save` / `draft_get` / `draft_delete`（只写应用私有 SQLite `drafts` 表，绝不碰磁盘 `.md`） |
| `app_info` / `backend_ready` / `file_allow_standalone` / `file_revoke_standalone` / `startup_paths` / `scan_cancel` | 6 | 杂项 |

合计 11+3+2+7+8+1+2+6+5+7+6+4+3+3+4+3+6 = **81**。

### 错误约定

`AppError` 序列化成 `{ code, message, kind?, detail? }`：

* `code` 是稳定的机器可读字符串（`needs_confirm`、`conflict`、`not_found`…），
  前端按 `code` 分支，**不解析 message**（message 是给人看的，随时会改措辞）。
* `needs_confirm` 带 `kind`（`dangerousFile` / `largeDirectory`）与 `detail`
  （`fileCount`、`path`），前端据此弹出对应确认框。
* `conflict` 带完整 `ConflictInfo`（磁盘当前 mtime/hash/内容/编码/换行），
  前端拿它在应用内画差异视图，不用再发一次 IPC。

## 6. 文件一致性与安全边界

### 6.1 写盘只有两条路

| 路径 | 触发 | 安全措施 |
| --- | --- | --- |
| 编辑器保存 | 用户按 Ctrl+S / 点保存 | 冲突检测（mtime+hash）→ 备份到历史 → 原子写 |
| 待办勾选 | 点复选框 | 只改那一行，其余字节不变；同样先备份 |

**没有第三条**。任何「顺手帮用户改一下」的逻辑都不允许存在：批注、进度、历史版本
全部写进数据库，不碰用户笔记。

### 6.2 原子写

`doc_io::atomic_write`：写同目录临时文件 `.<原名>.mdreader-tmp-<pid>` → `flush` +
`sync_all`（尽量落盘，降低断电丢数据风险）→ `std::fs::rename` 覆盖目标
（Windows 上是 `MoveFileEx` + `MOVEFILE_REPLACE_EXISTING`）。

失败时删掉临时文件、原文件保持不变 —— 不会留下半个文件。临时文件名带 pid，
两个实例同时写同一个文件不会互相踩临时文件。

### 6.3 自写抑制

```
用户保存 → Rust 写盘 → watcher 收到事件 → 前端收到 fs-changed
                                              ↓
                                    如果这是自己刚写的 → 丢掉
```

`watch_note_self_write(path, size, mtime)` 在写盘前调用，watcher 记一个
`WriteEcho { at, stamp }`，3 秒内的同尺寸同 mtime 事件直接丢。没有这一层，
每次保存都会让前端重新读一遍文件、重建 DOM、丢失滚动位置。

### 6.4 ScopeGuard：谁能被读写

`path_guard.rs` 里的 `ScopeGuard` 维护一个「允许访问的根目录集合」：

* 打开工作区 → 加入根（递归，`asset::allow_dir`）
* 打开单个文件 → 加入那一个文件（`file_allow_standalone` / `asset::allow_file_key`）
* 切换/关闭工作区 → 先收回旧根，再放行新根（顺序不能反）
* 关掉标签 → 如果这个独立文件已经没有任何标签在显示它，吊销它的授权
  （`tabs.ts::releaseStandaloneIfUnused` → `file_revoke_standalone`）

**单文件模式下的子树放行**：只放行那一个文件时，`![](./图片/像素.png)`
这种子目录图片会全是破图（审计第二轮 2.1 抓到的真缺陷）。
所以 `file_allow_standalone` 会额外调 `asset::allow_subtree`，
从**文档所在目录**向下最多 `EXTRA_TREE_DEPTH = 3` 层可读；
`..` 上溢仍被 `within_depth` 拦住，越不出这个目录。
工作区模式下不需要这一层 —— 根已经递归放行了。

`asset://` 协议（图片）与所有文件 IPC 都查这张表。**不在表里的路径一律拒绝**，
即使前端被注入也读不到笔记目录之外的东西。`asset::serve` 还有第二道闸门：
`content_allowed` 按 `ALLOWED_EXTS`（37 项媒体与字体后缀）过滤，`.md` / `.exe` 之类
即使路径在白名单里也拿不到 403 之外的响应。同一道闸门还叠加两条拒绝：
文件名以 `.` 开头（`is_hidden_file`），或**任一层祖先目录**以 `.` 开头
（`has_hidden_ancestor`）—— 后者是第六轮补的，因为只看文件名的话
`D:\笔记\.git\objects\ab\cd.png` 能一路走到放行。
SVG/SVGZ 是唯一能带脚本的图片格式，所以它们额外带
`Content-Security-Policy: sandbox` 响应头：用户把 asset URL 直接粘进地址栏
就是顶级导航，`<script>` 会以 `tauri.localhost` 身份拿到 `window.__TAURI_INTERNALS__`。

### 6.5 外部链接分流

`shell.rs` 把链接分三类：

| 类型 | 行为 |
| --- | --- |
| 站内（相对路径的 `.md`） | 应用内打开 |
| `http/https` / `mailto` | 系统默认浏览器 |
| 其它（`file:`、`javascript:`、`.exe`/`.bat`/`.ps1` 等 40 种） | **拦下**，要用户二次确认 |

`DANGEROUS_EXTS` 在 `shell.rs:30`（40 项），是**唯一权威名单** —— 前端被绕过也拦得住。
前端 `src/render/enhancers/link.ts:43` 有一份 11 项的子集，只用来在链接上加视觉提示；
两份不同步不会放行危险文件，只会少一次提前提示、多一次确认框。

### 6.6 安全导出通道

导出（独立 HTML / Markdown 原文 / 复制正文）与**写盘 IPC 是两套东西**，
这是第六轮 R6-1 定下的边界：

| 通道 | 命令 | 用途 |
| --- | --- | --- |
| 用户显式保存 | `doc_save`（走 ScopeGuard + 冲突检测 + 历史备份） | 只改**已在白名单里**的 `.md` |
| 导出落盘 | `export_save_text` / `export_save_binary` | 用户选定的任意新路径（`.html`、`.md`、`.svg`、`.png`） |
| 剪贴板 | `export_copy_source` | 把 Markdown 原文放进剪贴板（Rust 侧写，前端拿不到完整文本） |

为什么要单独一条通道：导出的目标路径是用户刚在**系统「另存为」对话框**里选的，
它天然不在 ScopeGuard 白名单里（那个白名单只覆盖工作区根与单独放行的文件）。
如果强行复用 `doc_save`，要么得为导出临时放宽白名单（等于开个后门），
要么用户每次导出都失败。所以 `export.rs` 自己承担三件事：

1. **只写单文件**：不接受目录、不递归、不创建父目录（父目录不存在就报错，
   不在用户没指定过的地方造目录树）。
2. **像素/文本分开校验**：`export_save_binary` 校验扩展名是 `svg`/`png`，
   且 PNG 必须前 8 字节是魔数 `89 50 4E 47 0D 0A 1A 0A`
   （`export.rs::check_binary_magic`）—— 防止把任意二进制当图片写出去，
   也防止前端把一段 HTML 存成 `.png` 骗过其它程序。
3. **不碰历史备份**：导出是**派生文件**，不是对原笔记的修改，
   所以不留 `.bak`、不改 `progress`、不触发 `watch_note_self_write`。

**Mermaid 导出的前置清理**在 `src/render/enhancers/mermaid.ts::prepareSvgForExport`：
缩放工具条会给 `<svg>` 根写 `transform: translate(...) scale(1.45)` 与
`max-width`，直接序列化会把「用户当前放大到 145%」固化进导出文件。
清理时**不克隆 DOM**（克隆会丢 `viewBox` 的处理时机），
而是原样序列化后对根标签做替换，把 `style`/`transform`/`max-width` 摘掉，
再补上显式 `width`/`height`（很多看图软件不认只有 `viewBox` 的 SVG）。

### 6.7 自定义忽略规则

用户在设置页写的 gitignore 子集（`**/drafts/**`、`*.tmp.md` 等）走
`scanner.rs::CustomIgnore`，编译一次存在 `state.rs` 的按根缓存里；
规则改动会让**该根的索引缓存失效**（`commands.rs::ui_set` 特判
`ignoreRules` 这个键），下次扫描重新走全量。

语义与 gitignore 对齐的几处（都有单测钉着）：

* `#` 开头是注释，空行忽略。
* 不含 `/` 的 pattern 匹配**任意层级的 basename**，不是只匹配根下。
* 尾部 `/` 只匹配目录，且对文件只作用于它的**祖先目录**——
  规则 `build/` 不会吃掉一个名叫 `build` 的普通文件。
* `!` 取反，后者胜。

前端 `src/backend/mock.ts::mockIgnoreMatcher` 实现了同一套语义（11 条单测），
这样 Playwright 里「写规则 → 侧栏消失 → 搜索搜不到」能离线验证，
不必依赖真机 Rust。

### 6.8 本机文件夹浏览：只列名字，不授权

侧栏第四个页签「本机」是一个轻量的**只读**目录浏览器，让用户像在资源管理器里
一样从「桌面 / 文档 / 下载 / 主目录 / 各盘符」逐层点开、看到 `.md` 就单击读。
它存在的理由：Windows 原生文件夹选择器会隐藏 `.md` 文件且选完就全量扫描，
原生文件选择器（`Ctrl+O`）选完即关闭弹窗，连续翻找多个目录的笔记极不顺手。

**安全边界（这是 §0.1 铁律三的落地处）**：`browse.rs` 的两条命令
`fs_browse_roots` / `fs_browse_dir` **只返回名字、大小、mtime 与 `is_md` 标记**，
绝不调用 `ScopeGuard::add_root`、`file_allow_standalone` 或 `asset::allow_dir`。
「能不能浏览」与「能不能读写」是两件事：浏览任何目录都不该给任何目录开写权限。

真正打开文件的路径仍然是既有的那条：
`fileAllowStandalone(path)` → `openDoc(path)`，关标签后 `fileRevokeStandalone` 回收；
点「加入工作区」则走既有的 `addFolderByPath`（含 >20000 文件的三选一确认）。
前端 `App.tsx::handleBrowseOpenFile` 复用 `openExternal.ts::openExternalPaths`
（同一份「授权 → 打开 → 进度 → 最近 → 导航历史」链路），而不是另写一份
单文件特例 —— 拆成两份实现就会长出「拖进来的能开、点进来的报错」这种不对称缺陷，
正是第二轮审计 Blocker-1 的形态。

`browse_dir` 的过滤规则：
* 跳过 `.` / `$` 开头的名字（`$RECYCLE.BIN` 之类）、`System Volume Information`、
  `pagefile.sys` / `hiberfil.sys` / `swapfile.sys` / `dumpstack.log.tmp`、
  `desktop.ini` / `thumbs.db`；
* `show_all = false`（默认）时还跳过 `node_modules` / `target` / `.git` / `.svn` / `.hg`，
  并且**非 `.md` 文件一律不列**（列一堆 `.exe`/`.zip` 对「找笔记」毫无帮助，
  还会把真笔记挤出截断窗口）；
* 硬上限 `MAX_ENTRIES = 2000`，超了置 `truncated = true` 并停下 —— 面板会显示
  「当前目录文件过多，仅显示前 2000 项」，而不是把界面卡死；
* 目录排在文件前面，同类内按名字小写比较排序（中文用 `localeCompare('zh')` 的是
  前端多级树，后端这里只保证稳定）。

### 6.9 CSP：`script-src` 必须留 `'wasm-unsafe-eval'`

`tauri.conf.json` 的 `app.security.csp` 由 Tauri 在 **production** 里以响应头注入，
里面 `script-src` 必须是：

```
script-src 'self' 'wasm-unsafe-eval'
```

原因：Shiki 的语法高亮引擎 oniguruma 是 **WebAssembly**，而 CSP3 把
`WebAssembly.instantiate()` 归到 eval 类操作，`script-src 'self'` 不放行。
不放行时的后果极其安静 —— `src/render/enhancers/shiki-lite.ts` 的
`catch { return null }` 会把 `CompileError` 吞掉（这是故意的：高亮失败不该打断阅读），
于是**所有代码块退化成纯文本，控制台一片空白**。

`'wasm-unsafe-eval'` 是 CSP3 专为这个场景加的白名单：**只**放行 WebAssembly 编译，
`eval()` / `new Function()` 仍然被禁。不要图省事换成 `'unsafe-eval'`，
那等于放弃 `script-src` 的全部意义。

**为什么 dev 下永远发现不了**：dev 走 `http://localhost:1420`，Vite dev server
不注入这段 CSP，所以 Playwright（跑 dev server）里所有高亮断言恒绿。判据必须落到
**产物**上，落地三处：`scripts/assert-production.cjs` 的字节判据、
`scripts/build-nsis.ps1` 的 `Test-CspAllowsWasm` 闸门、`scripts/qa-drive.cjs` 的
4.1b 两条（真的编译一个 WASM 模块 + 真的数代码块里的 token）。详见 `DECISIONS.md` D-077。

### 数据目录

```
%APPDATA%\MDReader\                  ← 安装版（Roaming）
  mdreader.db                        SQLite：进度/批注/最近/偏好/会话/工作区
  history\<hash>\<ms>.bak            历史版本（按文件路径 hash 分目录）
```

**便携版**：exe 同目录放一个空的 `portable.flag`，数据就落到 `<exe目录>\data\`，
和系统里任何东西都不共享。逻辑在 `state.rs::resolve_data_dir`。

### SQLite 表

建表语句全部在 `store.rs::migrate`（`user_version` 管版本）。字段名与这里不一致时
**以 `store.rs` 为准**，本文只解释语义。

| 表 | 主键 | 内容 |
| --- | --- | --- |
| `meta` | `key` | 内部元数据（schema 版本等） |
| `workspaces` | `id` | 工作区名与最后使用时间 |
| `roots` | `id` | 工作区下的根目录、忽略规则、排序 |
| `progress` | `path` | 阅读比例、已读、打开次数、最后时间、内容指纹 |
| `annotations` | `id` | 引文、前后文、颜色、批注文本、行号提示 |
| `recent` | `(kind, path)` | 最近打开的文件/文件夹、置顶 |
| `ui` | `key` | 主题、字号、面板宽度…（白名单 15 键，值存 `value_json`） |
| `session` | `id = 1`（单行） | 打开的标签、活动标签，整包 `value_json` |

**路径一律存规范化后的形态**（去 `\\?\`、盘符大写、反斜杠统一），不是用户原始字符串。
同一个文件用 `/` 和 `\` 两种写法打开时必须命中同一条记录 —— 这是审计里反复出问题的地方。
规范化函数是 `path_guard.rs::compare_key`，给前端显示的形态是 `display_path`（正斜杠）。

**`progress.content_fingerprint`** 是改名前后的内容指纹，用来在文件被重命名后判断
「这个新路径其实是原来那个文件」。注意 Rust 结构体 `ProgressRecord` 的字段名是
**`fingerprint`**，只有 SQL 列名才叫 `content_fingerprint` —— 写错过一次。

## 8. 旧版迁移与改名重挂

两者都遵守同一条铁律：**读旧数据，绝不改旧数据。**

### 迁移（`migrate.rs`）

* 只读 `_tools/state/state.json` 与 `_tools/state/history/`。
* 有一个测试 `run_never_modifies_old_state_file` 断言迁移前后旧文件字节完全相同。
* 字段级合并：新库已有的记录不会被旧数据覆盖（旧的会让位给新的）。
* 历史备份整目录复制，不删原件。

### 改名重挂（`relink.rs`）

用户重命名文件后，原来挂在旧路径上的批注和进度会变成「孤儿」。流程：

1. 打开一个文件时，检查库里有没有指向「已不存在的旧路径」的记录；
2. 如果有，按三种依据找候选：**文件名+内容都一致** > **内容一致** > **文件名相同**；
3. 弹提示问用户要不要迁移，**绝不自动迁移**（自动迁移会把 A 的批注挂到同名但无关的 B 上）；
4. 用户确认后才真正改库，并且记下「已问过这个路径」，不再重复打扰。

`find_candidates` 只提议，`apply_relink` 只在用户点了「迁移」之后才跑。

## 9. 性能预算与实测

预算来自架构文档 §9：冷启动 <1s、空闲内存 <150MB、切换文件 <100ms、
5000 文件搜索 <200ms、1 万文件首次扫描 <2s。

| 指标 | 预算 | 实测（第十六轮收口后一轮） | 怎么测 |
| --- | --- | --- | --- |
| release 冷启动（到窗口出现） | <1000ms | 516ms（avg，3 轮）/ 837ms（max） | `powershell -File scripts/bench-runtime.ps1` |
| 空闲内存（私有工作集） | <150MB | 100.3 MB（avg，3 轮）/ 102.2 MB（max） | 同上 |
| （参考，不计入预算）开着 333KB 文档 | — | 169.3 MB | 同上，标 `INFO` 行 |
| 5000 文件搜索（**默认 limit=200**） | <200ms | 语料 54.3MB：建索引 561.2ms，唯一词 65.9ms，宽命中 150.6ms，正则 413.6ms | `cargo test --offline --release --test perf -- --ignored --nocapture --test-threads=1` |
| 5000 文件搜索（limit=5000，全量返回） | 线性（0.6ms/篇） | 2254.3ms（= 0.45ms/篇），预算 3000ms | 同上 |
| 1 万文件扫描 | <2000ms | 冷扫 908.0ms，热扫 170.3ms（页缓存热的乐观下界，见 perf.rs 注释） | 同上 |

> 上面是**一次真实运行**的数字，不是承诺值。同一台机器不同轮次之间冷启动能有
> ±200ms、空闲内存 ±10MB 的抖动（后台进程、standby list 命中与否都会影响），
> 所以判定看的是**预算有没有被突破**，不是精确到毫秒的复现。
> `bench-runtime.ps1` 与 `perf.rs` 都自带断言，超了就 exit 非 0 —— 数字本身会漂，
> 门禁不会。
>
> 反向教训也记在这里：第六轮门禁曾连报两次 `perf` 失败（冷扫 2065ms、
> `limit=5000` 5503ms、正则 1114ms，比上一轮慢 2.4~3.3 倍）。`git stash` 回干净
> 基线后**同样失败且数字几乎一致**，逐项查下去发现是机器当时睿频被压到
> 2156~2225MHz（`% of Maximum Frequency` 82%，16 核里 8 个跑 1900MHz），
> 加上 `CommittedGB` 19.6 超过 16GB 物理内存、`Memory Compression` 吃掉 963MB。
> 机器恢复到 2600MHz 后同样的代码直接通过。**壁钟基准失败时先排除环境，
> 别急着改代码。**

内存口径：WebView2 应用空闲时是 1 个主进程 + 6 个 `msedgewebview2.exe`。
把 `WorkingSet64` 直接求和会得到 ~380MB —— 那是把共享 DLL 页按进程数重复计了。
**判定用私有工作集**（任务管理器「内存」列口径），`bench-runtime.ps1` 三个数都打印。

**「空闲」必须在干净沙盒里量**：`bench-runtime.ps1` 把 exe 复制进
`%TEMP%\md-reader-bench` 并放一个空的 `portable.flag`，每轮开跑前清掉 `data\`。
不这么做的话，exe 会去读 `%APPDATA%\MDReader` 里真实的数据库 —— 那里面有使用者自己的
最近记录、标签会话和历史，恢复会话会重新打开上次的标签并渲染文档，那已经不是「空闲」
（本机第一轮审计时就是这么量出 168MB 的）。沙盒模式下数字可复现，而且不碰用户数据。

冷启动口径：第 1 轮付的是「操作系统第一次从磁盘读这 8.6MB exe（LTO + strip）」的成本，
后几轮命中 standby list 所以更快。清理 standby list 需要管理员权限
（`SetSystemFileCacheSize`），所以脚本不假装冷缓存，而是把每一轮都打印出来、**按 max 判定**——
用户开机后双击 `.md` 遇到的正是这一轮。

### 已知的性能取舍

* **扫描标题用 4 线程而不是 `available_parallelism()`（16）**：1 万文件冷扫里
  串行读标题占 1562ms、纯遍历只占 153ms。并行到 4 线程降到 ~650ms；继续加到 16
  在机械盘上因为寻道反而更慢，而且产物最终要一次性塞进侧栏树，下游瓶颈变成 DOM。
* **>300KB 文档分块渲染**：一次性插入 780 节的 DOM 会让首屏白屏 800ms 以上。
  按顶层块切成 ~64KB 一组渐进插入，首屏 <1500ms 且用户能立刻开始读。
* **KaTeX / Mermaid / CodeMirror 全部懒加载**：首屏不需要它们，却会占
  1.5MB 以上的 modulepreload。代价是第一次遇到公式/图/编辑器时有一帧延迟。

## 10. 测试分层

| 层 | 位置 | 跑法 | 覆盖 |
| --- | --- | --- | --- |
| Rust 单测 | `src-tauri/src/**/*.rs` 的 `#[cfg(test)]` | `cargo test --offline --lib` | 编码、路径、SQL、扫描、迁移、错误码、asset 白名单、watcher 去重、工作区 CRUD |
| Rust 集成 | `src-tauri/tests/`（5 个文件） | `cargo test --offline` | `save_fidelity`（字节保真）、`scope_guard`（安全边界）、`perf`（性能预算，其中 2 条壁钟基准标了 `#[ignore]`，见下）、`fixtures`（样本自检）、`migration_readonly`（迁移前后旧文件字节与 DACL 都不变） |
| 前端单测 | `src/**/*.test.ts(x)`（36 个文件 / 585 个用例） | `node node_modules\vitest\vitest.mjs run` | 渲染管线、store、纯逻辑函数、反链面板的事件刷新、覆盖层栈、编辑器快照隔离、分块调度（含 `finishNow`）、导出内容自检、全库批注格式化、本机浏览面包屑、双栏 store（含滚动比例映射）、收藏开关、草稿恢复提示条 |
| Playwright | `e2e-pw/*.spec.ts`（19 个 spec，154 个用例） | `node node_modules\@playwright\test\cli.js test` | 真实 UI 端到端（mock 后端 + 构建产物） |
| CDP 脚本 | `e2e/*.mjs`（47 个） | 逐个 `node e2e/xxx.mjs` | 对真实 Tauri 运行时的手工复验脚本 |
| 真机验收 | `scripts/qa-drive.cjs` | `node scripts\qa-drive.cjs` | **对打包后的 release exe** 跑 MANUAL_QA 里能自动化的部分（长驻单实例场景：多扩展名、编码往返与真实字符、冲突/差异视图、锁定态、关标签拦截、单实例转交） |
| 真机验收（换参数） | `scripts/qa-drive2.cjs` | `node scripts\qa-drive2.cjs` | **每个场景自己起停实例**（私有 run 目录 + `portable.flag`，数据绝不落用户 `%APPDATA%`）：1.4b 上次留过标签后的带参冷启动（同一 run 目录连起三次）、2.1 单文件模式、3.2 外链应用侧三点、4.2/4.3/4.4 双目录多根、7.1–7.3 旧库迁移前后 sha256 比对 |

**表里的条数都是「当前值」，会随测试增加而变** —— 数字本身不是验收标准，
真正要跑的是表格右侧那列命令，看它们自己打印的 `passed` / `===== N/N passed =====`。

**`perf.rs` 的两条壁钟基准为什么标 `#[ignore]`**：`search_5000_files_under_200ms`
与 `scan_10000_files_under_2s` 在 dev profile + 16 路并发的 `cargo test` 里必然抖动
（第三轮审计实测到 2015.9ms，直接让默认门禁 `exit 101`）。它们现在默认不跑，
要验性能得显式跑 release：

```
cargo test --offline --release --test perf -- --ignored --nocapture --test-threads=1
```

进默认门禁的是同文件里另两条**确定性**测试
（`search_results_are_exact_under_realistic_corpus` 600 篇 /
`scan_returns_every_file_and_caches_titles` 1200 文件），它们守正确性、不守毫秒数。

**搜索基准量两条路径，因为「5000 文件 <200ms」指的只是其中一条**：
旧版只用 `limit: Some(5000)` 量「一次返回全部文件的全部命中片段」，
量出 2020ms，撞死 200ms 预算。但前端从不传 `limit`（`SearchOptions.limit`
在 `src/backend/types.ts` 里声明了，`src/` 下没有任何调用点），
真实用户路径恒为 `DEFAULT_LIMIT = 200`。现在分开验：

* **默认路径**（`SearchOptions::default()`）—— 守 200ms，**这才是审计书的指标**；
  实测 release 下 110–150ms 波动（最近两轮 114.2ms / 145.6ms）。顺带断言它真的截到 200 条、`truncated` 为真
  （`SearchPanel.tsx` 靠这个标记显示「（结果已截断）」）、首条与全量路径的第一条相同
  （截断不能打乱排序）、首条片段是原文而不是空串（截断发生在回读之前，最容易在这里露馅）。
* **放开全量**（`limit: Some(N)`）—— 只守「随文件数线性增长」，
  预算按每篇回读成本给（0.6ms/篇），实测 0.34–0.43ms/篇。

顺带修掉一个实现缺陷：旧版在**遍历循环里**就调 `snippets()` 回读原文，
而回读发生在 `out.truncate(limit)` **之前** —— 默认路径下 5000 次读盘里
4800 次是为被截掉的结果白干的。现在循环里只记行号与区间，
排序 + 截断之后才给活着的那批回读（`search.rs::query()` 的 `pending` / `owner`）。

**Playwright 跑的是构建产物（`vite build` + `vite preview`），不是 dev server。**
这意味着页面里不存在 `/src/...` 模块路径，一切交互必须走真实 UI —— 这正是它比
CDP 脚本可信的原因：绕过 UI 的断言在它上面写不出来。

**为什么还留着 `e2e/*.mjs`**：Playwright 用 mock 后端，测不到真实 IPC、真实文件系统、
真实 WebView2。那些只能在真机上验的部分（文件监听、编码往返、单实例转交）
靠 `e2e/*.mjs` 驱动真实 dev 后端，或者按 `docs/MANUAL_QA.md` 人工点。

## 11. 已知限制

| 限制 | 原因 | 缓解 |
| --- | --- | --- |
| 只有 Windows | Tauri 跨平台，但右键菜单/文件关联/路径规范化全是 Windows 注册表与 Win32 API | 无（目标就是 Windows 用户的本地阅读器） |
| 没有自动更新 | 自动更新需要代码签名证书与托管服务器，本地工具链不具备 | 手动下载新版本覆盖安装，数据在 `%APPDATA%` 不受影响 |
| 依赖系统 WebView2 | `webviewInstallMode: skip` 会把包体控制在 5MB 内 | Win10 1803+ 与 Win11 自带；更老的系统需自行安装 WebView2 Runtime |
| Mermaid 用 `securityLevel: 'loose'` | 收紧后部分图（含 HTML 标签的节点）渲染不出来 | 图源码来自用户自己的笔记，且渲染在沙箱 WebView 内；净化器仍会过滤注入 |
| 巨大目录（>20000 文件）只给三个降级选项 | 全量索引在机械盘上要好几分钟，直接卡死体验 | 让用户选「只索引 md」「只扫前 3 层」或取消 |