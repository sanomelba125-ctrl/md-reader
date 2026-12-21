//! 旧版迁移的**只读不变量**测试（第二轮审计 §11 要求把「7.4 旧文件 ACL 不变」
//! 从人工步骤转成自动化）。
//!
//! 架构文档 §4.2 与 §9 定死了两条约束，本文件逐条钉住：
//!
//! 1. 迁移**只读**旧版的 `_tools/state/state.json` 与 `_tools/state/history/`，
//!    一个字节都不能写（内容哈希必须逐字节相同）。
//! 2. 迁移**不碰**旧文件的 ACL / 所有者 / 修改时间 —— 我们没有任何理由去改
//!    用户笔记目录的安全设置，`SetNamedSecurityInfoW` 之类的调用一个都不该出现。
//!
//! 第 2 条以前只写在 `docs/MANUAL_QA.md` 7.4 里让人手点，而人工步骤没人跑
//! 就等于没验过。这里直接用 Win32 的 `GetNamedSecurityInfoW` 取 DACL 原始
//! 字节（`AclRevision` + `AclSize` + `AceCount` + 全部 ACE 字节），迁移前后
//! 逐字节比对 —— 比 `icacls` 文本更严格（`icacls` 会归一化顺序和缩写）。

use std::path::{Path, PathBuf};

use md_reader_lib::migrate;
use md_reader_lib::store::Store;

/* ============================== 夹具 ============================== */

/// 造一个 `临时根/_tools/state/{state.json,history/}` + 两篇笔记。
///
/// 返回 `(TempDir, 根目录)`；`TempDir` 必须活到测试结束（它一 drop 就删目录）。
fn seed() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().expect("tmpdir");
    let root = tmp.path().join("notes");
    let state = root.join("_tools").join("state");
    std::fs::create_dir_all(&state).expect("mkdir state");

    let state_json = r#"{
      "version": 2,
      "progress": {
        "第一篇.md": {"ratio": 0.42, "read": false, "reads": 3, "at": 1700000000000}
      },
      "recent": ["第一篇.md"],
      "annt": {
        "第一篇.md": [
          {"id": "a-old-1", "text": "旧版批注", "prefix": "前", "suffix": "后", "start": 7, "at": "2026-11-01 10:00:00"}
        ]
      }
    }"#;
    std::fs::write(state.join("state.json"), state_json).expect("write state");

    // 历史备份：目录名是「相对路径把 / 换成 __」，文件名是旧时间戳
    let hist = state.join("history").join("第一篇.md");
    std::fs::create_dir_all(&hist).expect("mkdir hist");
    std::fs::write(
        hist.join("20261101-100000-000.bak"),
        b"# \xe6\x97\xa7\xe7\x89\x88\n",
    )
    .expect("write bak");

    std::fs::write(root.join("第一篇.md"), "# 第一部分\n\n正文\n").expect("write md");
    std::fs::write(root.join("第二篇.md"), "# 第二部分\n").expect("write md 2");

    (tmp, root)
}

fn state_dir(root: &Path) -> PathBuf {
    root.join("_tools").join("state")
}

/// 递归收集一棵子树里所有文件的 `(相对路径, 字节, 修改时间)`。
///
/// 修改时间单独记：内容相同但 mtime 变了，也是「写过」的证据
/// （真写盘即使用相同的字节，也很难让 mtime 一模一样）。
fn snapshot_tree(root: &Path) -> Vec<(String, Vec<u8>, std::time::SystemTime)> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
                continue;
            }
            let rel = p
                .strip_prefix(root)
                .map(|r| r.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| p.to_string_lossy().to_string());
            let bytes = std::fs::read(&p).unwrap_or_default();
            let mtime = e
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            out.push((rel, bytes, mtime));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/* ============================== ACL 原始字节 ============================== */

/// 取一个路径的 DACL 原始字节（含 `AclRevision`/`AclSize`/`AceCount` 与全部 ACE）。
///
/// 返回 `None` 表示取不到（路径不存在、或该卷不支持安全描述符）。
/// **刻意不复用 `icacls`**：它输出的是归一化/SID 换名后的文本，
/// 而我们要证明的是「一个字节都没动」。
#[cfg(windows)]
fn dacl_bytes(path: &Path) -> Option<Vec<u8>> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Foundation::{LocalFree, HLOCAL, WIN32_ERROR};
    use windows::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows::Win32::Security::{DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);

    let mut pdacl: *mut windows::Win32::Security::ACL = std::ptr::null_mut();
    let mut psd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: `wide` 以 0 结尾且活到调用结束；其余可选出参全部传 null。
    let rc: WIN32_ERROR = unsafe {
        GetNamedSecurityInfoW(
            windows::core::PCWSTR(wide.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut pdacl),
            None,
            &mut psd,
        )
    };
    if rc.0 != 0 {
        return None;
    }

    // 复制 `ACL` 头 + `AclSize` 声明的全部 ACE 字节。
    // 头里已经含 `AclRevision`/`AclSize`/`AceCount`（偏移 0..8），
    // 后面跟的就是每个 ACE 的原始字节 —— 整段逐字节比对即可。
    let out = if pdacl.is_null() {
        // 没有 DACL（NULL DACL = 所有人全权）也是一种确定状态，用空向量代表
        Some(Vec::new())
    } else {
        // SAFETY: 上面成功返回后 `pdacl` 指向系统分配的有效 ACL，
        // 且 `AclSize` 声明了可读的字节数。
        unsafe {
            let acl_size = (*pdacl).AclSize as usize;
            Some(std::slice::from_raw_parts(pdacl as *const u8, acl_size).to_vec())
        }
    };
    // SAFETY: `psd` 由 `GetNamedSecurityInfoW` 通过 LocalAlloc 分配，必须 LocalFree。
    unsafe {
        let _ = LocalFree(HLOCAL(psd.0));
    }
    out
}

#[cfg(not(windows))]
fn dacl_bytes(_path: &Path) -> Option<Vec<u8>> {
    None
}

/* ============================== 测试 ============================== */

/// 迁移前后：旧版整个 `_tools/` 子树的字节、mtime、DACL 全部逐字节相同。
#[test]
fn run_never_modifies_old_state_file() {
    let (_tmp, root) = seed();
    let old = state_dir(&root);

    let bytes_before = snapshot_tree(&old);
    let dacl_before = dacl_bytes(&old.join("state.json"));
    let acl_hist_before = dacl_bytes(&old.join("history").join("第一篇.md"));
    // 关键：如果 `dacl_bytes` 一直返回 None，下面 `assert_eq!(None, None)` 会假通过，
    // 等于什么都没验。先钉死「确实读到了 DACL」，而且不是空 DACL。
    assert!(
        dacl_before.as_ref().is_some_and(|b| !b.is_empty()),
        "没能读到 state.json 的 DACL —— 这条断言会假通过，先修 dacl_bytes"
    );
    assert!(
        acl_hist_before.as_ref().is_some_and(|b| !b.is_empty()),
        "没能读到历史备份文件的 DACL"
    );

    // 迁移写进一个**独立**的数据目录，绝不在旧目录里落任何东西。
    let data = tempfile::tempdir().expect("data tmpdir");
    let mut store = Store::open_memory().expect("store");
    let report = migrate::run(&mut store, data.path(), std::slice::from_ref(&root));

    assert!(report.found, "必须找到旧状态文件: {report:?}");
    assert_eq!(report.progress_imported, 1, "进度该导入 1 条: {report:?}");
    assert_eq!(report.recent_imported, 1, "最近该导入 1 条: {report:?}");
    assert_eq!(
        report.annotations_imported, 1,
        "批注该导入 1 条: {report:?}"
    );
    assert_eq!(
        report.history_files_copied, 1,
        "历史该复制 1 份: {report:?}"
    );

    let bytes_after = snapshot_tree(&old);
    assert_eq!(
        bytes_before.len(),
        bytes_after.len(),
        "旧目录里的文件数变了（多了或少了文件）: before={:?} after={:?}",
        bytes_before.iter().map(|x| &x.0).collect::<Vec<_>>(),
        bytes_after.iter().map(|x| &x.0).collect::<Vec<_>>()
    );
    for (b, a) in bytes_before.iter().zip(bytes_after.iter()) {
        assert_eq!(b.0, a.0, "文件列表不一致");
        assert_eq!(b.1, a.1, "{} 的内容被改了 —— 迁移只允许读！", b.0);
        assert_eq!(b.2, a.2, "{} 的修改时间变了 —— 说明被写过", b.0);
    }

    assert_eq!(
        dacl_before,
        dacl_bytes(&old.join("state.json")),
        "state.json 的 DACL 被改了 —— 迁移绝不能碰用户文件的权限"
    );
    assert_eq!(
        acl_hist_before,
        dacl_bytes(&old.join("history").join("第一篇.md")),
        "历史备份的 DACL 被改了"
    );
}

/// 迁移**能**落盘的东西必须落在 `data_dir` 里，不能漏到笔记目录。
#[test]
fn run_only_writes_into_the_app_data_dir() {
    let (_tmp, root) = seed();
    let data = tempfile::tempdir().expect("data tmpdir");
    // 笔记目录：迁移前先记一遍快照（含 `_tools`，所以要排除分析）
    let root_before = snapshot_tree(&root);

    let mut store = Store::open_memory().expect("store");
    let report = migrate::run(&mut store, data.path(), std::slice::from_ref(&root));
    assert!(report.found);

    let root_after = snapshot_tree(&root);
    assert_eq!(
        root_before.len(),
        root_after.len(),
        "笔记根目录的文件数变了（迁移漏写了东西进来）"
    );
    for (b, a) in root_before.iter().zip(root_after.iter()) {
        assert_eq!(b.0, a.0);
        assert_eq!(b.1, a.1, "{} 被改了", b.0);
    }

    // 历史备份是**复制**过去的，源头必须还在
    let hist_copy = std::fs::read_dir(data.path().join("history"));
    assert!(
        hist_copy.is_ok(),
        "历史备份该被复制到 data_dir/history 下，实际没有：{:?}",
        std::fs::read_dir(data.path())
            .map(|r| r.flatten().map(|e| e.file_name()).collect::<Vec<_>>())
    );
}

/// 没有旧版数据时什么都不该发生（既不报错也不写盘）。
#[test]
fn run_is_a_noop_without_old_data() {
    let tmp = tempfile::tempdir().expect("tmpdir");
    let root = tmp.path().join("empty");
    std::fs::create_dir_all(&root).expect("mkdir");
    std::fs::write(root.join("a.md"), b"# a\n").expect("write");

    let data = tempfile::tempdir().expect("data tmpdir");
    let mut store = Store::open_memory().expect("store");
    let report = migrate::run(&mut store, data.path(), std::slice::from_ref(&root));

    assert!(!report.found, "空目录不该「找到」旧数据: {report:?}");
    assert_eq!(report.progress_imported, 0);
    assert_eq!(report.annotations_imported, 0);
    assert_eq!(report.history_files_copied, 0);
    // data_dir 里不该凭空多出 history 目录
    assert!(
        std::fs::read_dir(data.path())
            .map(|r| r.count())
            .unwrap_or(0)
            == 0,
        "没有旧数据时不该往 data_dir 写任何东西"
    );
}

/// 迁移是**幂等**的：跑第二遍不能把同一批进度/批注再导一次。
#[test]
fn run_twice_does_not_duplicate() {
    let (_tmp, root) = seed();
    let data = tempfile::tempdir().expect("data tmpdir");
    let mut store = Store::open_memory().expect("store");

    let first = migrate::run(&mut store, data.path(), std::slice::from_ref(&root));
    assert_eq!(first.progress_imported, 1);
    assert_eq!(first.annotations_imported, 1);

    let second = migrate::run(&mut store, data.path(), std::slice::from_ref(&root));
    assert!(second.found, "第二遍仍然能找到旧数据");
    assert_eq!(
        second.annotations_imported, 0,
        "同一批注不该被导入两次: {second:?}"
    );
    // 进度是逐字段合并：旧值不会覆盖新值，但也不会被重复计数
    assert!(
        second.progress_imported <= 1,
        "进度导入不该重复计数: {second:?}"
    );
}
