// The real ChatGPT/Codex backend over SSE through NSH's fetch, on whatever
// host runs the app (`nsh test --target android`: the device's
// HttpURLConnection). Every turn is timed per delta (Agent events) and per
// body chunk (timedFetch).
//
// A: reasoning (effort high) + one tool call whose arguments stream in pieces.
// B: a long answer (incremental delivery).
// C: aborted mid text stream. D: a short turn after it.
// E: aborted during the silent reasoning phase (effort high). F: a short turn after it.
//
// The access token arrives as `host.params.token` (the test plays the
// embedding app) and is never logged or stored.
import { host, mount, platform, Text, View } from "nsh";
import { Agent, codexStreamSimple, errorInfo, model, recorder, report, weatherTool } from "./spike";
import { chunkSummary, type FetchLog, gaps, now, timedFetch } from "./timing";

const ABORT_AFTER_TEXT_DELTAS = 30;
const ABORT_REASONING_AFTER_MS = 4000;

async function run() {
  const token = host.params.token as string | undefined;
  if (!token) throw new Error("host.params.token is not set");
  const fetchLog: FetchLog[] = [];
  const rawAt: [number, string][] = [];
  const agent = new Agent({
    initialState: { systemPrompt: "You are a terse assistant in a test harness.", model, thinkingLevel: "high", tools: [weatherTool] },
    streamFn: (m: any, ctx: any, opts: any) => codexStreamSimple(m, ctx, { ...opts, fetch: timedFetch(fetchLog) }),
    getApiKey: () => token,
    transport: "sse",
    sessionId: "morph0-spike-android-" + Date.now(),
    onProviderStreamEvent: (e: any) => {
      rawAt.push([now(), e.type.replace(/^response\./, "")]);
    },
  });
  const rec = recorder(agent);
  const out: any = { app: "codex", platform: { os: platform.os }, model: model.id };

  /** One turn's summary: Agent-level deltas, plus each HTTP request it made and the raw SSE events, on the turn's clock. */
  const turn = async (name: string, thinking: string, prompt: string, onDelta?: (a: any, r: any) => void, extra?: () => object) => {
    agent.state.thinkingLevel = thinking;
    const firstFetch = fetchLog.length;
    const firstRaw = rawAt.length;
    const r = rec.start(onDelta && ((a: any) => onDelta(a, r)));
    await agent.prompt(prompt);
    await agent.waitForIdle();
    const t = rec.finish();
    const deltaTimes = t.deltaAt.map((d: any) => d[0]);
    out[name] = {
      thinking,
      ...t,
      deltaGaps: gaps(deltaTimes),
      requests: fetchLog.slice(firstFetch).map((f) => ({ startMs: Math.round(f.t0 - t.t0), ...chunkSummary(f) })),
      raw: rawAt.slice(firstRaw).map(([at, type]) => [Math.round((at - t.t0) * 10) / 10, type]),
      ...(extra?.() ?? {}),
    };
    // Keep per-delta timestamps for the long turn only; the others keep their summaries.
    if (name !== "B") delete out[name].deltaAt;
    delete out[name].t0;
    return out[name];
  };

  await turn(
    "A",
    "high",
    "Compute 37*43 - 29*31 step by step. If the result is divisible by 4, call get_weather for Paris, otherwise for Oslo, in celsius. Then give the weather in one short sentence.",
  );
  await turn("B", "low", "Now write a story of about 500 words about a lighthouse keeper. Plain prose, no title.");

  let abortAt = 0;
  let chunksAtAbort = 0;
  const abortNow = () => {
    abortAt = now();
    chunksAtAbort = fetchLog[fetchLog.length - 1]?.chunks.length ?? 0;
    agent.abort();
  };
  const afterAbort = () => {
    const f = fetchLog[fetchLog.length - 1];
    const idle = now();
    return {
      abortToIdleMs: abortAt ? Math.round((idle - abortAt) * 10) / 10 : null,
      // When the body stream the request returned stopped (cancelled by pi-ai's reader, or errored by NSH's abort), relative to abort().
      abortToBodyStopMs: abortAt && f ? Math.round(((f.cancelMs ?? f.errorMs ?? f.endMs ?? NaN) + f.t0 - abortAt) * 10) / 10 : null,
      chunksAfterAbort: f ? f.chunks.length - chunksAtAbort : null,
    };
  };
  await turn(
    "C",
    "low",
    "Write another story of about 800 words about a mountain village.",
    (a, r) => {
      if (a.type === "text_delta" && !abortAt && r.deltas.text_delta >= ABORT_AFTER_TEXT_DELTAS) abortNow();
    },
    afterAbort,
  );
  await turn("D", "low", "Reply with just: OK");

  abortAt = 0;
  const timer = setTimeout(abortNow, ABORT_REASONING_AFTER_MS);
  await turn(
    "E",
    "high",
    "Without writing code, count the domino tilings of a 4x8 rectangle. Verify your count by a second, independent method before answering with just the number.",
    undefined,
    () => ({ abortAfterMs: ABORT_REASONING_AFTER_MS, ...afterAbort() }),
  );
  clearTimeout(timer);
  await turn("F", "low", "Reply with just: OK");

  out.checks = {
    toolArgsStreamedInPieces: out.A.toolArgPieces.length > 1 && weatherTool.calls.length === 1 && out.A.stopReasons.join() === "toolUse,stop" && out.A.errors.length === 0,
    longAnswerIncremental: out.B.textChars > 1500 && out.B.errors.length === 0 && out.B.requests[0].chunks.n > 50,
    abortMidText: out.C.stopReasons.includes("aborted") && /OK/.test(out.D.finalText),
    abortDuringReasoning: out.E.stopReasons.includes("aborted") && /OK/.test(out.F.finalText),
  };
  out.ok = Object.values(out.checks).every(Boolean);
  await report(out);
}

run().catch((e) => report({ app: "codex", ok: false, ...errorInfo(e) }));

mount(() => (
  <View class="flex-1 items-center justify-center">
    <Text>Codex stream spike</Text>
  </View>
));
