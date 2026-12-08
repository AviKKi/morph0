import { AuthError } from "../auth";
import type { ProviderAuth } from "../auth";
import type { Json, JsonObject } from "../json";
import type { TurnRunnerSetup, TurnRunnerWorld } from "../contract/turn-runner";
import type { TurnError, TurnEvent, TurnOutcome, TurnRequest, TurnRunner, Usage } from "../turn";
import { CODEX_URL, parseSse, scriptedCodex } from "./scripted-codex";

const MAX_ROUNDS = 25;

/**
 * A TurnRunner without Pi: it speaks the Codex Responses SSE protocol itself, over any `fetch` (the
 * scripted one in tests), with the real runner's rules: 401 → refresh once → resend, 429
 * usage_limit_reached, stream watchdog, immediate abort. Its messages are plain JSON, not Pi's.
 */
export class FakeTurnRunner implements TurnRunner {
  constructor(private readonly options: { fetch: typeof globalThis.fetch; auth: ProviderAuth; stallTimeoutMs?: number }) {}

  async run(request: TurnRequest, onEvent: (event: TurnEvent) => void): Promise<TurnOutcome> {
    const messages: Json[] = [];
    let usage: Usage | null = null;
    const finish = (status: TurnOutcome["status"], error: TurnError | null): TurnOutcome => {
      const outcome = { status, messages, error, usage };
      onEvent({ type: "turn_end", outcome });
      return outcome;
    };
    onEvent({ type: "turn_start" });
    const input: Json[] = [...(request.messages as Json[]), { role: "user", content: request.input.text }];
    let refreshed = false;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (request.signal?.aborted) return finish("aborted", null);
      let key: string;
      try {
        key = await this.options.auth.getApiKey();
      } catch (e) {
        return finish("failed", authFailure(e));
      }
      if (request.signal?.aborted) return finish("aborted", null);
      // One controller ends the request on Stop or on silence; the watchdog runs from the request on.
      const watchdog = new Watchdog(this.stallMs);
      const abortRequest = () => watchdog.controller.abort();
      request.signal?.addEventListener("abort", abortRequest, { once: true });
      const body = {
        model: request.choice.model,
        instructions: request.systemPrompt,
        input,
        tools: request.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters as Json })),
        reasoning: { effort: request.choice.effort, summary: "auto" },
        store: false,
        stream: true,
        include: ["reasoning.encrypted_content"],
      };
      let response: Response;
      try {
        response = await this.options.fetch(CODEX_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify(body),
          signal: watchdog.controller.signal,
        });
      } catch (e) {
        watchdog.stop();
        request.signal?.removeEventListener("abort", abortRequest);
        if (request.signal?.aborted) return finish("aborted", null);
        if (watchdog.fired) return finish("failed", this.stalled());
        return finish("failed", { kind: "provider", message: errorMessage(e), retryable: true });
      }

      if (response.status === 401) {
        watchdog.stop();
        request.signal?.removeEventListener("abort", abortRequest);
        if (refreshed) return finish("failed", { kind: "sign_in_again", message: "ChatGPT rejected the session twice" });
        refreshed = true;
        try {
          await this.options.auth.refresh();
        } catch (e) {
          return finish("failed", authFailure(e));
        }
        round--;
        continue;
      }
      if (!response.ok) {
        watchdog.stop();
        request.signal?.removeEventListener("abort", abortRequest);
        return finish("failed", httpFailure(response.status, await response.text().catch(() => "")));
      }

      const turn = await this.readStream(response, watchdog, request.signal, onEvent);
      request.signal?.removeEventListener("abort", abortRequest);
      if (turn.items.length > 0 || turn.partialText !== "") {
        messages.push({ role: "assistant", items: turn.items, ...(turn.ended === "completed" ? {} : { partialText: turn.partialText }) });
      }
      if (turn.usage) {
        usage = turn.usage;
        onEvent({ type: "usage", usage });
      }
      if (turn.ended === "aborted") return finish("aborted", null);
      if (turn.ended === "stalled") return finish("failed", this.stalled());
      if (turn.ended === "error") return finish("failed", { kind: "provider", message: turn.error, retryable: true });

      input.push(...turn.items);
      const calls = turn.items.filter((item) => (item as JsonObject).type === "function_call") as JsonObject[];
      if (calls.length === 0) return finish("completed", null);
      for (const call of calls) {
        const result = await this.runTool(request, call, onEvent);
        if (request.signal?.aborted) return finish("aborted", null);
        const output = { type: "function_call_output", call_id: call.call_id as string, output: result.text };
        messages.push({ role: "toolResult", ...output, isError: result.isError });
        input.push(output);
      }
    }
    return finish("failed", { kind: "provider", message: `stopped after ${MAX_ROUNDS} model calls`, retryable: false });
  }

  private get stallMs() {
    return this.options.stallTimeoutMs ?? 60_000;
  }

  private stalled(): TurnError {
    return { kind: "stalled", message: `No reply from ChatGPT for ${this.stallMs / 1000} s` };
  }

  private async readStream(response: Response, watchdog: Watchdog, signal: AbortSignal | undefined, onEvent: (e: TurnEvent) => void) {
    const items: Json[] = [];
    let usage: Usage | null = null;
    let partialText = "";
    let visible = false;
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let ended: "completed" | "aborted" | "stalled" | "error" | null = null;
    let error = "";
    try {
      while (ended === null) {
        const { done, value } = await reader.read();
        watchdog.arm();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const cut = buffer.lastIndexOf("\n\n");
        if (cut === -1) continue;
        const events = parseSse(buffer.slice(0, cut + 2));
        buffer = buffer.slice(cut + 2);
        for (const { data } of events) {
          switch (data.type) {
            case "response.output_item.added":
              if (data.item?.type === "reasoning" && !visible) onEvent({ type: "reasoning" });
              break;
            case "response.reasoning_summary_text.delta":
              onEvent({ type: "thinking_delta", delta: data.delta });
              break;
            case "response.output_text.delta":
              visible = true;
              partialText += data.delta;
              onEvent({ type: "text_delta", delta: data.delta });
              break;
            case "response.output_item.done":
              items.push(data.item);
              break;
            case "response.completed": {
              const u = data.response?.usage;
              if (u) usage = { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, totalTokens: u.total_tokens ?? 0 };
              ended = "completed";
              break;
            }
            case "response.failed":
              ended = "error";
              error = data.response?.error?.message ?? "The response failed";
              break;
          }
        }
      }
      if (ended === null) {
        ended = "error";
        error = "The stream ended before the response completed";
      }
    } catch (e) {
      ended = signal?.aborted ? "aborted" : watchdog.fired ? "stalled" : "error";
      error = errorMessage(e);
    } finally {
      watchdog.stop();
      reader.cancel().catch(() => {});
    }
    return { items, usage, partialText, ended, error };
  }

  private async runTool(request: TurnRequest, call: JsonObject, onEvent: (e: TurnEvent) => void) {
    const toolCallId = String(call.call_id);
    const name = String(call.name);
    let args: Json = {};
    try {
      args = JSON.parse(String(call.arguments)) as Json;
    } catch {
      // Reported by the tool lookup below as invalid arguments.
    }
    onEvent({ type: "tool_start", toolCallId, name, args });
    const tool = request.tools.find((t) => t.name === name);
    let text: string;
    let details: Json = null;
    let isError = false;
    try {
      if (!tool) throw new Error(`Tool ${name} not found`);
      const result = await tool.execute(toolCallId, args, request.signal);
      text = result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
      details = result.details;
    } catch (e) {
      text = errorMessage(e);
      isError = true;
    }
    onEvent({ type: "tool_end", toolCallId, name, isError, text, details });
    return { text, isError };
  }
}

/** Aborts its controller when `arm` isn't called again within `ms`. Armed from construction. */
class Watchdog {
  readonly controller = new AbortController();
  fired = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly ms: number) {
    this.arm();
  }

  arm() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.fired = true;
      this.controller.abort();
    }, this.ms);
  }

  stop() {
    clearTimeout(this.timer);
  }
}

/** The TurnRunner contract's world over a FakeTurnRunner and the scripted Codex backend. */
export function fakeTurnRunnerWorld(setup: TurnRunnerSetup): TurnRunnerWorld {
  const codex = scriptedCodex(setup.replies);
  return { runner: new FakeTurnRunner({ fetch: codex.fetch, auth: setup.auth, stallTimeoutMs: setup.stallTimeoutMs }), requests: codex.requests };
}

function authFailure(e: unknown): TurnError {
  if (e instanceof AuthError && !e.permanent) return { kind: "provider", message: e.message, retryable: true };
  return { kind: "sign_in_again", message: errorMessage(e) };
}

function httpFailure(status: number, text: string): TurnError {
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: report the status alone.
  }
  const error = body?.error ?? {};
  if (status === 429 && (error.type === "usage_limit_reached" || error.code === "usage_limit_reached")) {
    const resetsAt = typeof error.resets_at === "number" ? error.resets_at * 1000 : null;
    return { kind: "usage_limit", message: error.message ?? "Usage limit reached", resetsAt };
  }
  return { kind: "provider", message: `HTTP ${status}${error.message ? `: ${error.message}` : ""}`, retryable: status === 429 || status >= 500 };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
