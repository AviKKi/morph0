// Read-timeout probe, no Codex: does a silent SSE stream survive on this
// host's HTTP stack? NSH's Android stack sets HttpURLConnection's read
// timeout to 60 s. Fetches idle-server.mjs on the Mac (10.0.2.2 from the
// emulator, 127.0.0.1 elsewhere) with a long silence, without and with
// keepalive comments, and reads the body raw. Also aborts a request during
// its silence and asks the server when the socket actually closed, to see
// that abort reaches the network (HttpURLConnection.disconnect()).
import { host, mount, platform, Text, View } from "nsh";
import { report, errorInfo } from "./spike";
import { chunkSummary, type FetchLog, timedFetch } from "./timing";

async function probe(base: string, query: string) {
  const log: FetchLog[] = [];
  const f = timedFetch(log);
  let error: string | null = null;
  let text = "";
  try {
    const res = await f(`${base}/idle?${query}`, {});
    text = await res.text();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return { query, gotSecondEvent: text.includes("event: second"), error, ...chunkSummary(log[0]) };
}

/** Aborts a silent request after `afterMs`; the server says when the connection closed on its side. */
async function abortProbe(base: string, afterMs: number) {
  const id = "abort-" + Date.now();
  const log: FetchLog[] = [];
  const controller = new AbortController();
  let rejectedMs: number | null = null;
  let abortAt = 0;
  setTimeout(() => {
    abortAt = performance.now();
    controller.abort();
  }, afterMs);
  try {
    const res = await timedFetch(log)(`${base}/idle?gap=30&id=${id}`, { signal: controller.signal });
    await res.text();
  } catch {
    rejectedMs = Math.round((performance.now() - abortAt) * 10) / 10;
  }
  await new Promise((r) => setTimeout(r, 1000));
  const { closedMs } = await (await fetch(`${base}/closed?id=${id}`)).json();
  return { abortAfterMs: afterMs, abortToRejectMs: rejectedMs, serverSawCloseAtMs: closedMs, serverCloseAfterAbortMs: closedMs === null ? null : closedMs - afterMs, ...chunkSummary(log[0]) };
}

async function run() {
  const base = (host.params.base as string | undefined) ?? (platform.os === "android" ? "http://10.0.2.2:8787" : "http://127.0.0.1:8787");
  const gap = (host.params.gap as number | undefined) ?? 75;
  const out: any = { app: "idle", platform: { os: platform.os }, base, gap };
  // Both at once, so the run takes one gap, not two.
  [out.silent, out.withPings, out.abort] = await Promise.all([probe(base, `gap=${gap}`), probe(base, `gap=${gap}&ping=15`), abortProbe(base, 3000)]);
  out.ok = true;
  await report(out);
}

run().catch((e) => report({ app: "idle", ok: false, ...errorInfo(e) }));

mount(() => (
  <View class="flex-1 items-center justify-center">
    <Text>Idle read-timeout probe</Text>
  </View>
));
