// The scripted-SSE provider replays Codex Responses streams through a real fetch Response body, cut
// mid-line, so the turn runner's parser (pi-ai's) sees what chatgpt.com sends. Checked here by reading
// the raw bytes back; test/fakes.test.ts runs a whole turn on it through the TurnRunner contract.
import { describe, expect, test } from "nsh/test";
import { CODEX_URL, codexReplies, parseSse, scriptedCodex } from "../src/fakes/scripted-codex";

const post = (fetch: typeof globalThis.fetch, signal?: AbortSignal) =>
  fetch(CODEX_URL, {
    method: "POST",
    headers: { authorization: "Bearer t-1", "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ model: "gpt-6-luna", stream: true, store: false, input: [{ role: "user", content: "hi" }] }),
    signal,
  });

async function readAll(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let chunks = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks++;
    text += decoder.decode(value, { stream: true });
  }
  return { text, chunks, events: parseSse(text) };
}

const deltas = (events: { data: any }[], type: string) => events.filter((e) => e.data.type === type).map((e) => e.data.delta).join("");

describe("scriptedCodex", () => {
  test("a text reply streams as SSE, cut mid-line, ending in response.completed with usage", async () => {
    const codex = scriptedCodex([codexReplies.text("Hello! How can I help?")]);
    const response = await post(codex.fetch);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const { events, chunks } = await readAll(response);
    expect(chunks > events.length).toBe(true);
    expect(events.every((e) => e.event === e.data.type)).toBe(true);
    expect(deltas(events, "response.output_text.delta")).toBe("Hello! How can I help?");
    const last = events[events.length - 1].data;
    expect(last.type).toBe("response.completed");
    expect(last.response.usage.total_tokens > 0).toBe(true);
  });

  test("records each request: url, headers and JSON body", async () => {
    const codex = scriptedCodex([codexReplies.text("ok")]);
    await readAll(await post(codex.fetch));
    const [request] = codex.requests();
    expect(request).toMatchObject({ url: CODEX_URL, method: "POST", aborted: false, body: { model: "gpt-6-luna", store: false } });
    expect(request.headers.authorization).toBe("Bearer t-1");
    expect(codex.remaining()).toBe(0);
  });

  test("a reasoning turn sends a reasoning item and its summary before the text", async () => {
    const codex = scriptedCodex([codexReplies.reasoning("Think it through.", "Done.")]);
    const { events } = await readAll(await post(codex.fetch));
    const types = events.map((e) => e.data.type);
    expect(types.indexOf("response.reasoning_summary_text.delta") < types.indexOf("response.output_text.delta")).toBe(true);
    expect(deltas(events, "response.reasoning_summary_text.delta")).toBe("Think it through.");
    const reasoning = events.find((e) => e.data.type === "response.output_item.done" && e.data.item.type === "reasoning")!.data.item;
    expect(typeof reasoning.encrypted_content).toBe("string");
  });

  test("a tool call streams its arguments in pieces", async () => {
    const args = { app: "budget-tracker", path: "App.tsx", content: "export {};" };
    const codex = scriptedCodex([codexReplies.toolCall({ name: "write_file", args, pieces: 5 })]);
    const { events } = await readAll(await post(codex.fetch));
    const pieces = events.filter((e) => e.data.type === "response.function_call_arguments.delta");
    expect(pieces.length).toBe(5);
    expect(JSON.parse(pieces.map((e) => e.data.delta).join(""))).toEqual(args);
    const done = events.find((e) => e.data.type === "response.output_item.done" && e.data.item.type === "function_call")!.data.item;
    expect(done).toMatchObject({ name: "write_file", arguments: JSON.stringify(args) });
  });

  test("aborting mid-stream errors the body at once and records the abort", async () => {
    const codex = scriptedCodex([codexReplies.long(200)]);
    const controller = new AbortController();
    const reader = (await post(codex.fetch, controller.signal)).body!.getReader();
    await reader.read();
    controller.abort();
    const t0 = Date.now();
    await expect(reader.read()).rejects.toThrow();
    expect(Date.now() - t0 < 50).toBe(true);
    expect(codex.requests()[0].aborted).toBe(true);
  });

  test("a request whose signal is already aborted rejects", async () => {
    const codex = scriptedCodex([codexReplies.text("never")]);
    const controller = new AbortController();
    controller.abort();
    await expect(post(codex.fetch, controller.signal)).rejects.toThrow();
  });

  test("401 and 429 usage_limit_reached answer as chatgpt.com does", async () => {
    const resetsAt = Date.UTC(2026, 11, 3, 9, 0, 0);
    const codex = scriptedCodex([codexReplies.unauthorized(), codexReplies.usageLimit(resetsAt)]);
    const unauthorized = await post(codex.fetch);
    expect(unauthorized.status).toBe(401);
    const limited = await post(codex.fetch);
    expect(limited.status).toBe(429);
    const body = await limited.json();
    expect(body.error).toMatchObject({ type: "usage_limit_reached", resets_at: resetsAt / 1000 });
  });

  test("a silent stall sends some events, then nothing at all until aborted", async () => {
    const codex = scriptedCodex([codexReplies.stall("Partial")]);
    const controller = new AbortController();
    const reader = (await post(codex.fetch, controller.signal)).body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!(text.includes("Partial") && text.endsWith("\n\n"))) text += decoder.decode((await reader.read()).value!, { stream: true });
    const next = reader.read();
    let settled = false;
    next.then(() => (settled = true), () => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settled).toBe(false);
    controller.abort();
    await expect(next).rejects.toThrow();
  });

  test("a silent server never answers until the request is aborted", async () => {
    const codex = scriptedCodex([codexReplies.silent()]);
    const controller = new AbortController();
    let settled = false;
    const pending = post(codex.fetch, controller.signal);
    pending.then(() => (settled = true), () => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(codex.requests()[0].aborted).toBe(true);
  });

  test("a request with no reply left fails loudly", async () => {
    const codex = scriptedCodex([]);
    await expect(post(codex.fetch)).rejects.toThrow("scripted Codex: no reply for request 1");
  });
});
