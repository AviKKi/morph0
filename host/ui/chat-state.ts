// One in-memory Conversation in the Host UI (#23): the rows the chat shows and the turn in flight. The turn
// runner's events go into each reply row's own signals, so the list keeps its rows and a streaming reply
// updates its text in place. Persistence is the conversations component's (a later ticket).
import { DEFAULT_EFFORT } from "@morph0/contracts";
import type { Json, ModelChoice, TurnError, TurnEvent, TurnOutcome, TurnRunner, UserInput } from "@morph0/contracts";
import { signal } from "nsh";
import type { Signal } from "nsh";

/** The default until the model sheet and per-Conversation choice arrive: the newest Codex model, effort medium. */
export const DEFAULT_CHOICE: ModelChoice = { model: "gpt-6.2-sol", effort: DEFAULT_EFFORT };

/** Short Pi-style instructions until agent-tools brings the Agent's own. */
export const SYSTEM_PROMPT = [
  "You are the assistant inside Morph0, an Android app. You chat with its user on their phone.",
  "Answer clearly and concisely in Markdown. Use code blocks for code, tables where they help, and LaTeX ($…$, $$…$$) for math.",
].join("\n");

/**
 * Where a reply is:
 * - `waiting`: sent, nothing back yet;
 * - `reasoning`: the model is reasoning and nothing visible has arrived ("reasoning…");
 * - `streaming`: visible text is arriving;
 * - `done`: the turn ended (see `ending`).
 */
export type ReplyPhase = "waiting" | "reasoning" | "streaming" | "done";

/** How a reply ended, when not simply complete. */
export type ReplyEnding =
  | { kind: "stopped" }
  | { kind: "sign_in_again" }
  | { kind: "usage_limit"; resetsAt: number | null }
  | { kind: "failed"; message: string; retryable: boolean };

export type UserRow = { kind: "user"; id: string; text: string };

export type ReplyRow = {
  kind: "reply";
  id: string;
  phase: Signal<ReplyPhase>;
  /** The reasoning summary so far. */
  thinking: Signal<string>;
  /** The reply's Markdown so far. */
  text: Signal<string>;
  ending: Signal<ReplyEnding | null>;
};

export type ChatRow = UserRow | ReplyRow;

export type Chat = {
  rows: () => readonly ChatRow[];
  /** A turn is in flight. */
  busy: () => boolean;
  /** Sends the user's message and runs a turn. Ignored while busy or when the text is blank. */
  send(text: string): void;
  /** Stop: ends the turn in flight at once. */
  stop(): void;
  /** Runs the last failed turn again (stalled, network, server errors). */
  retry(): void;
};

export function createChat(options: { runner: TurnRunner; userMessage: (input: UserInput) => Json; choice?: () => ModelChoice; systemPrompt?: string }): Chat {
  const rows = signal<readonly ChatRow[]>([]);
  const busy = signal(false);
  /** What the next turn sends back: each kept turn's user message and its messages, verbatim. */
  const history: Json[] = [];
  let next = 0;
  let inFlight: AbortController | null = null;
  /** The input of the last turn, while it failed and can run again. */
  let retryable: UserInput | null = null;

  function newReply(): ReplyRow {
    return { kind: "reply", id: `r${next++}`, phase: signal<ReplyPhase>("waiting"), thinking: signal(""), text: signal(""), ending: signal<ReplyEnding | null>(null) };
  }

  async function run(input: UserInput) {
    const reply = newReply();
    rows.update((r) => [...r, reply]);
    busy.set(true);
    retryable = null;
    const controller = (inFlight = new AbortController());
    const onEvent = (event: TurnEvent) => {
      switch (event.type) {
        case "reasoning":
          if (reply.phase() === "waiting") reply.phase.set("reasoning");
          break;
        case "thinking_delta":
          reply.thinking.update((t) => t + event.delta);
          break;
        case "text_delta":
          if (reply.phase() !== "streaming") reply.phase.set("streaming");
          reply.text.update((t) => t + event.delta);
          break;
      }
    };
    let outcome: TurnOutcome;
    try {
      outcome = await options.runner.run(
        { messages: [...history], input, choice: options.choice?.() ?? DEFAULT_CHOICE, systemPrompt: options.systemPrompt ?? SYSTEM_PROMPT, tools: [], signal: controller.signal },
        onEvent,
      );
    } catch (error) {
      // TurnRunner.run never rejects; this keeps the chat usable if one ever did.
      outcome = { status: "failed", messages: [], error: { kind: "provider", message: error instanceof Error ? error.message : String(error), retryable: true }, usage: null };
    }
    if (outcome.status !== "failed") history.push(options.userMessage(input), ...outcome.messages);
    else if (outcome.error && retryableError(outcome.error)) retryable = input;
    reply.ending.set(endingOf(outcome));
    reply.phase.set("done");
    if (inFlight === controller) inFlight = null;
    busy.set(false);
  }

  return {
    rows,
    busy,
    send(text) {
      const trimmed = text.trim();
      if (trimmed === "" || busy()) return;
      rows.update((r) => [...r, { kind: "user", id: `u${next++}`, text: trimmed }]);
      void run({ text: trimmed });
    },
    stop() {
      inFlight?.abort();
    },
    retry() {
      const input = retryable;
      if (!input || busy()) return;
      // The failed reply goes; the user's message stays and is answered again.
      const last = rows()[rows().length - 1];
      if (last?.kind === "reply") rows.update((r) => r.slice(0, -1));
      void run(input);
    },
  };
}

function retryableError(error: TurnError) {
  return error.kind === "stalled" || (error.kind === "provider" && error.retryable);
}

function endingOf(outcome: TurnOutcome): ReplyEnding | null {
  if (outcome.status === "aborted") return { kind: "stopped" };
  if (outcome.status === "completed" || !outcome.error) return null;
  const error = outcome.error;
  switch (error.kind) {
    case "sign_in_again":
      return { kind: "sign_in_again" };
    case "usage_limit":
      return { kind: "usage_limit", resetsAt: error.resetsAt };
    case "stalled":
      return { kind: "failed", message: error.message, retryable: true };
    case "provider":
      return { kind: "failed", message: error.message, retryable: error.retryable };
  }
}

/** "resets at 9:00 AM" / "resets on Thu 9:00 AM", in the phone's locale; null when the reset time is unknown. */
export function formatReset(resetsAt: number | null, now: number = Date.now()): string | null {
  if (resetsAt === null) return null;
  const at = new Date(resetsAt);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const sameDay = new Date(now).toDateString() === at.toDateString();
  return sameDay ? `resets at ${time}` : `resets ${at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}, ${time}`;
}
