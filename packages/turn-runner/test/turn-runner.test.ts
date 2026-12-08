// The real turn runner (Pi's Agent over pi-ai's Codex SSE parser, unpatched) against the scripted Codex
// backend: the TurnRunner contract, then what the contract leaves to the real one.
import { describe, expect, test } from "nsh/test";
import { turnRunnerContract } from "@morph0/contracts/contract";
import { codexReplies, FakeProviderAuth, scriptedCodex } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import type { AgentTool, AttachmentRef, Json, TurnEvent, TurnOutcome, TurnRequest } from "@morph0/contracts";
import { CODEX_MODEL_LIST, CODEX_MODELS, createTurnRunner, historyReference, userMessage } from "../index";

turnRunnerContract("createTurnRunner (Pi 1.7.0) over scripted Codex SSE", (setup) => {
  const codex = scriptedCodex(setup.replies);
  return { runner: createTurnRunner({ auth: setup.auth, fetch: codex.fetch, stallTimeoutMs: setup.stallTimeoutMs }), requests: codex.requests };
});

const MODEL = "gpt-6-luna";

async function signedIn() {
  const auth = new FakeProviderAuth();
  await auth.signIn(() => auth.approve());
  return auth;
}

function request(text: string, messages: readonly Json[] = [], extra: Partial<TurnRequest> = {}): TurnRequest {
  return { messages, input: { text }, choice: { model: MODEL, effort: "medium" }, systemPrompt: "You are a test agent.", tools: [], ...extra };
}

async function world(replies: ScriptedReply[], options: { stallTimeoutMs?: number; auth?: FakeProviderAuth } = {}) {
  const auth = options.auth ?? (await signedIn());
  const codex = scriptedCodex(replies);
  const runner = createTurnRunner({ auth, fetch: codex.fetch, stallTimeoutMs: options.stallTimeoutMs ?? 300 });
  const run = async (req: TurnRequest) => {
    const events: TurnEvent[] = [];
    const outcome: TurnOutcome = await runner.run(req, (e) => events.push(e));
    return { outcome, events };
  };
  return { auth, codex, runner, run };
}

const inputOf = (body: Json) => (body as { input: Json[] }).input;

describe("Conversation history", () => {
  test("assistant output items come back verbatim next turn: encrypted reasoning is echoed", async () => {
    const w = await world([codexReplies.reasoning("Weigh it.", "Pick B."), codexReplies.text("Sure.", { id: "2" })]);
    const first = await w.run(request("Which one?"));
    expect(first.outcome.status).toBe("completed");
    // What the Conversation keeps: the user's message, then the turn's messages, as JSON.
    const history = JSON.parse(JSON.stringify([userMessage({ text: "Which one?" }), ...first.outcome.messages])) as Json[];
    const second = await w.run(request("Why?", history));
    expect(second.outcome.status).toBe("completed");
    const input = inputOf(w.codex.requests()[1].body);
    const reasoning = input.find((item) => (item as { type?: string }).type === "reasoning") as { encrypted_content?: string; id?: string };
    expect(reasoning).toMatchObject({ id: "rs_1", encrypted_content: "enc-1" });
    const text = JSON.stringify(input);
    expect(text).toContain("Which one?");
    expect(text).toContain("Pick B.");
    expect(text).toContain("Why?");
  });

  test("the system prompt and the model's settings go on every request", async () => {
    const w = await world([codexReplies.text("Hi")]);
    await w.run(request("Hello", [], { choice: { model: MODEL, effort: "high" } }));
    const [sent] = w.codex.requests();
    expect(sent.body).toMatchObject({ model: MODEL, store: false, stream: true, reasoning: { effort: "high" } });
    expect(JSON.stringify(inputOf(sent.body))).toContain("You are a test agent.");
    expect(sent.headers.accept).toBe("text/event-stream");
  });

  test("an unknown model fails the turn without a request", async () => {
    const w = await world([]);
    const { outcome, events } = await w.run(request("Hi", [], { choice: { model: "gpt-0-nope", effort: "medium" } }));
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider", retryable: false } });
    expect(events[events.length - 1]).toEqual({ type: "turn_end", outcome });
    expect(w.codex.requests().length).toBe(0);
  });
});

describe("credentials", () => {
  test("the token goes on the request only, and Pi's placeholder never reaches the backend", async () => {
    const w = await world([codexReplies.text("Hi")]);
    await w.run(request("Hello"));
    const [sent] = w.codex.requests();
    expect(sent.headers.authorization).toBe(`Bearer ${await w.auth.getApiKey()}`);
    // FakeProviderAuth's tokens are not JWTs: no account id to send.
    expect(sent.headers["chatgpt-account-id"]).toBeUndefined();
  });

  test("a ChatGPT JWT's account id is sent as chatgpt-account-id", async () => {
    const jwt = (n: number) => {
      const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
      return `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-42" }, n })}.sig`;
    };
    const codex = scriptedCodex([codexReplies.text("Hi")]);
    const auth = await signedIn();
    const runner = createTurnRunner({ auth: { ...auth, provider: "openai-codex", getApiKey: async () => jwt(1), refresh: () => auth.refresh(), state: () => auth.state(), subscribe: (l) => auth.subscribe(l), signIn: (a, b) => auth.signIn(a, b), signOut: () => auth.signOut() }, fetch: codex.fetch });
    await runner.run(request("Hello"), () => {});
    expect(codex.requests()[0].headers).toMatchObject({ authorization: `Bearer ${jwt(1)}`, "chatgpt-account-id": "acct-42" });
  });

  test("signed out before the turn: sign_in_again, and no request is made", async () => {
    const auth = new FakeProviderAuth();
    const w = await world([codexReplies.text("never")], { auth });
    const { outcome } = await w.run(request("Hello"));
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "sign_in_again" } });
    expect(w.codex.requests().length).toBe(0);
  });

  test("a transient refresh failure after a 401 is a retryable provider error, not a sign-out", async () => {
    const auth = await signedIn();
    auth.failNextRefresh("transient");
    const w = await world([codexReplies.unauthorized()], { auth });
    const { outcome } = await w.run(request("Hello"));
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider", retryable: true } });
    expect(await auth.state()).toBe("signedIn");
  });
});

describe("failures and recovery", () => {
  test("a failure that is not an AuthError (the token store, say) is retryable, not 'Sign in again'", async () => {
    const auth = await signedIn();
    const broken = Object.assign(Object.create(Object.getPrototypeOf(auth)), auth, {
      getApiKey: async () => {
        throw new Error("host.call auth.tokens.load timed out");
      },
    });
    const w = await world([codexReplies.text("never")], { auth: broken });
    const { outcome } = await w.run(request("Hello"));
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider", retryable: true } });
  });

  test("a Stop that comes after the reply finished leaves the turn completed", async () => {
    const w = await world([codexReplies.text("Done.")]);
    const controller = new AbortController();
    const outcome = await w.runner.run(request("Hi", [], { signal: controller.signal }), (e) => {
      if (e.type === "usage") controller.abort();
    });
    expect(outcome.status).toBe("completed");
  });

  test("Pi never retries by itself: a 500 is one request", async () => {
    const w = await world([codexReplies.httpError(500), codexReplies.text("never")]);
    const { outcome } = await w.run(request("Hello"));
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider", retryable: true } });
    expect(w.codex.requests().length).toBe(1);
  });

  test("a stream that keeps sending (keep-alives) is never cut, however long it runs", async () => {
    // 30 ms between chunks, a 150 ms watchdog, a turn of well over 150 ms.
    const slow: ScriptedReply = { ...(codexReplies.text("one two three four five six seven eight nine ten") as Extract<ScriptedReply, { kind: "stream" }>), chunkBytes: 40, delayMs: 30 };
    const w = await world([slow], { stallTimeoutMs: 150 });
    const t0 = Date.now();
    const { outcome } = await w.run(request("Count"));
    expect(Date.now() - t0 > 300).toBe(true);
    expect(outcome.status).toBe("completed");
  });

  test("after Stop, the next turn on the same runner works", async () => {
    const w = await world([codexReplies.long(200), codexReplies.text("OK", { id: "2" })]);
    const controller = new AbortController();
    const first = await w.runner.run(request("Tell a story", [], { signal: controller.signal }), (e) => {
      if (e.type === "text_delta") controller.abort();
    });
    expect(first.status).toBe("aborted");
    const history = [userMessage({ text: "Tell a story" }), ...first.messages];
    const second = await w.run(request("Reply OK", history));
    expect(second.outcome.status).toBe("completed");
    expect(second.events.filter((e) => e.type === "text_delta").map((e) => (e as { delta: string }).delta).join("")).toBe("OK");
  });

  test("Stop before anything arrives settles as aborted", async () => {
    const w = await world([codexReplies.silent()]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const t0 = Date.now();
    const { outcome } = await w.run(request("Hi", [], { signal: controller.signal }));
    expect(outcome.status).toBe("aborted");
    expect(Date.now() - t0 < 250).toBe(true);
  });

  test("a stalled turn can be retried: the same request again completes", async () => {
    const w = await world([codexReplies.stall("Par"), codexReplies.text("Full answer.", { id: "2" })]);
    const first = await w.run(request("Hi"));
    expect(first.outcome).toMatchObject({ status: "failed", error: { kind: "stalled" } });
    const second = await w.run(request("Hi"));
    expect(second.outcome.status).toBe("completed");
  });
});

describe("tools", () => {
  test("a tool runs with Pi's argument validation (needs the structuredClone shim on QuickJS)", async () => {
    const calls: Json[] = [];
    const tool: AgentTool = {
      name: "get_weather",
      label: "Weather",
      description: "Weather for a city.",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
      async execute(_id, params) {
        calls.push(params);
        return { content: [{ type: "text", text: "18 degrees" }], details: { ok: true } };
      },
    };
    const w = await world([codexReplies.toolCall({ name: "get_weather", args: { city: "Oslo" }, pieces: 5 }), codexReplies.text("Mild.", { id: "2" })]);
    const { outcome, events } = await w.run(request("Weather?", [], { tools: [tool] }));
    expect(calls).toEqual([{ city: "Oslo" }]);
    expect(events.find((e) => e.type === "tool_end")).toMatchObject({ isError: false, text: "18 degrees", details: { ok: true } });
    expect(outcome.status).toBe("completed");
    expect(typeof (globalThis as { structuredClone?: unknown }).structuredClone).toBe("function");
  });
});

describe("the models", () => {
  test("lists every Codex model pi-ai knows, newest first, with its name and context window", () => {
    expect(CODEX_MODEL_LIST.map((m) => m.id).slice(0, 3)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"]);
    expect(CODEX_MODEL_LIST.find((m) => m.id === "gpt-6.2-sol")).toEqual({ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextWindow: 500_000 });
    expect(CODEX_MODEL_LIST.find((m) => m.id === "gpt-6-luna")?.contextWindow).toBe(272_000);
    expect([...CODEX_MODEL_LIST.map((m) => m.id)].sort()).toEqual([...CODEX_MODELS].sort());
  });

  test("a turn asks for the chosen model at the chosen effort", async () => {
    const w = await world([codexReplies.text("Hi.")]);
    await w.run(request("Hello", [], { choice: { model: "gpt-6.1-terra", effort: "high" } }));
    expect(w.codex.requests()[0].body).toMatchObject({ model: "gpt-6.1-terra", reasoning: { effort: "high" } });
  });
});

describe("attachments without a projected prompt", () => {
  const ref = (i: number): AttachmentRef => ({
    id: `att-m${i}-abc`, conversationId: "mabc10-abc123", displayName: `file${i}.csv`, mimeType: "text/csv", sizeBytes: 2048 * i,
    sha256: "c".repeat(64), workspacePath: `/inputs/file${i}.csv`, state: "ready",
  });

  test("history: a message with files gets bounded references, never their contents", () => {
    const message = userMessage({ text: "Look", attachmentIds: ["att-m1-abc"] }, 5, [ref(1)]) as { content: { text: string }[] };
    expect(message.content.length).toBe(2);
    expect(message.content[1].text).toContain('att-m1-abc "file1.csv" (text/csv, 2.0 KB) at /inputs/file1.csv');
    expect(message.content[1].text).toContain("not shown now");
    const many = historyReference(Array.from({ length: 25 }, (_, i) => ref(i + 1)));
    expect(many.includes("file20.csv") && !many.includes("file21.csv") && many.includes("and 5 more")).toBe(true);
    expect(many.length < 4000).toBe(true);
  });

  test("blank text with files is still a message; a message without files is as before", () => {
    const blank = userMessage({ text: "", attachmentIds: ["att-m1-abc"] }, 5, [ref(1)]) as { content: { text: string }[] };
    expect(blank.content[0].text).toBe("(no message text)");
    expect(userMessage({ text: "Hi" }, 5)).toEqual({ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 5 });
    expect(userMessage({ text: "Hi", attachmentIds: [] }, 5, [])).toEqual({ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 5 });
  });

  test("the request carries the manifest, and no data: URL", async () => {
    const w = await world([codexReplies.text("Got it.")]);
    const { outcome } = await w.run(request("", [], { input: { text: "", attachmentIds: ["att-m1-abc"] }, attachments: [ref(1)] }));
    expect(outcome.status).toBe("completed");
    const body = JSON.stringify(w.codex.requests()[0].body);
    expect(body).toContain("<attachments>");
    expect(body).toContain("file1.csv");
    expect(body.includes("data:")).toBe(false);
  });
});
