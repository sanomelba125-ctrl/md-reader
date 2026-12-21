//! N12：Windows 资源管理器右键菜单。
//!
//! 在三个位置提供「用 MD 阅读器打开」：
//!
//! | 位置 | 注册表键 |
//! | --- | --- |
//! | `.md`/`.markdown`/`.mdown`/`.mkd` 上右键 | `HKCU\Software\Classes\SystemFileAssociations\<ext>\shell\MDReader` |
//! | 文件夹上右键 | `HKCU\Software\Classes\Directory\shell\MDReader` |
//! | 文件夹空白处右键 | `HKCU\Software\Classes\Directory\Background\shell\MDReader` |
//!
//! **只写 HKCU**：不需要管理员权限，且卸载时能干净删掉自己写的东西。
//!
//! 设计要点：
//! * `MultiSelectModel=Player` 让多选文件时只启动一个进程（走单实例转发）。
//! * 文件夹/空白处用 `%V`（当前文件夹），文件用 `%1`。
//! * 卸载就是递归删自己那几个键，不动任何别人的注册项。
//! * **文件类必须覆盖全部四个扩展名**。`SystemFileAssociations` 是按扩展名
//!   分表的，`SystemFileAssociations\.md` 只对 `.md` 生效 —— 早先只写了一条，
//!   于是 `.markdown` / `.mdown` / `.mkd` 上右键根本不出现菜单，而
//!   `fileassoc::EXTS` 是四个（双击能打开、右键却没有，自相矛盾）。
//!   现在直接以 `fileassoc::EXTS` 为唯一真源逐个挂。

use crate::error::AppResult;

/// v3.2：这一项只有 Windows 实现（`mod imp`）用得到 —— 其它平台走
/// `#[cfg(not(windows))]` 的「不支持」版本，不引它也不会刷 never-used 警告。
#[cfg(windows)]
use self::targets::MenuTarget;

/// 菜单项在注册表里的键名（统一前缀，便于整体清理）
pub const MENU_KEY: &str = "MDReader";

/// 菜单显示文字
#[cfg(windows)]
const MENU_LABEL: &str = "用 MD 阅读器打开";

/// 右键菜单的三类目标
pub mod targets {
    /// 右键菜单的三类目标
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum MenuTarget {
        /// Markdown 文件（四个扩展名各一份）
        File,
        /// 文件夹图标
        Directory,
        /// 文件夹空白处
        Background,
    }

    impl MenuTarget {
        /// 相对于 `HKCU\Software\Classes` 的父键路径列表。
        ///
        /// 文件类返回四条（每个 Markdown 扩展名一条），其余两类各一条。
        /// 调用方必须全部遍历 —— 只处理第一条会让 `.markdown` 之类没菜单。
        pub fn classes_paths(&self) -> Vec<String> {
            match self {
                Self::File => crate::fileassoc::EXTS
                    .iter()
                    .map(|ext| format!("SystemFileAssociations\\{ext}"))
                    .collect(),
                Self::Directory => vec!["Directory".to_string()],
                Self::Background => vec!["Directory\\Background".to_string()],
            }
        }

        /// 传参占位符：文件用 `%1`，目录相关用 `%V`
        pub fn arg_placeholder(&self) -> &'static str {
            match self {
                Self::File => "%1",
                _ => "%V",
            }
        }

        /// 给前端看的稳定 id
        pub fn id(&self) -> &'static str {
            match self {
                Self::File => "file",
                Self::Directory => "directory",
                Self::Background => "background",
            }
        }

        /// 完整的注册表路径列表（相对 HKCU）
        pub fn shell_keys(&self) -> Vec<String> {
            self.classes_paths()
                .into_iter()
                .map(|p| {
                    format!(
                        "Software\\Classes\\{p}\\shell\\{}",
                        crate::shellmenu::MENU_KEY
                    )
                })
                .collect()
        }
    }

    /// 三类目标，顺序固定（前端展示用）
    pub const ALL: [MenuTarget; 3] = [
        MenuTarget::File,
        MenuTarget::Directory,
        MenuTarget::Background,
    ];
}

/* ------------------------------------------------------------------ */
/* Windows 实现                                                        */
/* ------------------------------------------------------------------ */

#[cfg(windows)]
mod imp {
    use super::*;
    use crate::error::AppError;
    use crate::fileassoc::winapi;

    pub fn exe_path() -> AppResult<String> {
        let exe =
            std::env::current_exe().map_err(|e| AppError::other(format!("取不到程序路径：{e}")))?;
        Ok(exe.to_string_lossy().replace('/', "\\"))
    }

    /// 写入某一类目标的菜单项（文件类会写全部四个扩展名）
    pub fn ensure(t: MenuTarget, exe: &str) -> AppResult<()> {
        for base in t.shell_keys() {
            let k = winapi::create_key(&base)?;
            winapi::set_sz(k, "", MENU_LABEL)?;
            winapi::set_sz(k, "Icon", &format!("\"{exe}\",0"))?;
            // 多选时只启动一个进程（靠单实例转发处理其余路径）
            winapi::set_sz(k, "MultiSelectModel", "Player")?;
            winapi::close(k);

            let k = winapi::create_key(&format!("{base}\\command"))?;
            winapi::set_sz(k, "", &format!("\"{exe}\" \"{}\"", t.arg_placeholder()))?;
            winapi::close(k);
        }
        Ok(())
    }

    /// 这一类目标是否**全部**注册好了，并且都指向当前这个 exe。
    ///
    /// 必须是「全部」：文件类有四个扩展名，只挂上 `.md` 也算没装好 ——
    /// 状态灯亮着而右键菜单缺三项，比灯不亮更让人困惑。
    ///
    /// **还必须指向当前 exe**（第五轮审计真缺陷）：早先这里只判
    /// `cmd.is_some()`，于是把应用装到新目录之后，注册表里仍指着旧的
    /// （可能已经被删掉的）路径，而设置页的状态灯依然亮着「已添加」——
    /// 用户右键点下去只会得到「找不到文件」。安装版换目录、便携版换盘符
    /// 都会踩到。判据与 `fileassoc::query` 的 `prog_exe_ok` 保持一致：
    /// 归一化斜杠与大小写后做子串比较，容忍 `"C:\a b\x.exe" "%1"` 这类引号写法。
    pub fn exists(t: MenuTarget) -> bool {
        let exe = exe_path().unwrap_or_default();
        let norm = |s: &str| s.replace('/', "\\").to_lowercase();
        let want = norm(&exe);
        t.shell_keys()
            .into_iter()
            .all(|base| match winapi::open_key(&format!("{base}\\command")) {
                Ok(Some(k)) => {
                    let cmd = winapi::get_sz(k, "").unwrap_or_default();
                    winapi::close(k);
                    !cmd.is_empty() && (want.is_empty() || norm(&cmd).contains(&want))
                }
                _ => false,
            })
    }

    pub fn remove(t: MenuTarget) -> AppResult<()> {
        // 旧版只写过 `.md` 一条，所以清理时也要顺带删掉那一份 —— 否则
        // 升级后关一次开关，`.md` 的残留菜单项会永远留着。
        let mut keys = t.shell_keys();
        if t == MenuTarget::File {
            keys.push(format!(
                "Software\\Classes\\SystemFileAssociations\\.md\\shell\\{}",
                crate::shellmenu::MENU_KEY
            ));
        }
        let mut first_err: Option<crate::error::AppError> = None;
        for k in keys {
            if let Err(e) = winapi::delete_tree(&k) {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
        match first_err {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

/* ------------------------------------------------------------------ */
/* 对外接口                                                             */
/* ------------------------------------------------------------------ */

/// 查询三类右键菜单的注册状态
#[cfg(windows)]
pub fn status() -> AppResult<serde_json::Value> {
    let exe = imp::exe_path().unwrap_or_default();
    let mut items: Vec<serde_json::Value> = Vec::new();
    let mut all_on = true;

    for t in crate::shellmenu::targets::ALL {
        let on = imp::exists(t);
        if !on {
            all_on = false;
        }
        items.push(serde_json::json!({
            "id": t.id(),
            "label": MENU_LABEL,
            "enabled": on,
        }));
    }

    Ok(serde_json::json!({
        "supported": true,
        "enabled": all_on,
        "label": MENU_LABEL,
        "exe": exe,
        "targets": items,
    }))
}

/// 开关右键菜单。`true` 注册三类，`false` 全部删除。
#[cfg(windows)]
pub fn set_enabled(enabled: bool) -> AppResult<serde_json::Value> {
    let exe = imp::exe_path()?;
    if enabled {
        for t in crate::shellmenu::targets::ALL {
            imp::ensure(t, &exe)?;
        }
    } else {
        for t in crate::shellmenu::targets::ALL {
            imp::remove(t)?;
        }
    }
    status()
}

/* 非 Windows 空实现 */
#[cfg(not(windows))]
pub fn status() -> AppResult<serde_json::Value> {
    Ok(serde_json::json!({
        "supported": false,
        "enabled": false,
        "targets": [],
    }))
}
#[cfg(not(windows))]
pub fn set_enabled(_enabled: bool) -> AppResult<serde_json::Value> {
    Ok(serde_json::json!({
        "supported": false,
        "enabled": false,
        "targets": [],
    }))
}

#[cfg(test)]
mod tests {
    use super::targets::{MenuTarget, ALL};

    #[test]
    fn three_targets_in_stable_order() {
        assert_eq!(ALL.len(), 3);
        assert_eq!(MenuTarget::File.id(), "file");
        assert_eq!(MenuTarget::Directory.id(), "directory");
        assert_eq!(MenuTarget::Background.id(), "background");
    }

    #[test]
    fn file_uses_percent1_dir_uses_percent_v() {
        // 文件传的是文件路径，文件夹传的是当前目录
        assert_eq!(MenuTarget::File.arg_placeholder(), "%1");
        assert_eq!(MenuTarget::Directory.arg_placeholder(), "%V");
        assert_eq!(MenuTarget::Background.arg_placeholder(), "%V");
    }

    #[test]
    fn registry_paths_stay_under_hkcu_classes() {
        // 硬性约束：所有路径都必须在 HKCU\Software\Classes 之下
        for t in ALL {
            for p in t.shell_keys() {
                assert!(
                    p.starts_with("Software\\Classes\\"),
                    "必须在 HKCU\\Software\\Classes 下: {p}"
                );
                assert!(p.ends_with(super::MENU_KEY), "必须用统一键名: {p}");
            }
        }
    }

    #[test]
    fn file_target_covers_every_markdown_extension() {
        // 审计 P2-1：SystemFileAssociations 是按扩展名分表的，
        // 只写 `.md` 会让 `.markdown`/`.mdown`/`.mkd` 右键没有菜单。
        let keys = MenuTarget::File.shell_keys();
        assert_eq!(
            keys.len(),
            crate::fileassoc::EXTS.len(),
            "文件类必须为每个 Markdown 扩展名各写一条"
        );
        for ext in crate::fileassoc::EXTS {
            let want = format!("SystemFileAssociations\\{ext}");
            assert!(
                keys.iter().any(|k| k.contains(&want)),
                "缺少 {ext} 的右键菜单键，实际: {keys:?}"
            );
        }
    }

    #[test]
    fn dir_and_bg_have_exactly_one_key() {
        assert_eq!(MenuTarget::Directory.shell_keys().len(), 1);
        assert_eq!(MenuTarget::Background.shell_keys().len(), 1);
    }

    #[test]
    fn menu_label_is_the_same_for_all_targets() {
        // 三类目标共用一个文案与一个键名，前端才能只渲染一个开关
        for t in ALL {
            for k in t.shell_keys() {
                assert!(k.ends_with(&format!("\\shell\\{}", super::MENU_KEY)));
            }
        }
    }

    /// 第五轮审计回归：状态判断必须带「指向当前 exe」，不能只看「有没有命令」。
    ///
    /// 这个测试不能直接调 `imp::exists`（它会去读真实注册表、依赖当前 exe 路径），
    /// 所以把判据那段归一化+子串匹配的逻辑单独钉住。判据必须与
    /// `fileassoc::query` 的 `prog_exe_ok` 一致，否则两处状态灯会互相矛盾。
    #[test]
    fn exe_match_ignores_slash_case_and_quotes() {
        fn matches(cmd: &str, exe: &str) -> bool {
            let norm = |s: &str| s.replace('/', "\\").to_lowercase();
            let want = norm(exe);
            !cmd.is_empty() && (want.is_empty() || norm(cmd).contains(&want))
        }
        let exe = "D:\\Apps\\md-reader\\md-reader.exe";
        // 我们的写法的各种等价形态
        assert!(matches("\"D:\\Apps\\md-reader\\md-reader.exe\" \"%1\"", exe));
        assert!(matches("\"D:\\Apps\\md-reader\\md-reader.exe\" \"%V\"", exe));
        assert!(matches("\"D:\\Apps\\md-reader\\md-reader.exe\"", exe));
        // 大小写不同、正斜杠不同：都算同一个 exe（Windows 路径不区分大小写）
        assert!(matches("\"D:\\Apps\\md-reader\\MD-READER.EXE\" \"%1\"", exe));
        assert!(matches("\"D:/Apps/md-reader/md-reader.exe\" \"%1\"", exe));
        // 换过安装目录：旧路径不能算数（否则状态灯骗人）
        assert!(!matches("\"C:\\Temp\\qa4run\\md-reader.exe\" \"%1\"", exe));
        assert!(!matches("\"C:\\Apps\\md-reader\\md-reader.exe\" \"%1\"", exe));
        // 空命令算没注册
        assert!(!matches("", exe));
        // 只是同名的别的程序也不算
        assert!(!matches(
            "\"D:\\Apps\\md-reader\\md-reader-helper.exe\" \"%1\"",
            exe
        ));
    }
}
