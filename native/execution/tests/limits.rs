//! Gate A, limits: timeouts, cancellation, memory, output, disk quota and recovery
//! (Morph0_Harness_Expansion_Spec.md §3.2, §3.3, §4.5 and "Negative suite"; plan A1 §6 tests 19–30).
//! Every failure mode must leave the executor able to run the next job.

mod common;

use std::time::Duration;

use common::*;
use morph0_execution::{CancelToken, Limits, Status};

#[test]
fn infinite_loop_times_out() {
    let s = scope("loop");
    let r = run_timeout(&s, "print('start', flush=True)\nwhile True: pass", 500);
    assert_eq!((r.status, r.exit_code), (Status::Timeout, None), "{r:?}");
    assert!((500..1500).contains(&r.duration_ms), "{r:?}");
    assert_eq!(r.stdout, "start\n");
}

#[test]
fn blocking_sleep_times_out() {
    let s = scope("sleep");
    let r = run_timeout(&s, "import time\ntime.sleep(60)", 500);
    assert_eq!(r.status, Status::Timeout, "{r:?}");
    assert!(r.duration_ms < 1500, "{r:?}");
}

#[test]
fn cancel_stops_cpu_loop() {
    let s = scope("cancel");
    let r = run_cancelled_after(&s, "while True: pass", 300);
    assert_eq!((r.status, r.exit_code), (Status::Cancelled, None), "{r:?}");
    assert!(r.duration_ms < 1500, "{r:?}");
}

#[test]
fn cancel_stops_blocking_sleep() {
    let s = scope("cancel-sleep");
    let r = run_cancelled_after(&s, "import time\ntime.sleep(60)", 300);
    assert_eq!(r.status, Status::Cancelled, "{r:?}");
    assert!(r.duration_ms < 1500, "{r:?}");
}

#[test]
fn memory_bomb_raises_memoryerror() {
    let s = scope("mem");
    let r = run(&s, "x = []\ntry:\n    while True: x.append(bytearray(1 << 20))\nexcept MemoryError:\n    n = len(x); x.clear(); print('MemoryError', n < 128)");
    assert_eq!(r.stdout, "MemoryError True\n", "{r:?}");
    let r = run(&s, "s = 'x' * (200 << 20)");
    assert_eq!(r.status, Status::Error, "{r:?}");
    assert!(r.stderr.contains("MemoryError"), "{r:?}");
}

#[test]
fn runaway_output_truncated_at_16k_combined() {
    let s = scope("flood");
    let r = run(&s, "import sys\nfor i in range(100000):\n    print('o', i, 'é€'); sys.stderr.write('e\\n')");
    assert_eq!(r.status, Status::Ok, "{r:?}");
    assert!(r.truncated);
    assert!(r.stdout.len() + r.stderr.len() <= 16 * 1024, "{} + {}", r.stdout.len(), r.stderr.len());
    assert!(r.stdout.len() + r.stderr.len() > 16 * 1024 - 8);
    assert!(!r.stdout.contains('\u{fffd}'), "a character was cut in half");
}

#[test]
fn oversized_write_hits_quota() {
    let s = scope("quota");
    // The test write quota is 1 MiB.
    let r = run(
        &s,
        "import os\nn = 0\ntry:\n    with open('/tmp/big', 'wb') as f:\n        for i in range(100):\n            f.write(b'x' * 65536); f.flush(); n += 1\nexcept OSError as e:\n    print('quota', e.errno, n)\nprint(os.path.getsize('/tmp/big') <= 1 << 20)",
    );
    assert_eq!(r.stdout, "quota 19 16\nTrue\n", "{r:?}");
    assert!(std::fs::metadata(s.mounts.tmp.join("big")).unwrap().len() <= 1 << 20);
    let r = run(&s, "open('/outputs/a', 'w').write('y' * 1000)\nprint('small ok')");
    assert_eq!(r.stdout, "small ok\n", "{r:?}");
}

#[test]
fn pwrite_counts_against_quota() {
    let s = scope("pwrite");
    let r = run(
        &s,
        "import os\nfd = os.open('/tmp/p', os.O_WRONLY | os.O_CREAT)\ntry:\n    for i in range(40):\n        os.pwrite(fd, b'x' * 65536, i * 65536)\nexcept OSError as e:\n    print('quota', e.errno)",
    );
    assert_eq!(r.stdout, "quota 19\n", "{r:?}");
}

#[test]
fn sparse_extension_hits_quota() {
    let s = scope("sparse");
    let r = run(
        &s,
        "res = []\nwith open('/tmp/sparse', 'wb') as f:\n    try:\n        f.truncate(10**10); res.append('GREW')\n    except OSError as e:\n        res.append(e.errno)\n    f.truncate(1000); res.append('small ok')\nprint(res)",
    );
    assert_eq!(r.stdout, "[19, 'small ok']\n", "{r:?}");
    assert!(std::fs::metadata(s.mounts.tmp.join("sparse")).unwrap().len() <= 1000);
}

#[test]
fn too_many_new_entries_denied() {
    let s = scope("entries");
    // The test limit is 100 new entries; rewriting an existing file doesn't count.
    let r = run(
        &s,
        "import os\nfor i in range(5):\n    open('app-manifest.json', 'w').write('{}')\nn = 0\ntry:\n    for i in range(3000):\n        open(f'/tmp/f{i}', 'w').close(); n += 1\nexcept OSError as e:\n    print('denied', e.errno, n)\ntry:\n    os.mkdir('/tmp/d')\nexcept OSError as e:\n    print('mkdir', e.errno)",
    );
    assert_eq!(r.stdout, "denied 19 100\nmkdir 19\n", "{r:?}");
    assert_eq!(std::fs::read_dir(&s.mounts.tmp).unwrap().count(), 100);
}

#[test]
fn deep_recursion_is_error_not_crash() {
    let s = scope("recursion");
    let r = run(&s, "def f(n): return f(n + 1)\nf(0)");
    assert_eq!(r.status, Status::Error, "{r:?}");
    assert!(r.stderr.contains("RecursionError") || r.stderr.contains("morph0:"), "{r:?}");
    let r = run(&s, "import json\njson.loads('[' * 100000 + ']' * 100000)");
    assert_eq!(r.status, Status::Error, "{r:?}");
    let r = run(&s, "print('alive')");
    assert_eq!(r.stdout, "alive\n");
}

#[test]
fn next_job_succeeds_after_timeout_oom_and_trap() {
    let s = scope("recover");
    assert_eq!(run_timeout(&s, "while True: pass", 200).status, Status::Timeout);
    assert_eq!(run(&s, "x = 'x' * (500 << 20)").status, Status::Error);
    assert_eq!(run_cancelled_after(&s, "import time\ntime.sleep(30)", 100).status, Status::Cancelled);
    let r = run(&s, "print('fine')");
    assert_eq!((r.status, r.stdout.as_str()), (Status::Ok, "fine\n"), "{r:?}");
}

#[test]
fn parallel_runs_are_isolated() {
    let a = scope("par-a");
    let b = scope("par-b");
    let ca = CancelToken::new();
    let cb = CancelToken::new();
    let long = Limits { timeout: Duration::from_secs(20), ..limits() };
    std::thread::scope(|t| {
        let ha = t.spawn(|| run_with(&a, "while True: pass", &[], long, ca.clone()));
        let hb = t.spawn(|| run_with(&b, "import time\nopen('mine', 'w').write('b')\ntime.sleep(0.5)\nprint('b done')", &[], long, cb.clone()));
        let rb = hb.join().unwrap();
        assert_eq!((rb.status, rb.stdout.as_str()), (Status::Ok, "b done\n"), "{rb:?}");
        assert!(!cb.is_cancelled());
        ca.cancel();
        let ra = ha.join().unwrap();
        assert_eq!(ra.status, Status::Cancelled, "{ra:?}");
    });
    assert!(b.mounts.workspace.join("mine").exists());
    assert!(!a.mounts.workspace.join("mine").exists());
}
