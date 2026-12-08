//! Per-run resource limits and their hard ceilings.
//!
//! The Host, never the model, chooses limits (Morph0_Harness_Expansion_Spec.md §4: "Scope, mount
//! paths, privileges and maximum resource limits are determined by the host"). [`Limits::clamped`]
//! enforces the ceilings from §3.3 and §4 whatever the caller asks for.

use std::time::Duration;

/// What one run may use. [`Executor::run`](crate::Executor::run) clamps it first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Wall-clock limit for the whole run, guest start-up included.
    pub timeout: Duration,
    /// Ceiling on the guest's linear memory. `memory.grow` past it fails, so Python raises `MemoryError`.
    pub memory_bytes: usize,
    /// Combined stdout + stderr bytes kept; the rest is dropped and the result marked `truncated`.
    pub output_bytes: usize,
    /// Bytes the guest may write or extend into files this run. Past it, writes fail with `EDQUOT`.
    /// The workspace broker passes the conversation's remaining budget (§3.3).
    pub write_quota_bytes: u64,
    /// Files and directories the guest may create this run.
    pub max_new_entries: u32,
}

impl Limits {
    /// The hard ceiling on [`Limits::timeout`] (§4: "120 s hard ceiling").
    pub const MAX_TIMEOUT: Duration = Duration::from_secs(120);
    /// Guest linear memory ceiling (§4: "128 MiB guest linear memory ceiling").
    pub const MAX_MEMORY: usize = 128 << 20;
    /// Combined tool output ceiling (§3.3: "16 KiB combined tool stdout/stderr").
    pub const MAX_OUTPUT: usize = 16 * 1024;
    /// Write quota ceiling (§3.3: "100 MiB per conversation").
    pub const MAX_WRITE_QUOTA: u64 = 100 << 20;
    /// New-entry ceiling: bounds inode exhaustion with empty files.
    pub const MAX_NEW_ENTRIES: u32 = 10_000;

    /// These limits with every field held to its ceiling. A zero timeout becomes 1 ms.
    pub fn clamped(self) -> Self {
        Limits {
            timeout: self.timeout.clamp(Duration::from_millis(1), Self::MAX_TIMEOUT),
            memory_bytes: self.memory_bytes.min(Self::MAX_MEMORY),
            output_bytes: self.output_bytes.min(Self::MAX_OUTPUT),
            write_quota_bytes: self.write_quota_bytes.min(Self::MAX_WRITE_QUOTA),
            max_new_entries: self.max_new_entries.min(Self::MAX_NEW_ENTRIES),
        }
    }
}

impl Default for Limits {
    /// 30 s (§4: "Start with 30 s execution timeout"), 128 MiB, 16 KiB, 25 MiB (§3.3: "25 MiB per
    /// output"), 1000 new entries.
    fn default() -> Self {
        Limits {
            timeout: Duration::from_secs(30),
            memory_bytes: Self::MAX_MEMORY,
            output_bytes: Self::MAX_OUTPUT,
            write_quota_bytes: 25 << 20,
            max_new_entries: 1000,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_clamp() {
        let d = Limits::default();
        assert_eq!(d.timeout, Duration::from_secs(30));
        assert_eq!(d.clamped(), d);
        let huge = Limits {
            timeout: Duration::from_secs(3600),
            memory_bytes: 1 << 40,
            output_bytes: 1 << 30,
            write_quota_bytes: u64::MAX,
            max_new_entries: u32::MAX,
        }
        .clamped();
        assert_eq!(huge.timeout, Limits::MAX_TIMEOUT);
        assert_eq!(huge.memory_bytes, 128 << 20);
        assert_eq!(huge.output_bytes, 16 * 1024);
        assert_eq!(huge.write_quota_bytes, 100 << 20);
        assert_eq!(huge.max_new_entries, Limits::MAX_NEW_ENTRIES);
        let zero = Limits { timeout: Duration::ZERO, ..d }.clamped();
        assert_eq!(zero.timeout, Duration::from_millis(1));
    }
}
