// The deterministic context router (spec §6.2): what each attachment of the current user message
// contributes by default, within the budgets. It selects; it never summarizes. Every attachment is named
// in the manifest whatever its route. Pure: no Pi, no host calls.
import { representationsOf } from "@morph0/contracts";
import type { AttachmentRef, AttachmentRepresentation, ModelCapabilities, RepresentationKind } from "@morph0/contracts";
import { BYTES_PER_TOKEN } from "./budget";
import type { ContextBudget } from "./budget";

export type AttachmentClass = "image" | "text" | "csv" | "pdf" | "xlsx" | "other";

export function classOf(mimeType: string): AttachmentClass {
  switch (mimeType) {
    case "image/png":
    case "image/jpeg":
    case "image/webp":
      return "image";
    case "text/plain":
    case "text/markdown":
    case "application/json":
      return "text";
    case "text/csv":
      return "csv";
    case "application/pdf":
      return "pdf";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return "xlsx";
    default:
      return "other";
  }
}

/**
 * One attachment's default route for the current message:
 * - `image`: a resized image block (preview fetched);
 * - `text` / `csv`: a bounded text preview of at most `tokens` (preview fetched);
 * - `metadata`: the manifest line only, with `reason` saying why nothing more is shown.
 */
export type Route =
  | { id: string; class: AttachmentClass; route: "image"; representation: AttachmentRepresentation }
  | { id: string; class: AttachmentClass; route: "text" | "csv"; tokens: number; representation: AttachmentRepresentation }
  | { id: string; class: AttachmentClass; route: "metadata"; reason: string };

/** Below this many tokens a text preview isn't worth sending: the budget counts as spent. */
const MIN_PREVIEW_TOKENS = 32;

export const REASONS = {
  noVision: "Not shown: the selected model can't view images, so only this metadata is known.",
  imageLimit: (n: number) => `Not shown: at most ${n} images are shown with one message; use inspect_attachment to view it.`,
  textBudget: "Preview omitted: the attachment preview budget is used up; use inspect_attachment or run_command to read it.",
  pdf: "Pages not rendered by default; use inspect_attachment kind pdf_pages (at most 2 pages per call) to view pages.",
  pdfNoVision: "Pages not rendered: the selected model can't view page images, and PDF text extraction isn't available.",
  xlsx: "Not previewed: XLSX can't be parsed on this device (Python here has no zlib). Ask the user for a CSV export if you need its data.",
  other: "Unsupported type: not previewed.",
} as const;

/** The on-demand representations of an attachment for this model: image kinds only when it can view images. */
export function onDemandOf(ref: Pick<AttachmentRef, "mimeType">, caps: ModelCapabilities): RepresentationKind[] {
  return representationsOf(ref.mimeType).filter((k) => caps.vision || !(k === "image" || k === "image_crop" || k === "pdf_pages"));
}

/**
 * The current message's routes, in `refs` order (the message's `attachmentIds` order), each budget spent
 * first come, first served. The same input always gives the same routes.
 */
export function planRoutes(refs: readonly AttachmentRef[], caps: ModelCapabilities, budget: ContextBudget): Route[] {
  let images = 0;
  let textLeft = budget.previewTextTokens;
  return refs.map((ref): Route => {
    const cls = classOf(ref.mimeType);
    switch (cls) {
      case "image":
        if (!caps.vision) return { id: ref.id, class: cls, route: "metadata", reason: REASONS.noVision };
        if (images >= budget.maxInlineImages) return { id: ref.id, class: cls, route: "metadata", reason: REASONS.imageLimit(budget.maxInlineImages) };
        images++;
        return { id: ref.id, class: cls, route: "image", representation: { kind: "image", variant: "resized" } };
      case "text":
      case "csv": {
        // A small file whole (its bytes are known); else up to the per-attachment cap.
        const wanted = Math.min(budget.perAttachmentTokens, Math.max(1, Math.ceil(ref.sizeBytes / BYTES_PER_TOKEN)));
        const tokens = Math.min(wanted, textLeft);
        if (tokens < Math.min(MIN_PREVIEW_TOKENS, wanted)) return { id: ref.id, class: cls, route: "metadata", reason: REASONS.textBudget };
        textLeft -= tokens;
        const maxBytes = tokens * BYTES_PER_TOKEN;
        const representation: AttachmentRepresentation =
          cls === "csv" ? { kind: "csv", startRow: 0, rowCount: budget.csvSampleRows, maxBytes } : { kind: "text", startLine: 1, lineCount: 2000, maxBytes };
        return { id: ref.id, class: cls, route: cls, tokens, representation };
      }
      case "pdf":
        return { id: ref.id, class: cls, route: "metadata", reason: caps.vision ? REASONS.pdf : REASONS.pdfNoVision };
      case "xlsx":
        return { id: ref.id, class: cls, route: "metadata", reason: REASONS.xlsx };
      default:
        return { id: ref.id, class: cls, route: "metadata", reason: REASONS.other };
    }
  });
}

/** The previews the host must fetch (inspect) before `buildModelMessages`, in order. */
export function previewRequests(routes: readonly Route[]): { id: string; representation: AttachmentRepresentation }[] {
  return routes.flatMap((r) => (r.route === "metadata" ? [] : [{ id: r.id, representation: r.representation }]));
}
