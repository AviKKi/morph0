// The turn-runner seam: one Agent turn (Pi `Agent` over Codex SSE) and the UI event stream it emits
// (spec "Turn runner"; #12, #18).
import type { AttachmentRef } from "./attachments";
import type { CrashReport } from "./runtime";
import type { Json } from "./json";
import type { AgentTool } from "./tools";

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";
/** A Conversation's model and reasoning effort. */
export type ModelChoice = { model: string; effort: ReasoningEffort };
export const DEFAULT_EFFORT: ReasoningEffort = "medium";

/**
 * What the user sent: text, the crash card "Ask Agent to fix" attaches, and the ids of the files committed
 * with it (absent means none, as in every entry logged before attachments). With attachments, `text` may be "".
 */
export type UserInput = { text: string; crash?: CrashReport; attachmentIds?: readonly string[] };

/**
 * What a model can take, as Morph0 has verified it on the endpoint it uses (spec §6.3): whether images
 * may be sent at all, how a tool result's images reach it, and its context window in tokens.
 */
export type ModelCapabilities = {
  vision: boolean;
  /** `native`: inside the tool result; `user_message`: a synthetic user message after the batch; `none`: never. */
  toolResultImages: "native" | "user_message" | "none";
  contextWindow: number | null;
};

export type Usage = { inputTokens: number; outputTokens: number; totalTokens: number };

/** Why a turn failed, and what the UI does about it. */
export type TurnError =
  /** Auth is permanently gone (second 401, revoked refresh token): the reply ends with "Sign in again". */
  | { kind: "sign_in_again"; message: string }
  /** 429 `usage_limit_reached`: never retried. `resetsAt` (ms since epoch) when the body gave one. */
  | { kind: "usage_limit"; message: string; resetsAt: number | null }
  /** No SSE event (not even a keep-alive) for the watchdog's time. Retryable. */
  | { kind: "stalled"; message: string }
  /** Anything else from the provider or the network. */
  | { kind: "provider"; message: string; retryable: boolean }
  /** The Conversation's history alone no longer fits the model's context: nothing was sent. Never retried. */
  | { kind: "context_limit"; message: string };

export type TurnStatus = "completed" | "aborted" | "failed";

export type TurnOutcome = {
  status: TurnStatus;
  /**
   * The messages this turn added (assistant messages with their output items verbatim, tool results),
   * for the Conversation to append and send back next turn. An aborted turn keeps its partial message.
   */
  messages: Json[];
  error: TurnError | null;
  /**
   * The last model call's token counts. Its input is the whole Conversation so far, so this is what the
   * token display and the ~80%-of-context banner read (summing calls would count history twice).
   */
  usage: Usage | null;
};

/**
 * The UI event stream of one turn, in order: `turn_start` first, `turn_end` last, exactly once each.
 * - `reasoning`: the model is reasoning and nothing visible has arrived yet ("reasoning…"; the first
 *   summary can take 8–10 s at high effort).
 * - `thinking_delta`: reasoning summary text (the collapsible thinking).
 * - `text_delta`: reply text, markdown.
 * - `tool_start` / `tool_end`: one tool call, once its arguments are complete; then its result.
 */
export type TurnEvent =
  | { type: "turn_start" }
  | { type: "reasoning" }
  | { type: "thinking_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_start"; toolCallId: string; name: string; args: Json }
  | { type: "tool_end"; toolCallId: string; name: string; isError: boolean; text: string; details: Json }
  | { type: "usage"; usage: Usage }
  | { type: "turn_end"; outcome: TurnOutcome };

export type TurnRequest = {
  /** The Conversation's messages so far (from earlier `TurnOutcome.messages`), sent back verbatim. */
  messages: readonly Json[];
  input: UserInput;
  /** The committed files of `input` (its `attachmentIds`), references and metadata only. */
  attachments?: readonly AttachmentRef[];
  /**
   * The current user message as the context projection built it (manifest, bounded previews, image blocks).
   * Without it, the runner builds the plain text message from `input` and `attachments`.
   */
  prompt?: Json;
  choice: ModelChoice;
  systemPrompt: string;
  tools: readonly AgentTool[];
  /** Stop: the turn settles at once as `aborted`. */
  signal?: AbortSignal;
};

/**
 * Runs one Agent turn: the model's reply, every tool call it makes, until it stops.
 *
 * - 401 → `ProviderAuth.refresh()` once → resend; a second 401 (or a permanent refresh failure)
 *   fails with `sign_in_again`.
 * - 429 `usage_limit_reached` fails with `usage_limit` and its reset time; never retried.
 * - A stream silent for the watchdog's time fails with `stalled`.
 * - Abort settles immediately with `aborted`.
 * `run` never rejects: every ending is a `TurnOutcome`, also sent as `turn_end`.
 */
export interface TurnRunner {
  run(request: TurnRequest, onEvent: (event: TurnEvent) => void): Promise<TurnOutcome>;
}
