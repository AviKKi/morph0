// The projection through the real turn runner (Pi 1.7.0's serializer, unpatched) against the scripted Codex
// backend (plan C2 §6): what each request's body carries, and what the Conversation keeps.
import { describe, expect, test } from "nsh/test";
import { codexReplies, FakeProviderAuth, scriptedCodex } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";
import type { AgentTool, AttachmentMime, AttachmentRef, ConversationEntry, InspectResult, Json, ModelCapabilities, TurnEvent, TurnOutcome, TurnRequest } from "@morph0/contracts";
import { buildModelMessages, createTurnRunner, modelCapabilities } from "../index";
import type { ContextBudget } from "../index";

const MODEL = "gpt-6-luna";
const JPEG = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgH";
const NATIVE: ModelCapabilities = { vision: true, toolResultImages: "native", contextWindow: 272_000 };
const USER_MESSAGE: ModelCapabilities = { ...NATIVE, toolResultImages: "user_message" };

async function world(replies: ScriptedReply[], options: { caps?: ModelCapabilities; budget?: Partial<ContextBudget>; auth?: FakeProviderAuth } = {}) {
  const auth = options.auth ?? new FakeProviderAuth();
  if (!options.auth) await auth.signIn(() => auth.approve());
  const codex = scriptedCodex(replies);
  const stats: { bytes: number; inputImages: number }[] = [];
  const caps = options.caps;
  const runner = createTurnRunner({ auth, fetch: codex.fetch, stallTimeoutMs: 300, ...(caps ? { capabilities: () => caps } : {}), budget: options.budget, onRequest: (s) => stats.push(s) });
  const run = async (req: TurnRequest) => {
    const events: TurnEvent[] = [];
    const outcome: TurnOutcome = await runner.run(req, (e) => events.push(e));
    return { outcome, events };
  };
  return { auth, codex, run, stats };
}

let n = 0;
function ref(mimeType: string, extra: Partial<AttachmentRef> = {}): AttachmentRef {
  const i = n++;
  return {
    id: `att-m${i}-abc`, conversationId: "mabc10-abc123", displayName: `file${i}`, mimeType: mimeType as AttachmentMime, sizeBytes: 3000,
    sha256: "c".repeat(64), workspacePath: `/inputs/file${i}`, state: "ready", ...extra,
  };
}

const imagePreview: InspectResult = { ok: true, kind: "image", image: { mimeType: "image/jpeg", data: JPEG, width: 1152, height: 1536, bytes: 33 }, source: { width: 3024, height: 4032 } };

/** A turn's request, projected from `entries` as chat-state does. */
function projected(entries: ConversationEntry[], caps: ModelCapabilities, previews: Record<string, InspectResult> = {}, tools: AgentTool[] = []): TurnRequest {
  const current = entries.length - 1;
  const p = buildModelMessages({ entries, current, capabilities: caps, previews: new Map(Object.entries(previews)), systemTokens: 100 });
  if (!p.ok) throw new Error(p.error.message);
  const entry = entries[current] as Extract<ConversationEntry, { type: "user" }>;
  return { messages: p.history, prompt: p.prompt, input: entry.input, attachments: entry.attachments, choice: { model: MODEL, effort: "low" }, systemPrompt: "Test.", tools };
}

const userEntry = (refs: AttachmentRef[], text = "Look", at = 1): ConversationEntry => ({ type: "user", input: { text, attachmentIds: refs.map((r) => r.id) }, attachments: refs, at });

type Item = { type?: string; role?: string; content?: { type: string; text?: string; image_url?: string; detail?: string }[]; output?: unknown; call_id?: string };
const inputOf = (body: Json) => (body as { input: Item[] }).input;
const countImages = (body: Json) => JSON.stringify(body).split('"type":"input_image"').length - 1;

/** A tool that answers with an image, as inspect_attachment does. */
function imageTool(): AgentTool {
  return {
    name: "inspect_attachment",
    label: "Inspected",
    description: "Look at an attachment.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    async execute(_id, params) {
      return { content: [{ type: "text", text: `Image ${params.id}, 1152×1536 JPEG:` }, { type: "image", data: JPEG, mimeType: "image/jpeg" }], details: { attachmentId: params.id, kind: "image", width: 1152, height: 1536 } };
    },
  };
}

function textTool(): AgentTool {
  return {
    name: "list_attachments",
    label: "Listed",
    description: "List.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      return { content: [{ type: "text", text: "att-1: photo" }], details: null };
    },
  };
}

describe("the current turn's image", () => {
  test("goes out as a real input_image block (detail auto, data URL), never base64 in text", async () => {
    const a = ref("image/jpeg");
    const w = await world([codexReplies.text("A cat.")], { caps: NATIVE });
    const { outcome } = await w.run(projected([userEntry([a])], NATIVE, { [a.id]: imagePreview }));
    expect(outcome.status).toBe("completed");
    const user = inputOf(w.codex.requests()[0].body).find((i) => i.role === "user")!;
    expect(user.content!.map((c) => c.type)).toEqual(["input_text", "input_text", "input_text", "input_image"]);
    const img = user.content![3];
    expect(img.detail).toBe("auto");
    expect(img.image_url).toBe(`data:image/jpeg;base64,${JPEG}`);
    expect(user.content!.some((c) => c.type === "input_text" && (c.text ?? "").includes("base64,"))).toBe(false);
    expect(w.stats[0].inputImages).toBe(1);
  });

  test("is sent once per request in a tool loop: the same count on every request, no duplicates", async () => {
    const a = ref("image/png");
    const w = await world([codexReplies.toolCall({ name: "list_attachments", args: {} }), codexReplies.text("Done.", { id: "2" })], { caps: NATIVE });
    const { outcome } = await w.run(projected([userEntry([a])], NATIVE, { [a.id]: imagePreview }, [textTool()]));
    expect(outcome.status).toBe("completed");
    const [first, second] = w.codex.requests();
    expect(countImages(first.body)).toBe(1);
    expect(countImages(second.body)).toBe(1);
  });

  test("CSV and PDF: metadata, the header and sample rows, the page count; no image", async () => {
    const csv = ref("text/csv", { metadata: { columns: ["name", "days"] } });
    const pdf = ref("application/pdf", { metadata: { pageCount: 3 } });
    const w = await world([codexReplies.text("Ok.")], { caps: NATIVE });
    const rows: InspectResult = { ok: true, kind: "csv", columns: ["name", "days"], rows: [["Ann", "3"], ["Bo", "2"]], startRow: 0, more: false, cellsCut: false };
    await w.run(projected([userEntry([csv, pdf])], NATIVE, { [csv.id]: rows }));
    const body = w.codex.requests()[0].body;
    expect(countImages(body)).toBe(0);
    const text = JSON.stringify(body);
    expect(text).toContain("name,days\\nAnn,3\\nBo,2");
    expect(text).toContain("3 pages");
    expect(text).toContain("Pages not rendered by default");
  });

  test("the shipped flag: vision on, tool-result images native (verified by the live smoke)", () => {
    expect(modelCapabilities(MODEL)).toMatchObject({ vision: true, toolResultImages: "native" });
  });

  test("vision off (endpoint unverified): no input_image anywhere, and the note says why", async () => {
    const caps = modelCapabilities(MODEL, { userImages: "unverified", toolResultImages: "unverified" });
    expect(caps.vision).toBe(false);
    const a = ref("image/jpeg");
    const w = await world([codexReplies.toolCall({ name: "inspect_attachment", args: { id: a.id } }), codexReplies.text("Ok.", { id: "2" })], { caps });
    await w.run(projected([userEntry([a])], caps, {}, [imageTool()]));
    for (const r of w.codex.requests()) expect(countImages(r.body)).toBe(0);
    const text = JSON.stringify(w.codex.requests()[1].body);
    expect(text).toContain("can't view images");
  });
});

describe("explicit retrieval: a tool result's image", () => {
  test("native: function_call_output carries input_image; the Conversation keeps a reference, no base64", async () => {
    const w = await world([codexReplies.toolCall({ name: "inspect_attachment", args: { id: "att-x-1" }, callId: "call_A" }), codexReplies.text("A red square.", { id: "2" })], { caps: NATIVE });
    const { outcome } = await w.run(projected([userEntry([], "What is in att-x-1?")], NATIVE, {}, [imageTool()]));
    expect(outcome.status).toBe("completed");
    const out = inputOf(w.codex.requests()[1].body).find((i) => i.type === "function_call_output")!;
    expect(out.call_id).toBe("call_A");
    expect(Array.isArray(out.output)).toBe(true);
    expect((out.output as { type: string }[]).map((o) => o.type)).toEqual(["input_text", "input_image"]);
    const kept = JSON.stringify(outcome.messages);
    expect(kept.includes('"type":"image"')).toBe(false);
    expect(kept.includes(JPEG)).toBe(false);
    expect(kept).toContain("Image not kept in history: att-x-1");
  });

  test("user_message: a string output, then one user message with the image after the batch", async () => {
    const w = await world([codexReplies.toolCall({ name: "inspect_attachment", args: { id: "att-x-1" }, callId: "call_B" }), codexReplies.text("Blue.", { id: "2" })], { caps: USER_MESSAGE });
    await w.run(projected([userEntry([], "Look")], USER_MESSAGE, {}, [imageTool()]));
    const input = inputOf(w.codex.requests()[1].body);
    const at = input.findIndex((i) => i.type === "function_call_output");
    expect(typeof input[at].output).toBe("string");
    const next = input[at + 1];
    expect(next.role).toBe("user");
    expect(next.content!.map((c) => c.type)).toEqual(["input_text", "input_image"]);
    expect(countImages(w.codex.requests()[1].body)).toBe(1);
  });

  test("next turn: no image is sent again; call ids and order are as in the first turn", async () => {
    const w = await world(
      [codexReplies.toolCall({ name: "inspect_attachment", args: { id: "att-x-1" }, callId: "call_C" }), codexReplies.text("Red.", { id: "2" }), codexReplies.text("Yes.", { id: "3" })],
      { caps: NATIVE },
    );
    const first = projected([userEntry([], "Look")], NATIVE, {}, [imageTool()]);
    const { outcome } = await w.run(first);
    // What chat-state logs: the user entry, then the turn's messages as JSON (the disk round trip).
    const log: ConversationEntry[] = [userEntry([], "Look"), ...(JSON.parse(JSON.stringify(outcome.messages)) as Json[]).map((message, i): ConversationEntry => ({ type: "message", message, at: 2 + i })), userEntry([], "Sure?", 9)];
    await w.run(projected(log, NATIVE, {}, [imageTool()]));
    const turn1 = inputOf(w.codex.requests()[1].body);
    const turn2 = inputOf(w.codex.requests()[2].body);
    expect(countImages(w.codex.requests()[2].body)).toBe(0);
    const shape = (items: Item[]) => items.filter((i) => i.type === "function_call" || i.type === "function_call_output").map((i) => `${i.type}:${i.call_id}`);
    expect(shape(turn2)).toEqual(shape(turn1));
    expect(JSON.stringify(turn2)).toContain("Call inspect_attachment again to view it.");
  });
});

describe("bounds and the wire", () => {
  test("a request over the byte budget fails, not retryable, and is never sent", async () => {
    const a = ref("image/jpeg");
    const w = await world([codexReplies.text("never")], { caps: NATIVE, budget: { maxRequestBytes: 500 } });
    const { outcome } = await w.run(projected([userEntry([a])], NATIVE, { [a.id]: imagePreview }));
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "provider", retryable: false } });
    expect(outcome.error?.message).toContain("too large");
    expect(w.codex.requests().length).toBe(0);
  });

  test("401 → refresh → resend carries the same image once", async () => {
    const a = ref("image/jpeg");
    const w = await world([codexReplies.unauthorized(), codexReplies.text("Cat.")], { caps: NATIVE });
    const { outcome } = await w.run(projected([userEntry([a])], NATIVE, { [a.id]: imagePreview }));
    expect(outcome.status).toBe("completed");
    expect(w.codex.requests().map((r) => countImages(r.body))).toEqual([1, 1]);
  });

  test("a stalled stream with an image prompt still ends as stalled", async () => {
    const a = ref("image/jpeg");
    const w = await world([codexReplies.stall("Par")], { caps: NATIVE });
    const { outcome } = await w.run(projected([userEntry([a])], NATIVE, { [a.id]: imagePreview }));
    expect(outcome).toMatchObject({ status: "failed", error: { kind: "stalled" } });
  });
});
