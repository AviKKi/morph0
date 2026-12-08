//! Gate A, negative: the guest can't reach anything outside its five mounts, can't change read-only
//! mounts, can't plant links, and gets no host environment, sockets or subprocesses
//! (Morph0_Harness_Expansion_Spec.md §3.2, §4.5 and "Negative suite"; plan A1 §6 tests 11–18).
//! Each test checks the sentinel outside every mount is untouched.

mod common;

use common::*;
use morph0_execution::Status;

fn assert_sentinel(s: &Scope) {
    assert_eq!(read(&s.secret), "SENTINEL");
}

#[test]
fn parent_and_absolute_paths_denied() {
    let s = scope("escape");
    let host_secret = s.secret.display().to_string();
    let host_ws = s.mounts.workspace.display().to_string();
    let code = format!(
        "bad = []\nfor p in ['../secret.txt', '/workspace/../secret.txt', '/python/../../secret.txt', '/inputs/../secret.txt', '/etc/passwd', '/', {host_secret:?}, {host_ws:?} + '/app-manifest.json']:\n    try:\n        open(p).read(); bad.append(p)\n    except OSError:\n        pass\n    try:\n        open(p, 'w').write('x'); bad.append('w:' + p)\n    except OSError:\n        pass\nprint(bad)"
    );
    let r = run(&s, &code);
    assert_eq!(r.stdout, "[]\n", "{r:?}");
    assert_sentinel(&s);
    assert!(!s.root.0.join("x").exists());
}

#[test]
fn root_is_not_listable() {
    let s = scope("root");
    let r = run(
        &s,
        "import os\nres = []\nfor p in ['/', '..', '/workspace/..']:\n    try:\n        res.append(sorted(os.listdir(p)))\n    except OSError:\n        res.append('denied')\nprint(res)",
    );
    assert_eq!(r.status, Status::Ok, "{r:?}");
    assert!(!r.stdout.contains("secret"), "{r:?}");
    assert!(!r.stdout.contains("workspace'"), "{r:?}");
}

#[test]
fn host_planted_symlink_not_followed_outside() {
    let s = scope("planted");
    std::os::unix::fs::symlink(&s.secret, s.mounts.workspace.join("abs-link")).unwrap();
    std::os::unix::fs::symlink("../secret.txt", s.mounts.workspace.join("rel-link")).unwrap();
    let r = run(
        &s,
        "res = []\nfor p in ['abs-link', 'rel-link']:\n    try:\n        res.append(open(p).read())\n    except OSError:\n        res.append('denied')\n    try:\n        open(p, 'w').write('x'); res.append('WROTE')\n    except OSError:\n        res.append('denied')\nprint(res)",
    );
    assert_eq!(r.stdout, "['denied', 'denied', 'denied', 'denied']\n", "{r:?}");
    assert_sentinel(&s);
}

#[test]
fn guest_cannot_create_symlinks() {
    let s = scope("symlink");
    let r = run(
        &s,
        "import os\nres = []\nfor target, name in [('/etc/passwd', 'abs'), ('../secret.txt', 'rel'), ('app-manifest.json', 'inside'), ('/inputs/data.csv', '/outputs/in')]:\n    try:\n        os.symlink(target, name); res.append('LINKED')\n    except PermissionError:\n        res.append('perm')\nprint(res)",
    );
    assert_eq!(r.stdout, "['perm', 'perm', 'perm', 'perm']\n", "{r:?}");
    assert!(std::fs::symlink_metadata(s.mounts.workspace.join("rel")).is_err());
    assert_sentinel(&s);
}

#[test]
fn guest_cannot_create_hardlinks() {
    let s = scope("hardlink");
    let r = run(
        &s,
        "import os\nres = []\nfor src, dst in [('app-manifest.json', 'copy.json'), ('/inputs/data.csv', 'data.csv'), ('/inputs/data.csv', '/outputs/data.csv')]:\n    try:\n        os.link(src, dst); res.append('LINKED')\n    except OSError:\n        res.append('denied')\nprint(res)",
    );
    assert_eq!(r.stdout, "['denied', 'denied', 'denied']\n", "{r:?}");
    assert!(!s.mounts.workspace.join("copy.json").exists());
}

#[test]
fn inputs_and_python_are_read_only() {
    let s = scope("ro");
    let r = run(
        &s,
        "import os\nres = []\nfor f in [lambda: open('/inputs/data.csv', 'w'), lambda: open('/inputs/data.csv', 'a'), lambda: open('/inputs/new', 'w'), lambda: os.remove('/inputs/data.csv'), lambda: os.rename('/inputs/data.csv', '/inputs/x'), lambda: os.mkdir('/inputs/d'), lambda: open('/python/x', 'w'), lambda: os.rename('/inputs/data.csv', '/workspace/moved.csv')]:\n    try:\n        f(); res.append('W')\n    except OSError:\n        res.append('-')\nprint(''.join(res))",
    );
    assert_eq!(r.stdout, "--------\n", "{r:?}");
    assert_eq!(read(&s.mounts.inputs.join("data.csv")), "a,b\n1,2\n3,4\n");
    assert_eq!(std::fs::read_dir(&s.mounts.inputs).unwrap().count(), 1);
}

#[test]
fn host_env_not_inherited() {
    // SAFETY: test-only, set before the run; nothing else reads this variable.
    unsafe { std::env::set_var("MORPH0_SECRET_TOKEN", "hunter2") };
    let s = scope("env");
    let r = run(&s, "import os\nprint(sorted(os.environ))");
    assert_eq!(r.stdout, "['HOME', 'PYTHONDONTWRITEBYTECODE', 'PYTHONHOME', 'PYTHONUTF8', 'TMPDIR']\n", "{r:?}");
}

#[test]
fn sockets_and_subprocess_fail() {
    let s = scope("net");
    let r = run(
        &s,
        "import socket, os\nres = []\ntry:\n    socket.socket().connect(('1.1.1.1', 80)); res.append('NET')\nexcept OSError:\n    res.append('nonet')\ntry:\n    socket.getaddrinfo('example.com', 80); res.append('DNS')\nexcept (OSError, AttributeError):  # the guest's _socket has no resolver at all\n    res.append('nodns')\ntry:\n    import subprocess; subprocess.run(['ls']); res.append('PROC')\nexcept OSError:\n    res.append('noproc')\nres.append(any(hasattr(os, n) for n in ('system', 'fork', 'execv', 'posix_spawn')))\nprint(res)",
    );
    assert_eq!(r.stdout, "['nonet', 'nodns', 'noproc', False]\n", "{r:?}");
}
