// The Host for the emulator's backgrounding check (scripts/e2e-turns.sh, #26): the real Host UI, Conversation
// store (files.* to Kotlin) and android-shell (its "Morph0 is working…" service), with the real turn runner
// over the scripted Codex backend and a fake ChatGPT sign-in, since the check runs on a device with no
// ChatGPT login. A message that says "slowly" streams a ~20 s reply; anything else is answered at once.
// Never in the APK the user installs: the script swaps this bundle into a copy of it.
import { codexReplies, FakeProviderAuth, scriptedCodex } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import { createTurnRunner, userMessage } from "@morph0/turn-runner";
import { host, mount } from "nsh";
import { createServices } from "../services";
import { HostUI } from "../ui/HostUI";

const call = (name: string, data?: unknown) => host.call(name, data ?? null);

/** The last user message's text in a Codex request body. */
function lastUserText(body: unknown): string {
  const input = (body as { input?: { role?: string; content?: unknown }[] } | null)?.input ?? [];
  const user = [...input].reverse().find((m) => m.role === "user");
  return JSON.stringify(user?.content ?? "");
}

let replies = 0;
const fetch = ((url: string, init?: RequestInit) => {
  const slowly = lastUserText(typeof init?.body === "string" ? JSON.parse(init.body) : null).includes("slowly");
  const id = String(++replies);
  // 400 words, ~3 chunks each 15 ms apart: about 20 s on the emulator.
  const reply: ScriptedReply = slowly
    ? { ...(codexReplies.long(400, { id }) as Extract<ScriptedReply, { kind: "stream" }>), chunkBytes: 60, delayMs: 15 }
    : codexReplies.text("Quick answer.", { id });
  return scriptedCodex([reply]).fetch(url, init);
}) as typeof globalThis.fetch;

const auth = new FakeProviderAuth();
const services = createServices();
const runner = createTurnRunner({ auth, fetch });

(async () => {
  await auth.signIn(() => auth.approve());
  mount(() => (
    <HostUI
      auth={auth}
      services={services}
      shell={{
        ping: () => call("host.ping").then((reply) => (reply as { shell: string }).shell),
        openCustomTab: (url) => call("shell.openCustomTab", { url }).then(() => {}),
        turnService: (running) => call("shell.turnService", { running }).then(() => {}),
      }}
      agent={{ runner, userMessage }}
    />
  ));
})();
