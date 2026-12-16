// The opt-in live vision smoke, skipped unless MORPH0_LIVE_TOKEN and MORPH0_LIVE_VISION=1 are set
// (`live/run.sh --vision` sets both). MORPH0_LIVE_MODEL picks the model (default gpt-6-luna). Not a routine CI gate: it asserts acceptance and a colour, never wording.
import { expect, open, test } from "nsh/test";

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const token = env.MORPH0_LIVE_TOKEN;
const model = env.MORPH0_LIVE_MODEL;
const live = token && env.MORPH0_LIVE_VISION === "1" ? test : test.skip;

live("live Codex vision: a user image, and an image in a tool result (native, then the user-message fallback)", async () => {
  const app = await open("./vision-app.tsx", { network: "live", host: { params: model ? { token, model } : { token } } });
  await app.waitUntil(() => app.storage().result !== undefined, { timeout: 170_000 });
  const result = JSON.parse(app.storage().result!);
  console.log(`LIVE_RESULT ${JSON.stringify(result)}`);
  expect(result.ok).toBe(true);
}, 180_000);
