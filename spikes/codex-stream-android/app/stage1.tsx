// Stage 1: a full Agent turn with no network. A scripted fetch feeds Codex SSE
// bytes (cut mid-line) through NSH's own Response/ReadableStream into pi-ai's
// real openai-codex-responses parser: reasoning, text, a tool call whose
// arguments arrive in pieces, the tool result, then a final answer.
import { mount, Text, View } from "nsh";
import { Agent, codexStreamSimple, errorInfo, model, recorder, report, weatherTool } from "./spike";

// Unsigned JWT whose only claim is a fake chatgpt_account_id.
const FAKE_TOKEN =
  "eyJhbGciOiJub25lIn0.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdF9zcGlrZV9mYWtlIn19.c2ln";

const ARGS = '{"city":"Paris","unit":"celsius","reason":"The user asked about Paris."}';
const ARG_PIECES = ['{"ci', 'ty":"Par', 'is","unit":"cel', 'sius","reas', 'on":"The user asked ', 'about Paris."}'];

const turn1 = [
  { type: "response.created", response: { id: "resp_1" } },
  { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
  ...["Need the ", "weather, so ", "call the tool."].map((delta) => ({ type: "response.reasoning_summary_text.delta", output_index: 0, delta })),
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Need the weather, so call the tool." }], encrypted_content: "enc-1" },
  },
  { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
  ...["Checking ", "Paris now."].map((delta) => ({ type: "response.output_text.delta", output_index: 1, delta })),
  {
    type: "response.output_item.done",
    output_index: 1,
    item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Checking Paris now." }] },
  },
  { type: "response.output_item.added", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_weather", arguments: "" } },
  ...ARG_PIECES.map((delta) => ({ type: "response.function_call_arguments.delta", output_index: 2, delta })),
  { type: "response.function_call_arguments.done", output_index: 2, arguments: ARGS },
  { type: "response.output_item.done", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_weather", arguments: ARGS } },
  { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 50, output_tokens: 40, total_tokens: 90 } } },
];

const turn2 = [
  { type: "response.created", response: { id: "resp_2" } },
  { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_2", role: "assistant", content: [] } },
  ...["It is 18 ", "degrees and ", "raining in Paris."].map((delta) => ({ type: "response.output_text.delta", output_index: 0, delta })),
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "message", id: "msg_2", role: "assistant", content: [{ type: "output_text", text: "It is 18 degrees and raining in Paris." }] },
  },
  { type: "response.completed", response: { id: "resp_2", status: "completed", usage: { input_tokens: 80, output_tokens: 12, total_tokens: 92 } } },
];

const requests: any[] = [];

/** A fetch that answers each Codex request with the next scripted SSE stream, 37 bytes at a time. */
async function scriptedFetch(url: string, init: any) {
  const body = JSON.parse(init.body);
  const headers = new Headers(init.headers);
  requests.push({
    url,
    accountHeaderOk: headers.get("chatgpt-account-id") === "acct_spike_fake",
    accept: headers.get("accept"),
    store: body.store,
    inputTypes: body.input.map((i: any) => i.type ?? i.role),
    reasoning: body.reasoning,
  });
  const events = requests.length === 1 ? turn1 : turn2;
  const bytes = new TextEncoder().encode(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  let at = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    // pi-ai cancels the body once it sees the terminal event.
    cancel() {
      cancelled = true;
    },
    pull(controller) {
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          if (cancelled) return resolve();
          if (at >= bytes.length) controller.close();
          else controller.enqueue(bytes.slice(at, (at += 37)));
          resolve();
        }, 2),
      );
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function run() {
  const agent = new Agent({
    initialState: { systemPrompt: "You are a test agent.", model, thinkingLevel: "low", tools: [weatherTool] },
    streamFn: (m: any, ctx: any, opts: any) => codexStreamSimple(m, ctx, { ...opts, fetch: scriptedFetch }),
    getApiKey: () => FAKE_TOKEN,
    transport: "sse",
    sessionId: "spike-stage1",
  });
  const rec = recorder(agent);
  rec.start();
  await agent.prompt("What is the weather in Paris?");
  const turn = rec.finish();
  const ok =
    turn.toolArgPieces.join("") === ARGS &&
    weatherTool.calls.length === 1 &&
    (weatherTool.calls[0] as any).city === "Paris" &&
    turn.finalText === "It is 18 degrees and raining in Paris." &&
    requests.length === 2 &&
    requests.every((r) => r.accountHeaderOk) &&
    requests[1].inputTypes.includes("function_call_output") &&
    requests[1].inputTypes.includes("reasoning");
  await report({ stage: 1, ok, turn, toolCalls: weatherTool.calls, requests });
}

run().catch((e) => report({ stage: 1, ok: false, ...errorInfo(e), requests }));

mount(() => (
  <View class="flex-1 items-center justify-center">
    <Text>Stage 1</Text>
  </View>
));
