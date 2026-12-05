// The conversations seam: Conversation persistence (spec "Conversations").
import { ATTACHMENT_ID } from "./attachments";
import type { AttachmentRef } from "./attachments";
import type { Json } from "./json";
import type { ModelChoice, UserInput } from "./turn";

/** One line of a Conversation's log. */
export type ConversationEntry =
  /** What the user sent, with the references of the files committed with it (absent: none). */
  | { type: "user"; input: UserInput; attachments?: readonly AttachmentRef[]; at: number }
  /** A message a turn produced (`TurnOutcome.messages`), stored verbatim. */
  | { type: "message"; message: Json; at: number };

/** App and outcome from the log, indexed for the history drawer. */
export type ConversationHistory = { app: string | null; failed: boolean };

export type ConversationMeta = {
  id: string;
  /** From the first user message unless renamed; "New conversation" before one. */
  title: string;
  createdAt: number;
  updatedAt: number;
  /** The Mini App it was opened for ("Edit with chat", "Ask Agent to fix"), if any. */
  app: string | null;
  choice: ModelChoice;
  /**
   * A turn was in flight when this was last written. After a restart that means Android killed
   * it: the chat offers "Continue?".
   */
  turnInFlight: boolean;
  /** Absent for conversations saved before the history summary was recorded. */
  history?: ConversationHistory;
};

/** Longest title taken from a first message, in characters (the rest is cut with "…"). */
export const MAX_TITLE_LENGTH = 60;
export const UNTITLED = "New conversation";

/**
 * Conversations in app-private storage: an append-only log per Conversation plus an index.
 *
 * - `create` gives the Conversation the last choice made (`lastChoice`), or the default.
 * - `setChoice` changes one Conversation's choice and makes it the last choice.
 * - `truncate` keeps the first `count` entries (edit-and-resend, regenerate).
 * Entries come back exactly as appended.
 */
export interface ConversationStore {
  /** Newest `updatedAt` first. */
  list(): Promise<ConversationMeta[]>;
  create(options?: { app?: string | null }): Promise<ConversationMeta>;
  /** Throws when there is no such Conversation. */
  get(id: string): Promise<ConversationMeta>;
  append(id: string, entries: readonly ConversationEntry[]): Promise<void>;
  read(id: string): Promise<ConversationEntry[]>;
  truncate(id: string, count: number): Promise<void>;
  rename(id: string, title: string): Promise<void>;
  delete(id: string): Promise<void>;
  setChoice(id: string, choice: ModelChoice): Promise<void>;
  lastChoice(): Promise<ModelChoice>;
  setTurnInFlight(id: string, inFlight: boolean, history?: ConversationHistory): Promise<void>;
}

const WORKSPACE_PATH = /^\/inputs\/[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const SHA256 = /^[0-9a-f]{64}$/;

function isRef(value: unknown): value is AttachmentRef {
  const r = value as Partial<AttachmentRef> | null;
  return (
    typeof r === "object" && r !== null &&
    typeof r.id === "string" && ATTACHMENT_ID.test(r.id) &&
    typeof r.conversationId === "string" &&
    typeof r.displayName === "string" && r.displayName !== "" &&
    typeof r.mimeType === "string" &&
    typeof r.sizeBytes === "number" && Number.isInteger(r.sizeBytes) && r.sizeBytes >= 0 &&
    typeof r.sha256 === "string" && SHA256.test(r.sha256) &&
    typeof r.workspacePath === "string" && WORKSPACE_PATH.test(r.workspacePath) &&
    r.state === "ready"
  );
}

/**
 * A log line as read back: the read-time migration of the Conversation log. Logs are never rewritten for
 * it. A user entry's attachment fields are kept only when well-formed: malformed `attachmentIds` or
 * `attachments` are dropped with a warning, and so are references whose id isn't in `attachmentIds`.
 * Entries without them (every one logged before attachments) come back as they are: absent means none.
 */
export function upgradeEntry(raw: unknown): ConversationEntry {
  const entry = raw as ConversationEntry;
  if (entry?.type !== "user" || typeof entry.input !== "object" || entry.input === null) return entry;
  const { input, attachments, ...rest } = entry;
  const { attachmentIds, ...plain } = input;
  if (attachmentIds === undefined && attachments === undefined) return entry;
  let ids: string[] = [];
  if (Array.isArray(attachmentIds) && attachmentIds.every((id) => typeof id === "string" && ATTACHMENT_ID.test(id))) ids = [...attachmentIds];
  else if (attachmentIds !== undefined) console.warn("A Conversation entry's attachmentIds are malformed: dropped");
  let refs: AttachmentRef[] = [];
  if (Array.isArray(attachments)) {
    refs = attachments.filter((r) => isRef(r) && ids.includes(r.id));
    if (refs.length !== attachments.length) console.warn(`${attachments.length - refs.length} malformed attachment reference(s) dropped`);
  } else if (attachments !== undefined) console.warn("A Conversation entry's attachments are malformed: dropped");
  return { ...rest, input: { ...plain, attachmentIds: ids }, attachments: refs };
}
