// The Host for the emulator's chat-controls check (scripts/e2e-controls.sh, #25): the real Host UI,
// Conversation store and android-shell, with the real turn runner over the scripted Codex backend and a
// fake ChatGPT sign-in, since the check runs on a device with no ChatGPT login. Replies are numbered
// ("Answer 1.", "Answer 2.", …) so a regenerated one is told apart; a message that says "think" reasons
// first, and one that says "fill" reports a Conversation at 90% of the model's context window.
// Never in the APK the user installs: the script swaps this bundle into a copy of it.
import { codexReplies, FakeProviderAuth, scriptedCodex } from "@morph0/contracts/fakes";
import type { CodexEvent, ScriptedReply } from "@morph0/contracts/fakes";
import type { Json } from "@morph0/contracts";
import { createTurnRunner, userMessage } from "@morph0/turn-runner";
import { host, mount } from "nsh";
import { createServices } from "../services";
import { HostUI } from "../ui/HostUI";
import { contextWindowOf } from "../ui/models";

const call = (name: string, data?: unknown) => host.call(name, data ?? null);

type Body = { model?: string; input?: { role?: string; content?: unknown }[] } | null;

/** The last user message's text in a Codex request body. */
function lastUserText(body: Body): string {
  const user = [...(body?.input ?? [])].reverse().find((m) => m.role === "user");
  return JSON.stringify(user?.content ?? "");
}

/** `reply` with its model call reporting `inputTokens` of Conversation. */
function withUsage(reply: ScriptedReply, inputTokens: number): ScriptedReply {
  const stream = reply as Extract<ScriptedReply, { kind: "stream" }>;
  const events = stream.events.map((e): CodexEvent =>
    e.type === "response.completed"
      ? { ...e, response: { ...(e.response as object), usage: { input_tokens: inputTokens, output_tokens: 100, total_tokens: inputTokens + 100 } } as Json }
      : e,
  );
  return { ...stream, events };
}

let replies = 0;
const fetch = ((url: string, init?: RequestInit) => {
  const body = (typeof init?.body === "string" ? JSON.parse(init.body) : null) as Body;
  const text = lastUserText(body);
  const id = String(++replies);
  const answer = `Answer ${id}.`;
  let reply: ScriptedReply = text.includes("think")
    ? { ...(codexReplies.reasoning("Weighing the options before answering.", answer, { id }) as Extract<ScriptedReply, { kind: "stream" }>), delayMs: 40 }
    : codexReplies.text(answer, { id });
  if (text.includes("fill")) reply = withUsage(reply, Math.round(0.9 * (contextWindowOf(body?.model ?? "") ?? 500_000)));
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
