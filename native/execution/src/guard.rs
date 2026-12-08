//! WASI Preview 1 linker shims that bound what a guest can do to the disk in one run.
//!
//! Morph0_Harness_Expansion_Spec.md §3.2: "Use byte counters, quota-aware filesystem adapters or
//! another enforceable storage bound; scanning files only after execution is not adequate
//! protection against a disk-filling script", and "Reject ... symlinks, hardlinks".
//!
//! Each shim shadows one `wasi_snapshot_preview1` import, checks its budget, then delegates to
//! wasmtime-wasi's own implementation (`wasmtime_wasi::p1::wasi_snapshot_preview1::*`) with the
//! guest's memory. Delegating through `Linker::get(..).call_async` does not work: it fails with
//! "missing required memory export" (plan A1 §3).
//!
//! | Import | Rule |
//! |---|---|
//! | `fd_write`, `fd_pwrite` (fd > 2) | charge the iovec bytes against the write quota |
//! | `fd_filestat_set_size` | charge growth (stops a sparse `truncate(10**10)`) |
//! | `path_open` with `O_CREAT` on a missing path, `path_create_directory` | count a new entry |
//! | `fd_renumber` onto fd 0–2 | `EPERM` (stdio is exempt from the quota) |
//! | `path_symlink`, `path_link` | always `EPERM` |
//!
//! Quota precision: bytes requested, so overwrites count again. Enough for a disk-fill bound;
//! exact accounting belongs to the workspace broker.

use wasmtime::{Caller, Linker, Memory, Result};
use wasmtime_wasi::p1::wasi_snapshot_preview1 as wasi;
use wiggle::GuestMemory;

use crate::Ctx;

/// WASI errno values (wasi_snapshot_preview1 `errno`).
const ERRNO_DQUOT: i32 = 19;
const ERRNO_NOENT: i32 = 44;
const ERRNO_PERM: i32 = 63;
/// `oflags::creat`.
const OFLAGS_CREAT: i32 = 1;
/// Size of a wasm32 `filestat`; `size` (u64) sits at offset 32.
const FILESTAT_LEN: usize = 64;
const FILESTAT_SIZE_AT: usize = 32;

/// Per-run disk budget, kept in the Store's data.
#[derive(Debug, Default)]
pub(crate) struct Budget {
    pub written: u64,
    pub write_quota: u64,
    pub new_entries: u32,
    pub max_new_entries: u32,
}

impl Budget {
    /// Takes `bytes` from the write quota, or returns false (and takes nothing) if they don't fit.
    fn charge(&mut self, bytes: u64) -> bool {
        match self.written.checked_add(bytes) {
            Some(total) if total <= self.write_quota => {
                self.written = total;
                true
            }
            _ => false,
        }
    }

    fn new_entry(&mut self) -> bool {
        if self.new_entries >= self.max_new_entries {
            return false;
        }
        self.new_entries += 1;
        true
    }
}

fn memory(c: &mut Caller<'_, Ctx>) -> Result<Memory> {
    c.get_export("memory")
        .and_then(|e| e.into_memory())
        .ok_or_else(|| wasmtime::Error::msg("guest exports no memory"))
}

/// Calls wasmtime-wasi's implementation of `$f` with the guest's memory and WASI context.
macro_rules! delegate {
    ($c:ident, $f:ident($($a:expr),* $(,)?)) => {{
        let mem = memory(&mut $c)?;
        let (data, ctx) = mem.data_and_store_mut(&mut $c);
        wasi::$f(&mut ctx.wasi, &mut GuestMemory::Unshared(data), $($a),*).await
    }};
}

/// Sum of a guest iovec array's lengths (wasm32 `{ptr: u32, len: u32}`); `u64::MAX` if out of bounds.
fn iov_total(c: &mut Caller<'_, Ctx>, iovs: i32, n: i32) -> Result<u64> {
    let mem = memory(c)?;
    let data = mem.data(&*c);
    let mut total = 0u64;
    for i in 0..n.max(0) as usize {
        let at = iovs as u32 as usize + i * 8 + 4;
        let Some(len) = data.get(at..at + 4) else { return Ok(u64::MAX) };
        total += u32::from_le_bytes(len.try_into().expect("4 bytes")) as u64;
    }
    Ok(total)
}

/// Whether `path` (guest pointer) under `dirfd` is missing, asked of wasmtime-wasi's
/// `path_filestat_get` against a scratch copy of the path, so no guest memory is written.
async fn path_is_missing(c: &mut Caller<'_, Ctx>, dirfd: i32, flags: i32, ptr: i32, len: i32) -> Result<bool> {
    let mem = memory(c)?;
    let (data, ctx) = mem.data_and_store_mut(&mut *c);
    let (start, len) = (ptr as u32 as usize, len as u32 as usize);
    let Some(path) = data.get(start..start.saturating_add(len)) else { return Ok(false) };
    let out = len.next_multiple_of(8);
    let mut scratch = vec![0u8; out + FILESTAT_LEN];
    scratch[..len].copy_from_slice(path);
    let mut gm = GuestMemory::Unshared(&mut scratch);
    let errno = wasi::path_filestat_get(&mut ctx.wasi, &mut gm, dirfd, flags, 0, len as i32, out as i32).await?;
    Ok(errno == ERRNO_NOENT)
}

/// The current size of open file `fd`, or `None` if it can't be stat'ed.
async fn fd_size(c: &mut Caller<'_, Ctx>, fd: i32) -> Result<Option<u64>> {
    let mut scratch = [0u8; FILESTAT_LEN];
    let errno = wasi::fd_filestat_get(&mut c.data_mut().wasi, &mut GuestMemory::Unshared(&mut scratch), fd, 0).await?;
    let size = scratch[FILESTAT_SIZE_AT..FILESTAT_SIZE_AT + 8].try_into().expect("8 bytes");
    Ok((errno == 0).then(|| u64::from_le_bytes(size)))
}

/// Shadows the p1 imports in the table above. Call after `add_to_linker_async`.
pub(crate) fn install(linker: &mut Linker<Ctx>) -> Result<()> {
    const M: &str = "wasi_snapshot_preview1";
    linker.allow_shadowing(true);

    linker.func_wrap_async(M, "fd_write", |mut c: Caller<'_, Ctx>, (fd, iovs, n, nwritten): (i32, i32, i32, i32)| {
        Box::new(async move {
            if fd > 2 {
                let bytes = iov_total(&mut c, iovs, n)?;
                if !c.data_mut().budget.charge(bytes) {
                    return Ok(ERRNO_DQUOT);
                }
            }
            delegate!(c, fd_write(fd, iovs, n, nwritten))
        })
    })?;

    linker.func_wrap_async(
        M,
        "fd_pwrite",
        |mut c: Caller<'_, Ctx>, (fd, iovs, n, offset, nwritten): (i32, i32, i32, i64, i32)| {
            Box::new(async move {
                if fd > 2 {
                    let bytes = iov_total(&mut c, iovs, n)?;
                    if !c.data_mut().budget.charge(bytes) {
                        return Ok(ERRNO_DQUOT);
                    }
                }
                delegate!(c, fd_pwrite(fd, iovs, n, offset, nwritten))
            })
        },
    )?;

    linker.func_wrap_async(M, "fd_filestat_set_size", |mut c: Caller<'_, Ctx>, (fd, size): (i32, i64)| {
        Box::new(async move {
            if let Some(current) = fd_size(&mut c, fd).await? {
                let growth = (size as u64).saturating_sub(current);
                if !c.data_mut().budget.charge(growth) {
                    return Ok(ERRNO_DQUOT);
                }
            }
            delegate!(c, fd_filestat_set_size(fd, size))
        })
    })?;

    linker.func_wrap_async(
        M,
        "path_open",
        |mut c: Caller<'_, Ctx>,
         (dirfd, dirflags, ptr, len, oflags, base, inheriting, fdflags, out): (i32, i32, i32, i32, i32, i64, i64, i32, i32)| {
            Box::new(async move {
                if oflags & OFLAGS_CREAT != 0
                    && path_is_missing(&mut c, dirfd, dirflags, ptr, len).await?
                    && !c.data_mut().budget.new_entry()
                {
                    return Ok(ERRNO_DQUOT);
                }
                delegate!(c, path_open(dirfd, dirflags, ptr, len, oflags, base, inheriting, fdflags, out))
            })
        },
    )?;

    linker.func_wrap_async(M, "path_create_directory", |mut c: Caller<'_, Ctx>, (dirfd, ptr, len): (i32, i32, i32)| {
        Box::new(async move {
            if path_is_missing(&mut c, dirfd, 0, ptr, len).await? && !c.data_mut().budget.new_entry() {
                return Ok(ERRNO_DQUOT);
            }
            delegate!(c, path_create_directory(dirfd, ptr, len))
        })
    })?;

    // The quota exempts fds 0-2 as the capped stdio pipes; renumbering a file onto one would
    // bypass it. CPython has no os.dup2 on WASI, so this only binds a different guest.
    linker.func_wrap_async(M, "fd_renumber", |mut c: Caller<'_, Ctx>, (from, to): (i32, i32)| {
        Box::new(async move {
            if (0..=2).contains(&to) {
                return Ok(ERRNO_PERM);
            }
            delegate!(c, fd_renumber(from, to))
        })
    })?;

    // Symlinks and hardlinks could point a later open outside a mount, or alias a read-only input.
    linker.func_wrap_async(M, "path_symlink", |_: Caller<'_, Ctx>, _: (i32, i32, i32, i32, i32)| {
        Box::new(async { Ok(ERRNO_PERM) })
    })?;
    linker.func_wrap_async(M, "path_link", |_: Caller<'_, Ctx>, _: (i32, i32, i32, i32, i32, i32, i32)| {
        Box::new(async { Ok(ERRNO_PERM) })
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Budget;

    #[test]
    fn budget_refuses_without_charging() {
        let mut b = Budget { write_quota: 10, max_new_entries: 1, ..Budget::default() };
        assert!(b.charge(6));
        assert!(!b.charge(5));
        assert_eq!(b.written, 6);
        assert!(b.charge(4));
        assert!(!b.charge(u64::MAX));
        assert!(b.new_entry());
        assert!(!b.new_entry());
    }
}
