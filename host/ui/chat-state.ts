// One Conversation in the Host UI (#23, #24): the rows the chat shows and the turn in flight. The turn
// runner's events go into each reply row's own signals, so the list keeps its rows and a streaming reply
// updates its text in place. Every user message and every turn's messages go to the ConversationStore as
// they happen, so a Conversation reopened after a restart (`openChat`) shows them and sends them back.
// A turn in flight is marked in the store and keeps the shell's foreground service on (#26); one whose
// process died is offered again as "Continue?" when its Conversation is reopened.
import { DEFAULT_EFFORT, UNTITLED } from "@morph0/contracts";
import type {
  ConversationEntry, ConversationMeta, ConversationStore, Json, ModelChoice, TurnError, TurnEvent, TurnOutcome, TurnRunner, UserInput,
} from "@morph0/contracts";
import { signal } from "nsh";
import type { Signal } from "nsh";
import type { Working } from "./working";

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
  /** The process died mid-turn (#26): "Continue?" runs it again from the saved Conversation. */
  | { kind: "interrupted" }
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
  /** The Conversation's id; null until the first message creates it. */
  id: () => string | null;
  /** The Conversation's title ("New conversation" until its first message). */
  title: () => string;
  rows: () => readonly ChatRow[];
  /** A turn is in flight. */
  busy: () => boolean;
  /** Sends the user's message and runs a turn. Ignored while busy or when the text is blank. */
  send(text: string): void;
  /** Stop: ends the turn in flight at once. */
  stop(): void;
  /** Runs the last failed turn again (stalled, network, server errors), or the interrupted one ("Continue?"). */
  retry(): void;
  /** Resolves once everything sent so far is written to the ConversationStore. */
  saved(): Promise<void>;
  /** Shows a new title (the Conversation was renamed). */
  retitle(title: string): void;
};

/** The Agent's side of a chat: the turn runner, and what a user's message is in a Conversation's history. */
export type AgentDeps = { runner: TurnRunner; userMessage: (input: UserInput, at?: number) => Json };

/** What a chat needs: the Agent, where its Conversation is kept, and the turn service to hold while a turn runs. */
export type ChatDeps = AgentDeps & { conversations: ConversationStore; working?: Working };

/** Row ids are unique across chats, so a list that shows another chat never mistakes one row for another. */
let nextRow = 0;
const rowId = (prefix: string) => `${prefix}${nextRow++}`;

/** A Conversation saved earlier, opened again: its rows as they ended, ready for the next message. */
export async function openChat(deps: ChatDeps, id: string): Promise<Chat> {
  const [meta, entries] = await Promise.all([deps.conversations.get(id), deps.conversations.read(id)]);
  return createChat(deps, { meta, entries });
}

/** A new Conversation (created in the store with its first message), or `restored` one. */
export function createChat(deps: ChatDeps, restored?: { meta: ConversationMeta; entries: readonly ConversationEntry[] }): Chat {
  const { conversations } = deps;
  const interrupted = restored ? wasInterrupted(restored.meta, restored.entries) : null;
  const rows = signal<readonly ChatRow[]>(restored ? [...rowsOf(restored.entries), ...(interrupted ? [interruptedReply()] : [])] : []);
  const busy = signal(false);
  const id = signal<string | null>(restored?.meta.id ?? null);
  const title = signal(restored?.meta.title ?? UNTITLED);
  let choice: ModelChoice = restored?.meta.choice ?? DEFAULT_CHOICE;
  /** The Conversation's log as it is in the store: what the next turn sends back, verbatim. */
  const entries: ConversationEntry[] = restored ? [...restored.entries] : [];
  let inFlight: AbortController | null = null;
  /** The last turn's input while that turn failed or was interrupted, and whether Retry (or "Continue?") may run it again. */
  let unanswered: { input: UserInput; retryable: boolean } | null = interrupted && { input: interrupted, retryable: true };

  /** Writes run in order, after the Conversation exists; a failed write never stops the chat. */
  let writes: Promise<void> = Promise.resolve();
  let created: Promise<string | null> | null = restored ? Promise.resolve(restored.meta.id) : null;
  function ensureCreated(): Promise<string | null> {
    created ??= conversations.create().then(
      (meta) => {
        id.set(meta.id);
        choice = meta.choice;
        return meta.id;
      },
      (error) => {
        console.warn(`Couldn't save the Conversation: ${messageOf(error)}`);
        return null;
      },
    );
    return created;
  }
  /** Queues a write to the Conversation, once it exists; `what` names it in the warning when it fails. */
  function write(what: string, op: (at: string) => Promise<void>) {
    writes = writes.then(async () => {
      const at = await ensureCreated();
      if (at === null) return;
      try {
        await op(at);
      } catch (error) {
        console.warn(`Couldn't save ${what} of Conversation ${at}: ${messageOf(error)}`);
      }
    });
  }
  function save(added: ConversationEntry[]) {
    entries.push(...added);
    write("messages", async (at) => {
      await conversations.append(at, added);
      if (title() === UNTITLED) title.set((await conversations.get(at)).title);
    });
  }

  /** Marks the Conversation's turn in flight, after the writes before it, so a restart can tell it was cut off. */
  function mark(inFlight: boolean) {
    write("the turn state", (at) => conversations.setTurnInFlight(at, inFlight));
  }

  /** Runs a turn for the user's message at `entries[at]`, sending back everything before it. */
  async function run(at: number) {
    const input = (entries[at] as Extract<ConversationEntry, { type: "user" }>).input;
    const reply = newReply();
    rows.update((r) => [...r, reply]);
    busy.set(true);
    const working = deps.working?.begin();
    mark(true);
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
      // A new Conversation takes its choice from the store (the last one made) before its first turn.
      await ensureCreated();
      const messages = entries.slice(0, at).map((e) => historyOf(e, deps));
      outcome = await deps.runner.run({ messages, input, choice, systemPrompt: SYSTEM_PROMPT, tools: [], signal: controller.signal }, onEvent);
    } catch (error) {
      // TurnRunner.run never rejects; this keeps the chat usable if one ever did.
      outcome = { status: "failed", messages: [], error: { kind: "provider", message: messageOf(error), retryable: true }, usage: null };
    }
    // A failed turn's messages are dropped (Retry asks again); its user message stays in the Conversation.
    if (outcome.status !== "failed") save(outcome.messages.map((message): ConversationEntry => ({ type: "message", message, at: Date.now() })));
    else unanswered = { input, retryable: outcome.error !== null && retryableError(outcome.error) };
    mark(false);
    reply.ending.set(endingOf(outcome));
    reply.phase.set("done");
    if (inFlight === controller) inFlight = null;
    busy.set(false);
    working?.();
  }

  return {
    id,
    title,
    rows,
    busy,
    send(text) {
      const trimmed = text.trim();
      if (trimmed === "" || busy()) return;
      rows.update((r) => [...r, { kind: "user", id: rowId("u"), text: trimmed }]);
      // Asked something else instead of Retry: the unanswered message stays part of the Conversation.
      unanswered = null;
      save([{ type: "user", input: { text: trimmed }, at: Date.now() }]);
      void run(entries.length - 1);
    },
    stop() {
      inFlight?.abort();
    },
    retry() {
      if (!unanswered?.retryable || busy()) return;
      unanswered = null;
      // The failed reply goes; the user's message stays and is answered again.
      const last = rows()[rows().length - 1];
      if (last?.kind === "reply") rows.update((r) => r.slice(0, -1));
      void run(entries.length - 1);
    },
    saved: () => writes,
    retitle: (next) => title.set(next),
  };
}

/** A log entry as the model is sent it: the user's message as the runner makes it, turn messages verbatim. */
function historyOf(entry: ConversationEntry, agent: AgentDeps): Json {
  return entry.type === "user" ? agent.userMessage(entry.input, entry.at) : entry.message;
}

function newReply(): ReplyRow {
  return { kind: "reply", id: rowId("r"), phase: signal<ReplyPhase>("waiting"), thinking: signal(""), text: signal(""), ending: signal<ReplyEnding | null>(null) };
}

/**
 * The input of the turn the process died in, if it did: the store still says a turn is in flight, and the
 * log ends with the user's message (the turn's messages are saved only once it ends).
 */
function wasInterrupted(meta: ConversationMeta, entries: readonly ConversationEntry[]): UserInput | null {
  const last = entries[entries.length - 1];
  return meta.turnInFlight && last?.type === "user" ? last.input : null;
}

/** The reply a turn cut off by the process dying never got: "Continue?". */
function interruptedReply(): ReplyRow {
  const reply = newReply();
  reply.phase.set("done");
  reply.ending.set({ kind: "interrupted" });
  return reply;
}

/** A saved Conversation's rows: each user message, and one finished reply for the messages its turn added. */
function rowsOf(entries: readonly ConversationEntry[]): ChatRow[] {
  const rows: ChatRow[] = [];
  let reply: { text: string[]; stopped: boolean } | null = null;
  const flush = () => {
    if (!reply) return;
    rows.push({
      kind: "reply",
      id: rowId("r"),
      phase: signal<ReplyPhase>("done"),
      thinking: signal(""),
      text: signal(reply.text.join("\n\n")),
      ending: signal<ReplyEnding | null>(reply.stopped ? { kind: "stopped" } : null),
    });
    reply = null;
  };
  for (const entry of entries) {
    if (entry.type === "user") {
      flush();
      rows.push({ kind: "user", id: rowId("u"), text: entry.input.text });
      continue;
    }
    reply ??= { text: [], stopped: false };
    const message = entry.message as { role?: string; content?: { type?: string; text?: string }[]; stopReason?: string } | null;
    if (message?.role !== "assistant") continue;
    const text = (message.content ?? []).flatMap((c) => (c.type === "text" && typeof c.text === "string" && c.text !== "" ? [c.text] : [])).join("");
    if (text !== "") reply.text.push(text);
    reply.stopped = message.stopReason === "aborted";
  }
  flush();
  return rows;
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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

/**
 * The chat card's Conversation, and every chat made or opened this run. A message from home starts a new
 * Conversation; one opened from the drawer resumes, as its chat from earlier in this run when there is one
 * (its turn may still be running and its last writes still queued), else read back from the store.
 */
export type Chats = {
  current: () => Chat | null;
  start(text: string): Chat;
  /** Opens a Conversation; when another open was asked for meanwhile, that one stays current. */
  resume(id: string): Promise<Chat>;
  /** A Conversation was renamed: its chat shows the new title. */
  renamed(id: string, title: string): void;
  /** Stops and drops the chat of a Conversation about to be deleted. */
  forget(id: string): void;
};

export function createChats(deps: ChatDeps): Chats {
  const current = signal<Chat | null>(null);
  let chats: Chat[] = [];
  let latest = 0;
  const of = (id: string) => chats.find((c) => c.id() === id);
  return {
    current,
    start(text) {
      latest++;
      const chat = createChat(deps);
      chat.send(text);
      chats.push(chat);
      current.set(chat);
      return chat;
    },
    async resume(id) {
      const request = ++latest;
      let chat = of(id);
      if (!chat) {
        const opened = await openChat(deps, id);
        // Another open of the same Conversation may have finished first.
        chat = of(id) ?? opened;
        if (chat === opened) chats.push(opened);
      }
      if (request === latest) current.set(chat);
      return chat;
    },
    renamed(id, title) {
      of(id)?.retitle(title);
    },
    forget(id) {
      for (const chat of chats) if (chat.id() === id) chat.stop();
      chats = chats.filter((c) => c.id() !== id);
      if (current()?.id() === id) current.set(null);
    },
  };
}
