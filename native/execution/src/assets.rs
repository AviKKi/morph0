//! Build-time guest asset helpers: stripping `python.wasm` and building the stdlib zip.
//!
//! Plan A1 §2: the release's `python.wasm` is 30.6 MB, of which 22.7 MB is DWARF. Dropping the
//! `.debug*` custom sections does not change compile time or behaviour; the `name` section is
//! kept, so wasm backtraces stay readable. The stdlib zip is built by the guest itself
//! (`stdlib_zip.py`), so the bytecode matches the guest version exactly and no host Python is
//! needed (Morph0_Harness_Expansion_Spec.md §4: "Use the same guest asset on desktop and Android").

use std::path::Path;
use std::time::Duration;

use crate::{CancelToken, Executor, Limits, Mounts, Request, Status};

/// The guest-side zipper, run by [`build_stdlib_zip`].
pub const STDLIB_ZIP_PY: &str = include_str!("stdlib_zip.py");

/// `wasm` without its custom sections whose names start with `.debug`. Every other section,
/// `name` included, is copied byte for byte.
pub fn strip_debug(wasm: &[u8]) -> Result<Vec<u8>, String> {
    if wasm.len() < 8 || &wasm[..4] != b"\0asm" {
        return Err("not a wasm module".into());
    }
    let mut out = wasm[..8].to_vec();
    let mut i = 8;
    while i < wasm.len() {
        let start = i;
        let id = wasm[i];
        let (len, body) = leb128(wasm, i + 1)?;
        let end = body.checked_add(len as usize).filter(|&e| e <= wasm.len()).ok_or("section runs past the end")?;
        let is_debug = id == 0 && {
            let (name_len, name) = leb128(wasm, body)?;
            wasm.get(name..name + name_len as usize).is_some_and(|n| n.starts_with(b".debug"))
        };
        if !is_debug {
            out.extend_from_slice(&wasm[start..end]);
        }
        i = end;
    }
    Ok(out)
}

/// An unsigned LEB128 at `at`: its value and the offset just past it.
fn leb128(b: &[u8], mut at: usize) -> Result<(u32, usize), String> {
    let (mut value, mut shift) = (0u32, 0);
    loop {
        let byte = *b.get(at).ok_or("truncated LEB128")?;
        at += 1;
        value |= ((byte & 0x7f) as u32).checked_shl(shift).ok_or("LEB128 too long")?;
        if byte & 0x80 == 0 {
            return Ok((value, at));
        }
        shift += 7;
        if shift > 28 {
            return Err("LEB128 too long".into());
        }
    }
}

/// Builds `lib/python314.zip` from the release tree at `home` (which holds `lib/python3.14/`) by
/// running [`STDLIB_ZIP_PY`] in the guest, and writes it to `out`. Returns the number of modules.
/// `scratch` is an empty directory for the run's other mounts.
pub fn build_stdlib_zip(executor: &Executor, home: &Path, out: &Path, scratch: &Path) -> Result<u32, String> {
    let dir = |n: &str| {
        let p = scratch.join(n);
        std::fs::create_dir_all(&p).map(|_| p).map_err(|e| format!("{}: {e}", scratch.display()))
    };
    let mounts = Mounts {
        workspace: dir("workspace")?,
        inputs: dir("inputs")?,
        outputs: dir("outputs")?,
        tmp: dir("tmp")?,
        python: home.to_path_buf(),
    };
    let limits = Limits { timeout: Duration::from_secs(120), write_quota_bytes: Limits::MAX_WRITE_QUOTA, ..Limits::default() };
    let outcome = executor.run(&Request { code: STDLIB_ZIP_PY, args: &[], mounts: &mounts, limits, cancel: CancelToken::new() });
    if outcome.status != Status::Ok {
        return Err(format!("stdlib zipper {}: {}{}", outcome.status.as_str(), outcome.stdout, outcome.stderr));
    }
    let count = outcome.stdout.trim().parse().map_err(|_| format!("stdlib zipper printed {:?}", outcome.stdout))?;
    if let Some(parent) = out.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::rename(mounts.outputs.join("python314.zip"), out)
        .or_else(|_| std::fs::copy(mounts.outputs.join("python314.zip"), out).map(|_| ()))
        .map_err(|e| format!("{}: {e}", out.display()))?;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn custom(name: &str, payload: &[u8]) -> Vec<u8> {
        let mut body = vec![name.len() as u8];
        body.extend_from_slice(name.as_bytes());
        body.extend_from_slice(payload);
        let mut s = vec![0u8, body.len() as u8];
        s.extend(body);
        s
    }

    #[test]
    fn strip_debug_keeps_name_section_and_validates() {
        // (module (func)) plus custom sections.
        let mut wasm = b"\0asm\x01\0\0\0".to_vec();
        wasm.extend_from_slice(&[1, 4, 1, 0x60, 0, 0]); // type section: () -> ()
        wasm.extend_from_slice(&[3, 2, 1, 0]); // function section
        wasm.extend(custom(".debug_info", b"dwarf!"));
        wasm.extend_from_slice(&[10, 4, 1, 2, 0, 0x0b]); // code section
        wasm.extend(custom(".debug_line", b"lines"));
        let name = custom("name", &[1, 4, 1, 0, 1, b'f']); // function 0 is "f"
        wasm.extend(&name);

        let stripped = strip_debug(&wasm).unwrap();
        assert!(!stripped.windows(6).any(|w| w == b".debug"));
        assert!(stripped.ends_with(&name));
        assert_eq!(stripped.len(), wasm.len() - custom(".debug_info", b"dwarf!").len() - custom(".debug_line", b"lines").len());
        let engine = wasmtime::Engine::new(&crate::engine_config()).unwrap();
        wasmtime::Module::validate(&engine, &wasm).unwrap();
        wasmtime::Module::validate(&engine, &stripped).unwrap();
        assert_eq!(strip_debug(&stripped).unwrap(), stripped);
        assert!(strip_debug(b"nope").is_err());
    }
}
