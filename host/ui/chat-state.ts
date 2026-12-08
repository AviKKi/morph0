// One Conversation in the Host UI (#23, #24): the rows the chat shows and the turn in flight. The turn
// runner's events go into each reply row's own signals, so the list keeps its rows and a streaming reply
// updates its text in place. Every user message and every turn's messages go to the ConversationStore as
// they happen, so a Conversation reopened after a restart (`openChat`) shows them and sends them back.
// A turn in flight is marked in the store and keeps the shell's foreground service on (#26); one whose
// process died is offered again as "Continue?" when its Conversation is reopened.
// The chat's controls (#25): Regenerate and edit-and-resend truncate the Conversation and ask again; the
// model and effort are the Conversation's own; token use is the last model call's.
// The Agent's tools (#30) come per turn from `AgentDeps.tools`; each call shows as a one-line tool card,
// and the Mini Apps a turn created or changed as Mini App cards once it ends.
// The fix loop (#32): a turn that changed files without running them ends with the Host running the
// Draft (`TurnTools.autoRun`), shown as a tool card and kept in the Conversation as a Host note the Agent
// reads next turn. "Ask Agent to fix" attaches a crash report to a new chat's composer; nothing is sent
// until the user sends it, with a note of their own or none.
// Attachments (C1): files picked into the composer import in Kotlin (`ChatDeps.attachments`) and show their
// progress; a send waits for none, commits the ready ones to the Conversation, and logs their references
// with the user's message. Edit-and-resend and regenerate reuse those references.
// Context projection (C2): each turn's model messages are built from the log (`projectTurn`): the current
// message's attachments get a manifest and bounded previews, older ones references. The log never changes.
// Artifacts (C3): the files a turn's execute_python published show as artifact cards once it ends, rebuilt
// from the logged tool results when the Conversation is reopened. A cut (edit-and-resend, regenerate) drops
// the snapshots only the cut replies referred to (`ChatDeps.artifacts`).
import { autoRunningCard, doneCard, runningCard } from "@morph0/agent-tools";
import type { ArtifactCardRef, AutoRun, ToolCard } from "@morph0/agent-tools";
import { ARTIFACT_ID, DEFAULT_EFFORT, UNTITLED } from "@morph0/contracts";
import type {
  AgentTool, Artifacts, AttachmentMime, AttachmentRef, Attachments, ConversationEntry, ConversationHistory, ConversationMeta, ConversationStore, CrashReport, Json, ModelCapabilities, ModelChoice, TurnError, TurnEvent, TurnOutcome, TurnRunner, Usage, UserInput, PendingAttachment,
} from "@morph0/contracts";
import { signal } from "nsh";
import type { Signal } from "nsh";
import { projectTurn } from "../context";
import { contextWindowOf, isNearlyFull, MODELS } from "./models";
import type { Working } from "./working";

/** What a Conversation gets before any choice was made: the newest Codex model, effort medium. */
export const DEFAULT_CHOICE: ModelChoice = { model: MODELS[0].id, effort: DEFAULT_EFFORT };

/** The instructions of a chat without the Agent's tools (`AgentDeps.tools` brings the Agent's own). */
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

/**
 * A user's message; `at` is its place in the Conversation's log (what edit-and-resend cuts at). `crash` is
 * the crash card "Ask Agent to fix" attached to it, `attachments` the files sent with it.
 */
export type UserRow = { kind: "user"; id: string; text: string; at: number; crash: CrashReport | null; attachments: readonly AttachmentRef[] };

/** What a message with a crash card and no words of the user's says. */
export const FIX_CRASH_TEXT = "Fix this crash.";

/** One tool call of a reply: its one-line card, running until its result comes. */
export type ToolRow = { id: string; card: Signal<ToolCard>; running: Signal<boolean> };

export type ReplyRow = {
  kind: "reply";
  id: string;
  phase: Signal<ReplyPhase>;
  /** The reasoning summary so far. */
  thinking: Signal<string>;
  /** The summary is shown: open while the reply comes, collapsed once it ends; the user toggles it. */
  thinkingOpen: Signal<boolean>;
  /** The reply's Markdown so far. */
  text: Signal<string>;
  ending: Signal<ReplyEnding | null>;
  /** The reply's tool calls, in order. */
  tools: Signal<readonly ToolRow[]>;
  /** The Mini Apps the reply created or changed: a Mini App card each, once the turn has ended. */
  apps: Signal<readonly string[]>;
  /** The files the reply's Python runs published: an artifact card each (the last per path), once the turn has ended. */
  artifacts: Signal<readonly ArtifactCardRef[]>;
};

export type ChatRow = UserRow | ReplyRow;

export type LiveConversationHistory = ConversationHistory & { running: boolean; interrupted: boolean };


export type Chat = {
  /** The Conversation's id; null until the first message creates it. */
  id: () => string | null;
  /** The Conversation's title ("New conversation" until its first message). */
  title: () => string;
  rows: () => readonly ChatRow[];
  /** A turn is in flight. */
  busy: () => boolean;
  history(): LiveConversationHistory;
  /**
   * Sends the user's message, with the attached crash card and the ready files if there are any, and runs a
   * turn. Ignored unless `sendable(text)`. Failed files stay in the composer.
   */
  send(text: string): void;
  /** Whether `send(text)` would send: not busy, no file still importing, and text, a crash card or a ready file. */
  sendable(text: string): boolean;
  /** The crash card waiting in the composer ("Ask Agent to fix"): sent with the next message. */
  attachment: () => CrashReport | null;
  /** Attaches a crash card to the next message, or (null) removes it. */
  attach(crash: CrashReport | null): void;
  /** The files waiting in the composer (the attachment manager), in the order they were added. */
  files: () => readonly PendingAttachment[];
  /** Adds files to the composer; one already there (same id) is ignored. */
  addFiles(files: readonly PendingAttachment[]): void;
  /** Removes one file from the composer, dropping its staged copy. */
  removeFile(id: string): void;
  /** Files can be attached (there is a picker). */
  canAttach(): boolean;
  /** Opens the system picker and adds what was picked. */
  pickFiles(): Promise<void>;
  /** Imports a failed file again. */
  retryFile(id: string): Promise<void>;
  /** Why the last send or pick didn't go through (the files are back in the composer), or null. */
  composerError: () => string | null;
  /** Stop: ends the turn in flight at once. */
  stop(): void;
  /** Runs the last failed turn again (stalled, network, server errors), or the interrupted one ("Continue?"). */
  retry(): void;
  /** Replaces the last reply: drops it from the Conversation and asks the last message again. Ignored while busy. */
  regenerate(): void;
  /**
   * Edit-and-resend: the user message `rowId` becomes `text`, everything after it is dropped (from the chat
   * and the Conversation) and it is asked again. Ignored (false) while busy, when the text is blank, or
   * when there is no such message.
   */
  edit(rowId: string, text: string): boolean;
  /** The Conversation's model and effort. */
  choice: () => ModelChoice;
  /** Changes the Conversation's model and effort; it becomes the choice new Conversations start with. */
  setChoice(choice: ModelChoice): void;
  /** The Mini App the Conversation is linked to, if any. */
  app: () => string | null;
  /** The last model call's token use: how much of the context window the Conversation fills. */
  usage: () => Usage | null;
  /** The chosen model's context window in tokens, or null when unknown. */
  contextWindow: () => number | null;
  /** Past ~80% of the context window: the chat suggests a new Conversation. */
  nearlyFull: () => boolean;
  /** Resolves once everything sent so far is written to the ConversationStore. */
  saved(): Promise<void>;
  /** Shows a new title (the Conversation was renamed). */
  retitle(title: string): void;
};

/** One turn's tools and instructions. `done` runs when the turn has ended (it releases the edit locks). */
export type TurnTools = {
  tools: readonly AgentTool[];
  systemPrompt: string;
  done(): void;
  /** The Mini Apps the turn changed after their last run_draft: the turn-end auto-run runs these (#32). */
  unrun?(): string[];
  /** The turn-end auto-run: each `unrun` Mini App's Draft run as run_draft would, one result each. */
  autoRun?(signal?: AbortSignal): Promise<AutoRun[]>;
};

/** The mark on a Host note: a user-role message the Host adds to the Conversation (the auto-run's result). */
export const HOST_NOTE = "morph0HostNote";

/**
 * The Agent's side of a chat: the turn runner and the tools a turn of a Conversation gets (none, and the
 * short prompt, without it). The model messages come from the context projection (host/context.ts).
 */
export type AgentDeps = {
  runner: TurnRunner;
  /** `app`: the Mini App the Conversation was opened for ("Edit with chat", #31), whose context the turn starts with; `model`: the turn's model. */
  tools?: (conversationId: string, app: string | null, model: string) => TurnTools | Promise<TurnTools>;
  /** What each model may be sent; the verified flag (turn-runner's `modelCapabilities`) by default. */
  capabilities?: (model: string) => ModelCapabilities;
};

/**
 * What a chat needs: the Agent, where its Conversation is kept, the turn service to hold while a turn runs,
 * where attached files go (without it, the composer takes none), and the generated files a cut may drop.
 */
export type ChatDeps = AgentDeps & { conversations: ConversationStore; working?: Working; attachments?: Attachments; artifacts?: Pick<Artifacts, "pruneUnreferenced"> };

/** Row ids are unique across chats, so a list that shows another chat never mistakes one row for another. */
let nextRow = 0;
const rowId = (prefix: string) => `${prefix}${nextRow++}`;

/** A Conversation saved earlier, opened again: its rows as they ended, ready for the next message. */
export async function openChat(deps: ChatDeps, id: string): Promise<Chat> {
  const [meta, entries] = await Promise.all([deps.conversations.get(id), deps.conversations.read(id)]);
  return createChat(deps, { meta, entries });
}

/**
 * A new Conversation (created in the store with its first message, linked to `options.app`), or `restored`
 * one.
 */
export function createChat(deps: ChatDeps, restored?: { meta: ConversationMeta; entries: readonly ConversationEntry[] }, options: { app?: string | null } = {}): Chat {
  const { conversations } = deps;
  const interrupted = restored ? wasInterrupted(restored.meta, restored.entries) : null;
  const rows = signal<readonly ChatRow[]>(restored ? [...rowsOf(restored.entries), ...(interrupted ? [interruptedReply()] : [])] : []);
  const busy = signal(false);
  const failed = signal(restored?.meta.history?.failed ?? false);
  const historyApp = signal(restored?.meta.history?.app ?? null);
  const wasCutOff = signal(interrupted !== null);
  const id = signal<string | null>(restored?.meta.id ?? null);
  const title = signal(restored?.meta.title ?? UNTITLED);
  const app = restored?.meta.app ?? options.app ?? null;
  const choice = signal<ModelChoice>(restored?.meta.choice ?? DEFAULT_CHOICE);
  /** The user chose a model: a Conversation still being created gets that choice, not the last one. */
  let chosen = false;
  const usage = signal<Usage | null>(restored ? usageOf(restored.entries) : null);
  const attachment = signal<CrashReport | null>(null);
  const files = signal<readonly PendingAttachment[]>([]);
  const composerError = signal<string | null>(null);
  let picking = false;
  // Imports report here; a file no longer in this composer is someone else's (or removed).
  deps.attachments?.onState((file) => {
    if (files().some((f) => f.id === file.id)) files.set(files().map((f) => (f.id === file.id ? file : f)));
  });
  /** The Conversation's log as it is in the store: what the next turn sends back, verbatim. */
  const entries: ConversationEntry[] = restored ? [...restored.entries] : [];
  let inFlight: AbortController | null = null;
  /** The last turn's input while that turn failed or was interrupted, and whether Retry (or "Continue?") may run it again. */
  let unanswered: { input: UserInput; retryable: boolean } | null = interrupted && { input: interrupted, retryable: true };

  /** Writes run in order, after the Conversation exists; a failed write never stops the chat. */
  let writes: Promise<void> = Promise.resolve();
  /** The last cut's writes (its truncation and snapshot prune): a turn starts after them, so none of its own files goes. */
  let cutDone: Promise<void> = Promise.resolve();
  let created: Promise<string | null> | null = restored ? Promise.resolve(restored.meta.id) : null;
  function ensureCreated(): Promise<string | null> {
    created ??= conversations.create({ app }).then(
      async (meta) => {
        id.set(meta.id);
        if (!chosen) choice.set(meta.choice);
        else {
          try {
            await conversations.setChoice(meta.id, choice());
          } catch (error) {
            console.warn(`Couldn't save the model choice of Conversation ${meta.id}: ${messageOf(error)}`);
          }
        }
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
  function write(what: string, op: (conversation: string) => Promise<void>) {
    writes = writes.then(async () => {
      const conversation = await ensureCreated();
      if (conversation === null) return;
      try {
        await op(conversation);
      } catch (error) {
        console.warn(`Couldn't save ${what} of Conversation ${conversation}: ${messageOf(error)}`);
      }
    });
  }
  function save(added: ConversationEntry[]) {
    entries.push(...added);
    write("messages", async (conversation) => {
      await conversations.append(conversation, added);
      if (title() === UNTITLED) title.set((await conversations.get(conversation)).title);
    });
  }

  // A new Conversation shows the choice it will start with (the last one made) before its first message.
  if (!restored) {
    conversations.lastChoice().then(
      (last) => {
        if (!chosen && created === null) choice.set(last);
      },
      () => {},
    );
  }

  /**
   * Drops the Conversation from its log entry `at` on, in the chat and the store, and the rows from
   * `fromRow`. Token use goes back to what's left.
   */
  function cut(at: number, fromRow: number) {
    unanswered = null;
    rows.update((r) => r.slice(0, fromRow));
    entries.length = at;
    usage.set(usageOf(entries));
    write("the truncation", (conversation) => conversations.truncate(conversation, at));
    // The snapshots only the dropped replies referred to go; Kotlin keeps those still in the log.
    const pruneArtifacts = deps.artifacts;
    if (pruneArtifacts) {
      const keep = artifactIdsOf(entries);
      write("the generated files", async (conversation) => void (await pruneArtifacts.pruneUnreferenced(conversation, keep)));
    }
    cutDone = writes;
  }

  /** Marks the Conversation's turn in flight, after the writes before it, so a restart can tell it was cut off. */
  function mark(inFlight: boolean, history?: ConversationHistory) {
    write("the turn state", (conversation) => conversations.setTurnInFlight(conversation, inFlight, history));
  }

  /** Runs a turn for the user's message at `entries[at]`, sending back everything before it. */
  async function run(at: number) {
    const { input, attachments } = entries[at] as Extract<ConversationEntry, { type: "user" }>;
    const reply = newReply();
    rows.update((r) => [...r, reply]);
    busy.set(true);
    wasCutOff.set(false);
    const working = deps.working?.begin();
    mark(true);
    const controller = (inFlight = new AbortController());
    const calls = new Map<string, { row: ToolRow; args: Json }>();
    let draftRunFailed = false;
    /** Text after a tool call starts a new paragraph: it comes from the model's next message. */
    let afterTool = false;
    const onEvent = (event: TurnEvent) => {
      switch (event.type) {
        case "usage":
          usage.set(event.usage);
          break;
        case "tool_start": {
          const row: ToolRow = { id: rowId("t"), card: signal(runningCard(event.name, event.args)), running: signal(true) };
          calls.set(event.toolCallId, { row, args: event.args });
          reply.tools.update((t) => [...t, row]);
          afterTool = true;
          break;
        }
        case "tool_end": {
          const call = calls.get(event.toolCallId);
          if (!call) break;
          const card = doneCard(event.name, call.args, event);
          if (event.name === "run_draft") draftRunFailed = card.problem;
          call.row.card.set(card);
          call.row.running.set(false);
          break;
        }
        case "reasoning":
          if (reply.phase() === "waiting") reply.phase.set("reasoning");
          break;
        case "thinking_delta":
          reply.thinking.update((t) => t + event.delta);
          break;
        case "text_delta": {
          if (reply.phase() !== "streaming") reply.phase.set("streaming");
          const gap = afterTool && reply.text() !== "" ? "\n\n" : "";
          afterTool = false;
          reply.text.update((t) => t + gap + event.delta);
          break;
        }
      }
    };
    let outcome: TurnOutcome;
    let turn: TurnTools | null = null;
    let autoRuns: AutoRun[] = [];
    try {
      // A new Conversation takes its choice from the store (the last one made) before its first turn.
      // The edit locks' owner: the Conversation, or (it couldn't be saved) a name for this turn alone.
      const conversation = (await ensureCreated()) ?? `unsaved-${rowId("c")}`;
      await cutDone;
      const model = choice().model;
      turn = (await deps.tools?.(conversation, app, model)) ?? null;
      const systemPrompt = turn?.systemPrompt ?? SYSTEM_PROMPT;
      const tools = turn?.tools ?? [];
      const projection = await projectTurn({
        entries: entries.slice(0, at + 1), at, model, conversationId: conversation.startsWith("unsaved-") ? null : conversation,
        attachments: deps.attachments, systemPrompt, tools, ...(deps.capabilities ? { capabilities: deps.capabilities(model) } : {}),
      });
      // Over the context window: nothing is sent; the reply says to start a new Conversation.
      if (!projection.ok) outcome = { status: "failed", messages: [], error: projection.error, usage: null };
      else {
        outcome = await deps.runner.run({ messages: projection.history, prompt: projection.prompt, input, ...(attachments?.length ? { attachments } : {}), choice: choice(), systemPrompt, tools, signal: controller.signal }, onEvent);
      }
      // Files changed and never run: the Host runs them now, before the turn lets go of its Mini Apps.
      const unrun = turn?.unrun?.() ?? [];
      if (outcome.status === "completed" && turn?.autoRun && unrun.length > 0) {
        autoRuns = await autoRun(unrun, turn.autoRun, reply, controller.signal);
      }
    } catch (error) {
      // TurnRunner.run never rejects; this keeps the chat usable if one ever did.
      outcome = { status: "failed", messages: [], error: { kind: "provider", message: messageOf(error), retryable: true }, usage: null };
    } finally {
      turn?.done();
    }
    // A tool still running when the turn ended (Stop) never finishes.
    for (const { row } of calls.values()) row.running.set(false);
    reply.apps.set(appsOf(reply.tools().map((t) => t.card())));
    reply.artifacts.set(artifactsOf(reply.tools().map((t) => t.card())));
    // A failed turn's messages are dropped (Retry asks again); its user message stays in the Conversation.
    if (outcome.status !== "failed") {
      save([
        ...outcome.messages.map((message): ConversationEntry => ({ type: "message", message, at: Date.now() })),
        ...autoRuns.map((run): ConversationEntry => ({ type: "message", message: hostNote(run), at: Date.now() })),
      ]);
    }
    else unanswered = { input, retryable: outcome.error !== null && retryableError(outcome.error) };
    const autoRunResult = autoRuns[autoRuns.length - 1];
    historyApp.set(app ?? relatedApp(rows()));
    failed.set(outcome.status === "failed" || (autoRunResult ? autoRunResult.isError : draftRunFailed));
    mark(false, { app: historyApp(), failed: failed() });
    // A failed turn's messages aren't kept, so neither is its token use.
    usage.set(outcome.status === "failed" ? usageOf(entries) : (outcome.usage ?? usage()));
    reply.ending.set(endingOf(outcome));
    reply.phase.set("done");
    reply.thinkingOpen.set(false);
    if (inFlight === controller) inFlight = null;
    busy.set(false);
    working?.();
  }

  return {
    id,
    title,
    rows,
    busy,
    history: () => ({ app: app ?? relatedApp(rows()) ?? historyApp(), failed: failed(), running: busy(), interrupted: wasCutOff() }),
    send(text) {
      if (!sendable(text)) return;
      const trimmed = text.trim();
      const crash = attachment();
      const ready = files().filter((f) => f.state === "ready");
      // Asked something else instead of Retry: the unanswered message stays part of the Conversation.
      unanswered = null;
      attachment.set(null);
      composerError.set(null);
      // Failed files aren't sent: they stay, for Retry or removal.
      files.set(files().filter((f) => f.state === "failed"));
      const message = trimmed === "" && crash ? FIX_CRASH_TEXT : trimmed;
      if (ready.length === 0) ask(message, crash);
      else void askWithFiles(message, crash, ready);
    },
    sendable,
    attachment,
    attach(crash) {
      attachment.set(crash);
    },
    files,
    addFiles,
    removeFile(fileId) {
      if (!files().some((f) => f.id === fileId)) return;
      files.set(files().filter((f) => f.id !== fileId));
      deps.attachments?.discard([fileId]).catch((error) => console.warn(`Couldn't drop an attachment: ${messageOf(error)}`));
    },
    canAttach: () => deps.attachments !== undefined,
    async pickFiles() {
      if (!deps.attachments || picking) return;
      picking = true;
      try {
        const waiting = files().filter((f) => f.state !== "failed");
        const picked = await deps.attachments.pick({ conversationId: id(), pendingBytes: waiting.reduce((sum, f) => sum + f.sizeBytes, 0), pendingCount: waiting.length });
        composerError.set(null);
        addFiles(picked);
      } catch (error) {
        composerError.set("Couldn't open the file picker.");
        console.warn(`The file picker failed: ${messageOf(error)}`);
      } finally {
        picking = false;
      }
    },
    async retryFile(fileId) {
      if (!deps.attachments || !files().some((f) => f.id === fileId && f.state === "failed")) return;
      try {
        const file = await deps.attachments.retry(fileId);
        files.set(files().map((f) => (f.id === fileId && f.state === "failed" ? file : f)));
      } catch (error) {
        composerError.set("That file is no longer available. Pick it again.");
        console.warn(`Couldn't retry an attachment: ${messageOf(error)}`);
      }
    },
    composerError,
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
    regenerate() {
      if (busy()) return;
      const at = lastIndex(entries, (e) => e.type === "user");
      const row = lastIndex(rows(), (r) => r.kind === "user");
      if (at < 0 || row < 0) return;
      cut(at + 1, row + 1);
      void run(at);
    },
    edit(rowId, text) {
      const trimmed = text.trim();
      if (busy()) return false;
      const row = rows().findIndex((r) => r.id === rowId);
      const edited = rows()[row];
      if (edited?.kind !== "user" || (trimmed === "" && edited.attachments.length === 0)) return false;
      cut(edited.at, row);
      // A crash card and the committed files stay with their message (no second commit).
      ask(trimmed, edited.crash, edited.attachments);
      return true;
    },
    choice,
    setChoice(next) {
      choice.set({ ...next });
      chosen = true;
      // Not yet asked to exist: creating it saves this choice. Being created: saved once it is (queued).
      if (created === null) return;
      write("the model choice", (conversation) => conversations.setChoice(conversation, next));
    },
    app: () => app,
    usage,
    contextWindow: () => contextWindowOf(choice().model),
    nearlyFull: () => isNearlyFull(usage(), contextWindowOf(choice().model)),
    saved: () => writes,
    retitle: (next) => title.set(next),
  };

  function sendable(text: string): boolean {
    if (busy()) return false;
    const pending = files();
    if (pending.some((f) => f.state === "importing")) return false;
    return text.trim() !== "" || attachment() !== null || pending.some((f) => f.state === "ready");
  }

  function addFiles(added: readonly PendingAttachment[]) {
    const known = new Set(files().map((f) => f.id));
    const fresh = added.filter((f) => !known.has(f.id) && known.add(f.id));
    if (fresh.length > 0) files.set([...files(), ...fresh]);
  }

  /** Adds the user's message to the chat and the Conversation, and answers it. `refs`: files already committed. */
  function ask(text: string, crash: CrashReport | null = null, refs: readonly AttachmentRef[] = []) {
    rows.update((r) => [...r, { kind: "user", id: rowId("u"), text, at: entries.length, crash, attachments: refs }]);
    save([userEntry(text, crash, refs)]);
    void run(entries.length - 1);
  }

  /**
   * A message with files: shown at once, then the files are committed to the Conversation (created first if
   * new). Only then is it logged and answered. A refused commit takes the message back and returns the
   * files and the crash card to the composer, with why.
   */
  async function askWithFiles(text: string, crash: CrashReport | null, ready: readonly PendingAttachment[]) {
    const shown = ready.map((f): AttachmentRef => ({
      id: f.id, conversationId: "", displayName: f.displayName, mimeType: f.mimeType as AttachmentMime, sizeBytes: f.sizeBytes,
      sha256: f.sha256 ?? "", workspacePath: "", ...(f.metadata && { metadata: f.metadata }), state: "ready",
    }));
    const row: UserRow = { kind: "user", id: rowId("u"), text, at: entries.length, crash, attachments: shown };
    rows.update((r) => [...r, row]);
    busy.set(true);
    const conversation = await ensureCreated();
    let refused: string | null = conversation === null ? "Couldn't save the Conversation, so the files weren't sent." : null;
    let refs: AttachmentRef[] = [];
    if (conversation !== null) {
      try {
        const result = await deps.attachments!.commit(conversation, ready.map((f) => f.id));
        if (result.ok) refs = result.refs;
        else refused = result.message;
      } catch (error) {
        refused = "Couldn't attach the files.";
        console.warn(`Couldn't commit attachments: ${messageOf(error)}`);
      }
    }
    if (refused !== null) {
      rows.update((r) => r.filter((x) => x !== row));
      files.set([...ready, ...files()]);
      if (crash) attachment.set(crash);
      composerError.set(refused);
      busy.set(false);
      return;
    }
    rows.update((r) => r.map((x) => (x === row ? { ...row, attachments: refs } : x)));
    save([userEntry(text, crash, refs)]);
    void run(entries.length - 1);
  }
}

/**
 * The turn-end auto-run (#32): a running card per Mini App to run, then each one's result as run_draft's
 * card ("Ran the Draft at the end of the turn: …").
 */
async function autoRun(apps: readonly string[], run: (signal: AbortSignal) => Promise<AutoRun[]>, reply: ReplyRow, abort: AbortSignal): Promise<AutoRun[]> {
  const rows = new Map<string, ToolRow>();
  for (const app of apps) {
    const row: ToolRow = { id: rowId("t"), card: signal(autoRunningCard(app)), running: signal(true) };
    rows.set(app, row);
    reply.tools.update((t) => [...t, row]);
  }
  let runs: AutoRun[] = [];
  try {
    runs = await run(abort);
  } catch (error) {
    console.warn(`The turn-end run failed: ${messageOf(error)}`);
  }
  for (const done of runs) {
    const row = rows.get(done.app);
    if (!row) continue;
    row.card.set(doneCard("run_draft", { app: done.app }, done));
    row.running.set(false);
  }
  // A Mini App that wasn't run after all (its Draft was discarded) loses its card.
  const ran = new Set(runs.map((r) => r.app));
  reply.tools.update((t) => t.filter((row) => ![...rows.entries()].some(([app, r]) => r === row && !ran.has(app))));
  return runs;
}

/** An auto-run as the Conversation keeps it: a Host note the Agent reads next turn, and the chat shows as a card. */
function hostNote(run: AutoRun): Json {
  const text = `[Morph0 Host] Your last turn changed files of ${run.app} without running them, so the Host ran its Draft when the turn ended:\n${run.text}`;
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now(), [HOST_NOTE]: { kind: "auto_run", app: run.app, isError: run.isError, details: run.details } };
}

function lastIndex<T>(items: readonly T[], match: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (match(items[i])) return i;
  return -1;
}

/** A user message's log entry; without files, as before attachments. */
function userEntry(text: string, crash: CrashReport | null, refs: readonly AttachmentRef[]): ConversationEntry {
  const input: UserInput = { text, ...(crash && { crash }) };
  if (refs.length === 0) return { type: "user", input, at: Date.now() };
  return { type: "user", input: { ...input, attachmentIds: refs.map((r) => r.id) }, attachments: refs, at: Date.now() };
}

function newReply(): ReplyRow {
  return replyRow("waiting", "", null);
}

type SavedAssistant = {
  role?: string;
  content?: { type?: string; text?: string; thinking?: string }[];
  stopReason?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
};

/** A saved Conversation's token use: its last model call's, as the turn runner reports it (TurnOutcome.usage). */
function usageOf(entries: readonly ConversationEntry[]): Usage | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const message = entry.message as SavedAssistant | null;
    const u = message?.role === "assistant" ? message.usage : undefined;
    if (!u || !u.totalTokens) continue;
    const n = (x: number | undefined) => (typeof x === "number" ? x : 0);
    return { inputTokens: n(u.input) + n(u.cacheRead) + n(u.cacheWrite), outputTokens: n(u.output), totalTokens: u.totalTokens };
  }
  return null;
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

/** A reply row; a saved one (`done`) shows its thinking collapsed, a new one open. */
function replyRow(phase: ReplyPhase, text: string, ending: ReplyEnding | null, tools: ToolCard[] = [], thinking = ""): ReplyRow {
  return {
    kind: "reply",
    id: rowId("r"),
    phase: signal<ReplyPhase>(phase),
    thinking: signal(thinking),
    thinkingOpen: signal(phase !== "done"),
    text: signal(text),
    ending: signal<ReplyEnding | null>(ending),
    tools: signal<readonly ToolRow[]>(tools.map((card) => ({ id: rowId("t"), card: signal(card), running: signal(false) }))),
    apps: signal<readonly string[]>(appsOf(tools)),
    artifacts: signal<readonly ArtifactCardRef[]>(artifactsOf(tools)),
  };
}

/** The files tool cards published: the last of each path, in the order paths first appeared. */
export function artifactsOf(cards: readonly ToolCard[]): ArtifactCardRef[] {
  const byPath = new Map<string, ArtifactCardRef>();
  for (const card of cards) for (const ref of card.artifacts ?? []) byPath.set(ref.path, ref);
  return [...byPath.values()];
}

/** The artifact ids a Conversation's log refers to: its execute_python results' outputs. */
export function artifactIdsOf(entries: readonly ConversationEntry[]): string[] {
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as StoredMessage | null;
    if (message?.role !== "toolResult" || message.toolName !== "execute_python") continue;
    const outputs = (message.details as { outputs?: unknown } | null | undefined)?.outputs;
    if (!Array.isArray(outputs)) continue;
    for (const o of outputs) {
      const id = (o as { artifactId?: unknown } | null)?.artifactId;
      if (typeof id === "string" && ARTIFACT_ID.test(id)) ids.push(id);
    }
  }
  return ids;
}

/** The Mini Apps tool cards name, each once, in order. */
function appsOf(cards: readonly ToolCard[]): string[] {
  const apps: string[] = [];
  for (const card of cards) if (card.app !== null && !apps.includes(card.app)) apps.push(card.app);
  return apps;
}

/** The last Mini App mentioned by a reply's tools, for conversations without an explicit app. */
function relatedApp(rows: readonly ChatRow[]): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.kind !== "reply") continue;
    const apps = row.apps();
    if (apps.length > 0) return apps[apps.length - 1];
  }
  return null;
}

type StoredMessage = {
  role?: string;
  content?: { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: Json }[];
  stopReason?: string;
  toolCallId?: string;
  toolName?: string;
  details?: Json;
  isError?: boolean;
  [HOST_NOTE]?: { kind?: string; app?: string; isError?: boolean; details?: Json };
};

/** A saved Conversation's rows: each user message, and one finished reply for the messages its turn added. */
function rowsOf(entries: readonly ConversationEntry[]): ChatRow[] {
  const rows: ChatRow[] = [];
  let reply: { text: string[]; thinking: string[]; stopped: boolean; tools: ToolCard[]; calls: Map<string, Json> } | null = null;
  const flush = () => {
    if (!reply) return;
    rows.push(replyRow("done", reply.text.join("\n\n"), reply.stopped ? { kind: "stopped" } : null, reply.tools, reply.thinking.join("\n\n")));
    reply = null;
  };
  entries.forEach((entry, at) => {
    if (entry.type === "user") {
      flush();
      rows.push({ kind: "user", id: rowId("u"), text: entry.input.text, at, crash: entry.input.crash ?? null, attachments: entry.attachments ?? [] });
      return;
    }
    reply ??= { text: [], thinking: [], stopped: false, tools: [], calls: new Map() };
    const message = entry.message as StoredMessage | null;
    const note = message?.[HOST_NOTE];
    if (message?.role === "user" && note?.kind === "auto_run") {
      reply.tools.push(doneCard("run_draft", { app: note.app ?? null }, { isError: note.isError === true, text: "", details: note.details ?? null }));
      return;
    }
    if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
      const text = (message.content ?? []).flatMap((c) => (c.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n");
      const args = reply.calls.get(message.toolCallId) ?? null;
      reply.tools.push(doneCard(message.toolName ?? "", args, { isError: message.isError === true, text, details: message.details ?? null }));
      return;
    }
    if (message?.role !== "assistant") return;
    const content = message.content ?? [];
    for (const c of content) if (c.type === "toolCall" && typeof c.id === "string") reply.calls.set(c.id, c.arguments ?? null);
    const text = content.flatMap((c) => (c.type === "text" && typeof c.text === "string" && c.text !== "" ? [c.text] : [])).join("");
    if (text !== "") reply.text.push(text);
    const thinking = content.flatMap((c) => (c.type === "thinking" && typeof c.thinking === "string" && c.thinking !== "" ? [c.thinking] : [])).join("\n\n");
    if (thinking !== "") reply.thinking.push(thinking);
    reply.stopped = message.stopReason === "aborted";
  });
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
    case "context_limit":
      return { kind: "failed", message: error.message, retryable: false };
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
  history(id: string): LiveConversationHistory | undefined;
  start(text: string): Chat;
  /**
   * An empty new Conversation, linked to `app` (the nearly-full banner's "New Conversation"), with `crash`
   * attached to its composer ("Ask Agent to fix").
   */
  startNew(options?: { app?: string | null; crash?: CrashReport }): Chat;
  clearSelection(): void;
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
  const startNew = (options: { app?: string | null; crash?: CrashReport } = {}) => {
    latest++;
    const chat = createChat(deps, undefined, { app: options.app });
    if (options.crash) chat.attach(options.crash);
    chats.push(chat);
    current.set(chat);
    return chat;
  };
  return {
    current,
    history: (id) => of(id)?.history(),
    start(text) {
      const chat = startNew();
      chat.send(text);
      return chat;
    },
    startNew,
    clearSelection() {
      latest++;
      current.set(null);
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
