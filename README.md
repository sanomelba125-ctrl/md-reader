# MD 阅读器 3.0

一个只做 Markdown 阅读与轻度编辑的 Windows 桌面程序。Tauri 2 + React 19 + TypeScript。

## 功能

**阅读**：Markdown（markdown-it）、代码高亮（Shiki，15 种语言）、Mermaid 图表、KaTeX 公式、
GitHub Alerts、表格、任务列表、YAML front-matter、Wiki 双链、`==高亮==`。
阅读区支持 Ctrl+F 正文查找（正则、全词、上下跳）；单手翻读（Space / j k / g g / G / `[` `]`）；
脚注悬停气泡、链接目标预览、顶部进度细线与回顶、可折叠章节、面包屑。
大纲面板有「折起 / 展开」一键折展（**只折二级以下，留着一级标题**），手动折的章节
切走再切回还记着；`Ctrl+P` 里输入 `@` 直接搜当前文档的标题并跳过去。
**左右双栏并排阅读**最多两栏，Alt+点正文链接、Alt+点文件树里的文件、或右键「在右侧分栏打开」
都可以；分栏头有「同步」按钮，开了之后两栏按比例联动滚动（默认关，因为对照另一篇时联动反而碍事）。

**编辑**：Ctrl+E 一步进入编辑（自动解锁并提示），阅读区右键「从此处编辑」会把光标
带到你刚才看的那一行，退出编辑后阅读区仍停在原处。编辑区可以切成「纯源码」只留左栏，
也可以点回「显示预览」；左栏上方有 8 个格式键（加粗、斜体、行内代码、删除线、引用、待办、
代码块、表格），都是幂等的、`Ctrl+Z` 一步就能撤。点预览里任意一段，源码会跳到对应那一行。
**没保存的东西不会丢**：编辑时每 5 秒把草稿静默存进本地数据库（**不碰磁盘上的 `.md`**），
断电或崩溃后重新打开那篇文档，顶部会出现「发现上次未保存的草稿」，可以看差异、恢复到编辑器、
或者丢弃。保存 / 还原 / 丢弃三个出口都会把草稿清干净。
保存失败/磁盘被外部改动时给出「覆盖 / 查看差异 / 取消」三选一，差异用 CodeMirror merge 并排显示。
历史版本自动备份，可预览后载入编辑器或还原。编辑态 `Ctrl+V` 可直接粘贴截图，自动落盘到 `assets/`
并插入 Markdown 链接（`image/svg+xml` 明确拒绝）。

**组织**：多工作区、多根目录（可增可删）、标签页（可固定）、大纲、批注（划词高亮 + 备注 + 导出，
**高亮与批注永久免锁** —— 它们只写数据库不改原文）、反向链接、最近打开、命令面板、
收藏星标与「未读 / 有批注 / 收藏」筛选、批注面板的「本文 / 全库」聚合视图。
全库视图可以按颜色筛、按关键词搜，然后把**筛完剩下的那批**复制或导出成 Markdown
（不会把筛掉的也带上）；点任意一条会跳到对应文档、自动展开它所在的折叠章节。
侧栏直接新建 / 重命名 / 移入回收站（可还原，**绝不硬删**）；目录右键还能「新建子文件夹」
（走应用内弹窗，不弹系统那种 `window.prompt`；名字原样使用，不会自动补 `.md`）。
文件树是多级可折叠的，并会自动展开到当前文档所在目录；侧栏「本机」标签里有个
**应用内文件夹浏览器** —— 原生选择器会把 `.md` 藏起来、选完还要全量扫描一遍，
所以另开一条只读通道：逐级翻目录、`Backspace` 回上一级、粘贴路径直达、
点 `.md` 直接在阅读区打开，也能把当前目录一键加进工作区。
那条通道**只列名字，不授权**（详见 `docs/ARCHITECTURE.md` §6.8）。

**导出**：独立 HTML（可选把本地图片转成 data URL 内嵌，或保持相对路径）、
打印 / 另存为 PDF、Markdown 原文（逐字节复制，不改编码与换行）、
复制正文到剪贴板、Mermaid 图的 SVG / PNG。
导出走独立的安全通道（`export_save_text` / `export_save_binary`），
目标路径是用户在系统「另存为」里现选的，不复用笔记保存那条路，
也不为了导出临时放宽读写的白名单。

## 安装

两种形态，数据互相隔离：

| | 安装版 | 便携版 |
| --- | --- | --- |
| 产物 | `MD 阅读器_3.0.0_x64-setup.exe`（4.77 MB，每轮重打包会变，预算恒为 <20 MB） | `md-reader-3.0.0-portable-x64.zip`（5.3 MB） |
| 数据位置 | `%APPDATA%\MDReader\` | 解压目录下的 `data\` |
| 卸载 | 走卸载程序，顺带清注册表 | 直接删文件夹 |
| 前提 | Windows 10 1809+ / WebView2 运行时 | 同左 |

便携版靠解压目录里的空文件 `portable.flag` 判定；删掉它就退回安装版行为。

安装版首次启动会**自动**把自己登记进「打开方式」列表（不抢默认程序）。便携版不这么做 ——
有 `portable.flag` 时跳过自动注册，不碰宿主机的注册表；两种形态都可以在
**设置 → 文件关联** 里手动开关，`设置 → 资源管理器右键菜单` 的右键菜单项默认关闭，
要自己拨开才写注册表。应用**不抢**系统默认程序，只把自己加进「打开方式」列表。

## 从源码构建

需要 Node 22+、Rust 1.77+、WebView2。**不要**用代理，构建全程不走 `github.com`。

```powershell
npm install
npm run build            # 前端 → dist/
.\scripts\build-nsis.ps1 # NSIS 安装包 + 便携 zip，一起产出
```

`build-nsis.ps1` 会先跑 `seed-nsis-cache.ps1`，从 `gh-proxy.com` 镜像预置 NSIS 与
`nsis_tauri_utils.dll`（带 SHA1 校验）。**镜像不可达时脚本直接失败退出（exit 3），
绝不回落到直连 `github.com`。** 镜像地址可用 `-Mirror` 或 `$env:MD_GH_MIRROR` 换。

开发：

```powershell
.\scripts\dev.cmd      # Vite dev server + tauri dev
```

## 测试

下表为本地基准参考规模，会随代码变动；以实际运行输出为准。

| 层 | 命令 | 规模 |
| --- | --- | --- |
| Rust 单元 + 集成 | `cd src-tauri; cargo test --offline` | 466 lib + 17 fixtures + 4 migration_readonly + 5 perf（3 跑 / 2 标 `#[ignore]`）+ 14 save_fidelity + 10 scope_guard |
| Rust 性能基准（壁钟，默认不跑） | `cargo test --offline --release --test perf -- --ignored --nocapture --test-threads=1` | 2（`<200ms` 搜索 / `<2s` 扫描） |
| 前端单元 | `node node_modules\vitest\vitest.mjs run` | 36 文件 / 585 用例 |
| 端到端（构建产物，无网） | `node node_modules\@playwright\test\cli.js test` | 154（chromium 149 + perf 5） |
| 类型 / 风格 | `node_modules\.bin\tsc.cmd --noEmit`、`node_modules\.bin\eslint.cmd . --max-warnings 0` | 0 错误 |
| 真机 release 复验 | `node scripts\qa-drive.cjs` | 长驻单实例场景：多扩展名、编码往返与真实字符、冲突/差异视图、锁定态、关标签拦截；**条数以脚本自己打印的 `===== N/N passed =====` 为准**，本文不写死 |
| 真机 release 复验（换启动参数） | `node scripts\qa-drive2.cjs` | 每个场景自己起停实例（私有 run 目录 + `portable.flag`）：1.4b 上次留过标签后的带参冷启动、2.1 单文件模式、3.2 外链应用侧、4.2/4.3/4.4 双目录多根、7.1–7.3 旧库迁移前后 sha256 比对 |

**为什么 `perf` 里的两条毫秒断言标了 `#[ignore]`**：它们守的是**算法复杂度**，
但断言写成壁钟毫秒数，在 dev profile + 16 路并发的 `cargo test` 里必然抖动
（实测到 2015.9ms 撞上 2000ms 预算、默认门禁 `exit 101`）。
现在默认门禁跑的是同文件里两条确定性测试（600 篇语料的搜索结果精确性、
1200 文件的扫描完整性 + 标题缓存一致性），毫秒数只在显式跑 `--ignored` 时验。

**搜索基准为什么要量两条路径**：第三轮审计发现旧版只量了一条 —— 用
`limit: Some(5000)` 把结果集强制放开到全部文件，量出 2020ms 撞死 200ms 预算。
但前端从不传 `limit`（`SearchOptions.limit` 声明了却没有调用点），
真实用户路径恒为 `DEFAULT_LIMIT = 200`。所以现在分开验：
默认路径（limit=200）守 200ms —— 这才是审计书说的「5000 文件搜索 <200ms」；
放开全量（limit=5000）只守线性复杂度（实测约 0.37ms/篇，预算按 0.6ms/篇给）。
顺带修掉一个实现缺陷：旧版在遍历循环里就回读原文取片段，回读发生在截断**之前**，
默认路径下 5000 次读盘里有 4800 次是为被截掉的结果白干的（现在先截断再回读）。

**`scripts/` 下两个驱动都不写死机器路径**：全部从仓库位置推导，
可用 `QA_EXE` / `QA_RUN_DIR` / `QA_DIR` 覆盖。

`fixtures/` 是 22 个典型样本（外加一份 `README.md`，共 23 个文件）—— 中文路径、GB18030、
Shift_JIS、UTF-16 LE/BE、BOM、CRLF、嵌套围栏、复杂表格、Mermaid、KaTeX、Alerts、
原始 HTML 注入、333KB 大文件，由 `scripts/make-fixtures.mjs` 幂等生成。
`.gitattributes` 钉死了它们的字节，因为 `core.autocrlf=true` 会把 CRLF 样本改坏。

## 文档

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — 进程模型、IPC、数据表、安全边界、性能预算
- [`docs/PORTABLE.md`](docs/PORTABLE.md) — 便携版细节

> Android 构建时请先运行 `tauri android init` 以生成本机 `src-tauri/gen/android/tauri.settings.gradle`。

## 已知限制

- 只看 `.md / .markdown / .mdown / .mkd`，不认其他格式（避免误把 `.txt` 拖进来改坏）。
- 单窗口。真的开第二个进程，第二个会把参数转给第一个然后退出。
- 批注按「原文 + 上下文」锚定。原文被改得面目全非后批注会失联，孤儿批注在
  **设置 → 失效记录**里能看到并清理。
- **在应用里**重命名笔记会当场把批注与阅读进度迁到新路径；**在资源管理器里**改名则
  只能靠 watcher 发现「某个旧路径不见了」，此时只提示「要迁移吗」，点确认才动。
- 双栏并排阅读严格限 2 栏，不做三栏以上；也不做 WYSIWYG 单栏混合编辑。
