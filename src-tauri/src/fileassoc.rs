//! N09：Windows 文件关联（双击 `.md` 用本应用打开）。
//!
//! **只写 `HKCU\Software\Classes`**，绝不碰 `HKLM`：
//! * 写 HKCU 不需要管理员权限，用户装的软件不该弹 UAC；
//! * 不污染系统级关联，卸载/关掉开关时能干净还原；
//! * 用户已有的其它 Markdown 编辑器关联不会被抢走（我们只写自己的 ProgID
//!   和 `OpenWithProgids`，不强行改 `.md` 的默认值，除非用户主动要求）。
//!
//! 设计取舍：默认**不强占** `.md` 默认打开方式。很多用户的 `.md` 默认是
//! VS Code / Typora，硬抢会让系统"打开方式"出现意外。我们做的是
//! 「注册本应用，让它出现在"打开方式"列表里」，并提供 `set_default` 开关
//! 让想抢默认的用户自己点。

use std::path::Path;

use crate::error::{AppError, AppResult};

/// ProgID：应用在注册表里的唯一标识
pub const PROG_ID: &str = "MDReader.md";

/// 支持的所有扩展名
pub const EXTS: [&str; 4] = [".md", ".markdown", ".mdown", ".mkd"];

/* ------------------------------------------------------------------ */
/* 注册表基础操作                                                       */
/* ------------------------------------------------------------------ */

#[cfg(windows)]
pub mod winapi {
    use super::*;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_OPTION_NON_VOLATILE,
        REG_SZ,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// 打开（必要时创建）一个 HKCU 下的键
    pub fn create_key(path: &str) -> AppResult<HKEY> {
        let p = wide(path);
        let mut hkey = HKEY::default();
        let mut disp = windows::Win32::System::Registry::REG_CREATE_KEY_DISPOSITION::default();
        let rc = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(p.as_ptr()),
                0,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_READ | KEY_WRITE,
                None,
                &mut hkey,
                Some(&mut disp),
            )
        };
        if rc != ERROR_SUCCESS {
            return Err(AppError::other(format!(
                "创建注册表键失败：{path}（代码 {rc:?}）"
            )));
        }
        Ok(hkey)
    }

    pub fn open_key(path: &str) -> AppResult<Option<HKEY>> {
        let p = wide(path);
        let mut hkey = HKEY::default();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(p.as_ptr()),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if rc == ERROR_SUCCESS {
            Ok(Some(hkey))
        } else {
            Ok(None)
        }
    }

    /// 打开一个键用于**读写**（删除值需要写权限）
    pub fn open_key_write(path: &str) -> AppResult<Option<HKEY>> {
        let p = wide(path);
        let mut hkey = HKEY::default();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(p.as_ptr()),
                0,
                KEY_READ | KEY_WRITE,
                &mut hkey,
            )
        };
        if rc == ERROR_SUCCESS {
            Ok(Some(hkey))
        } else {
            Ok(None)
        }
    }

    pub fn close(hkey: HKEY) {
        unsafe {
            let _ = RegCloseKey(hkey);
        }
    }

    /// 写一个 REG_SZ 值
    pub fn set_sz(hkey: HKEY, name: &str, value: &str) -> AppResult<()> {
        let n = wide(name);
        let v = wide(value);
        let rc = unsafe {
            RegSetValueExW(
                hkey,
                PCWSTR(n.as_ptr()),
                0,
                REG_SZ,
                Some(std::slice::from_raw_parts(
                    v.as_ptr() as *const u8,
                    v.len() * 2,
                )),
            )
        };
        if rc != ERROR_SUCCESS {
            return Err(AppError::other(format!(
                "写注册表值失败：{name}（代码 {rc:?}）"
            )));
        }
        Ok(())
    }

    /// 读一个 REG_SZ 值；不存在返回 None
    pub fn get_sz(hkey: HKEY, name: &str) -> Option<String> {
        let n = wide(name);
        let mut buf = vec![0u8; 2048];
        let mut len = buf.len() as u32;
        let mut ty = REG_SZ;
        let rc = unsafe {
            RegQueryValueExW(
                hkey,
                PCWSTR(n.as_ptr()),
                None,
                Some(&mut ty),
                Some(buf.as_mut_ptr()),
                Some(&mut len),
            )
        };
        if rc != ERROR_SUCCESS {
            return None;
        }
        let u16s: Vec<u16> = buf[..len as usize]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let end = u16s.iter().position(|&c| c == 0).unwrap_or(u16s.len());
        String::from_utf16(&u16s[..end]).ok()
    }

    /// 递归删除一个键（不存在不算错）
    pub fn delete_tree(path: &str) -> AppResult<()> {
        let p = wide(path);
        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(p.as_ptr()));
        }
        Ok(())
    }

    /// 删除某个键下的一个值
    pub fn delete_value(hkey: HKEY, name: &str) -> AppResult<()> {
        use windows::Win32::System::Registry::RegDeleteValueW;
        let n = wide(name);
        unsafe {
            let _ = RegDeleteValueW(hkey, PCWSTR(n.as_ptr()));
        }
        Ok(())
    }
}

/* ------------------------------------------------------------------ */
/* 对外接口                                                             */
/* ------------------------------------------------------------------ */

/// 当前可执行文件路径（Windows 下转成反斜杠，注册表里习惯这个写法）
///
/// v3.2：整个文件关联体系只有 Windows 有（注册表 + Win32 Shell API），
/// 非 Windows 平台走 `#[cfg(not(windows))]` 的「不支持」实现，这组辅助函数
/// 只在 Windows 分支被调用 —— 显式 `cfg` 掉才不会在 Android 上刷 4 条
/// 「never used」警告。
#[cfg(any(windows, test))]
fn exe_path() -> AppResult<String> {
    let exe =
        std::env::current_exe().map_err(|e| AppError::other(format!("取不到程序路径：{e}")))?;
    Ok(exe.to_string_lossy().replace('/', "\\"))
}

/// 生成 `"<exe>" "%1"` 形式的打开命令
#[cfg(any(windows, test))]
fn open_command(exe: &str) -> String {
    format!("\"{exe}\" \"%1\"")
}

/// 应用显示名（写入注册表的友好名称）
#[cfg(any(windows, test))]
const APP_NAME: &str = "MD Reader";
/// 文件类型的友好名称（资源管理器「类型」列显示的就是它）
#[cfg(any(windows, test))]
const TYPE_NAME: &str = "Markdown 文档";

/// 注册文件关联：写 ProgID、写 OpenWithProgids、写 DefaultIcon。
///
/// 不修改 `.md` 的默认值（除非调用 `set_default`）。
#[cfg(windows)]
pub fn register() -> AppResult<()> {
    let exe = exe_path()?;

    // 1. ProgID：`HKCU\Software\Classes\MDReader.md`
    {
        let k = winapi::create_key(&format!("Software\\Classes\\{PROG_ID}"))?;
        winapi::set_sz(k, "", TYPE_NAME)?;
        winapi::set_sz(k, "FriendlyTypeName", TYPE_NAME)?;
        winapi::close(k);

        let k = winapi::create_key(&format!("Software\\Classes\\{PROG_ID}\\DefaultIcon"))?;
        winapi::set_sz(k, "", &format!("\"{exe}\",0"))?;
        winapi::close(k);

        // 支持多选时一次打开多个文件
        //
        // `MultiSelectModel` 决定资源管理器把多个选中项交给本程序几次：
        //   * `Player`（默认）—— 一次调用传多个路径（`"%1"` 收到全部），
        //     本应用正是靠这个把多选当「成批打开」处理；
        //   * `Single` —— 每个文件各起一个进程；
        //   * `Document` —— 只给第一个。
        // 不写这个值时 Windows 默认 `Document`，多选双击只会打开其中一个。
        // 与 `shellmenu.rs:124` 的右键菜单保持同一个取值。
        let k = winapi::create_key(&format!("Software\\Classes\\{PROG_ID}\\shell\\open"))?;
        winapi::set_sz(k, "MultiSelectModel", "Player")?;
        winapi::close(k);
        let k = winapi::create_key(&format!(
            "Software\\Classes\\{PROG_ID}\\shell\\open\\command"
        ))?;
        winapi::set_sz(k, "", &open_command(&exe))?;
        winapi::close(k);

        // 「打开方式」列表里显示的名字
        let k = winapi::create_key(&format!("Software\\Classes\\{PROG_ID}\\Application"))?;
        winapi::set_sz(k, "ApplicationName", APP_NAME)?;
        winapi::set_sz(k, "ApplicationIcon", &format!("\"{exe}\",0"))?;
        winapi::close(k);
    }

    // 2. 让本应用出现在「打开方式」列表里（不抢默认）
    for ext in EXTS {
        let k = winapi::create_key(&format!("Software\\Classes\\{ext}\\OpenWithProgids"))?;
        // 值名就是 ProgID，数据留空
        winapi::set_sz(k, PROG_ID, "")?;
        winapi::close(k);
    }

    Ok(())
}

/// 撤销文件关联。只删自己写的东西，不碰其它编辑器的注册。
#[cfg(windows)]
pub fn unregister() -> AppResult<()> {
    winapi::delete_tree(&format!("Software\\Classes\\{PROG_ID}"))?;
    for ext in EXTS {
        let path = format!("Software\\Classes\\{ext}\\OpenWithProgids");
        // 删除值需要写权限：open_key 用的是 KEY_READ，删不掉（踩过一次）
        if let Some(k) = winapi::open_key_write(&path)? {
            winapi::delete_value(k, PROG_ID)?;
            winapi::close(k);
        }
        // 如果用户设过默认值且指向我们，一并清掉
        clear_default_if_ours(ext)?;
    }
    Ok(())
}

/// 如果 `.md` 的默认值指向我们，清掉（撤销关联时用）
#[cfg(windows)]
fn clear_default_if_ours(ext: &str) -> AppResult<()> {
    if let Some(k) = winapi::open_key(&format!("Software\\Classes\\{ext}"))? {
        let cur = winapi::get_sz(k, "");
        winapi::close(k);
        if cur.as_deref() == Some(PROG_ID) {
            // 同样需要写权限
            let k = winapi::create_key(&format!("Software\\Classes\\{ext}"))?;
            winapi::delete_value(k, "")?;
            winapi::close(k);
        }
    }
    Ok(())
}

/// 把本应用设为 `.md` 的默认打开方式。
///
/// 这是用户主动点的操作，所以会真的写默认值。
#[cfg(windows)]
pub fn set_default(ext: &str) -> AppResult<()> {
    if !EXTS.contains(&ext) {
        return Err(AppError::other(format!("不支持的扩展名：{ext}")));
    }
    // 先确保 ProgID 存在
    register()?;
    let k = winapi::create_key(&format!("Software\\Classes\\{ext}"))?;
    winapi::set_sz(k, "", PROG_ID)?;
    winapi::close(k);
    Ok(())
}

/// 查询当前关联状态，给设置页显示用。
#[cfg(windows)]
pub fn query() -> AppResult<serde_json::Value> {
    let exe = exe_path().unwrap_or_default();
    let mut registered = true;
    let mut detail: Vec<serde_json::Value> = Vec::new();

    // ProgID 是否存在且指向当前 exe
    let (prog_exists, prog_exe_ok) = match winapi::open_key(&format!(
        "Software\\Classes\\{PROG_ID}\\shell\\open\\command"
    ))? {
        Some(k) => {
            let cmd = winapi::get_sz(k, "").unwrap_or_default();
            winapi::close(k);
            // 比较时忽略大小写和引号差异
            let norm = |s: &str| s.replace('/', "\\").to_lowercase();
            let ok = !exe.is_empty() && norm(&cmd).contains(&norm(&exe));
            (true, ok)
        }
        None => (false, false),
    };

    if !prog_exists || !prog_exe_ok {
        registered = false;
    }

    let mut defaults: Vec<serde_json::Value> = Vec::new();
    for ext in EXTS {
        let is_default = match winapi::open_key(&format!("Software\\Classes\\{ext}"))? {
            Some(k) => {
                let cur = winapi::get_sz(k, "");
                winapi::close(k);
                cur.as_deref() == Some(PROG_ID)
            }
            None => false,
        };
        let in_open_with =
            match winapi::open_key(&format!("Software\\Classes\\{ext}\\OpenWithProgids"))? {
                Some(k) => {
                    let has = winapi::get_sz(k, PROG_ID).is_some();
                    winapi::close(k);
                    has
                }
                None => false,
            };
        if !in_open_with {
            registered = false;
        }
        defaults.push(serde_json::json!({
            "ext": ext,
            "isDefault": is_default,
            "inOpenWith": in_open_with,
        }));
        detail.push(serde_json::json!({ "ext": ext }));
    }

    Ok(serde_json::json!({
        "supported": true,
        "registered": registered,
        "progId": PROG_ID,
        "exe": exe,
        "extensions": defaults,
        // 扩展名清单，设置页直接渲染勾选框
        "supportedExts": EXTS,
        "detail": detail,
    }))
}

/* ------------------------------------------------------------------ */
/* 非 Windows：全部空实现，保证可编译                                    */
/* ------------------------------------------------------------------ */

#[cfg(not(windows))]
pub fn register() -> AppResult<()> {
    Err(AppError::other("文件关联目前只支持 Windows"))
}
#[cfg(not(windows))]
pub fn unregister() -> AppResult<()> {
    Ok(())
}
#[cfg(not(windows))]
pub fn set_default(_ext: &str) -> AppResult<()> {
    Err(AppError::other("文件关联目前只支持 Windows"))
}
#[cfg(not(windows))]
pub fn query() -> AppResult<serde_json::Value> {
    Ok(serde_json::json!({ "supported": false, "registered": false }))
}

/// 判断某个路径是不是我们支持的 Markdown 文件
pub fn is_markdown(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let lower = format!(".{}", ext.to_lowercase());
    EXTS.contains(&lower.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_markdown_extensions() {
        assert!(is_markdown(Path::new("a.md")));
        assert!(is_markdown(Path::new("a.MD")));
        assert!(is_markdown(Path::new("a.markdown")));
        assert!(is_markdown(Path::new("a.mdown")));
        assert!(is_markdown(Path::new("a.mkd")));
        assert!(!is_markdown(Path::new("a.txt")));
        assert!(!is_markdown(Path::new("a")));
        assert!(!is_markdown(Path::new("a.md.bak")));
    }

    #[test]
    fn open_command_quotes_exe_and_percent1() {
        let cmd = open_command(r"D:\Projects\md-reader\md-reader.exe");
        assert_eq!(cmd, "\"D:\\Projects\\md-reader\\md-reader.exe\" \"%1\"");
    }

    #[test]
    fn prog_id_is_stable() {
        // 改这个值会让老用户的关联失效，必须是常量
        assert_eq!(PROG_ID, "MDReader.md");
        assert_eq!(EXTS.len(), 4);
    }
}
