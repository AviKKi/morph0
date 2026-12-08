//! JNI surface of `libmorph0_execution.so`: `dev.morph0.runtime.NativeExecution`
//! (android/runtime/src/main/java/dev/morph0/runtime/NativeExecution.kt).
//!
//! Morph0_Harness_Expansion_Spec.md §4.4: "use Kotlin for lifecycle/dispatch and Rust for the
//! execution core". The logic lives in the pure [`prepare_reply`], [`run_reply`] and
//! [`cancel_run`], so it is tested without a JVM; the `extern` functions only move strings.
//!
//! - `prepare(cwasmPath)` → `{"ok":true,"wasmtime":"48.0.11","loadMs":n}` or `{"ok":false,"error":"…"}`
//! - `run(requestJson)` → the engine's part of `ExecutionResult` (§4):
//!   `{"status","exitCode"?,"stdout","stderr","truncated","durationMs"}`
//! - `cancel(runId)` → whether a run with that id was in flight
//!
//! Request: `{"runId","code","args":[],"timeoutMs"?,"writeQuotaBytes"?,"mounts":{"workspace",
//! "inputs","outputs","tmp","python"}}`. Mount paths are absolute host paths chosen by Kotlin and
//! the broker, never the model; limits are clamped ([`Limits::clamped`]).

use std::collections::HashMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::{JNI_FALSE, JNI_TRUE, jboolean, jstring};
use serde_json::{Value, json};

use crate::{CancelToken, Executor, Limits, Mounts, Outcome, Request, Status, WASMTIME_VERSION};

/// The loaded guest and the path it came from, for the process lifetime.
static EXECUTOR: RwLock<Option<(String, Arc<Executor>)>> = RwLock::new(None);
/// In-flight runs by `runId`, so a late cancel can't stop a later run.
static RUNS: Mutex<Option<HashMap<String, CancelToken>>> = Mutex::new(None);

/// Loads `python.cwasm` from `cwasm_path` once. Idempotent for the same path; a new path replaces
/// the executor (runs in flight keep the old one).
pub fn prepare_reply(cwasm_path: &str) -> String {
    if let Some((path, _)) = EXECUTOR.read().unwrap_or_else(|e| e.into_inner()).as_ref()
        && path == cwasm_path
    {
        return json!({ "ok": true, "wasmtime": WASMTIME_VERSION, "loadMs": 0 }).to_string();
    }
    let start = Instant::now();
    let loaded = std::fs::read(cwasm_path)
        .map_err(|e| crate::PrepareError::Io(format!("{cwasm_path}: {e}")))
        .and_then(|bytes| Executor::from_precompiled(&bytes));
    match loaded {
        Ok(executor) => {
            *EXECUTOR.write().unwrap_or_else(|e| e.into_inner()) = Some((cwasm_path.to_owned(), Arc::new(executor)));
            json!({ "ok": true, "wasmtime": WASMTIME_VERSION, "loadMs": start.elapsed().as_millis() as u64 }).to_string()
        }
        Err(e) => json!({ "ok": false, "error": e.to_string() }).to_string(),
    }
}

/// Runs one request (JSON) on the prepared executor and answers with its result (JSON).
pub fn run_reply(request: &str) -> String {
    let v: Value = match serde_json::from_str(request) {
        Ok(v) => v,
        Err(e) => return failure(&format!("bad request: {e}")),
    };
    let Some(code) = v["code"].as_str() else { return failure("bad request: missing code") };
    let run_id = v["runId"].as_str().unwrap_or_default().to_owned();
    let mount = |k: &str| match v["mounts"][k].as_str() {
        Some(p) if p.starts_with('/') => Ok(PathBuf::from(p)),
        _ => Err(format!("bad request: mounts.{k} must be an absolute path")),
    };
    let mounts = match (|| {
        Ok::<_, String>(Mounts {
            workspace: mount("workspace")?,
            inputs: mount("inputs")?,
            outputs: mount("outputs")?,
            tmp: mount("tmp")?,
            python: mount("python")?,
        })
    })() {
        Ok(m) => m,
        Err(e) => return failure(&e),
    };
    let args: Vec<String> = match v.get("args") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(a)) if a.iter().all(Value::is_string) => a.iter().filter_map(|x| x.as_str().map(String::from)).collect(),
        Some(_) => return failure("bad request: args must be an array of strings"),
    };
    let defaults = Limits::default();
    let limits = Limits {
        timeout: v["timeoutMs"].as_u64().map(Duration::from_millis).unwrap_or(defaults.timeout),
        write_quota_bytes: v["writeQuotaBytes"].as_u64().unwrap_or(defaults.write_quota_bytes),
        ..defaults
    };

    let executor = EXECUTOR.read().unwrap_or_else(|e| e.into_inner()).as_ref().map(|(_, x)| x.clone());
    let Some(executor) = executor else { return failure("Python runtime is not prepared") };

    let cancel = CancelToken::new();
    {
        let mut runs = RUNS.lock().unwrap_or_else(|e| e.into_inner());
        let runs = runs.get_or_insert_with(HashMap::new);
        if runs.contains_key(&run_id) {
            return failure(&format!("run {run_id:?} is already in flight"));
        }
        runs.insert(run_id.clone(), cancel.clone());
    }
    // Unregisters on drop, so a panic caught by the JNI wrapper can't leave `run_id` taken.
    struct Registered<'a>(&'a str);
    impl Drop for Registered<'_> {
        fn drop(&mut self) {
            if let Some(runs) = RUNS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                runs.remove(self.0);
            }
        }
    }
    let _registered = Registered(&run_id);
    let outcome = executor.run(&Request { code, args: &args, mounts: &mounts, limits, cancel });
    outcome_json(&outcome)
}

/// Cancels the in-flight run `run_id`. False if there is none.
pub fn cancel_run(run_id: &str) -> bool {
    let runs = RUNS.lock().unwrap_or_else(|e| e.into_inner());
    match runs.as_ref().and_then(|r| r.get(run_id)) {
        Some(token) => {
            token.cancel();
            true
        }
        None => false,
    }
}

fn outcome_json(o: &Outcome) -> String {
    let mut v = json!({
        "status": o.status.as_str(),
        "stdout": o.stdout,
        "stderr": o.stderr,
        "truncated": o.truncated,
        "durationMs": o.duration_ms,
    });
    if let Some(code) = o.exit_code {
        v["exitCode"] = json!(code);
    }
    v.to_string()
}

/// An `error` result for a request the engine never ran.
fn failure(message: &str) -> String {
    outcome_json(&Outcome {
        status: Status::Error,
        exit_code: None,
        stdout: String::new(),
        stderr: format!("morph0: {message}"),
        truncated: false,
        duration_ms: 0,
    })
}

fn read(env: &mut JNIEnv, s: &JString) -> Option<String> {
    if s.is_null() {
        return None;
    }
    env.get_string(s).ok().map(String::from)
}

fn reply(env: &mut JNIEnv, out: String) -> jstring {
    env.new_string(out).map(|s| s.into_raw()).unwrap_or(std::ptr::null_mut())
}

/// `NativeExecution.prepare(cwasmPath)`: loads the precompiled guest.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_runtime_NativeExecution_prepare<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    cwasm_path: JString<'a>,
) -> jstring {
    let out = match read(&mut env, &cwasm_path) {
        None => json!({ "ok": false, "error": "unreadable cwasmPath" }).to_string(),
        Some(path) => catch_unwind(AssertUnwindSafe(|| prepare_reply(&path)))
            .unwrap_or_else(|_| json!({ "ok": false, "error": "internal error while preparing" }).to_string()),
    };
    reply(&mut env, out)
}

/// `NativeExecution.run(requestJson)`: runs Python; blocks until it ends.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_runtime_NativeExecution_run<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    request: JString<'a>,
) -> jstring {
    let out = match read(&mut env, &request) {
        None => failure("unreadable request"),
        Some(request) => catch_unwind(AssertUnwindSafe(|| run_reply(&request))).unwrap_or_else(|_| failure("internal error")),
    };
    reply(&mut env, out)
}

/// `NativeExecution.cancel(runId)`: true if that run was in flight.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_morph0_runtime_NativeExecution_cancel<'a>(
    mut env: JNIEnv<'a>,
    _class: JClass<'a>,
    run_id: JString<'a>,
) -> jboolean {
    let cancelled = read(&mut env, &run_id).is_some_and(|id| catch_unwind(|| cancel_run(&id)).unwrap_or(false));
    if cancelled { JNI_TRUE } else { JNI_FALSE }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_reply_rejects_bad_json() {
        for bad in ["not json", "{}", r#"{"code":"1","mounts":{}}"#] {
            let v: Value = serde_json::from_str(&run_reply(bad)).unwrap();
            assert_eq!(v["status"], "error", "{bad}");
            assert!(v["stderr"].as_str().unwrap().starts_with("morph0: "), "{v}");
        }
    }

    #[test]
    #[allow(non_snake_case)]
    fn run_reply_shape_matches_ExecutionResult() {
        let v: Value = serde_json::from_str(&failure("x")).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort();
        assert_eq!(keys, ["durationMs", "status", "stderr", "stdout", "truncated"]);
        let ok = Outcome { status: Status::Ok, exit_code: Some(0), stdout: "a".into(), stderr: String::new(), truncated: false, duration_ms: 5 };
        let v: Value = serde_json::from_str(&outcome_json(&ok)).unwrap();
        assert_eq!(v, json!({ "status": "ok", "exitCode": 0, "stdout": "a", "stderr": "", "truncated": false, "durationMs": 5 }));
    }

    #[test]
    fn cancel_unknown_run_is_false() {
        assert!(!cancel_run("no-such-run"));
    }

    #[test]
    fn prepare_reports_missing_file() {
        let v: Value = serde_json::from_str(&prepare_reply("/nonexistent/python.cwasm")).unwrap();
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap().contains("cannot read"), "{v}");
    }
}
