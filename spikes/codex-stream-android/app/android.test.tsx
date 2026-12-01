// Runs each app on the host `nsh test` targets (`--target android` for this
// spike) and prints the result the app wrote to its Storage. The Codex token
// comes from this process's env (PI_SPIKE_TOKEN) and reaches the app as
// `host.params.token`: in memory only, never stored or printed.
import { expect, open, test } from "nsh/test";

const token = (globalThis as any).process?.env?.PI_SPIKE_TOKEN as string | undefined;

async function run(entry: string, options: object, timeout: number) {
  const app = await open(entry, options);
  await app.waitUntil(() => app.storage().result !== undefined, { timeout });
  const result = JSON.parse(app.storage().result!);
  console.log(`RESULT ${entry} ${JSON.stringify(result)}`);
  return result;
}

test("stage 1: scripted Codex SSE, no network", async () => {
  const r = await run("./stage1.tsx", {}, 30_000);
  expect(r.ok).toBe(true);
}, 60_000);

test("codex: deltas, tool call, aborts", async () => {
  if (!token) throw new Error("PI_SPIKE_TOKEN is not set");
  const r = await run("./codex.tsx", { network: "live", host: { params: { token } } }, 400_000);
  expect(r.ok).toBe(true);
}, 420_000);

test("reasoning: long silent reasoning phase", async () => {
  if (!token) throw new Error("PI_SPIKE_TOKEN is not set");
  const efforts = ((globalThis as any).process?.env?.EFFORTS ?? "high").split(",");
  const r = await run("./reasoning.tsx", { network: "live", host: { params: { token, efforts } } }, 900_000);
  expect(r.ok).toBe(true);
}, 920_000);

test("idle: read timeout on a silent stream (needs idle-server.mjs)", async () => {
  const gap = Number((globalThis as any).process?.env?.IDLE_GAP ?? 75);
  const r = await run("./idle.tsx", { network: "live", host: { params: { gap } } }, (gap + 60) * 1000);
  expect(r.ok).toBe(true);
}, (Number((globalThis as any).process?.env?.IDLE_GAP ?? 75) + 90) * 1000);
