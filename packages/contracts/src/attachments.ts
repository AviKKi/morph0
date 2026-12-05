// The attachments seam (spec §3.3, §6.1): files the user picks in the composer, copied by Kotlin into
// app-private storage, then committed to a Conversation with its message. Only references and metadata
// cross into JS and the Conversation log; the bytes stay native. What the model sees of them is C2's.

/** One attachment's size limit (spec §3.3; tunable). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** All of a Conversation's attachments together (spec §3.3; tunable). */
export const MAX_CONVERSATION_ATTACHMENT_BYTES = 100 * 1024 * 1024;
/** Files on one message (not in the spec; tunable). */
export const MAX_PENDING_ATTACHMENTS = 10;
/** Ids Kotlin makes: `att-`, base36 time, a dash, base36 random. */
export const ATTACHMENT_ID = /^att-[a-z0-9]+-[a-z0-9]+$/;

export type AttachmentMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "application/pdf"
  | "text/csv"
  | "text/plain"
  | "text/markdown"
  | "application/json"
  | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export type AttachmentState = "importing" | "ready" | "failed";

export type AttachmentErrorCode =
  | "too_large"
  | "conversation_quota"
  | "too_many"
  | "unsupported_type"
  | "type_mismatch"
  | "unreadable"
  | "cancelled"
  | "io";

/** What Kotlin read about a file without interpreting it: image size, PDF pages, CSV header. */
export type AttachmentMetadata = { width?: number; height?: number; pageCount?: number; columns?: string[] };

/** Spec §6.1: a committed attachment, as persisted in the Conversation log. Never bytes, never a native path. */
export interface AttachmentRef {
  id: string;
  conversationId: string;
  displayName: string;
  mimeType: AttachmentMime;
  sizeBytes: number;
  sha256: string;
  /** `/inputs/<safeName>`: the logical path in the Conversation's workspace. */
  workspacePath: string;
  metadata?: AttachmentMetadata;
  /** Always `ready` once committed. */
  state: "ready";
}

/** A file in the composer, before send: staged in Kotlin and owned by no Conversation yet. */
export interface PendingAttachment {
  id: string;
  displayName: string;
  mimeType: AttachmentMime | "application/octet-stream";
  /** The declared size while importing (0 when unknown); exact once ready. */
  sizeBytes: number;
  copiedBytes: number;
  state: AttachmentState;
  sha256?: string;
  metadata?: AttachmentMetadata;
  error?: { code: AttachmentErrorCode; message: string };
}

export type CommitResult =
  | { ok: true; refs: AttachmentRef[] }
  | { ok: false; code: "conversation_quota" | "not_ready" | "missing"; message: string };

/** The attachment store behind the `attachments.*` host.calls (Kotlin). */
export interface Attachments {
  /** Opens the system picker; resolves once it closes ([] when cancelled), each file importing or failed. */
  pick(options: { conversationId: string | null; pendingBytes: number; pendingCount: number }): Promise<PendingAttachment[]>;
  /** Progress and completion of imports. Returns the unsubscribe. */
  onState(listener: (file: PendingAttachment) => void): () => void;
  /** Imports a failed file again, while its picker grant lasts (this process). */
  retry(id: string): Promise<PendingAttachment>;
  /** Drops staged files (a chip's ×); cancels an import in flight. */
  discard(ids: readonly string[]): Promise<void>;
  /** Moves staged, ready files into the Conversation: what the user message then refers to. */
  commit(conversationId: string, ids: readonly string[]): Promise<CommitResult>;
  /** Removes every attachment of a deleted Conversation. Idempotent. */
  deleteConversation(conversationId: string): Promise<void>;
  /** Removes the attachments of Conversations not in `keep`, and everything staged. Returns how many went. */
  prune(keep: readonly string[]): Promise<number>;
}
