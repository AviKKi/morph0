//! The runtime compatibility matrix (docs/agents/harness/dependencies.md): one guest program tries
//! each import and feature and reports what works, so the documented matrix can't drift from the
//! guest. If this fails after a guest upgrade, update the lists here and the matrix together.

mod common;

use common::*;
use morph0_execution::Status;

const AVAILABLE: &[&str] = &[
    "json", "csv", "re", "pathlib", "math", "statistics", "collections", "datetime", "hashlib", "decimal", "zipfile", "tarfile", "random",
    "uuid", "tomllib", "xml.etree.ElementTree", "email", "pickle", "asyncio", "unittest", "itertools", "functools", "struct", "base64",
    "difflib", "textwrap", "string", "fractions", "heapq", "bisect", "dataclasses", "enum", "typing", "io", "html", "html.parser",
    "urllib.parse", "shutil", "glob", "fnmatch", "tempfile", "copy", "pprint", "operator", "calendar", "zoneinfo", "array",
    "binascii", "unicodedata", "pyexpat", "_decimal", "_sha2", "_md5", "_sha1", "_sha3", "_blake2", "_json", "_csv", "_struct",
    "_datetime", "_random", "_pickle", "select",
];

const MISSING: &[&str] = &["zlib", "gzip", "sqlite3", "bz2", "lzma", "ssl", "ctypes", "multiprocessing", "_ssl", "_sqlite3", "_ctypes", "_lzma", "_bz2", "readline", "curses", "tkinter"];

const PROBE: &str = r#"
import importlib, json, sys
def tries(names):
    ok = {}
    for n in names:
        try:
            importlib.import_module(n)
            ok[n] = True
        except Exception:
            ok[n] = False
    return ok
def works(code):
    try:
        exec(code, {})
        return True
    except Exception:
        return False
names = json.loads(sys.argv[1])
print(json.dumps({
    "imports": tries(names),
    "builtin": sorted(sys.builtin_module_names),
    "thread_start": works("import threading; t = threading.Thread(target=lambda: None); t.start(); t.join()"),
    "subprocess_run": works("import subprocess; subprocess.run(['true'])"),
    "getaddrinfo": works("import socket; socket.getaddrinfo('localhost', 80)"),
    "socket_connect": works("import socket; s = socket.socket(); s.connect(('127.0.0.1', 80))"),
    "zipfile_stored": works("import io, zipfile; b = io.BytesIO(); z = zipfile.ZipFile(b, 'w', zipfile.ZIP_STORED); z.writestr('a', 'x'); z.close()"),
    "zipfile_deflated": works("import io, zipfile; b = io.BytesIO(); z = zipfile.ZipFile(b, 'w', zipfile.ZIP_DEFLATED); z.writestr('a', 'x'); z.close()"),
    "tarfile_plain": works("import io, tarfile; b = io.BytesIO(); t = tarfile.open(fileobj=b, mode='w'); t.close()"),
    "tarfile_gz": works("import io, tarfile; b = io.BytesIO(); t = tarfile.open(fileobj=b, mode='w:gz'); t.close()"),
    "third_party": tries(["numpy", "pandas", "PIL", "requests"]),
}))
"#;

fn probe() -> serde_json::Value {
    let s = scope("compat");
    let names: Vec<&str> = AVAILABLE.iter().chain(MISSING).copied().collect();
    let args = vec![serde_json::to_string(&names).unwrap()];
    let r = run_with(&s, PROBE, &args, limits(), morph0_execution::CancelToken::new());
    assert_eq!(r.status, Status::Ok, "{r:?}");
    serde_json::from_str(r.stdout.trim()).unwrap_or_else(|e| panic!("{e}: {}", r.stdout))
}

#[test]
fn compatibility_matrix_matches_the_guest() {
    let p = probe();
    eprintln!("compat: {p}");
    let imports = &p["imports"];
    let wrong_available: Vec<_> = AVAILABLE.iter().filter(|n| imports[**n] != true).collect();
    let wrong_missing: Vec<_> = MISSING.iter().filter(|n| imports[**n] != false).collect();
    assert!(wrong_available.is_empty(), "expected importable, but aren't: {wrong_available:?}");
    assert!(wrong_missing.is_empty(), "expected missing, but import: {wrong_missing:?}");

    assert_eq!(p["thread_start"], false, "threads start now: update the matrix");
    assert_eq!(p["subprocess_run"], false);
    assert_eq!(p["getaddrinfo"], false);
    assert_eq!(p["socket_connect"], false);
    assert_eq!(p["zipfile_stored"], true);
    assert_eq!(p["zipfile_deflated"], false);
    assert_eq!(p["tarfile_plain"], true);
    assert_eq!(p["tarfile_gz"], false);
    for (name, ok) in p["third_party"].as_object().unwrap() {
        assert_eq!(ok, false, "{name} is importable: no third-party packages ship");
    }
}

/// The statically linked C components the shipped notices name (NOTICE-execution.txt): expat
/// (pyexpat), libmpdec (_decimal) and HACL* (the _sha2/_md5/_sha1/_sha3/_blake2 builtins).
#[test]
fn builtin_modules_match_the_shipped_notices() {
    let p = probe();
    let builtin: Vec<&str> = p["builtin"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
    for name in ["pyexpat", "_decimal", "_sha2", "_md5", "_sha1", "_sha3", "_blake2"] {
        assert!(builtin.contains(&name), "{name} is not built in: {builtin:?}");
    }
    for name in ["zlib", "_sqlite3", "_ssl", "_ctypes", "_lzma", "_bz2"] {
        assert!(!builtin.contains(&name), "{name} is built in now: update the notices and the matrix");
    }
}
