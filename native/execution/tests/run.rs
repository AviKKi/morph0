//! Gate A, positive: Python runs, sees a staged workspace through relative paths, writes files and
//! outputs, parses CSV, and reports exceptions and exit codes (Morph0_Harness_Expansion_Spec.md §4,
//! "Desktop Rust integration suite"; plan A1 §6 tests 1–10).

mod common;

use common::*;
use morph0_execution::{CancelToken, Status};

#[test]
fn required_stdlib_imports() {
    let s = scope("imports");
    let r = run(&s, "import json,csv,re,pathlib,math,statistics,collections,datetime,hashlib\nprint('ok', statistics.mean([1,2,3]))");
    assert_eq!(r.status, Status::Ok, "{r:?}");
    assert_eq!(r.stdout, "ok 2\n");
    assert_eq!(r.exit_code, Some(0));
}

#[test]
fn cwd_is_workspace_and_relative_open_works() {
    let s = scope("cwd");
    let r = run(
        &s,
        "import os,json\nfrom pathlib import Path\nprint(os.getcwd())\nmanifest = json.load(open('app-manifest.json'))\nprint(manifest['name'])\nprint([str(p) for p in Path('.').rglob('*.tsx')])",
    );
    assert_eq!(r.stdout, "/workspace\ndemo\n['src/App.tsx']\n", "{r:?}");
}

#[test]
fn writes_multiple_workspace_files_and_an_output() {
    let s = scope("write");
    let r = run(
        &s,
        "import os\nos.makedirs('src/lib', exist_ok=True)\nopen('src/lib/b.ts','w').write('b')\nopen('src/App.tsx','w').write('changed')\nopen('/outputs/report.txt','w').write('r')",
    );
    assert_eq!(r.status, Status::Ok, "{r:?}");
    assert_eq!(read(&s.mounts.workspace.join("src/lib/b.ts")), "b");
    assert_eq!(read(&s.mounts.workspace.join("src/App.tsx")), "changed");
    assert_eq!(read(&s.mounts.outputs.join("report.txt")), "r");
}

#[test]
fn parses_csv_from_inputs() {
    let s = scope("csv");
    let r = run(&s, "import csv\nrows = list(csv.DictReader(open('/inputs/data.csv')))\nprint(sum(int(r['b']) for r in rows))");
    assert_eq!(r.stdout, "6\n", "{r:?}");
}

#[test]
fn exception_is_error_with_clean_traceback() {
    let s = scope("exc");
    let r = run(&s, "def f():\n    return 1/0\n\nprint('before')\n\nf()\n");
    assert_eq!((r.status, r.exit_code), (Status::Error, Some(1)), "{r:?}");
    assert_eq!(r.stdout, "before\n");
    assert!(r.stderr.contains("ZeroDivisionError"), "{r:?}");
    assert!(r.stderr.contains("File \"<python>\", line 6"), "{}", r.stderr);
    assert!(r.stderr.contains("File \"<python>\", line 2, in f"), "{}", r.stderr);
    assert!(r.stderr.contains("return 1/0"), "{}", r.stderr);
    assert!(!r.stderr.contains("exec(compile"), "bootstrap frame leaked: {}", r.stderr);
    assert!(!r.stderr.contains("morph0:"), "{}", r.stderr);
}

#[test]
fn syntax_error_is_error() {
    let s = scope("syntax");
    let r = run(&s, "print('x'\n");
    assert_eq!((r.status, r.exit_code), (Status::Error, Some(1)), "{r:?}");
    assert!(r.stderr.contains("SyntaxError"), "{r:?}");
    assert!(!r.stderr.contains("exec(compile"), "{}", r.stderr);
}

#[test]
fn nonzero_exit_code_keeps_stdout() {
    let s = scope("exit");
    let r = run(&s, "import sys\nprint('bye')\nsys.exit(3)");
    assert_eq!((r.status, r.exit_code, r.stdout.as_str()), (Status::Error, Some(3), "bye\n"));
}

#[test]
fn sys_exit_zero_is_ok() {
    let s = scope("exit0");
    let r = run(&s, "import sys\nprint('done')\nsys.exit(0)\nprint('unreachable')");
    assert_eq!((r.status, r.exit_code, r.stdout.as_str()), (Status::Ok, Some(0), "done\n"));
}

#[test]
fn args_reach_sys_argv() {
    let s = scope("argv");
    let args = vec!["one".to_string(), "two words".to_string()];
    let r = run_with(&s, "import sys\nprint(sys.argv)\nprint(__name__)", &args, limits(), CancelToken::new());
    assert_eq!(r.stdout, "['-c', 'one', 'two words']\n__main__\n", "{r:?}");
}

#[test]
fn main_module_is_the_agents_code() {
    // pickle and dataclasses look classes up through sys.modules['__main__'].
    let s = scope("main");
    let r = run(
        &s,
        "import pickle, dataclasses\n@dataclasses.dataclass\nclass P:\n    x: int\nprint(pickle.loads(pickle.dumps(P(3))))\nimport sys\nprint(sorted(k for k in vars(sys.modules['__main__']) if k.startswith('_s')))",
    );
    assert_eq!(r.stdout, "P(x=3)\n[]\n", "{r:?}");
}

#[test]
fn stdin_is_empty() {
    let s = scope("stdin");
    let r = run(&s, "try:\n    input()\nexcept EOFError:\n    print('eof')");
    assert_eq!(r.stdout, "eof\n", "{r:?}");
}

#[test]
fn no_state_leaks_between_runs() {
    let s = scope("fresh");
    let r = run(&s, "import builtins, sys\nbuiltins.LEAK = 1\nsys.modules['leak'] = 1\nx = 5");
    assert_eq!(r.status, Status::Ok, "{r:?}");
    let r = run(&s, "import builtins, sys\nprint(hasattr(builtins, 'LEAK'), 'leak' in sys.modules, 'x' in globals())");
    assert_eq!(r.stdout, "False False False\n", "{r:?}");
}
