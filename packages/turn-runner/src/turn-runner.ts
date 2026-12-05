// The turn runner (#23): one Agent turn on Pi's `Agent` (pi-agent-core 1.7.0) and pi-ai's Codex Responses
// API over SSE, unpatched, as the #17/#18 spikes ran them on NSH. Morph0 adds what Pi leaves out: the
// session (ProviderAuth, 401 → refresh once → resend), a stream watchdog, an abort that settles at once,
// and the UI event stream (TurnEvent) with its "reasoning…" state.
import "./shims";
import { AuthError } from "@morph0/contracts";
import type { AttachmentRef, Json, ProviderAuth, TurnError, TurnEvent, TurnOutcome, TurnRequest, TurnRunner, Usage, UserInput } from "@morph0/contracts";
import { Agent, codexStreamSimple, OPENAI_CODEX_MODELS } from "../pi/pi.bundle.js";
import { codexWire } from "./codex-wire";
import type { WireFailure } from "./codex-wire";

export type TurnRunnerOptions = {
  auth: ProviderAuth;
  /** NSH's `fetch` in the Host; the scripted Codex backend in tests. */
  fetch?: typeof globalThis.fetch;
  /**
   * The stream watchdog: no byte for this long ends the turn as `stalled`. Codex sends a keep-alive
   * about every 5 s, and NSH Android's own read timeout is 60 s, so the default sits between them.
   */
  stallTimeoutMs?: number;
};

export const DEFAULT_STALL_TIMEOUT_MS = 30_000;

/** The models pi-ai 1.7.0 knows for the ChatGPT Codex backend, by id. */
export const CODEX_MODELS: readonly string[] = Object.keys(OPENAI_CODEX_MODELS);

/** A Codex model as the model sheet shows it, and how much Conversation it can take (for the token banner). */
export type CodexModel = { id: string; name: string; contextWindow: number };

/** Every Codex model, newest first (pi-ai lists them oldest first). */
export const CODEX_MODEL_LIST: readonly CodexModel[] = Object.values(OPENAI_CODEX_MODELS)
  .map((m) => ({ id: m.id, name: typeof m.name === "string" ? m.name : m.id, contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : 0 }))
  .reverse();

/**
 * Pi needs a key to build a request and reads the ChatGPT account id out of it. It gets this stand-in;
 * the real token is put on the request by the wire (codex-wire.ts), so it never passes through Pi.
 */
const PI_PLACEHOLDER_KEY = [{ alg: "none" }, { "https://api.openai.com/auth": { chatgpt_account_id: "morph0" } }]
  .map((part) => btoa(JSON.stringify(part)).replace(/=+$/, ""))
  .concat("placeholder")
  .join(".");

/**
 * What a user's message is in a Conversation's history: a Conversation sends back the user's messages
 * and each turn's `TurnOutcome.messages`, in order, as `TurnRequest.messages`.
 */
export function userMessage(input: UserInput, at: number = Date.now(), attachments: readonly AttachmentRef[] = []): Json {
  const text = input.text === "" && attachments.length > 0 ? "(no message text)" : input.text;
  const content: Json[] = [{ type: "text", text }];
  if (input.crash) content.push({ type: "text", text: `Crash report (JSON):\n${JSON.stringify(input.crash)}` });
  if (attachments.length > 0) content.push({ type: "text", text: attachmentNote(attachments) });
  return { role: "user", content, timestamp: at };
}

/** Files named in one note; the rest are counted. */
const NOTE_MAX_FILES = 10;

/**
 * The stopgap until the model can read attachments (C2's model messages replace it): one bounded line naming
 * the files sent with the message. Metadata only, never their contents.
 */
export function attachmentNote(refs: readonly AttachmentRef[]): string {
  const shown = refs.slice(0, NOTE_MAX_FILES).map((r) => `${r.displayName.slice(0, 120)} (${r.mimeType}, ${formatBytes(r.sizeBytes)})`);
  const more = refs.length > NOTE_MAX_FILES ? `; and ${refs.length - NOTE_MAX_FILES} more` : "";
  return `[Morph0 Host] Attached: ${shown.join("; ")}${more}. Their contents are not available to you yet.`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const stalled = (): TurnError => ({ kind: "stalled", message: `No reply from ChatGPT for ${Math.round(stallTimeoutMs / 1000)} s` });

  return {
    async run(request: TurnRequest, onEvent: (event: TurnEvent) => void): Promise<TurnOutcome> {
      const messages: Json[] = [];
      let usage: Usage | null = null;
      let ended = false;
      const finish = (status: TurnOutcome["status"], error: TurnError | null): TurnOutcome => {
        const outcome: TurnOutcome = { status, messages, error, usage };
        if (!ended) {
          ended = true;
          onEvent({ type: "turn_end", outcome });
        }
        return outcome;
      };
      onEvent({ type: "turn_start" });
      if (request.signal?.aborted) return finish("aborted", null);

      const model = OPENAI_CODEX_MODELS[request.choice.model];
      if (!model) return finish("failed", { kind: "provider", message: `Unknown model ${request.choice.model}`, retryable: false });

      // Signed out (or the store failed): say so before Pi builds anything.
      try {
        await options.auth.getApiKey();
      } catch (error) {
        return finish("failed", authFailure(error));
      }
      if (request.signal?.aborted) return finish("aborted", null);

      const wire = codexWire({ auth: options.auth, fetch: options.fetch ?? globalThis.fetch, stallTimeoutMs });
      const agent = new Agent({
        initialState: {
          systemPrompt: request.systemPrompt,
          model,
          thinkingLevel: request.choice.effort,
          tools: [...request.tools],
          messages: [...request.messages],
        },
        streamFn: (m, context, streamOptions) =>
          // Pi never retries: 401 is the wire's, 429 usage_limit_reached is final, the rest is the user's call.
          codexStreamSimple(m, context, { ...streamOptions, fetch: wire.fetch, maxRetries: 0, transport: "sse" }),
        getApiKey: () => PI_PLACEHOLDER_KEY,
        transport: "sse",
        toolExecution: "sequential",
      });

      let visible = false;
      /** The turn's last assistant message: how it ended. */
      let last: { stopReason: string; errorMessage?: string } | null = null;
      agent.subscribe((event) => {
        switch (event.type) {
          case "message_start":
            if (event.message.role === "assistant") visible = false;
            break;
          case "message_update": {
            const e = event.assistantMessageEvent;
            if (e.type === "thinking_start" && !visible) onEvent({ type: "reasoning" });
            else if (e.type === "thinking_delta") onEvent({ type: "thinking_delta", delta: e.delta });
            else if (e.type === "text_delta") {
              visible = true;
              onEvent({ type: "text_delta", delta: e.delta });
            } else if (e.type === "toolcall_start") visible = true;
            break;
          }
          case "message_end": {
            const message = event.message;
            if (message.role !== "assistant" && message.role !== "toolResult") break;
            messages.push(message as unknown as Json);
            if (message.role === "assistant") {
              last = message;
              const u = message.usage;
              if (u && u.totalTokens > 0) {
                usage = { inputTokens: u.input + u.cacheRead + u.cacheWrite, outputTokens: u.output, totalTokens: u.totalTokens };
                onEvent({ type: "usage", usage });
              }
            }
            break;
          }
          case "tool_execution_start":
            onEvent({ type: "tool_start", toolCallId: event.toolCallId, name: event.toolName, args: (event.args ?? null) as Json });
            break;
          case "tool_execution_end": {
            const result = event.result as { content?: { type: string; text?: string }[]; details?: unknown } | undefined;
            const text = (result?.content ?? []).flatMap((c) => (c.type === "text" && c.text !== undefined ? [c.text] : [])).join("\n");
            onEvent({ type: "tool_end", toolCallId: event.toolCallId, name: event.toolName, isError: event.isError, text, details: (result?.details ?? null) as Json });
            break;
          }
        }
      });

      const stop = () => agent.abort();
      request.signal?.addEventListener("abort", stop, { once: true });
      try {
        await agent.prompt(userMessage(request.input, Date.now(), request.attachments));
      } catch (error) {
        last = { stopReason: "error", errorMessage: errorMessage(error) };
      } finally {
        request.signal?.removeEventListener("abort", stop);
      }

      const ending: { stopReason: string; errorMessage?: string } | null = last;
      // A Stop that came after the model's last word leaves a finished turn finished.
      if (request.signal?.aborted && ending?.stopReason !== "stop") return finish("aborted", null);
      if (!ending || ending.stopReason === "error" || ending.stopReason === "aborted") {
        return finish("failed", failureOf(wire.failure(), ending?.errorMessage ?? "The reply failed", stalled));
      }
      return finish("completed", null);
    },
  };
}

function failureOf(wire: WireFailure | null, piMessage: string, stalled: () => TurnError): TurnError {
  switch (wire?.kind) {
    case "stalled":
      return stalled();
    case "auth":
      return authFailure(wire.error);
    case "unauthorized":
      return { kind: "sign_in_again", message: "ChatGPT rejected the session twice" };
    case "http":
      return httpFailure(wire.status, wire.body, piMessage);
    case "network":
      return { kind: "provider", message: wire.message, retryable: true };
    default:
      // A failure inside the stream (response.failed, a cut connection): worth another try.
      return { kind: "provider", message: piMessage, retryable: true };
  }
}

/** Only a permanent AuthError means "Sign in again"; anything else (a transient refresh, the store) is worth a retry. */
function authFailure(error: unknown): TurnError {
  if (error instanceof AuthError && error.permanent) return { kind: "sign_in_again", message: error.message };
  return { kind: "provider", message: errorMessage(error), retryable: true };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function httpFailure(status: number, text: string, piMessage: string): TurnError {
  let error: { type?: string; code?: string; message?: string; resets_at?: unknown; resets_in_seconds?: unknown } = {};
  try {
    error = JSON.parse(text)?.error ?? {};
  } catch {
    // Not JSON: Pi's message says what there is.
  }
  if (status === 429 && (error.type === "usage_limit_reached" || error.code === "usage_limit_reached")) {
    const resetsAt =
      typeof error.resets_at === "number"
        ? error.resets_at * 1000
        : typeof error.resets_in_seconds === "number"
          ? Date.now() + error.resets_in_seconds * 1000
          : null;
    return { kind: "usage_limit", message: error.message ?? "You've reached your ChatGPT usage limit", resetsAt };
  }
  return { kind: "provider", message: error.message ? `HTTP ${status}: ${error.message}` : piMessage, retryable: status === 429 || status >= 500 };
}
