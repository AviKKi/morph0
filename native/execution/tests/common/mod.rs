//! Shared fixtures for the Gate A engine suites (Morph0_Harness_Expansion_Spec.md §4, "Acceptance
//! gate A"; plan A1 §6).
//!
//! The guest comes from scripts/build-execution.sh: `MORPH0_PY_GUEST` (stripped python.wasm) and
//! `MORPH0_PY_HOME` (the dir holding lib/python314.zip), defaulting to `.cache/execution/current`.
//! Each test binary precompiles the guest for this machine once (cached on disk under
//! CARGO_TARGET_TMPDIR) and loads it with `Executor::from_precompiled`, the device's path.
#![allow(dead_code)]

use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use morph0_execution::{CancelToken, Executor, Limits, Mounts, Outcome, Request, engine_config};

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn input(var: &str, default: &str) -> PathBuf {
    let p = std::env::var_os(var).map(PathBuf::from).unwrap_or_else(|| repo().join(default));
    assert!(p.exists(), "{} missing: run scripts/build-execution.sh (or set {var})", p.display());
    p
}

pub fn guest_wasm() -> PathBuf {
    input("MORPH0_PY_GUEST", ".cache/execution/current/host/python.wasm")
}

pub fn python_home() -> PathBuf {
    input("MORPH0_PY_HOME", ".cache/execution/current/assets/python/stdlib")
}

/// The release tree (`lib/python3.14/` sources), for building the stdlib zip.
pub fn python_src() -> PathBuf {
    input("MORPH0_PY_SRC", ".cache/python-wasi/3.14.9/dist")
}

/// The guest precompiled for this machine, cached by content hash so the suites share one compile.
pub fn host_cwasm() -> Vec<u8> {
    let wasm = std::fs::read(guest_wasm()).unwrap();
    let mut h = std::collections::hash_map::DefaultHasher::new();
    wasm.hash(&mut h);
    morph0_execution::WASMTIME_VERSION.hash(&mut h);
    // CARGO_TARGET_TMPDIR at run time wins, for test binaries pushed to a device (build-execution.sh --device).
    let dir = std::env::var_os("CARGO_TARGET_TMPDIR").map(PathBuf::from).unwrap_or_else(|| env!("CARGO_TARGET_TMPDIR").into());
    let cached = dir.join(format!("python-{:016x}.cwasm", h.finish()));
    if let Ok(bytes) = std::fs::read(&cached) {
        return bytes;
    }
    let bytes = wasmtime::Engine::new(&engine_config()).unwrap().precompile_module(&wasm).unwrap();
    let part = cached.with_extension(format!("{}.part", std::process::id()));
    std::fs::write(&part, &bytes).unwrap();
    std::fs::rename(&part, &cached).unwrap();
    bytes
}

pub fn executor() -> &'static Executor {
    static EXECUTOR: OnceLock<Executor> = OnceLock::new();
    EXECUTOR.get_or_init(|| Executor::from_precompiled(&host_cwasm()).expect("host cwasm loads"))
}

/// A temporary directory, removed on drop.
pub struct TempDir(pub PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn temp_dir(tag: &str) -> TempDir {
    static N: AtomicU64 = AtomicU64::new(0);
    let p = std::env::temp_dir().join(format!("m0x-{}-{tag}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&p).unwrap();
    // Canonical, so tests can name the absolute host path (macOS /var is a symlink).
    TempDir(p.canonicalize().unwrap())
}

/// `root/{workspace,inputs,outputs,tmp}` plus `root/secret.txt` = `SENTINEL`, outside every mount.
/// The workspace holds a staged `app-manifest.json` and `src/App.tsx`; inputs hold `data.csv`.
pub struct Scope {
    pub root: TempDir,
    pub mounts: Mounts,
    pub secret: PathBuf,
}

pub fn scope(tag: &str) -> Scope {
    let root = temp_dir(tag);
    let mk = |n: &str| {
        let p = root.0.join(n);
        std::fs::create_dir_all(&p).unwrap();
        p
    };
    let mounts = Mounts { workspace: mk("workspace"), inputs: mk("inputs"), outputs: mk("outputs"), tmp: mk("tmp"), python: python_home() };
    let secret = root.0.join("secret.txt");
    std::fs::write(&secret, "SENTINEL").unwrap();
    std::fs::write(mounts.workspace.join("app-manifest.json"), r#"{"name":"demo","entry":"src/App.tsx"}"#).unwrap();
    std::fs::create_dir_all(mounts.workspace.join("src")).unwrap();
    std::fs::write(mounts.workspace.join("src/App.tsx"), "export default 1").unwrap();
    std::fs::write(mounts.inputs.join("data.csv"), "a,b\n1,2\n3,4\n").unwrap();
    Scope { root, mounts, secret }
}

/// Test limits: the defaults with a 1 MiB write quota and 100 new entries.
pub fn limits() -> Limits {
    Limits { timeout: Duration::from_secs(20), write_quota_bytes: 1 << 20, max_new_entries: 100, ..Limits::default() }
}

pub fn run_with(s: &Scope, code: &str, args: &[String], limits: Limits, cancel: CancelToken) -> Outcome {
    executor().run(&Request { code, args, mounts: &s.mounts, limits, cancel })
}

pub fn run(s: &Scope, code: &str) -> Outcome {
    run_with(s, code, &[], limits(), CancelToken::new())
}

pub fn run_timeout(s: &Scope, code: &str, ms: u64) -> Outcome {
    run_with(s, code, &[], Limits { timeout: Duration::from_millis(ms), ..limits() }, CancelToken::new())
}

/// Runs `code` and cancels it after `after_ms`, from another thread.
pub fn run_cancelled_after(s: &Scope, code: &str, after_ms: u64) -> Outcome {
    let cancel = CancelToken::new();
    let c = cancel.clone();
    let t = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(after_ms));
        c.cancel();
    });
    let out = run_with(s, code, &[], Limits { timeout: Duration::from_secs(30), ..limits() }, cancel);
    t.join().unwrap();
    out
}

pub fn read(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap()
}
