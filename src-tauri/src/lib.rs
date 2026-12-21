//! MD 阅读器 v3 后端入口。
//!
//! 本文件只做**装配**：注册模块、注册插件、注册 IPC 命令、处理单实例转发。
//! 业务逻辑分别在下列模块里：
//! * [`error`]        统一错误
//! * [`path_guard`]   路径规范化与作用域守卫（安全模型基石）
//! * [`state`]        应用运行时共享状态
//! * [`commands`]     IPC 命令层

pub mod asset;
pub mod browse;
pub mod commands;
pub mod doc_io;
pub mod error;
pub mod export;
pub mod fileassoc;
pub mod fs_ops;
pub mod history;
pub mod migrate;
pub mod path_guard;
pub mod relink;
pub mod scanner;
pub mod search;
pub mod shell;
pub mod shellmenu;
pub mod state;
pub mod store;
pub mod watcher;
// v3.2：`watcher_push` 与 `window_state` 依赖桌面端的窗口/文件监听能力
// （`WebviewWindow::unminimize`、`center`、`maximize` 在 Android 上不存在），
// 整模块只在桌面端编译，模块里的 `install()` 调用也已被 `#[cfg(desktop)]` 包住。
#[cfg(desktop)]
pub mod watcher_push;
#[cfg(desktop)]
pub mod window_state;
pub mod workspace;

use state::AppState;

/// 构建并运行 Tauri 应用。
///
/// `mobile_entry_point` 是 Tauri 2 在 Android/iOS 上找到入口的标记：
/// 移动端没有 `main()`，原生层通过 JNI 反射这个符号启动 Rust 侧。
/// 桌面端这个属性被展开成空（`cfg(mobile)` 在桌面下不成立）。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or("md_reader_lib=info,warn"),
    )
    .init();

    let builder = tauri::Builder::default()
        // P0-2：自己注册 `asset` 协议，**覆盖** Tauri 内置实现。
        //
        // 内置实现靠 `Scope`（glob 模式列表）授权，而那份 Scope 只有 forbid 没有
        // unforbid，且 forbid 无条件优先——`workspace_switch` 的「先收回旧根再放行
        // 新根」会让公共目录被永久禁止，图片全部 403（详见 `asset.rs` 头部注释）。
        // 这里换成实时查询 `ScopeGuard` + 可撤销的额外放行集合。
        //
        // Tauri 在 `manager/webview.rs` 里先收集用户注册的 scheme，之后才
        // `if !registered_scheme_protocols.contains("asset")` 装内置的那份，
        // 所以这个注册能真正接管。
        .register_uri_scheme_protocol("asset", crate::asset::serve)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::new());

    // 单实例转发是桌面独有的概念：Android 上应用进程由 Activity 生命周期
    // 管理，同一个包不会被启动第二份，插件本身也只在桌面端编译
    // （见 Cargo.toml 的 `cfg(not(any(android, ios)))` 依赖表）。
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        // 第二个实例启动：把参数转发给已存在的窗口（F33 / N01）
        commands::handle_second_instance(app, argv);
    }));

    builder
        // P0-3：起一条常驻线程，由**后端**主动推送 `fs-changed`。
        //
        // 以前只有 `commands::watch_pump`，前端每 400ms invoke 一次才推——
        // 本质仍是轮询，前端一忙就会漏推（改文件不刷新，切标签页才刷出来）。
        // 这里在 setup 阶段起线程；`watch_pump` / `watch_poll` 保留作兜底，
        // 事件通道在窗口最小化 / WebView2 挂起时仍可能丢事件。
        .setup(|app| {
            // v3.2：Android 的数据目录必须从 Tauri 应用上下文取。
            //
            // 桌面端走 `resolve_data_dir()` 原有逻辑（便携模式优先，否则
            // `%APPDATA%\MDReader`），一个字都不改；Android 上没有
            // `APPDATA`，会被兜底到 `temp_dir()` —— 系统会清理临时目录，
            // 阅读进度与批注重启即失。详见 `AppState::set_data_dir`。
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                if let Ok(dir) = app.path().app_data_dir() {
                    let state = app.state::<AppState>();
                    state.set_data_dir(dir, crate::state::DataLayout::Roaming);
                }
            }

            // 文件监听常驻线程与窗口几何记忆都是桌面能力：
            // Android 侧由 `md-android-resume` 事件驱动增量刷新，
            // 也不存在「窗口位置记忆」这回事。
            #[cfg(desktop)]
            {
                crate::watcher_push::spawn(app.handle().clone());
                // R11-S2：窗口位置/尺寸记忆（含「副屏拔了自动居中」与
                // 「最大化不覆盖正常尺寸」两个 Windows 坑，详见 window_state.rs）。
                crate::window_state::install(app.handle());
            }

            let _ = &app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::backend_ready,
            commands::root_add,
            commands::root_remove,
            commands::root_list,
            commands::workspace_list,
            commands::workspace_save,
            // P1-6：另存为**新**工作区 —— `workspace_save` 是 upsert，
            // 只会改名，建不出第二条记录（验收标准要求「可新建保存多个」）
            commands::workspace_create,
            commands::workspace_switch,
            // P1-6：多命名工作区的删除入口（前端此前完全没有接）
            commands::workspace_delete,
            commands::file_allow_standalone,
            commands::file_revoke_standalone,
            commands::tree_list,
            commands::tree_list_path,
            // P1-7：可取消的后台扫描（带 scan-progress 进度事件）
            commands::tree_scan,
            commands::doc_read,
            commands::startup_paths,
            commands::search_query,
            commands::backlinks_get,
            commands::progress_get,
            commands::progress_patch,
            commands::progress_all,
            commands::recent_list,
            commands::recent_push,
            commands::recent_remove,
            commands::recent_pin,
            commands::ui_get_all,
            commands::ui_get,
            commands::ui_set,
            commands::session_get,
            commands::session_set,
            // M4：待办 / 批注
            commands::task_toggle,
            commands::ann_list,
            commands::ann_add,
            commands::ann_update,
            commands::ann_delete,
            commands::ann_clear,
            commands::ann_counts,
            commands::ann_export,
            // M5：保存 / 历史
            commands::doc_save,
            commands::history_list,
            commands::history_read,
            // M6：实时同步
            commands::watch_start,
            commands::watch_stop,
            commands::watch_poll,
            commands::watch_pump,
            commands::watch_note_self_write,
            commands::watch_status,
            // P1-7：取消后台扫描
            commands::scan_cancel,
            // M8：旧版迁移 / 批注重关联 / 文件关联 / 右键菜单
            commands::migrate_probe,
            commands::migrate_run,
            commands::migrate_run_from,
            commands::relink_candidates,
            commands::relink_apply,
            commands::relink_orphans,
            // P1-4：设置页的孤儿记录清理入口（清批注 + 清进度）。
            commands::relink_orphan_clean,
            commands::file_assoc_status,
            commands::file_assoc_register,
            commands::file_assoc_unregister,
            commands::file_assoc_set_default,
            commands::shell_context_menu_get,
            commands::shell_context_menu_set,
            // P0-1：链接分流（外链 / 本地文件 / 文件夹中显示）
            commands::shell_open,
            commands::shell_reveal,
            commands::shell_ext_info,
            // R11-S6：用指定程序打开（逐参传递，危险扩展名直接拒）
            commands::shell_open_with,
            // R6-1：安全原生导出通道（Rust 弹另存为 + 白名单后缀 + 原子写盘）
            export::export_save_text,
            export::export_save_binary,
            export::export_copy_source,
            // R7-2：本机文件夹浏览（纯只读，不产生任何权限）
            browse::fs_browse_roots,
            browse::fs_browse_dir,
            // R11-S6：本机浏览面板的「在文件夹中显示」—— 不走 ScopeGuard
            // （本机浏览器不产生权限），改用「绝对路径 + 真实存在」的边界。
            browse::browse_reveal,
            // R15 Phase 1：F1 侧栏文件管理 + F3 全库批注 + F4 粘贴截图落盘
            commands::ann_list_all,
            commands::fs_create_file,
            commands::fs_rename_file,
            commands::fs_trash_file,
            commands::doc_save_pasted_image,
            // R16-5：防崩溃草稿（只写应用私有 SQLite，绝不碰用户 .md 原文件）
            commands::draft_save,
            commands::draft_get,
            commands::draft_delete,
            // R16-6：侧栏右键「新建子文件夹」
            commands::fs_create_dir,
        ])
        .run(tauri::generate_context!())
        .expect("启动 Tauri 应用失败");
}
