// Check 2: a long, silent reasoning phase. One fresh Agent per effort level,
// no tools, a prompt that makes the model think for a while. What matters is
// the longest silence between body chunks and whether the stream survives it:
// NSH's Android stack sets `HttpURLConnection.setReadTimeout(60_000)`.
//
// The access token arrives as `host.params.token` and is never logged.
import { host, mount, platform, Text, View } from "nsh";
import { Agent, codexStreamSimple, errorInfo, model, recorder, report } from "./spike";
import { chunkSummary, type FetchLog, gaps, now, timedFetch } from "./timing";

// Arithmetic the model cannot recall, so it has to reason for a long time.
const PROMPT =
  "Without writing or running code, compute by hand: (a) the exact product 918273645546372819 x 564738291019283746; (b) 7^2026 mod 1000003; (c) the sum of all primes below 600. Check each result by a second independent method before answering. Answer with three numbers on three lines, nothing else.";

async function run() {
  const token = host.params.token as string | undefined;
  if (!token) throw new Error("host.params.token is not set");
  const efforts = (host.params.efforts as string[] | undefined) ?? ["high"];
  const prompt = (host.params.prompt as string | undefined) ?? PROMPT;
  const out: any = { app: "reasoning", platform: { os: platform.os }, model: model.id, prompt, turns: {} };

  for (const effort of efforts) {
    const fetchLog: FetchLog[] = [];
    const rawAt: [number, string][] = [];
    const agent = new Agent({
      initialState: { systemPrompt: "You are a careful mathematician.", model, thinkingLevel: effort, tools: [] },
      streamFn: (m: any, ctx: any, opts: any) => codexStreamSimple(m, ctx, { ...opts, fetch: timedFetch(fetchLog) }),
      getApiKey: () => token,
      transport: "sse",
      sessionId: "morph0-spike-android-reasoning-" + effort + "-" + Date.now(),
      onProviderStreamEvent: (e: any) => rawAt.push([now(), e.type.replace(/^response\./, "")]),
    });
    const rec = recorder(agent);
    rec.start();
    await agent.prompt(prompt);
    await agent.waitForIdle();
    const t = rec.finish();
    const f = fetchLog[0];
    const chunkTimes = f ? f.chunks.map((c) => c[0]) : [];
    // The longest silence on the wire: between the head and the first chunk, or between two chunks.
    const silences = f ? [f.chunks.length ? chunkTimes[0] - (f.headMs ?? 0) : 0, ...chunkTimes.slice(1).map((x, i) => x - chunkTimes[i])] : [];
    const deltaGaps = gaps(t.deltaAt.map((d: any) => d[0]));
    delete t.deltaAt;
    delete t.t0;
    out.turns[effort] = {
      ...t,
      deltaGaps,
      request: f && chunkSummary(f),
      longestSilenceMs: silences.length ? Math.round(Math.max(...silences)) : null,
      raw: rawAt.map(([at, type]) => [Math.round((at - (f?.t0 ?? at)) * 10) / 10, type]),
    };
  }
  out.ok = Object.values(out.turns).every((x: any) => x.errors.length === 0 && x.stopReasons.join() === "stop" && x.finalText.length > 0);
  await report(out);
}

run().catch((e) => report({ app: "reasoning", ok: false, ...errorInfo(e) }));

mount(() => (
  <View class="flex-1 items-center justify-center">
    <Text>Reasoning idle spike</Text>
  </View>
));
