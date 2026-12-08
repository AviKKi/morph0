// The attachments seam (spec §3.3, §6.1): files the user picks in the composer, copied by Kotlin into
// app-private storage, then committed to a Conversation with its message. Only references and metadata
// cross into JS and the Conversation log; the bytes stay native. Bounded previews (`inspect`) are rendered in
// Kotlin for the context projection and inspect_attachment (plan C2).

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

/** At most this many PDF pages per inspect_attachment call (spec §6.2). */
export const MAX_PDF_PAGES_PER_CALL = 2;
/** A rendered preview's longest side (spec §6.2), and the `original` variant's. */
export const PREVIEW_IMAGE_MAX_SIDE = 1536;
export const ORIGINAL_IMAGE_MAX_SIDE = 2048;
/** A rendered preview's encoded bytes (spec §6.2). */
export const MAX_PREVIEW_IMAGE_BYTES = 1024 * 1024;
/** One text range, and its lines; one CSV page of rows. */
export const MAX_INSPECT_TEXT_BYTES = 24 * 1024;
export const MAX_INSPECT_TEXT_LINES = 2000;
export const MAX_INSPECT_CSV_ROWS = 50;

/**
 * What inspect_attachment asks of an attachment (spec §6.4): a typed representation and range, never a path.
 * Crop coordinates are pixels of the image as displayed (EXIF orientation applied). PDF pages are 1-based.
 */
export type AttachmentRepresentation =
  | { kind: "text"; startLine?: number; lineCount?: number; maxBytes?: number }
  | { kind: "csv"; startRow?: number; rowCount?: number; maxBytes?: number }
  | { kind: "image"; variant: "resized" | "original" }
  | { kind: "image_crop"; x: number; y: number; width: number; height: number }
  | { kind: "pdf_pages"; pages: number[] }
  | { kind: "pdf_text"; pages: number[] };

export type RepresentationKind = AttachmentRepresentation["kind"];

/** A preview Kotlin rendered: a re-encoded JPEG without EXIF, base64 (never a data: URL). */
export type EncodedImage = { mimeType: "image/jpeg"; data: string; width: number; height: number; bytes: number };

export type InspectErrorCode = "not_found" | "unsupported" | "unavailable" | "encrypted" | "malformed" | "out_of_range" | "too_large" | "io";

/** `attachments.inspect`'s reply. */
export type InspectResult =
  | { ok: true; kind: "text"; text: string; startLine: number; endLine: number; totalBytes: number; eof: boolean }
  | { ok: true; kind: "csv"; columns: string[]; rows: string[][]; startRow: number; more: boolean; cellsCut: boolean }
  | { ok: true; kind: "image"; image: EncodedImage; source: { width: number; height: number }; crop?: { x: number; y: number; width: number; height: number } }
  | { ok: true; kind: "pdf_pages"; pageCount: number; pages: { page: number; image: EncodedImage }[] }
  | { ok: false; code: InspectErrorCode; message: string };

const TEXT_MIMES: readonly string[] = ["text/plain", "text/markdown", "application/json"];

/**
 * The representations an attachment of this type offers on demand (list_attachments shows them). Image
 * kinds are offered regardless of the model: inspect_attachment says so when the model can't view images.
 * `pdf_text` isn't offered: there is no verified extractor on every supported API level (V1).
 */
export function representationsOf(mimeType: string): RepresentationKind[] {
  if (mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/webp") return ["image", "image_crop"];
  if (mimeType === "application/pdf") return ["pdf_pages"];
  if (mimeType === "text/csv") return ["csv", "text"];
  if (TEXT_MIMES.includes(mimeType)) return ["text"];
  return [];
}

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
  /** A Conversation's committed attachments, in id (time) order. */
  list(conversationId: string): Promise<AttachmentRef[]>;
  /** One bounded representation of a committed attachment; failures are `{ ok: false }`, never a throw for bad input. */
  inspect(conversationId: string, id: string, representation: AttachmentRepresentation): Promise<InspectResult>;
}
