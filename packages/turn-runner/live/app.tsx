// The live check (#23): the real turn runner against chatgpt.com, on whatever host runs it (`nsh test
// --target android`: the device's QuickJS and HttpURLConnection). Three turns on one Conversation:
// A: reasoning then an answer; B: a long answer stopped after 150 text deltas; C: a short answer that
// sends A's and B's items (encrypted reasoning included) back. The token is host.params.token: in memory
// only, never refreshed (that would sign its owner out), never logged.
import { AuthError } from "@morph0/contracts";
import type { Json, ProviderAuth, TurnEvent, TurnRequest } from "@morph0/contracts";
import { host, mount, Storage, Text, View } from "nsh";
import { createTurnRunner, userMessage } from "../index";

const token = host.params.token as string | undefined;
const model = (host.params.model as string | undefined) ?? "gpt-6-luna";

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

const runner = createTurnRunner({ auth });
const history: Json[] = [];

async function turn(text: string, effort: TurnRequest["choice"]["effort"], stopAfterDeltas?: number) {
  const controller = new AbortController();
  const t0 = performance.now();
  const at = () => Math.round(performance.now() - t0);
  const r = { order: [] as string[], deltas: 0, arrivals: 0, chars: 0, firstEventMs: null as number | null, reasoningMs: null as number | null, firstTextMs: null as number | null, deltaMs: [] as number[], stoppedMs: null as number | null, settleMs: null as number | null };
  let stoppedAt = 0;
  const onEvent = (e: TurnEvent) => {
    if (r.firstEventMs === null && e.type !== "turn_start") r.firstEventMs = at();
    if (r.order[r.order.length - 1] !== e.type) r.order.push(e.type);
    if (e.type === "reasoning" && r.reasoningMs === null) r.reasoningMs = at();
    if (e.type === "text_delta") {
      r.deltas++;
      r.chars += e.delta.length;
      if (r.deltaMs[r.deltaMs.length - 1] !== at()) r.arrivals++;
      r.deltaMs.push(at());
      if (r.firstTextMs === null) r.firstTextMs = at();
      if (stopAfterDeltas !== undefined && r.deltas === stopAfterDeltas) {
        stoppedAt = performance.now();
        r.stoppedMs = at();
        controller.abort();
      }
    }
  };
  const outcome = await runner.run({ messages: [...history], input: { text }, choice: { model, effort }, systemPrompt: "You are a terse assistant in a test harness.", tools: [], signal: controller.signal }, onEvent);
  if (stoppedAt) r.settleMs = Math.round((performance.now() - stoppedAt) * 10) / 10;
  if (outcome.status !== "failed") history.push(userMessage({ text }), ...outcome.messages);
  const spread = r.deltaMs.length > 1 ? { firstDeltaMs: r.deltaMs[0], medianDeltaMs: r.deltaMs[Math.floor(r.deltaMs.length / 2)], lastDeltaMs: r.deltaMs[r.deltaMs.length - 1] } : {};
  const { deltaMs: _, ...rest } = r;
  return { status: outcome.status, error: outcome.error, usage: outcome.usage, totalMs: at(), ...rest, ...spread };
}

async function run() {
  const A = await turn("Compute 17*23 step by step, then give only the result in one short sentence.", "medium");
  const B = await turn("Write a story of about 400 words about a lighthouse keeper. Plain prose.", "low", 150);
  const C = await turn("Reply with just: OK", "low");
  const sentReasoning = JSON.stringify(history).includes("encrypted_content");
  const checks = {
    reasoningBeforeText: A.status === "completed" && A.reasoningMs !== null && A.firstTextMs !== null && A.reasoningMs < A.firstTextMs,
    // 150 deltas arriving at many different moments over more than half a second, not as one buffer.
    streamedIncrementally: B.deltas >= 150 && B.arrivals > 10 && (B as { lastDeltaMs?: number }).lastDeltaMs! - B.firstTextMs! > 500,
    stopSettlesAtOnce: B.status === "aborted" && B.settleMs !== null && B.settleMs < 100,
    nextTurnWorks: C.status === "completed" && C.chars > 0,
    encryptedReasoningKept: sentReasoning,
  };
  const ok = Object.values(checks).every(Boolean);
  await Storage.setItem("result", JSON.stringify({ ok, model, checks, A, B, C }));
}

run().catch((e) => Storage.setItem("result", JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) })));

mount(() => (
  <View class="flex-1 items-center justify-center">
    <Text>turn-runner live check</Text>
  </View>
));
