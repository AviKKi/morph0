//! libmorph0_execution: CPython 3.14.9 (WASI Preview 1) on Wasmtime 48.0.11, the engine behind
//! the `execute_python` tool (Morph0_Harness_Expansion_Spec.md §4, Milestone A; plan A1).
//!
//! One [`Executor`] per process holds the engine, the precompiled guest and the linker. Every
//! [`Executor::run`] gets a fresh Store, WASI context and instance: no Python state survives a run
//! (§4.2: "Reuse compiled module/engine, not Python globals"). The guest sees only five preopened
//! directories (§3.1), five environment variables, empty stdin and capped stdout/stderr; no host
//! environment, sockets or subprocesses (§4.5). A run ends on exit, wall-clock timeout or
//! cancellation, including while blocked in a host call such as `time.sleep`.
//!
//! The device `.so` has no compiler. It loads `python.cwasm`, precompiled on the build host by
//! `morph0-execution-tool` with [`engine_config`] (§4.3: "precompiled artifacts must match the exact
//! engine/config/target and be trusted, never supplied by agents").

mod assets;
mod guard;
pub mod jni;
mod limits;
mod output;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use wasmtime::{Config, Engine, Linker, Module, Store, StoreLimits, StoreLimitsBuilder, Trap, UpdateDeadline};
use wasmtime_wasi::p1::WasiP1Ctx;
use wasmtime_wasi::{FsPerms, I32Exit, WasiCtxBuilder};

pub use assets::{STDLIB_ZIP_PY, build_stdlib_zip, strip_debug};
pub use limits::Limits;
pub use output::{CappedOutput, Captured};

/// The Wasmtime this crate pins (Cargo.toml). A `python.cwasm` only loads into this exact version.
pub const WASMTIME_VERSION: &str = "48.0.11";

/// The bootstrap passed to `python -c` ahead of the Agent's code: chdir to `/workspace`, run the
/// code as `__main__` named `<python>`, trim its own frame from tracebacks (§3.1).
pub const BOOT: &str = include_str!("boot.py");

/// How often the epoch advances while a run is active. Bounds timeout and cancel latency.
const EPOCH_TICK: Duration = Duration::from_millis(10);

/// The one engine configuration. The build-host tool (with `.target(..)`) and the device must
/// agree on it byte for byte, or Wasmtime refuses the `python.cwasm`.
pub fn engine_config() -> Config {
    let mut c = Config::new();
    c.epoch_interruption(true);
    // Bound each memory's virtual reservation (default 4 GiB + guards); generous enough that a
    // 128 MiB memory never moves.
    c.memory_reservation(256 << 20);
    c.memory_guard_size(32 << 20);
    c.memory_reservation_for_growth(0);
    c
}

/// Cranelift output for `wasm` with [`engine_config`]: for `target` (a triple such as
/// `aarch64-linux-android`), or this machine when `None`.
#[cfg(feature = "compile")]
pub fn precompile(wasm: &[u8], target: Option<&str>) -> wasmtime::Result<Vec<u8>> {
    let mut config = engine_config();
    if let Some(t) = target {
        config.target(t)?;
    }
    Engine::new(&config)?.precompile_module(wasm)
}

/// Host directories behind the guest's mounts (§3.1). Chosen by the Host and broker, never the model.
#[derive(Debug, Clone)]
pub struct Mounts {
    /// `/workspace`, read-write, the working directory.
    pub workspace: PathBuf,
    /// `/inputs`, read-only.
    pub inputs: PathBuf,
    /// `/outputs`, read-write.
    pub outputs: PathBuf,
    /// `/tmp`, read-write.
    pub tmp: PathBuf,
    /// `/python`, read-only: `PYTHONHOME`, holding `lib/python314.zip` (or `lib/python3.14/`).
    pub python: PathBuf,
}

/// Cancels one run from another thread. Clones share the flag.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// One `execute_python` call (§4: `ExecutePythonInput` plus the Host's scope and limits).
pub struct Request<'a> {
    pub code: &'a str,
    /// `sys.argv[1:]`.
    pub args: &'a [String],
    pub mounts: &'a Mounts,
    pub limits: Limits,
    pub cancel: CancelToken,
}

/// `ExecutionResult.status` values this layer produces (§4). `denied` and `unsupported` come from
/// the broker and the TS layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Ok,
    Error,
    Timeout,
    Cancelled,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Ok => "ok",
            Status::Error => "error",
            Status::Timeout => "timeout",
            Status::Cancelled => "cancelled",
        }
    }
}

/// The engine's part of `ExecutionResult` (§4); `artifacts` and `workspaceRevision` come later.
#[derive(Debug)]
pub struct Outcome {
    pub status: Status,
    /// The guest's exit code; `None` for a timeout, cancellation or trap.
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub duration_ms: u64,
}

/// Why [`Executor::from_precompiled`] refused its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareError {
    /// Not a module precompiled by this Wasmtime, config and target.
    Incompatible(String),
    /// The bytes couldn't be read.
    Io(String),
}

impl std::fmt::Display for PrepareError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PrepareError::Incompatible(e) => write!(f, "incompatible python.cwasm: {e}"),
            PrepareError::Io(e) => write!(f, "cannot read python.cwasm: {e}"),
        }
    }
}

/// The Store's data for one run.
pub(crate) struct Ctx {
    wasi: WasiP1Ctx,
    limits: StoreLimits,
    budget: guard::Budget,
}

/// The engine, the guest and its imports, shared by every run for the process lifetime.
pub struct Executor {
    engine: Engine,
    module: Module,
    linker: Linker<Ctx>,
}

impl Executor {
    /// Loads a precompiled guest.
    ///
    /// Safety contract: `cwasm` must be this build's `python.cwasm` (an APK asset, hash-checked on
    /// extraction) or, in tests, output of [`engine_config`] on this machine. Never agent-supplied:
    /// Wasmtime trusts deserialized machine code. Bytes rather than a file keep the code in
    /// anonymous memory instead of an executable mapping of an app data file.
    pub fn from_precompiled(cwasm: &[u8]) -> Result<Executor, PrepareError> {
        let engine = Engine::new(&engine_config()).map_err(|e| PrepareError::Incompatible(format!("{e:#}")))?;
        if Engine::detect_precompiled(cwasm) != Some(wasmtime::Precompiled::Module) {
            return Err(PrepareError::Incompatible("not a precompiled Wasmtime module".into()));
        }
        // SAFETY: see the contract above; the bytes are our own trusted build output.
        let module = unsafe { Module::deserialize(&engine, cwasm) }.map_err(|e| PrepareError::Incompatible(format!("{e:#}")))?;
        let mut linker: Linker<Ctx> = Linker::new(&engine);
        let wire = |linker: &mut Linker<Ctx>| -> wasmtime::Result<()> {
            wasmtime_wasi::p1::add_to_linker_async(linker, |c: &mut Ctx| &mut c.wasi)?;
            guard::install(linker)
        };
        wire(&mut linker).map_err(|e| PrepareError::Incompatible(format!("{e:#}")))?;
        Ok(Executor { engine, module, linker })
    }

    /// Runs `req` to completion, timeout or cancellation. Blocking; call off the UI thread. Safe to
    /// call from several threads at once: each run has its own Store and limits.
    pub fn run(&self, req: &Request) -> Outcome {
        let start = Instant::now();
        let limits = req.limits.clamped();
        let (stdout, stderr) = CappedOutput::pair(limits.output_bytes);
        let result = self.run_guest(req, limits, stdout.clone(), stderr.clone(), start);
        let (status, exit_code, note) = match result {
            Ok(()) => (Status::Ok, Some(0), None),
            Err(e) => {
                if let Some(I32Exit(code)) = e.downcast_ref::<I32Exit>() {
                    (if *code == 0 { Status::Ok } else { Status::Error }, Some(*code), None)
                } else if e.downcast_ref::<Trap>() == Some(&Trap::Interrupt) {
                    (if req.cancel.is_cancelled() { Status::Cancelled } else { Status::Timeout }, None, None)
                } else {
                    let message = match e.downcast_ref::<Trap>() {
                        Some(trap) => trap.to_string(),
                        None => e.to_string(),
                    };
                    (Status::Error, None, Some(message.lines().next().unwrap_or_default().to_owned()))
                }
            }
        };
        if let Some(note) = note {
            stderr.push(format!("\nmorph0: {note}\n").as_bytes());
        }
        let Captured { stdout, stderr, truncated } = stdout.take();
        Outcome { status, exit_code, stdout, stderr, truncated, duration_ms: start.elapsed().as_millis() as u64 }
    }

    fn run_guest(&self, req: &Request, limits: Limits, out: CappedOutput, err: CappedOutput, start: Instant) -> wasmtime::Result<()> {
        let m = req.mounts;
        let mut b = WasiCtxBuilder::new();
        b.allow_blocking_current_thread(true);
        b.stdout(out).stderr(err); // stdin stays empty
        // Nothing inherited from the host (§4.5).
        for (k, v) in [
            ("PYTHONHOME", "/python"),
            ("PYTHONDONTWRITEBYTECODE", "1"),
            ("PYTHONUTF8", "1"),
            ("HOME", "/workspace"),
            ("TMPDIR", "/tmp"),
        ] {
            b.env(k, v);
        }
        // The defaults, set explicitly: p1 can't open sockets anyway.
        b.allow_tcp(false).allow_udp(false).allow_ip_name_lookup(false);
        b.socket_addr_check(|_, _| Box::pin(async { false }));
        let mut argv: Vec<&str> = vec!["python", "-B", "-c", BOOT, req.code];
        argv.extend(req.args.iter().map(String::as_str));
        b.args(&argv);
        b.preopened_dir(&m.workspace, "/workspace", FsPerms::ReadWrite)?;
        b.preopened_dir(&m.inputs, "/inputs", FsPerms::ReadOnly)?;
        b.preopened_dir(&m.outputs, "/outputs", FsPerms::ReadWrite)?;
        b.preopened_dir(&m.tmp, "/tmp", FsPerms::ReadWrite)?;
        b.preopened_dir(&m.python, "/python", FsPerms::ReadOnly)?;

        let store_limits = StoreLimitsBuilder::new()
            .memory_size(limits.memory_bytes)
            .instances(1)
            .memories(1)
            .tables(4)
            .table_elements(1 << 20)
            .trap_on_grow_failure(false) // memory.grow returns -1, so Python raises MemoryError
            .build();
        let budget = guard::Budget {
            write_quota: limits.write_quota_bytes,
            max_new_entries: limits.max_new_entries,
            ..guard::Budget::default()
        };
        let mut store = Store::new(&self.engine, Ctx { wasi: b.build_p1(), limits: store_limits, budget });
        store.limiter(|c| &mut c.limits);

        let deadline = start + limits.timeout;
        let cancel = req.cancel.clone();
        let stop = move || cancel.is_cancelled() || Instant::now() >= deadline;
        store.set_epoch_deadline(1);
        let stop_cb = stop.clone();
        store.epoch_deadline_callback(move |_| {
            // Yield, so the watchdog below gets polled even while the guest computes.
            Ok(if stop_cb() { UpdateDeadline::Interrupt } else { UpdateDeadline::Yield(1) })
        });

        // A per-run current-thread runtime drives the async WASI host calls, so a guest blocked in
        // one (time.sleep is poll_oneoff) can still be stopped: epoch interruption only reaches
        // guest code (§4.5: "epoch interruption does not interrupt arbitrary host blocking calls").
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build()?;
        let running = AtomicBool::new(true);
        std::thread::scope(|scope| {
            // The epoch only ticks while a run is active, so an idle Host doesn't wake every 10 ms.
            scope.spawn(|| {
                while running.load(Ordering::Relaxed) {
                    std::thread::sleep(EPOCH_TICK);
                    self.engine.increment_epoch();
                }
            });
            let result = runtime.block_on(async {
                let guest = async {
                    let instance = self.linker.instantiate_async(&mut store, &self.module).await?;
                    let main = instance.get_typed_func::<(), ()>(&mut store, "_start")?;
                    main.call_async(&mut store, ()).await
                };
                let watchdog = async {
                    while !stop() {
                        tokio::time::sleep(EPOCH_TICK).await;
                    }
                };
                tokio::select! {
                    biased;
                    r = guest => r,
                    _ = watchdog => Err(wasmtime::Error::from(Trap::Interrupt)),
                }
            });
            running.store(false, Ordering::Relaxed);
            result
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The smallest module, precompiled for a target this machine can't run.
    #[test]
    fn prepare_rejects_cwasm_for_other_target() {
        let wasm = b"\0asm\x01\0\0\0";
        let other = if cfg!(target_arch = "x86_64") { "aarch64-linux-android" } else { "x86_64-linux-android" };
        let mut config = engine_config();
        config.target(other).unwrap();
        let foreign = Engine::new(&config).unwrap().precompile_module(wasm).unwrap();
        assert!(matches!(Executor::from_precompiled(&foreign), Err(PrepareError::Incompatible(_))));
        assert!(matches!(Executor::from_precompiled(wasm), Err(PrepareError::Incompatible(_))));
        assert!(matches!(Executor::from_precompiled(b""), Err(PrepareError::Incompatible(_))));

        let native = Engine::new(&engine_config()).unwrap().precompile_module(wasm).unwrap();
        assert!(Executor::from_precompiled(&native).is_ok());
    }

    /// A raw guest renumbering a file (the `/workspace` preopen, fd 3) onto stdout would write past
    /// the quota; guard.rs refuses. CPython can't call fd_renumber, so this uses a hand-built module:
    /// `_start` traps unless `fd_renumber(3, 1)` returns EPERM (63).
    #[test]
    fn renumber_onto_stdio_is_denied() {
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        wasm.extend_from_slice(&[1, 10, 2, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 0, 0]);
        wasm.extend_from_slice(&[2, 38, 1, 22]);
        wasm.extend_from_slice(b"wasi_snapshot_preview1");
        wasm.push(11);
        wasm.extend_from_slice(b"fd_renumber");
        wasm.extend_from_slice(&[0, 0]);
        wasm.extend_from_slice(&[3, 2, 1, 1, 5, 3, 1, 0, 1]);
        wasm.extend_from_slice(&[7, 19, 2, 6]);
        wasm.extend_from_slice(b"memory");
        wasm.extend_from_slice(&[2, 0, 6]);
        wasm.extend_from_slice(b"_start");
        wasm.extend_from_slice(&[0, 1]);
        wasm.extend_from_slice(&[10, 17, 1, 15, 0, 0x41, 3, 0x41, 1, 0x10, 0, 0x41, 63, 0x47, 0x04, 0x40, 0, 0x0b, 0x0b]);
        let cwasm = Engine::new(&engine_config()).unwrap().precompile_module(&wasm).unwrap();
        let executor = Executor::from_precompiled(&cwasm).unwrap();
        let root = std::env::temp_dir().join(format!("m0x-renumber-{}", std::process::id()));
        let dir = |n: &str| {
            let p = root.join(n);
            std::fs::create_dir_all(&p).unwrap();
            p
        };
        let mounts = Mounts { workspace: dir("w"), inputs: dir("i"), outputs: dir("o"), tmp: dir("t"), python: dir("p") };
        let r = executor.run(&Request { code: "", args: &[], mounts: &mounts, limits: Limits::default(), cancel: CancelToken::new() });
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(r.status, Status::Ok, "{r:?}");
    }
}
