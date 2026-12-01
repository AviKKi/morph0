// The spike, run by Host.tsx on launch. Everything it reports goes through
// `report`, which never sees a token: results are counts, timings and booleans.
import "./shims";
import { Agent } from "@earendil-works/pi-agent-core";
import { streamSimple as codexStreamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models";
import { applied as shims } from "./shims";
import { createCodexAuth, type ProviderAuth, type TokenStore, type Tokens } from "./codex-auth";

type Host = { call(name: string, data?: unknown): Promise<any>; post(name: string, data?: unknown): void };
export type Ui = { status(text: string): void; code(userCode: string, url: string): void };

const model = (OPENAI_CODEX_MODELS as any)["gpt-6-luna"];
const ABORT_AFTER_TEXT_DELTAS = 30;

/** The Host-only native store, over host.call. Kotlin keeps an opaque, Keystore-encrypted string. */
export function nativeTokenStore(host: Host): TokenStore {
  return {
    async load() {
      const s = await host.call("auth.tokens.load");
      return typeof s === "string" && s ? (JSON.parse(s) as Tokens) : null;
    },
    async save(t) {
      await host.call("auth.tokens.save", JSON.stringify(t));
    },
    async clear() {
      await host.call("auth.tokens.clear");
    },
  };
}

export async function run(host: Host, ui: Ui) {
  const out: any = { shims, model: model?.id };
  const log = (s: string) => {
    ui.status(s);
    host.post("spike.log", s);
  };
  try {
    const { mode } = (await host.call("spike.config")) as { mode: string };
    out.mode = mode;
    const store = nativeTokenStore(host);
    const auth = createCodexAuth(store);

    if ((await auth.state()) === "signedOut") {
      if (mode === "verify") throw new Error("verify mode needs stored tokens");
      log("Requesting a device code…");
      out.login = await auth.signIn((c) => {
        host.post("spike.code", { userCode: c.userCode, url: c.verificationUri });
        ui.code(c.userCode, c.verificationUri);
        log(`Enter ${c.userCode} at ${c.verificationUri}`);
      });
      log(`Signed in in ${out.login.totalMs} ms`);
    } else {
      out.login = "skipped: tokens already stored";
    }

    if (mode === "verify") {
      // Fresh process: tokens come only from the native store.
      out.verifyTurn = await shortTurn(auth, "Reply with just: OK", log);
      out.ok = /OK/.test(out.verifyTurn.finalText) && out.verifyTurn.errors.length === 0;
      return;
    }

    if (mode === "full" || mode === "turns") await turns(auth, out, log);

    if (mode === "full" || mode === "refresh") {
      log("Refreshing (two concurrent callers, one request)…");
      const before = await store.load();
      const p1 = auth.refresh();
      const p2 = auth.refresh();
      out.refresh = { singleFlight: p1 === p2, ...(await p1) };
      await p2;
      const after = await store.load();
      out.refresh.persistedRotated = !!before && !!after && after.refresh !== before.refresh;
      out.refresh.persistedAccessChanged = !!before && !!after && after.access !== before.access;
      out.refresh.accountIdStable = before?.accountId === after?.accountId;
      // A fresh ProviderAuth that reads only what the store now holds, so the
      // request below proves the persisted (rotated) tokens work.
      const fresh = createCodexAuth(store);
      out.afterRefreshTurn = await shortTurn(fresh, "Reply with just: OK", log);
    }

    out.ok = computeOk(out);
  } catch (e) {
    out.ok = false;
    out.error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  } finally {
    host.post("spike.result", JSON.stringify(out));
    log(out.ok ? "Spike passed" : "Spike FAILED: " + (out.error ?? "see logcat"));
  }
}

function computeOk(out: any) {
  const checks: boolean[] = [];
  if (out.toolTurn) {
    checks.push(
      out.toolTurn.toolArgPieces > 1,
      out.toolTurn.toolCalls === 1,
      out.toolTurn.stopReasons.join() === "toolUse,stop",
      out.toolTurn.errors.length === 0,
      out.longTurn.textChars > 1500 && out.longTurn.errors.length === 0,
      out.abortTurn.stopReasons.includes("aborted"),
      /OK/.test(out.afterAbortTurn.finalText),
    );
  }
  if (out.refresh) {
    checks.push(out.refresh.singleFlight, out.refresh.rotated, out.refresh.persistedRotated, /OK/.test(out.afterRefreshTurn.finalText));
  }
  return checks.every(Boolean);
}

const weatherCalls: unknown[] = [];
const weatherTool = {
  name: "get_weather",
  label: "Weather",
  description: "Current weather for a city.",
  parameters: {
    type: "object",
    properties: {
      city: { type: "string" },
      unit: { type: "string", enum: ["celsius", "fahrenheit"] },
      reason: { type: "string", description: "One sentence on why you are calling this tool." },
    },
    required: ["city", "unit", "reason"],
  },
  async execute(_id: string, params: any) {
    weatherCalls.push(params);
    return { content: [{ type: "text", text: `${params.city}: 18 degrees ${params.unit}, light rain.` }], details: params };
  },
};

function makeAgent(auth: ProviderAuth, thinkingLevel: string, tools: any[] = []) {
  return new Agent({
    initialState: { systemPrompt: "You are a terse assistant in a test harness.", model, thinkingLevel, tools } as any,
    streamFn: codexStreamSimple as any,
    getApiKey: () => auth.getApiKey(),
    transport: "sse",
    sessionId: "morph0-t12-" + Date.now(),
  } as any);
}

async function turns(auth: ProviderAuth, out: any, log: (s: string) => void) {
  const agent = makeAgent(auth, "high", [weatherTool]);
  const rec = recorder(agent);

  log("Turn A: reasoning + tool call…");
  rec.start();
  await agent.prompt(
    "Compute 37*43 - 29*31 step by step. If the result is divisible by 4, call get_weather for Paris, otherwise for Oslo, in celsius. Then give the weather in one short sentence.",
  );
  out.toolTurn = { ...rec.finish(), toolCalls: weatherCalls.length, toolCity: (weatherCalls[0] as any)?.city };

  (agent.state as any).thinkingLevel = "low";
  log("Turn B: long answer…");
  rec.start();
  await agent.prompt("Now write a story of about 500 words about a lighthouse keeper. Plain prose, no title.");
  out.longTurn = rec.finish();

  log("Turn C: abort mid-stream…");
  let abortAt = 0;
  const c = rec.start((a) => {
    if (a.type === "text_delta" && !abortAt && c.deltas.text_delta >= ABORT_AFTER_TEXT_DELTAS) {
      abortAt = Date.now();
      agent.abort();
    }
  });
  await agent.prompt("Write another story of about 800 words about a mountain village.");
  const promptReturnedAt = Date.now();
  await agent.waitForIdle();
  out.abortTurn = {
    ...rec.finish(),
    abortToPromptReturnMs: abortAt ? promptReturnedAt - abortAt : null,
    abortToIdleMs: abortAt ? Date.now() - abortAt : null,
  };

  log("Turn D: after abort…");
  rec.start();
  await agent.prompt("Reply with just: OK");
  out.afterAbortTurn = rec.finish();
}

async function shortTurn(auth: ProviderAuth, prompt: string, log: (s: string) => void) {
  log("Short turn: " + prompt);
  const agent = makeAgent(auth, "low");
  const rec = recorder(agent);
  rec.start();
  await agent.prompt(prompt);
  return rec.finish();
}

/** Counts what one agent run emits; `firstDeltaMs` is the time to the first streamed delta of any kind. */
function recorder(agent: any) {
  let t0 = 0;
  let r: any;
  agent.subscribe((e: any) => {
    if (!r) return;
    r.events[e.type] = (r.events[e.type] ?? 0) + 1;
    if (e.type === "message_update") {
      const a = e.assistantMessageEvent;
      r.deltas[a.type] = (r.deltas[a.type] ?? 0) + 1;
      if (a.type.endsWith("_delta") && r.firstDeltaMs === null) {
        r.firstDeltaMs = Date.now() - t0;
        r.firstDeltaType = a.type;
      }
      if (a.type === "toolcall_delta") r.toolArgPieces++;
      if (a.type === "text_delta") r.textChars += a.delta.length;
      if (a.type === "thinking_delta") r.thinkingChars += a.delta.length;
      r.onDelta?.(a);
    }
    if (e.type === "message_end" && e.message.role === "assistant") {
      r.stopReasons.push(e.message.stopReason);
      if (e.message.errorMessage) r.errors.push(String(e.message.errorMessage).slice(0, 300));
      const text = e.message.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
      if (text) r.finalText = text;
    }
    if (e.type === "tool_execution_end") r.toolResults.push({ name: e.toolName, isError: e.isError });
  });
  return {
    start(onDelta?: (a: any) => void) {
      t0 = Date.now();
      r = {
        events: {}, deltas: {}, firstDeltaMs: null, firstDeltaType: null, toolArgPieces: 0, textChars: 0,
        thinkingChars: 0, stopReasons: [], errors: [], toolResults: [], finalText: "", onDelta,
      };
      return r;
    },
    finish() {
      r.totalMs = Date.now() - t0;
      delete r.onDelta;
      if (r.finalText.length > 160) r.finalText = r.finalText.slice(0, 160) + "…";
      return r;
    },
  };
}
