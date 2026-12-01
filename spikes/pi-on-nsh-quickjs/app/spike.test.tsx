// Runs each stage's app in NSH (headless by default, `--target macos` for the
// AppKit dev host) and prints the result the app wrote to its Storage.
import { expect, open, test } from "nsh/test";

async function stage(entry: string, options: object, timeout: number) {
  const app = await open(entry, options);
  await app.waitUntil(() => app.storage().result !== undefined, { timeout });
  const result = JSON.parse(app.storage().result!);
  console.log(`${entry} => ${JSON.stringify(result, null, 2)}`);
  return result;
}

test("stage 1: scripted Codex SSE, no network", async () => {
  const r = await stage("./stage1.tsx", {}, 20_000);
  expect(r.ok).toBe(true);
}, 30_000);

test("stage 2: real Codex SSE", async () => {
  const r = await stage("./stage2.tsx", { network: "live" }, 170_000);
  expect(r.ok).toBe(true);
}, 180_000);
