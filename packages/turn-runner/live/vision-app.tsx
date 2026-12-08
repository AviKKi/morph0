// The opt-in live vision smoke (plan C2 §7): whether chatgpt.com's Codex endpoint, as Morph0 calls it, takes
// images. A synthetic 96×48 PNG (a red square on the left, a blue circle on the right; no personal data) goes:
// A: in the user message; B: in a tool result (native function_call_output); C: in a tool result moved to a
// synthetic user message (the fallback). Each case passes when the request is accepted and the reply names the
// colour. Its LIVE_RESULT is what CODEX_IMAGE_SUPPORT (src/models.ts) and the ADR record. The token is
// host.params.token: in memory only, never refreshed, never logged.
import { AuthError } from "@morph0/contracts";
import type { AgentTool, ModelCapabilities, ProviderAuth } from "@morph0/contracts";
import { host, mount, Storage, Text, View } from "nsh";
import { createTurnRunner } from "../index";

const token = host.params.token as string | undefined;
const model = (host.params.model as string | undefined) ?? "gpt-6-luna";

const SHAPES_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAGAAAAAwCAIAAABhdOiYAAAAqElEQVR42u3ayxGAIAwFQIugCPuvx1707oE/40T2TRpgBw4kOW7J5kAACBAgQIAAbQd0pbS0Vh8snRegt0i+9gUq0owwxQZqouljCgzUrdNkFBVoUKfeKCTQFJ1Ko3hAE3VqjAD9C2i6TtEI0I+AFunkjQABAgQI0Nc6GSM3yBMDBAgQIH8xQPpBgPSk9+hJm2qYi5msms3b7oif5ftBAggQIECAAEXPA9tLAmgKrbQNAAAAAElFTkSuQmCC";

const auth: ProviderAuth = {
  provider: "openai-codex",
  state: async () => (token ? "signedIn" : "signedOut"),
  subscribe: () => () => {},
  signIn: async () => {
    throw new AuthError("not in the live check", false);
  },
  getApiKey: async () => {
    if (!token) throw new AuthError("host.params.token is not set", true);
    return token;
  },
  refresh: async () => {
    throw new AuthError("the live check never refreshes", false);
  },
  signOut: async () => {},
};

const inspect: AgentTool = {
  name: "inspect_attachment",
  label: "Inspected",
  description: "Shows the attached image att-shapes-1.",
  parameters: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
  async execute() {
    return { content: [{ type: "text", text: "att-shapes-1: the 96×48 image, PNG." }, { type: "image", data: SHAPES_PNG, mimeType: "image/png" }], details: { attachmentId: "att-shapes-1" } };
  },
};

async function ask(caps: ModelCapabilities, prompt: unknown, tools: AgentTool[]) {
  const runner = createTurnRunner({ auth, capabilities: () => caps });
  let reply = "";
  let images = 0;
  const outcome = await runner.run(
    { messages: [], prompt: prompt as never, input: { text: "" }, choice: { model, effort: "low" }, systemPrompt: "You are a terse assistant in a test harness. Use tools when asked.", tools },
    (e) => {
      if (e.type === "text_delta") reply += e.delta;
      if (e.type === "tool_end") images++;
    },
  );
  return { status: outcome.status, error: outcome.error, reply: reply.trim().slice(0, 200), toolCalls: images };
}

async function run() {
  const native: ModelCapabilities = { vision: true, toolResultImages: "native", contextWindow: null };
  const fallback: ModelCapabilities = { ...native, toolResultImages: "user_message" };
  const A = await ask(native, { role: "user", content: [{ type: "text", text: "What colour is the square in this image? Answer with one word." }, { type: "image", data: SHAPES_PNG, mimeType: "image/png" }], timestamp: Date.now() }, []);
  const toolPrompt = { role: "user", content: [{ type: "text", text: "Call inspect_attachment with id att-shapes-1, then say what colour the circle is. Answer with one word." }], timestamp: Date.now() };
  const B = await ask(native, toolPrompt, [inspect]);
  const C = await ask(fallback, toolPrompt, [inspect]);
  const result = {
    userImages: A.status === "completed" && /red/i.test(A.reply),
    toolResultNative: B.status === "completed" && B.toolCalls > 0 && /blue/i.test(B.reply),
    toolResultUserMessage: C.status === "completed" && C.toolCalls > 0 && /blue/i.test(C.reply),
    model,
    date: new Date().toISOString().slice(0, 10),
  };
  await Storage.setItem("result", JSON.stringify({ ok: result.userImages && (result.toolResultNative || result.toolResultUserMessage), ...result, A, B, C }));
}

run().catch((e) => Storage.setItem("result", JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })));

mount(() => (
  <View class="flex-1 items-center justify-center">
    <Text>turn-runner live vision smoke</Text>
  </View>
));
