//! morph0-execution-tool: build-host steps that turn the CPython WASI release into device assets
//! (plan A1 §2; driven by scripts/build-execution.sh). Needs `--features compile`.
//!
//!   morph0-execution-tool strip-debug <python.wasm> <out.wasm>
//!   morph0-execution-tool build-stdlib --guest <python.wasm> --home <dir with lib/python3.14> --out <python314.zip>
//!   morph0-execution-tool precompile <python.wasm> <out.cwasm> [--target <triple>]
//!
//! Every output is written to `<out>.part` and renamed, so an interrupted build leaves no half file.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Instant;

use morph0_execution::{Executor, build_stdlib_zip, precompile, strip_debug};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("morph0-execution-tool: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: &[String]) -> Result<(), String> {
    let (cmd, rest) = args.split_first().ok_or(USAGE)?;
    let (positional, flags) = split(rest)?;
    let flag = |name: &str| flags.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str());
    let read = |p: &str| std::fs::read(p).map_err(|e| format!("{p}: {e}"));
    match (cmd.as_str(), positional.as_slice()) {
        ("strip-debug", [input, out]) => {
            let bytes = strip_debug(&read(input)?)?;
            write(Path::new(out), &bytes)?;
            eprintln!("stripped {input}: {} bytes", bytes.len());
        }
        ("precompile", [input, out]) => {
            let t = Instant::now();
            let bytes = precompile(&read(input)?, flag("--target")).map_err(|e| format!("{e:#}"))?;
            write(Path::new(out), &bytes)?;
            let target = flag("--target").unwrap_or("this machine");
            eprintln!("precompiled {} bytes for {target} in {} ms", bytes.len(), t.elapsed().as_millis());
        }
        ("build-stdlib", []) => {
            let guest = flag("--guest").ok_or(USAGE)?;
            let home = PathBuf::from(flag("--home").ok_or(USAGE)?);
            let out = PathBuf::from(flag("--out").ok_or(USAGE)?);
            let t = Instant::now();
            let cwasm = precompile(&read(guest)?, None).map_err(|e| format!("{e:#}"))?;
            let executor = Executor::from_precompiled(&cwasm).map_err(|e| e.to_string())?;
            let scratch = std::env::temp_dir().join(format!("morph0-stdlib-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&scratch);
            let part = part_path(&out);
            let built = build_stdlib_zip(&executor, &home, &part, &scratch);
            let _ = std::fs::remove_dir_all(&scratch);
            let count = built?;
            std::fs::rename(&part, &out).map_err(|e| format!("{}: {e}", out.display()))?;
            eprintln!("stdlib zip: {count} modules in {} ms", t.elapsed().as_millis());
        }
        _ => return Err(USAGE.into()),
    }
    Ok(())
}

const USAGE: &str = "usage: strip-debug <in> <out> | precompile <in> <out> [--target T] | build-stdlib --guest W --home D --out Z";

/// Positional arguments and `--flag value` pairs.
fn split(args: &[String]) -> Result<(Vec<&str>, Vec<(String, String)>), String> {
    let (mut positional, mut flags) = (Vec::new(), Vec::new());
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if a.starts_with("--") {
            let v = it.next().ok_or_else(|| format!("{a} needs a value"))?;
            flags.push((a.clone(), v.clone()));
        } else {
            positional.push(a.as_str());
        }
    }
    Ok((positional, flags))
}

fn part_path(out: &Path) -> PathBuf {
    let mut p = out.as_os_str().to_owned();
    p.push(".part");
    PathBuf::from(p)
}

fn write(out: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let part = part_path(out);
    std::fs::write(&part, bytes).and_then(|_| std::fs::rename(&part, out)).map_err(|e| format!("{}: {e}", out.display()))
}
