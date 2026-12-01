// Transport-level timing: a fetch that passes NSH's own fetch through, but
// timestamps every body chunk the platform's HTTP stack hands to JS (on
// Android: each `InputStream.read` that `Net.java` forwards). If the stack
// buffered the SSE stream, this is where it would show: few, large chunks
// arriving together at the end.

export const now = () => performance.now();
const r1 = (ms: number) => Math.round(ms * 10) / 10;

export interface FetchLog {
  url: string;
  status?: number;
  /** ms from the fetch call to the response head. */
  headMs?: number;
  /** [ms since the fetch call, bytes, SSE events in the chunk, keepalive comment lines in the chunk] per body chunk. */
  chunks: [number, number, number, number][];
  /** ms since the fetch call when the body ended, errored, or was cancelled by the reader. */
  endMs?: number;
  errorMs?: number;
  error?: string;
  cancelMs?: number;
  /** The first few SSE comment lines (`: ...`), with when they came. */
  comments: [number, string][];
  /** performance.now() at the fetch call, to line it up with other timestamps. */
  t0: number;
}

/** A fetch that logs into `log`; pass it to pi-ai as its `fetch` option. */
export function timedFetch(log: FetchLog[]) {
  return async (url: string, init: any): Promise<Response> => {
    const entry: FetchLog = { url: String(url).replace(/\?.*/, ""), chunks: [], comments: [], t0: now() };
    log.push(entry);
    const res = await fetch(url, init);
    entry.headMs = r1(now() - entry.t0);
    entry.status = res.status;
    if (!res.body) return res;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let cancelled = false;
    let partial = ""; // a line cut by a chunk boundary

    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            // After the reader cancelled us (pi-ai does once it sees the terminal event), the stream is already closed.
            if (cancelled) return;
            entry.endMs = r1(now() - entry.t0);
            controller.close();
            return;
          }
          const lines = (partial + decoder.decode(value, { stream: true })).split("\n");
          partial = lines.pop()!;
          const events = lines.filter((l) => l.startsWith("data:")).length;
          const commentLines = lines.filter((l) => l.startsWith(":"));
          const at = r1(now() - entry.t0);
          entry.chunks.push([at, value.length, events, commentLines.length]);
          for (const c of commentLines) if (entry.comments.length < 10) entry.comments.push([at, c.slice(0, 60)]);
          controller.enqueue(value);
        } catch (e) {
          if (cancelled) return;
          entry.errorMs = r1(now() - entry.t0);
          entry.error = e instanceof Error ? e.message : String(e);
          controller.error(e);
        }
      },
      cancel(reason) {
        cancelled = true;
        entry.cancelMs = r1(now() - entry.t0);
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

/** Gap statistics over ascending timestamps (ms). */
export function gaps(ts: number[]) {
  const g = ts
    .slice(1)
    .map((t, i) => t - ts[i])
    .sort((a, b) => a - b);
  const q = (p: number) => (g.length ? r1(g[Math.min(g.length - 1, Math.floor(p * g.length))]) : null);
  return { n: ts.length, first: ts.length ? r1(ts[0]) : null, last: ts.length ? r1(ts[ts.length - 1]) : null, p50: q(0.5), p95: q(0.95), max: q(1) };
}

/** A compact summary of one request's body chunks. */
export function chunkSummary(f: FetchLog) {
  const sizes = f.chunks.map((c) => c[1]).sort((a, b) => a - b);
  return {
    status: f.status,
    headMs: f.headMs,
    chunks: gaps(f.chunks.map((c) => c[0])),
    bytes: sizes.reduce((a, b) => a + b, 0),
    chunkBytesP50: sizes.length ? sizes[Math.floor(sizes.length / 2)] : null,
    chunkBytesMax: sizes.length ? sizes[sizes.length - 1] : null,
    sseEvents: f.chunks.reduce((a, c) => a + c[2], 0),
    keepaliveComments: f.chunks.reduce((a, c) => a + c[3], 0),
    comments: f.comments,
    endMs: f.endMs,
    cancelMs: f.cancelMs,
    errorMs: f.errorMs,
    error: f.error,
  };
}
