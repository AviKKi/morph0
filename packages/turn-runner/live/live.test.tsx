// The live check, skipped unless MORPH0_LIVE_TOKEN is set (live/run.sh sets it from the Pi CLI's login):
//   packages/turn-runner/live/run.sh            on the emulator ANDROID_SERIAL names
import { expect, open, test } from "nsh/test";

const token = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.MORPH0_LIVE_TOKEN;
const live = token ? test : test.skip;

live("live Codex turns on the real network: reasoning, streaming, Stop, next turn", async () => {
  const app = await open("./app.tsx", { network: "live", host: { params: { token } } });
  await app.waitUntil(() => app.storage().result !== undefined, { timeout: 170_000 });
  const result = JSON.parse(app.storage().result!);
  console.log(`LIVE_RESULT ${JSON.stringify(result)}`);
  expect(result.ok).toBe(true);
}, 180_000);
