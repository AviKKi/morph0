// The emulator e2e's scripted Agent (#30): when `test/codex-script.json` exists in the Host's private
// storage, the Host signs in with a fake session and the Agent's turns are answered by a scripted Codex
// backend instead of chatgpt.com, so a device check can build a Mini App from chat without a ChatGPT
// account. Only something that can write the Host's private files can turn it on: on a device that is
// `adb shell run-as` on a debuggable build (scripts/e2e-agent.sh); Mini Apps and the Agent's tools can't
// reach these files. The real tokens are never read in this mode.
//
// The script: `{ "steps": [{ "tool": "create_app", "args": {…} }, …, { "text": "…" }] }`, one Codex
// reply per step (packages/agent-tools/test/fixtures/build-budget-tracker.json is one). The steps are
// used up in order across the process's turns; a restart starts them again from the first.
//
// With `"signIn": "device-code"` (the acceptance demo, #36) the session starts signed out: the Host shows
// its real sign-in screen, the scripted device code approves itself APPROVE_AFTER_MS after it is shown (as
// a person would in the browser), and the fake session is kept in `test/fake-tokens.json`, so it outlives
// a restart as a real one does.
//
// With `"vision": true` the turns treat the model as able to view images (vision ships off until the live
// smoke verifies it), so a device check can render image and PDF previews; with `"record": true` each request
// body is written to `test/codex-requests/<n>.json` (scripts/e2e-attachments.sh).
//
// Debug builds only: the Host passes `debug` from host.ping (Kotlin's BuildConfig.DEBUG), and a release
// build's Kotlin file store refuses `test/` as well, so none of this is reachable in a release APK.
import type { DeviceCode, HostFiles, JsonObject, ModelCapabilities, ProviderAuth, TokenStore } from "@morph0/contracts";
import { codexReplies, FakeProviderAuth, FakeTokenStore, scriptedCodex } from "@morph0/contracts/fakes";
import { modelCapabilities } from "@morph0/turn-runner";

export const SCRIPT_PATH = "test/codex-script.json";
export const TOKENS_PATH = "test/fake-tokens.json";
/** How long the scripted device code stays on screen before it approves itself. */
export const APPROVE_AFTER_MS = 3000;

type Step = { tool: string; args: JsonObject } | { text: string };
type Script = { steps: Step[]; signIn?: "device-code"; vision?: boolean; record?: boolean };

export const REQUESTS_PATH = "test/codex-requests";

/** The scripted session and backend, or null when there is no script (always, outside a device check) or this isn't a debug build. */
export async function scriptedAgent(
  files: HostFiles,
  { debug }: { debug: boolean },
): Promise<{ auth: ProviderAuth; fetch: typeof globalThis.fetch; capabilities?: (model: string) => ModelCapabilities } | null> {
  if (!debug) return null;
  const text = await files.read(SCRIPT_PATH).catch(() => null);
  if (text === null) return null;
  let script: Script;
  try {
    script = JSON.parse(text) as Script;
    if (!Array.isArray(script.steps)) throw new Error("no steps");
  } catch (error) {
    // A broken script never keeps the Host from starting: it runs as if there were none.
    console.warn(`scripted Agent: ignoring ${SCRIPT_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  const { steps } = script;
  const replies = steps.map((step, i) =>
    "tool" in step ? codexReplies.toolCall({ name: step.tool, args: step.args, callId: `call_${i}` }, { id: `${i}` }) : codexReplies.text(step.text, { id: `${i}` }),
  );
  let auth: FakeProviderAuth;
  if (script.signIn === "device-code") {
    auth = new SelfApprovingAuth(fileTokenStore(files));
  } else {
    auth = new FakeProviderAuth(new FakeTokenStore());
    await auth.signIn(() => auth.approve());
  }
  console.warn(`scripted Agent: ${steps.length} scripted Codex replies from ${SCRIPT_PATH}${script.signIn ? `, sign-in by ${script.signIn}` : ""}${script.vision ? ", vision" : ""}${script.record ? ", recording requests" : ""}`);
  const backend = scriptedCodex(replies).fetch;
  let sent = 0;
  const fetch: typeof globalThis.fetch = script.record
    ? async (input, init) => {
        if (typeof init?.body === "string") await files.write(`${REQUESTS_PATH}/${++sent}.json`, init.body);
        return backend(input, init);
      }
    : backend;
  const capabilities = script.vision ? (model: string): ModelCapabilities => ({ ...modelCapabilities(model), vision: true, toolResultImages: "native" }) : undefined;
  return { auth, fetch, ...(capabilities ? { capabilities } : {}) };
}

/** A FakeProviderAuth whose device code is approved a moment after it is shown. */
class SelfApprovingAuth extends FakeProviderAuth {
  override async signIn(onCode: (code: DeviceCode) => void, signal?: AbortSignal) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await super.signIn((code) => {
        onCode(code);
        timer = setTimeout(() => this.approve(), APPROVE_AFTER_MS);
      }, signal);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The fake session's tokens in the Host's files (beside the script, removed with it). */
function fileTokenStore(files: HostFiles): TokenStore {
  return {
    load: () => files.read(TOKENS_PATH),
    save: (value) => files.write(TOKENS_PATH, value),
    clear: () => files.remove(TOKENS_PATH),
  };
}
