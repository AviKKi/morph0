//! The build-time stdlib zip: stored entries, `.pyc` only, the same bytes on every build
//! (plan A1 §1 and §6 test 36). Builds from the release tree (`MORPH0_PY_SRC`), then checks the
//! zip from inside the guest, which is the only reader that matters.

mod common;

use common::*;
use morph0_execution::{Status, build_stdlib_zip};

#[test]
fn stdlib_zip_is_stored_pyc_only_and_reproducible() {
    let src = python_src();
    let work = temp_dir("stdlib");
    let zip = |n: &str| {
        let out = work.0.join(n).join("python314.zip");
        let count = build_stdlib_zip(executor(), &src, &out, &work.0.join(format!("scratch-{n}"))).unwrap();
        assert!(count > 500, "{count} modules");
        std::fs::read(out).unwrap()
    };
    let first = zip("a");
    let second = zip("b");
    assert!(first == second, "two builds differ");

    let s = scope("stdlib-check");
    std::fs::write(s.mounts.inputs.join("python314.zip"), &first).unwrap();
    let r = run(
        &s,
        "import zipfile\nz = zipfile.ZipFile('/inputs/python314.zip')\ninfos = z.infolist()\nprint(all(i.compress_type == zipfile.ZIP_STORED for i in infos), all(i.filename.endswith('.pyc') for i in infos), 'json/__init__.pyc' in z.namelist(), any(i.filename.startswith(('test/', 'tkinter/', 'idlelib/')) for i in infos))",
    );
    assert_eq!((r.status, r.stdout.as_str()), (Status::Ok, "True True True False\n"), "{r:?}");
}
