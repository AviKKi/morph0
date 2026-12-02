// The emulator e2e's scripted Agent (#30): when `test/codex-script.json` exists in the Host's private
// storage, the Host signs in with a fake session and the Agent's turns are answered by a scripted Codex
// backend instead of chatgpt.com, so a device check can build a Mini App from chat without a ChatGPT
// account. Only something that can write the Host's private files can turn it on: on a device that is
// `adb shell run-as` on a debuggable build (scripts/e2e-agent.sh); Mini Apps and the Agent's tools can't
// reach these files. The real tokens are never read in this mode.
//
// The script: `{ "steps": [{ "tool": "create_app", "args": {…} }, …, { "text": "…" }] }`, one Codex
// reply per step (packages/agent-tools/test/fixtures/build-budget-tracker.json is one).
import type { HostFiles, JsonObject, ProviderAuth } from "@morph0/contracts";
import { codexReplies, FakeProviderAuth, scriptedCodex } from "@morph0/contracts/fakes";

export const SCRIPT_PATH = "test/codex-script.json";

type Step = { tool: string; args: JsonObject } | { text: string };

/** The scripted session and backend, or null when there is no script (always, outside a device check). */
export async function scriptedAgent(files: HostFiles): Promise<{ auth: ProviderAuth; fetch: typeof globalThis.fetch } | null> {
  const text = await files.read(SCRIPT_PATH).catch(() => null);
  if (text === null) return null;
  let steps: Step[];
  try {
    steps = (JSON.parse(text) as { steps: Step[] }).steps;
    if (!Array.isArray(steps)) throw new Error("no steps");
  } catch (error) {
    // A broken script never keeps the Host from starting: it runs as if there were none.
    console.warn(`scripted Agent: ignoring ${SCRIPT_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  const replies = steps.map((step, i) =>
    "tool" in step ? codexReplies.toolCall({ name: step.tool, args: step.args, callId: `call_${i}` }, { id: `${i}` }) : codexReplies.text(step.text, { id: `${i}` }),
  );
  const auth = new FakeProviderAuth();
  await auth.signIn(() => auth.approve());
  console.warn(`scripted Agent: ${steps.length} scripted Codex replies from ${SCRIPT_PATH}`);
  return { auth, fetch: scriptedCodex(replies).fetch };
}
