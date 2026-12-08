// The turn runner (#23): one Agent turn on Pi's `Agent` (pi-agent-core 1.7.0) and pi-ai's Codex Responses
// API over SSE, unpatched, as the #17/#18 spikes ran them on NSH. Morph0 adds what Pi leaves out: the
// session (ProviderAuth, 401 → refresh once → resend), a stream watchdog, an abort that settles at once,
// and the UI event stream (TurnEvent) with its "reasoning…" state.
import "./shims";
import { AuthError } from "@morph0/contracts";
import type { Json, ModelCapabilities, ProviderAuth, TurnError, TurnEvent, TurnOutcome, TurnRequest, TurnRunner, Usage } from "@morph0/contracts";
import { Agent, codexStreamSimple, OPENAI_CODEX_MODELS } from "../pi/pi.bundle.js";
import type { PiModel } from "../pi/pi.bundle.js";
import { codexWire } from "./codex-wire";
import type { WireFailure } from "./codex-wire";
import { DEFAULT_BUDGET, formatBytes, persistableMessage, projectToolImages, promptMessage, utf8Bytes } from "./context";
import type { ContextBudget } from "./context";
import { modelCapabilities } from "./models";

export type TurnRunnerOptions = {
  auth: ProviderAuth;
  /** NSH's `fetch` in the Host; the scripted Codex backend in tests. */
  fetch?: typeof globalThis.fetch;
  /**
   * The stream watchdog: no byte for this long ends the turn as `stalled`. Codex sends a keep-alive
   * about every 5 s, and NSH Android's own read timeout is 60 s, so the default sits between them.
   */
  stallTimeoutMs?: number;
  /** What each model may be sent; the verified flag (src/models.ts) by default. Tests and the live smoke override it. */
  capabilities?: (model: string) => ModelCapabilities;
  /** The projection's budgets (request bytes, tool-result images); the defaults otherwise. */
  budget?: Partial<ContextBudget>;
  /** Each request's size and image count, as sent (diagnostics: never its content). */
  onRequest?: (stats: { bytes: number; inputImages: number }) => void;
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

export function createTurnRunner(options: TurnRunnerOptions): TurnRunner {
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const stalled = (): TurnError => ({ kind: "stalled", message: `No reply from ChatGPT for ${Math.round(stallTimeoutMs / 1000)} s` });

  const budget: ContextBudget = { ...DEFAULT_BUDGET, ...options.budget };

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

      const listed = OPENAI_CODEX_MODELS[request.choice.model];
      if (!listed) return finish("failed", { kind: "provider", message: `Unknown model ${request.choice.model}`, retryable: false });
      const caps = (options.capabilities ?? modelCapabilities)(request.choice.model);
      // A model not verified for images is a text-only model to Pi too: its own downgrade is a second guard.
      const model: PiModel = caps.vision ? listed : { ...listed, input: ["text"] };

      // Signed out (or the store failed): say so before Pi builds anything.
      try {
        await options.auth.getApiKey();
      } catch (error) {
        return finish("failed", authFailure(error));
      }
      if (request.signal?.aborted) return finish("aborted", null);

      const wire = codexWire({ auth: options.auth, fetch: options.fetch ?? globalThis.fetch, stallTimeoutMs });
      /** A request over the byte budget: failed before it was sent. */
      let tooLarge: { bytes: number } | null = null;
      const onPayload = (body: unknown) => {
        const json = JSON.stringify(body);
        const bytes = utf8Bytes(json);
        options.onRequest?.({ bytes, inputImages: json.split('"type":"input_image"').length - 1 });
        if (bytes > budget.maxRequestBytes) {
          tooLarge = { bytes };
          throw new Error("The request is too large to send");
        }
        return undefined;
      };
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
          codexStreamSimple(m, context, { ...streamOptions, fetch: wire.fetch, maxRetries: 0, transport: "sse", onPayload }),
        getApiKey: () => PI_PLACEHOLDER_KEY,
        transport: "sse",
        toolExecution: "sequential",
        // Each request: this turn's tool-result images within budget, in the form the model takes.
        transformContext: (messages) => projectToolImages(messages, caps, budget),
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
            // The Conversation keeps no image bytes: a tool result's images become a reference.
            messages.push(persistableMessage(message as unknown as Json));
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
        await agent.prompt(request.prompt ?? promptMessage(request.input, Date.now(), request.attachments ?? [], caps, budget));
      } catch (error) {
        last = { stopReason: "error", errorMessage: errorMessage(error) };
      } finally {
        request.signal?.removeEventListener("abort", stop);
      }

      const ending: { stopReason: string; errorMessage?: string } | null = last;
      // A Stop that came after the model's last word leaves a finished turn finished.
      if (request.signal?.aborted && ending?.stopReason !== "stop") return finish("aborted", null);
      const large = tooLarge as { bytes: number } | null;
      if (large) {
        const message = `The request with attachments is too large to send (${formatBytes(large.bytes)}; the limit is ${formatBytes(budget.maxRequestBytes)}). Ask for fewer pages or images at once.`;
        return finish("failed", { kind: "provider", message, retryable: false });
      }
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
