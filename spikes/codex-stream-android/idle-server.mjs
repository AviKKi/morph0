// A local SSE server for the read-timeout probe (idle.tsx). The emulator
// reaches the Mac's loopback as 10.0.2.2.
//
//   GET /idle?gap=75            one event, `gap` seconds of silence, one event, end
//   GET /idle?gap=75&ping=15    the same, with an SSE comment (`: ping`) every `ping` seconds
//   GET /idle?...&id=x          also remember when the client's connection closed, in ms after the request came
//   GET /closed?id=x            that time, as JSON ({"closedMs": n} or {"closedMs": null})
//
// Usage: node idle-server.mjs [port]   (default 8787)
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8787);
const closed = new Map();
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/closed") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ closedMs: closed.get(url.searchParams.get("id")) ?? null }));
    return;
  }
  if (url.pathname !== "/idle") {
    res.writeHead(404).end();
    return;
  }
  const gap = Number(url.searchParams.get("gap") ?? 75) * 1000;
  const ping = Number(url.searchParams.get("ping") ?? 0) * 1000;
  const t0 = Date.now();
  console.log(`idle-server: ${req.url} start`);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.write(`event: first\ndata: {"at":0}\n\n`);
  const pinger = ping ? setInterval(() => res.write(": ping\n\n"), ping) : null;
  const done = setTimeout(() => {
    if (pinger) clearInterval(pinger);
    res.end(`event: second\ndata: {"at":${Date.now() - t0}}\n\n`);
    console.log(`idle-server: ${req.url} sent second event at ${Date.now() - t0} ms`);
  }, gap);
  res.on("close", () => {
    if (url.searchParams.get("id")) closed.set(url.searchParams.get("id"), Date.now() - t0);
    clearTimeout(done);
    if (pinger) clearInterval(pinger);
    console.log(`idle-server: ${req.url} closed at ${Date.now() - t0} ms`);
  });
});
server.listen(port, "127.0.0.1", () => console.log(`idle-server: listening on 127.0.0.1:${port}`));
