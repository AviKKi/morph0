// A scripted Codex backend: a `fetch` that answers each request to the Responses endpoint with the next
// scripted reply, as real SSE bytes through NSH's own Response/ReadableStream, cut mid-line. Event shapes
// follow what chatgpt.com sent in the #17/#18 spikes and pi-ai 1.7.0 parsed unpatched.
import type { Json, JsonObject } from "../json";

export const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";

export type CodexEvent = { type: string } & JsonObject;

export type ScriptedReply =
  /** 200 `text/event-stream`. `stall`: after the events, the connection stays open and silent. */
  | { kind: "stream"; events: CodexEvent[]; stall?: boolean; chunkBytes?: number; delayMs?: number }
  /** Any other HTTP answer, e.g. 401 or 429. */
  | { kind: "http"; status: number; body: Json; headers?: Record<string, string> }
  /** No response at all, not even headers, until the request is aborted. */
  | { kind: "silent" };

export type RecordedRequest = {
  url: string;
  method: string;
  /** Lower-cased header names. */
  headers: Record<string, string>;
  body: Json;
  /** The request's signal aborted before its reply finished. */
  aborted: boolean;
};

export type ScriptedCodex = {
  fetch: typeof globalThis.fetch;
  requests(): RecordedRequest[];
  /** Replies not yet used. */
  remaining(): number;
};

/** Plays chatgpt.com's Codex endpoint: request N gets `replies[N]`. A request with none left rejects. */
export function scriptedCodex(replies: readonly ScriptedReply[]): ScriptedCodex {
  const queue = [...replies];
  const log: RecordedRequest[] = [];

  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) throw abortError(signal);
    const record: RecordedRequest = {
      url: String(input instanceof Request ? input.url : input),
      method: init.method ?? "GET",
      headers: headersOf(init.headers),
      body: typeof init.body === "string" ? parseJson(init.body) : null,
      aborted: false,
    };
    log.push(record);
    const reply = queue.shift();
    if (!reply) throw new Error(`scripted Codex: no reply for request ${log.length}`);
    if (reply.kind === "silent") {
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => ((record.aborted = true), reject(abortError(signal))), { once: true });
      });
    }
    if (reply.kind === "http") {
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
        headers: { "content-type": "application/json", ...reply.headers },
      });
    }
    return new Response(sseStream(reply, record, signal), { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  return { fetch: fetch as typeof globalThis.fetch, requests: () => log.map((r) => ({ ...r })), remaining: () => queue.length };
}

function sseStream(reply: Extract<ScriptedReply, { kind: "stream" }>, record: RecordedRequest, signal?: AbortSignal) {
  const bytes = new TextEncoder().encode(reply.events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  const chunkBytes = reply.chunkBytes ?? 37;
  const delayMs = reply.delayMs ?? 1;
  let at = 0;
  let finished = false;
  let fail: ((e: unknown) => void) | null = null;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener(
        "abort",
        () => {
          if (finished) return;
          finished = true;
          record.aborted = true;
          const error = abortError(signal);
          controller.error(error);
          fail?.(error);
        },
        { once: true },
      );
    },
    pull(controller) {
      if (finished) return;
      if (at >= bytes.length) {
        if (!reply.stall) {
          finished = true;
          controller.close();
          return;
        }
        // Silent: no bytes, no keep-alive, no end, until the reader aborts.
        return new Promise<void>((_, reject) => (fail = reject)).catch(() => {});
      }
      return new Promise<void>((resolve) =>
        setTimeout(() => {
          if (!finished) controller.enqueue(bytes.slice(at, (at += chunkBytes)));
          resolve();
        }, delayMs),
      );
    },
    cancel() {
      finished = true;
    },
  });
}

/** Builders for the replies the turn runner must handle. */
export const codexReplies = {
  /** A plain answer, streamed a word at a time. */
  text(text: string, options: { id?: string } = {}): ScriptedReply {
    const id = options.id ?? "1";
    return stream([created(id), ...message(id, 0, text), completed(id, 20, words(text).length)]);
  },

  /** Reasoning (an encrypted item with a streamed summary), then the answer. */
  reasoning(summary: string, text: string, options: { id?: string } = {}): ScriptedReply {
    const id = options.id ?? "1";
    return stream([created(id), ...reasoningItem(id, 0, summary), ...message(id, 1, text), completed(id, 30, 40)]);
  },

  /** A function call whose JSON arguments arrive in `pieces` deltas, after optional reasoning and text. */
  toolCall(call: { name: string; args: JsonObject; callId?: string; pieces?: number }, options: { id?: string; summary?: string; text?: string } = {}): ScriptedReply {
    const id = options.id ?? "1";
    const callId = call.callId ?? `call_${id}`;
    const args = JSON.stringify(call.args);
    const n = Math.max(1, Math.min(call.pieces ?? 6, args.length));
    const size = Math.ceil(args.length / n);
    const pieces = Array.from({ length: n }, (_, i) => args.slice(i * size, (i + 1) * size)).filter((p) => p !== "");
    const events: CodexEvent[] = [created(id)];
    let index = 0;
    if (options.summary) events.push(...reasoningItem(id, index++, options.summary));
    if (options.text) events.push(...message(id, index++, options.text));
    const item = { type: "function_call", id: `fc_${id}`, call_id: callId, name: call.name, arguments: "" };
    events.push({ type: "response.output_item.added", output_index: index, item });
    for (const delta of pieces) events.push({ type: "response.function_call_arguments.delta", output_index: index, item_id: `fc_${id}`, delta });
    events.push({ type: "response.function_call_arguments.done", output_index: index, item_id: `fc_${id}`, arguments: args });
    events.push({ type: "response.output_item.done", output_index: index, item: { ...item, arguments: args } });
    events.push(completed(id, 40, 30));
    return stream(events);
  },

  /** A long answer of `deltas` pieces arriving ~10 ms apart: time enough to abort mid-stream. */
  long(deltas: number, options: { id?: string } = {}): ScriptedReply {
    const id = options.id ?? "1";
    const text = Array.from({ length: deltas }, (_, i) => `word${i} `).join("");
    return { ...stream([created(id), ...message(id, 0, text), completed(id, 20, deltas)]), chunkBytes: 120, delayMs: 10 };
  },

  /** 401: the access token was rejected. */
  unauthorized(): ScriptedReply {
    return { kind: "http", status: 401, body: { error: { message: "Your authentication token has expired.", type: "invalid_request_error", code: "token_expired" } } };
  },

  /** 429 `usage_limit_reached`, resetting at `resetsAt` (ms since epoch; the body carries seconds). */
  usageLimit(resetsAt: number): ScriptedReply {
    return {
      kind: "http",
      status: 429,
      body: { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: Math.floor(resetsAt / 1000) } },
    };
  },

  /** Any other HTTP failure (e.g. 500, 503). */
  httpError(status: number, message = "Internal server error"): ScriptedReply {
    return { kind: "http", status, body: { error: { message, type: "server_error" } } };
  },

  /** Never answers: no headers, no bytes, until the request is aborted. */
  silent(): ScriptedReply {
    return { kind: "silent" };
  },

  /** Starts answering (`text` so far), then goes silent: no bytes, no keep-alives, no end. */
  stall(text: string, options: { id?: string } = {}): ScriptedReply {
    const id = options.id ?? "1";
    const item = { type: "message", id: `msg_${id}`, role: "assistant", content: [] };
    return {
      ...stream([created(id), { type: "response.output_item.added", output_index: 0, item }, { type: "response.output_text.delta", output_index: 0, item_id: `msg_${id}`, delta: text }]),
      stall: true,
    };
  },
};

/** Parses SSE text into events (`event:` name and JSON `data:`); comments and blank lines are skipped. */
export function parseSse(text: string): { event: string | null; data: any }[] {
  const out: { event: string | null; data: any }[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    let event: string | null = null;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length > 0) out.push({ event, data: JSON.parse(data.join("\n")) });
  }
  return out;
}

const stream = (events: CodexEvent[]): Extract<ScriptedReply, { kind: "stream" }> => ({ kind: "stream", events });

const created = (id: string): CodexEvent => ({ type: "response.created", response: { id: `resp_${id}`, status: "in_progress" } });

function completed(id: string, input: number, output: number): CodexEvent {
  return {
    type: "response.completed",
    response: { id: `resp_${id}`, status: "completed", usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } },
  };
}

function message(id: string, index: number, text: string): CodexEvent[] {
  const item = { type: "message", id: `msg_${id}`, role: "assistant", content: [] };
  return [
    { type: "response.output_item.added", output_index: index, item },
    ...words(text).map((delta) => ({ type: "response.output_text.delta", output_index: index, item_id: `msg_${id}`, delta })),
    { type: "response.output_item.done", output_index: index, item: { ...item, content: [{ type: "output_text", text, annotations: [] }] } },
  ];
}

function reasoningItem(id: string, index: number, summary: string): CodexEvent[] {
  return [
    { type: "response.output_item.added", output_index: index, item: { type: "reasoning", id: `rs_${id}`, summary: [] } },
    ...words(summary).map((delta) => ({ type: "response.reasoning_summary_text.delta", output_index: index, item_id: `rs_${id}`, summary_index: 0, delta })),
    {
      type: "response.output_item.done",
      output_index: index,
      item: { type: "reasoning", id: `rs_${id}`, summary: [{ type: "summary_text", text: summary }], encrypted_content: `enc-${id}` },
    },
  ];
}

/** Splits text into word-sized deltas that join back exactly. */
function words(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

function headersOf(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => (out[key.toLowerCase()] = value));
  return out;
}

function parseJson(text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return text;
  }
}

function abortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}
