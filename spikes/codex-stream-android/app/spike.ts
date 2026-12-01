// What both stages share: the model, one tool, and an event recorder.
import { Storage } from "nsh";
import { applied as shims } from "./shims";
import { Agent, codexStreamSimple, OPENAI_CODEX_MODELS } from "./pi.bundle.js";

export { Agent, codexStreamSimple };

// Cheapest Codex model in Pi 1.7.0's catalog.
export const model = (OPENAI_CODEX_MODELS as any)["gpt-6-luna"];

export const weatherTool = {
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
  calls: [] as unknown[],
  async execute(_id: string, params: any) {
    weatherTool.calls.push(params);
    return {
      content: [{ type: "text", text: `${params.city}: 18 degrees ${params.unit}, light rain.` }],
      details: params,
    };
  },
};

/**
 * Counts what one agent run emits; `firstDeltaMs` is the time to the first
 * streamed delta of any kind, and `deltaAt` timestamps every delta (ms since
 * `start`, with its kind: t = text, r = reasoning, a = tool-call arguments).
 */
export function recorder(agent: any) {
  let t0 = 0;
  const ms = () => Math.round((performance.now() - t0) * 10) / 10;
  let r: any;
  agent.subscribe((e: any) => {
    if (!r) return;
    r.events[e.type] = (r.events[e.type] ?? 0) + 1;
    if (e.type === "message_update") {
      const a = e.assistantMessageEvent;
      r.deltas[a.type] = (r.deltas[a.type] ?? 0) + 1;
      if (a.type.endsWith("_delta")) {
        const at = ms();
        r.deltaAt.push([at, a.type === "text_delta" ? "t" : a.type === "thinking_delta" ? "r" : a.type === "toolcall_delta" ? "a" : a.type]);
        if (r.firstDeltaMs === null) {
          r.firstDeltaMs = at;
          r.firstDeltaType = a.type;
        }
      }
      if (a.type === "toolcall_delta") r.toolArgPieces.push(a.delta);
      if (a.type === "text_delta") r.textChars += a.delta.length;
      if (a.type === "thinking_delta") r.thinkingChars += a.delta.length;
      r.onDelta?.(a);
    }
    if (e.type === "message_end" && e.message.role === "assistant") {
      r.stopReasons.push(e.message.stopReason);
      r.reasoningTokens.push(e.message.usage?.reasoning ?? 0);
      if (e.message.errorMessage) r.errors.push(e.message.errorMessage);
      const text = e.message.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
      if (text) r.finalText = text;
    }
    if (e.type === "tool_execution_end") r.toolResults.push({ name: e.toolName, isError: e.isError });
  });
  return {
    start(onDelta?: (a: any) => void) {
      t0 = performance.now();
      r = { t0, deltaAt: [], events: {}, deltas: {}, firstDeltaMs: null, firstDeltaType: null, toolArgPieces: [], textChars: 0, thinkingChars: 0, stopReasons: [], reasoningTokens: [], errors: [], toolResults: [], finalText: "", onDelta };
      return r;
    },
    finish() {
      r.totalMs = ms();
      delete r.onDelta;
      if (r.finalText.length > 300) r.finalText = r.finalText.slice(0, 300) + "…";
      return r;
    },
  };
}

export async function report(result: object) {
  const out = { shims, ...result };
  console.log("SPIKE_RESULT " + JSON.stringify(out));
  await Storage.setItem("result", JSON.stringify(out));
}

export function errorInfo(e: unknown) {
  return e instanceof Error ? { error: e.message, stack: e.stack } : { error: String(e) };
}
