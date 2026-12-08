// The artifacts seam (spec §6.4, §3.3; plan C3): files execute_python published to `/outputs`, each kept by
// Kotlin as an immutable snapshot of that run's bytes (`workspaces/<conv>/artifacts/<id>`), so a card in an
// older reply still shows and exports what that run wrote. Only references, bounded previews and outcomes
// cross into JS; the bytes stay native. Nothing here opens or launches a file: the user saves it through the
// system's document creation, or shares it through a read-only content URI.
import { representationsOf } from "./attachments";
import type { AttachmentRepresentation, EncodedImage, InspectResult, RepresentationKind } from "./attachments";

/** Ids Kotlin makes: `art-`, base36 time, a dash, base36 random. */
export const ARTIFACT_ID = /^art-[a-z0-9]+-[a-z0-9]+$/;

/** A card's image thumbnail: longest side and encoded bytes. */
export const ARTIFACT_THUMBNAIL_SIDE = 512;
export const MAX_ARTIFACT_THUMBNAIL_BYTES = 96 * 1024;
/** A card's text preview: lines and bytes. */
export const ARTIFACT_PREVIEW_LINES = 8;
/** A card's CSV preview: data rows under the header. */
export const ARTIFACT_PREVIEW_ROWS = 5;
export const MAX_ARTIFACT_PREVIEW_BYTES = 2048;

/** Text types an artifact may have beyond an attachment's: read as text lines, never rendered. */
const MARKUP_MIMES: readonly string[] = ["image/svg+xml", "text/html", "application/xml", "text/tab-separated-values"];

/** The representations an artifact of this type offers (inspect_attachment): an attachment's, plus text for markup. */
export function artifactRepresentationsOf(mimeType: string): RepresentationKind[] {
  return MARKUP_MIMES.includes(mimeType) ? ["text"] : representationsOf(mimeType);
}

/** One published output's snapshot. Never a native path: `path` is the logical `/outputs/…` it was published at. */
export interface ArtifactRef {
  id: string;
  conversationId: string;
  /** The file name (the path's last segment). */
  name: string;
  /** `/outputs/…` when it was published. */
  path: string;
  /** Decided by Kotlin from the name and checked against the bytes (images and PDFs); else application/octet-stream. */
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  /** The execute_python run that published it. */
  runId: string;
  createdAt: number;
  /** From `list`: the file at `path` is still these bytes (no later run replaced or deleted it). */
  current?: boolean;
}

/** What a card shows: a thumbnail, a few lines, a few CSV rows, or nothing but the metadata. Never rendered markup. */
export type ArtifactPreview =
  | { kind: "image"; image: EncodedImage }
  | { kind: "text"; lines: string[]; cut: boolean }
  | { kind: "csv"; columns: string[]; rows: string[][]; more: boolean }
  | { kind: "none" };

/** `gone`: the artifact (or its Conversation) no longer exists. */
export type ArtifactPreviewResult = ArtifactPreview | { kind: "gone" };

/** Save…: `cancelled` when the user backed out of the system's document creation. */
export type ExportResult = { status: "saved" | "cancelled" | "failed"; message?: string };

/** Share: `refused` for content that is never shared (executables); `failed` when there's no share target or no file. */
export type ShareResult = { status: "shared" | "refused" | "failed"; message?: string };

/** The artifact store behind the `artifacts.*` host.calls (Kotlin). */
export interface Artifacts {
  /** A Conversation's artifacts, in id (time) order. */
  list(conversationId: string): Promise<ArtifactRef[]>;
  /** A card's preview, rendered off the UI thread. */
  preview(conversationId: string, id: string): Promise<ArtifactPreviewResult>;
  /** One bounded representation, as inspect_attachment reads attachments; failures are `{ ok: false }`. */
  inspect(conversationId: string, id: string, representation: AttachmentRepresentation): Promise<InspectResult>;
  /** Save…: the system's document creation, then a copy of the snapshot's bytes. Resolves once it is done. */
  export(conversationId: string, id: string): Promise<ExportResult>;
  /** Share: the system's chooser with a read-only content URI to the snapshot. */
  share(conversationId: string, id: string): Promise<ShareResult>;
  /** Removes the snapshots of a Conversation not in `keep` (a cut or regenerated reply's). Returns how many went. */
  pruneUnreferenced(conversationId: string, keep: readonly string[]): Promise<number>;
  /** Removes the working files, outputs and artifacts of Conversations not in `keep` (startup). Returns how many went. */
  prune(keep: readonly string[]): Promise<number>;
}
