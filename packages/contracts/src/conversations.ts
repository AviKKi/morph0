// The conversations seam: Conversation persistence (spec "Conversations").
import type { Json } from "./json";
import type { ModelChoice, UserInput } from "./turn";

/** One line of a Conversation's log. */
export type ConversationEntry =
  /** What the user sent. */
  | { type: "user"; input: UserInput; at: number }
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
