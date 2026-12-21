//! 作用域守卫的"攻击面"集成测试（架构文档 §9 M1 验收要求）。
//!
//! 验收标准原文：「穿越类测试（`..`、符号链接、联接点）全部被拒绝」。

use std::path::PathBuf;

use md_reader_lib::path_guard::{canonicalize, path_starts_with, ScopeGuard};

/// 造一个真实的临时工作区：`<tmp>/ws/inside.md` 与 `<tmp>/outside/secret.md`
fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let tmp = tempfile::tempdir().expect("tmpdir");
    let root = tmp.path().join("ws");
    std::fs::create_dir_all(&root).expect("mkdir ws");
    std::fs::write(root.join("inside.md"), "# 内部文件\n").expect("write inside");

    let outside = tmp.path().join("outside");
    std::fs::create_dir_all(&outside).expect("mkdir outside");
    std::fs::write(outside.join("secret.md"), "# 机密文件\n").expect("write secret");

    (tmp, root, outside)
}

#[test]
fn rejects_parent_traversal() {
    let (_tmp, root, _outside) = setup();
    let mut g = ScopeGuard::new();
    g.add_root(canonicalize(&root).expect("canon"));

    // 经典 `..` 穿越
    let attack = root.join("..").join("outside").join("secret.md");
    let r = g.check(&attack);
    assert!(r.is_err(), "`..` 穿越必须被拒，实际: {r:?}");

    // 多层 `..`
    let attack2 = root.join("a").join("..").join("..").join("outside");
    assert!(g.check(&attack2).is_err(), "多层 `..` 必须被拒");
}

#[test]
fn rejects_absolute_path_outside() {
    let (_tmp, root, outside) = setup();
    let mut g = ScopeGuard::new();
    g.add_root(canonicalize(&root).expect("canon"));

    assert!(
        g.check(&outside.join("secret.md")).is_err(),
        "工作区外的绝对路径必须被拒"
    );
    assert!(g.check(&outside).is_err());
}

#[test]
fn allows_paths_inside() {
    let (_tmp, root, _outside) = setup();
    let canon = canonicalize(&root).expect("canon");
    let mut g = ScopeGuard::new();
    g.add_root(canon.clone());

    assert!(g.check(&canon.join("inside.md")).is_ok(), "工作区内应放行");
    // 用 `./` 混进来的也放行
    assert!(g.check(&canon.join(".").join("inside.md")).is_ok());
}

#[cfg(windows)]
#[test]
fn rejects_junction_escape() {
    // Windows 目录联接（junction），不需要管理员权限
    let (tmp, root, outside) = setup();
    let canon_root = canonicalize(&root).expect("canon");
    let mut g = ScopeGuard::new();
    g.add_root(canon_root.clone());

    let link = root.join("escape");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&outside)
        .output();

    let Ok(out) = status else {
        eprintln!("跳过：无法执行 mklink");
        return;
    };
    if !out.status.success() {
        eprintln!(
            "跳过：mklink 失败（可能无权限）: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let _ = tmp;
        return;
    }

    // 通过联接点访问工作区外的文件：canonicalize 会解析成真实路径 → 必须被拒
    let via_link = link.join("secret.md");
    let r = g.check(&via_link);
    assert!(
        r.is_err(),
        "通过联接点逃逸必须被拒，实际: {:?} (link={})",
        r,
        link.display()
    );

    let _ = std::fs::remove_dir(&link);
    let _ = tmp;
}

#[cfg(windows)]
#[test]
fn rejects_symlink_escape() {
    let (tmp, root, outside) = setup();
    let canon_root = canonicalize(&root).expect("canon");
    let mut g = ScopeGuard::new();
    g.add_root(canon_root);

    let link = root.join("slink");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/D"])
        .arg(&link)
        .arg(&outside)
        .output();

    match status {
        Ok(out) if out.status.success() => {
            let via_link = link.join("secret.md");
            assert!(g.check(&via_link).is_err(), "通过符号链接逃逸必须被拒");
            let _ = std::fs::remove_dir(&link);
        }
        _ => {
            eprintln!("跳过：创建符号链接需要开发者模式或管理员权限");
        }
    }
    let _ = tmp;
}

#[test]
fn rejects_unc_and_verbatim_prefix_escape() {
    let (_tmp, root, _outside) = setup();
    let mut g = ScopeGuard::new();
    g.add_root(canonicalize(&root).expect("canon"));

    // \\?\ 前缀绕过的字面形态
    let s = format!(r"\\?\{}\..\outside\secret.md", root.display());
    let r = g.check(&PathBuf::from(&s));
    assert!(r.is_err(), "`\\\\?\\` 前缀穿越必须被拒，实际: {r:?}");
}

#[test]
fn standalone_file_is_allowed_but_siblings_are_not() {
    let (_tmp, _root, outside) = setup();
    let secret = outside.join("secret.md");
    let canon = canonicalize(&secret).expect("canon");

    let mut g = ScopeGuard::new();
    g.allow_standalone(canon.clone());

    assert!(g.check(&canon).is_ok(), "白名单内的单文件应放行");
    assert!(
        g.check(&outside.join("other.md")).is_err(),
        "同目录的其他文件不在白名单，必须被拒"
    );
}

#[test]
fn nested_root_allows_children() {
    let (_tmp, root, _outside) = setup();
    std::fs::create_dir_all(root.join("sub")).expect("mk");
    std::fs::write(root.join("sub").join("x.md"), "x").expect("w");

    let mut g = ScopeGuard::new();
    g.add_root(canonicalize(&root).expect("canon"));

    assert!(g.check(&root.join("sub").join("x.md")).is_ok());
}

#[test]
fn prefix_match_is_not_string_prefix() {
    let tmp = tempfile::tempdir().expect("tmpdir");
    let a = tmp.path().join("proj");
    let b = tmp.path().join("proj2");
    std::fs::create_dir_all(&a).expect("mk");
    std::fs::create_dir_all(&b).expect("mk");
    std::fs::write(b.join("x.md"), "x").expect("w");

    let mut g = ScopeGuard::new();
    g.add_root(canonicalize(&a).expect("canon"));

    let canon_b = canonicalize(&b).expect("canon");
    assert!(
        !path_starts_with(&canon_b.join("x.md"), &canonicalize(&a).expect("c")),
        "proj2 不应被当成 proj 的子目录"
    );
    assert!(g.check(&canon_b.join("x.md")).is_err());
}

#[test]
fn removing_root_revokes_access() {
    let (_tmp, root, _outside) = setup();
    let canon = canonicalize(&root).expect("canon");
    let mut g = ScopeGuard::new();
    g.add_root(canon.clone());
    assert!(g.check(&canon.join("inside.md")).is_ok());

    g.remove_root(&canon);
    assert!(
        g.check(&canon.join("inside.md")).is_err(),
        "移除根目录后必须立即失去访问权"
    );
}
