//! The guest's stdout and stderr: one shared, capped byte budget.
//!
//! Morph0_Harness_Expansion_Spec.md §3.3 caps tool output at 16 KiB combined and says "Reject or
//! truncate explicitly". Bytes past the budget are dropped and `truncated` is set. A full buffer
//! never blocks or traps the guest, unlike wasmtime-wasi's `MemoryOutputPipe`, which traps on
//! "write beyond capacity".

use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use bytes::Bytes;
use wasmtime_wasi::cli::{IsTerminal, StdoutStream};
use wasmtime_wasi::p2::{OutputStream, Pollable, StreamResult};

#[derive(Default)]
struct State {
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
}

/// One end (stdout or stderr) of a pair sharing a byte budget. Clones share the buffer.
#[derive(Clone)]
pub struct CappedOutput {
    state: Arc<Mutex<State>>,
    cap: usize,
    is_err: bool,
}

/// What a run printed, decoded as lossy UTF-8.
#[derive(Debug, PartialEq, Eq)]
pub struct Captured {
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

impl CappedOutput {
    /// A stdout and a stderr that share `cap` bytes.
    pub fn pair(cap: usize) -> (CappedOutput, CappedOutput) {
        let state = Arc::new(Mutex::new(State::default()));
        (CappedOutput { state: state.clone(), cap, is_err: false }, CappedOutput { state, cap, is_err: true })
    }

    /// Keeps what fits in the shared budget, drops the rest. Never fails.
    pub fn push(&self, buf: &[u8]) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let room = self.cap.saturating_sub(s.stdout.len() + s.stderr.len());
        let n = room.min(buf.len());
        if n < buf.len() {
            s.truncated = true;
        }
        let dst = if self.is_err { &mut s.stderr } else { &mut s.stdout };
        dst.extend_from_slice(&buf[..n]);
    }

    /// Both streams so far, emptied. When truncated, a multi-byte character cut by the budget is
    /// dropped whole, so the text stays valid UTF-8 without a trailing U+FFFD.
    pub fn take(&self) -> Captured {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let truncated = s.truncated;
        let decode = |b: Vec<u8>| {
            let b = if truncated { trim_partial_char(b) } else { b };
            String::from_utf8(b).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
        };
        let stdout = decode(std::mem::take(&mut s.stdout));
        let stderr = decode(std::mem::take(&mut s.stderr));
        Captured { stdout, stderr, truncated }
    }
}

/// `b` without an incomplete UTF-8 sequence at its end.
fn trim_partial_char(mut b: Vec<u8>) -> Vec<u8> {
    if let Err(e) = std::str::from_utf8(&b)
        && e.error_len().is_none()
    {
        b.truncate(e.valid_up_to());
    }
    b
}

impl IsTerminal for CappedOutput {
    fn is_terminal(&self) -> bool {
        false
    }
}

impl StdoutStream for CappedOutput {
    fn p2_stream(&self) -> Box<dyn OutputStream> {
        Box::new(self.clone())
    }
    fn async_stream(&self) -> Box<dyn tokio::io::AsyncWrite + Send + Sync> {
        Box::new(self.clone())
    }
}

#[wasmtime_wasi::async_trait]
impl Pollable for CappedOutput {
    async fn ready(&mut self) {}
}

impl OutputStream for CappedOutput {
    fn write(&mut self, bytes: Bytes) -> StreamResult<()> {
        self.push(&bytes);
        Ok(())
    }
    fn flush(&mut self) -> StreamResult<()> {
        Ok(())
    }
    fn check_write(&mut self) -> StreamResult<usize> {
        Ok(64 * 1024)
    }
}

impl tokio::io::AsyncWrite for CappedOutput {
    fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        self.push(buf);
        Poll::Ready(Ok(buf.len()))
    }
    fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
    fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Poll::Ready(Ok(()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capped_output_shares_budget_and_never_errors() {
        let (out, err) = CappedOutput::pair(10);
        out.push(b"hello");
        err.push(b"oops");
        out.push(b"world"); // 1 byte of room left
        err.push(b"more");
        let c = out.take();
        assert_eq!(c, Captured { stdout: "hellow".into(), stderr: "oops".into(), truncated: true });

        let (out, err) = CappedOutput::pair(10);
        out.push(b"fits");
        err.push(b"too");
        assert_eq!(err.take(), Captured { stdout: "fits".into(), stderr: "too".into(), truncated: false });
    }

    #[test]
    fn truncation_keeps_utf8_whole() {
        let (out, _err) = CappedOutput::pair(4);
        out.push("abcé".as_bytes()); // 'é' is 2 bytes: the cut lands inside it
        let c = out.take();
        assert_eq!(c.stdout, "abc");
        assert!(c.truncated);
    }
}
