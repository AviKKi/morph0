// The TurnRunner contract: one Agent turn over the scripted Codex backend, covering every ending the
// spec names (text, reasoning, streamed tool call, abort, 401 → refresh → resend, second 401, 429
// usage_limit_reached, silent stall). The real turn runner plugs pi-ai into the same scripted fetch.
import { describe, expect, test } from "nsh/test";
import type { ProviderAuth } from "../auth";
import type { AgentTool } from "../tools";
import type { TurnEvent, TurnOutcome, TurnRequest, TurnRunner } from "../turn";
import { codexReplies } from "../fakes/scripted-codex";
import type { RecordedRequest, ScriptedReply } from "../fakes/scripted-codex";
import { FakeProviderAuth } from "../fakes/provider-auth";

export type TurnRunnerSetup = {
  /** The backend's replies, one per request, in order. */
  replies: ScriptedReply[];
  /** Signed in; its `getApiKey` is the token the backend must see. */
  auth: ProviderAuth;
  /** The stream watchdog: no SSE bytes for this long fails the turn as `stalled`. */
  stallTimeoutMs: number;
};

export type TurnRunnerWorld = { runner: TurnRunner; requests(): RecordedRequest[] };

const STALL_MS = 300;

/** A tool that records its calls; `fail` makes it throw. */
function recordingTool(name: string, fail = false) {
  const calls: unknown[] = [];
  const tool: AgentTool = {
    name,
    label: name,
    description: `Test tool ${name}.`,
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
    async execute(_id, params) {
      calls.push(params);
      if (fail) throw new Error("the weather service is down");
      return { content: [{ type: "text", text: `18 degrees in ${(params as { city: string }).city}` }], details: { ok: true } };
    },
  };
  return { tool, calls };
}

function request(tools: AgentTool[] = [], signal?: AbortSignal): TurnRequest {
  return {
    messages: [],
    input: { text: "Hi" },
    choice: { model: "gpt-6-luna", effort: "medium" },
    systemPrompt: "You are a test agent.",
    tools,
    signal,
  };
}

async function signedInAuth() {
  const auth = new FakeProviderAuth();
  await auth.signIn(() => auth.approve());
  return auth;
}

const texts = (events: TurnEvent[], type: "text_delta" | "thinking_delta") =>
  events.flatMap((e) => (e.type === type ? [e.delta] : [])).join("");

export function turnRunnerContract(name: string, makeWorld: (setup: TurnRunnerSetup) => TurnRunnerWorld | Promise<TurnRunnerWorld>) {
  async function run(replies: ScriptedReply[], options: { tools?: AgentTool[]; auth?: FakeProviderAuth; onEvent?: (e: TurnEvent, abort: () => void) => void } = {}) {
    const auth = options.auth ?? (await signedInAuth());
    const world = await makeWorld({ replies, auth, stallTimeoutMs: STALL_MS });
    const events: TurnEvent[] = [];
    const controller = new AbortController();
    let abortedAt = 0;
    const abort = () => {
      abortedAt = Date.now();
      controller.abort();
    };
    const outcome: TurnOutcome = await world.runner.run(request(options.tools, controller.signal), (e) => {
      events.push(e);
      options.onEvent?.(e, abort);
    });
    return { outcome, events, requests: world.requests(), auth, settledMs: abortedAt ? Date.now() - abortedAt : null };
  }

  function expectFraming(events: TurnEvent[], outcome: TurnOutcome) {
    expect(events[0]).toEqual({ type: "turn_start" });
    expect(events[events.length - 1]).toEqual({ type: "turn_end", outcome });
    expect(events.filter((e) => e.type === "turn_start" || e.type === "turn_end").length).toBe(2);
  }

  describe(`TurnRunner contract: ${name}`, () => {
    test("a text reply streams as text deltas and completes, with the auth token on the request", async () => {
      const auth = await signedInAuth();
      const { outcome, events, requests } = await run([codexReplies.text("Hello! How can I help?")], { auth });
      expectFraming(events, outcome);
      expect(texts(events, "text_delta")).toBe("Hello! How can I help?");
      expect(outcome).toMatchObject({ status: "completed", error: null });
      expect(outcome.messages.length >= 1).toBe(true);
      expect((outcome.usage?.totalTokens ?? 0) > 0).toBe(true);
      expect(events.some((e) => e.type === "usage")).toBe(true);
      expect(requests.length).toBe(1);
      expect(requests[0].headers.authorization).toBe(`Bearer ${await auth.getApiKey()}`);
    });

    test("a reasoning turn says 'reasoning' before anything visible, then streams the summary and the answer", async () => {
      const { outcome, events } = await run([codexReplies.reasoning("Weigh the options.", "Pick B.")]);
      expectFraming(events, outcome);
      const types = events.map((e) => e.type);
      const reasoning = types.indexOf("reasoning");
      expect(reasoning > 0).toBe(true);
      expect(reasoning < types.indexOf("thinking_delta")).toBe(true);
      expect(types.indexOf("thinking_delta") < types.indexOf("text_delta")).toBe(true);
      expect(texts(events, "thinking_delta")).toBe("Weigh the options.");
      expect(texts(events, "text_delta")).toBe("Pick B.");
      expect(outcome.status).toBe("completed");
    });

    test("a streamed tool call runs the tool once with its arguments, sends the result back, and goes on", async () => {
      const weather = recordingTool("get_weather");
      const { outcome, events, requests } = await run(
        [codexReplies.toolCall({ name: "get_weather", args: { city: "Paris" }, pieces: 4 }, { text: "Checking." }), codexReplies.text("It is 18 degrees.", { id: "2" })],
        { tools: [weather.tool] },
      );
      expectFraming(events, outcome);
      expect(weather.calls).toEqual([{ city: "Paris" }]);
      const start = events.findIndex((e) => e.type === "tool_start");
      const end = events.findIndex((e) => e.type === "tool_end");
      expect(events[start]).toMatchObject({ type: "tool_start", name: "get_weather", args: { city: "Paris" } });
      expect(events[end]).toMatchObject({ type: "tool_end", name: "get_weather", isError: false, text: "18 degrees in Paris" });
      expect(start < end).toBe(true);
      expect(texts(events, "text_delta")).toBe("Checking.It is 18 degrees.");
      expect(requests.length).toBe(2);
      expect(JSON.stringify(requests[1].body)).toContain("18 degrees in Paris");
      expect(outcome.status).toBe("completed");
    });

    test("a tool that throws becomes an error result the model sees; the turn goes on", async () => {
      const weather = recordingTool("get_weather", true);
      const { outcome, events, requests } = await run(
        [codexReplies.toolCall({ name: "get_weather", args: { city: "Paris" } }), codexReplies.text("The service is down.", { id: "2" })],
        { tools: [weather.tool] },
      );
      expect(events.find((e) => e.type === "tool_end")).toMatchObject({ isError: true });
      expect(JSON.stringify(requests[1].body)).toContain("the weather service is down");
      expect(outcome.status).toBe("completed");
    });

    test("Stop mid-stream settles at once as aborted, keeping the partial reply", async () => {
      const { outcome, events, requests, settledMs } = await run([codexReplies.long(200)], {
        onEvent: (e, abort) => {
          if (e.type === "text_delta" && texts([e], "text_delta").length > 0) abort();
        },
      });
      expectFraming(events, outcome);
      expect(outcome.status).toBe("aborted");
      expect((settledMs ?? Infinity) < 100).toBe(true);
      expect(texts(events, "text_delta").length > 0).toBe(true);
      expect(outcome.messages.length).toBe(1);
      expect(requests[0].aborted).toBe(true);
    });

    test("a 401 refreshes once and resends with the new token", async () => {
      const auth = await signedInAuth();
      const before = await auth.getApiKey();
      const { outcome, requests } = await run([codexReplies.unauthorized(), codexReplies.text("OK")], { auth });
      expect(outcome.status).toBe("completed");
      expect(auth.refreshRequests).toBe(1);
      expect(requests.length).toBe(2);
      expect(requests[0].headers.authorization).toBe(`Bearer ${before}`);
      expect(requests[1].headers.authorization).toBe(`Bearer ${await auth.getApiKey()}`);
      expect(before === (await auth.getApiKey())).toBe(false);
    });

    test("a second 401 ends the turn with sign_in_again", async () => {
      const auth = await signedInAuth();
      const { outcome, events, requests } = await run([codexReplies.unauthorized(), codexReplies.unauthorized()], { auth });
      expectFraming(events, outcome);
      expect(outcome).toMatchObject({ status: "failed", error: { kind: "sign_in_again" } });
      expect(auth.refreshRequests).toBe(1);
      expect(requests.length).toBe(2);
    });

    test("a permanent refresh failure after a 401 ends the turn with sign_in_again", async () => {
      const auth = await signedInAuth();
      auth.failNextRefresh("permanent");
      const { outcome } = await run([codexReplies.unauthorized()], { auth });
      expect(outcome).toMatchObject({ status: "failed", error: { kind: "sign_in_again" } });
    });

    test("429 usage_limit_reached fails with its reset time and is never retried", async () => {
      const resetsAt = Date.UTC(2026, 11, 3, 9, 0, 0);
      const { outcome, events, requests } = await run([codexReplies.usageLimit(resetsAt)]);
      expectFraming(events, outcome);
      expect(outcome).toMatchObject({ status: "failed", error: { kind: "usage_limit", resetsAt } });
      expect(requests.length).toBe(1);
    });

    test("a silent stream is cut by the watchdog as a retryable stall", async () => {
      const t0 = Date.now();
      const { outcome, events } = await run([codexReplies.stall("Partial")]);
      expectFraming(events, outcome);
      expect(outcome).toMatchObject({ status: "failed", error: { kind: "stalled" } });
      expect(texts(events, "text_delta")).toBe("Partial");
      const took = Date.now() - t0;
      expect(took >= STALL_MS && took < STALL_MS + 1000).toBe(true);
    });

    test("a server that never answers is cut by the watchdog as a stall too", async () => {
      const { outcome } = await run([codexReplies.silent()]);
      expect(outcome).toMatchObject({ status: "failed", error: { kind: "stalled" } });
    });

    test("other HTTP failures end the turn with a provider error", async () => {
      const { outcome } = await run([codexReplies.httpError(500)]);
      expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider" } });
    });
  });
}
