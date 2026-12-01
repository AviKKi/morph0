// Stage 2: the real ChatGPT/Codex backend over SSE through NSH's fetch.
// A: reasoning + one streamed tool call. B: a long answer. C: a turn aborted
// mid-stream. D: a short turn after the abort, to show the Agent recovers.
// The access token comes from the env (PI_SPIKE_TOKEN) and is never logged.
import { mount, Text, View } from "nsh";
import { Agent, codexStreamSimple, errorInfo, model, recorder, report, weatherTool } from "./spike";

const ABORT_AFTER_TEXT_DELTAS = 30;

async function run() {
  const token = (globalThis as any).process?.env?.PI_SPIKE_TOKEN;
  if (!token) throw new Error("PI_SPIKE_TOKEN is not set");
  const agent = new Agent({
    initialState: {
      systemPrompt: "You are a terse assistant in a test harness.",
      model,
      thinkingLevel: "high",
      tools: [weatherTool],
    },
    streamFn: codexStreamSimple,
    getApiKey: () => token,
    transport: "sse",
    sessionId: "morph0-spike-" + Date.now(),
    // Raw Codex SSE event types and the backend's own usage, to see reasoning items directly.
    onProviderStreamEvent: (e: any) => {
      rawEvents[e.type] = (rawEvents[e.type] ?? 0) + 1;
      if (e.type === "response.output_item.done") rawItems.push(e.item?.type);
      if (e.type === "response.completed" && !firstUsage) firstUsage = e.response?.usage;
    },
  });
  const rawEvents: Record<string, number> = {};
  const rawItems: string[] = [];
  let firstUsage: unknown;
  const rec = recorder(agent);
  const out: any = { stage: 2, model: model.id };

  rec.start();
  await agent.prompt(
    "Compute 37*43 - 29*31 step by step. If the result is divisible by 4, call get_weather for Paris, otherwise for Oslo, in celsius. Then give the weather in one short sentence.",
  );
  out.toolTurn = { ...rec.finish(), toolCalls: weatherTool.calls, rawEvents: { ...rawEvents }, rawItems: [...rawItems], firstUsage };

  agent.state.thinkingLevel = "low";
  rec.start();
  await agent.prompt("Now write a story of about 500 words about a lighthouse keeper. Plain prose, no title.");
  out.longTurn = rec.finish();

  let abortAt = 0;
  const c = rec.start((a) => {
    if (a.type === "text_delta" && !abortAt && c.deltas.text_delta >= ABORT_AFTER_TEXT_DELTAS) {
      abortAt = Date.now();
      agent.abort();
    }
  });
  await agent.prompt("Write another story of about 800 words about a mountain village.");
  await agent.waitForIdle();
  out.abortTurn = { ...rec.finish(), abortToIdleMs: abortAt ? Date.now() - abortAt : null };

  rec.start();
  await agent.prompt("Reply with just: OK");
  out.afterAbortTurn = rec.finish();

  out.ok =
    out.toolTurn.toolArgPieces.length > 1 &&
    weatherTool.calls.length === 1 &&
    out.toolTurn.stopReasons.join() === "toolUse,stop" &&
    out.toolTurn.errors.length === 0 &&
    out.longTurn.textChars > 1500 &&
    out.longTurn.errors.length === 0 &&
    out.abortTurn.stopReasons.includes("aborted") &&
    /OK/.test(out.afterAbortTurn.finalText);
  await report(out);
}

run().catch((e) => report({ stage: 2, ok: false, ...errorInfo(e) }));

mount(() => (
  <View class="flex-1 items-center justify-center">
    <Text>Stage 2</Text>
  </View>
));
