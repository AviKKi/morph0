// The context projection's budgets (spec §6.2): initial values, tunable, not model guarantees. Pure.
import { MAX_PREVIEW_IMAGE_BYTES, PREVIEW_IMAGE_MAX_SIDE } from "@morph0/contracts";

export type ContextBudget = {
  /** Image blocks in one user message. */
  maxInlineImages: number;
  /** An inline image's longest side and encoded bytes (Kotlin renders within both). */
  imageMaxSide: number;
  maxImageBytes: number;
  /** Text tokens across every attachment preview of one message, and per attachment. */
  previewTextTokens: number;
  perAttachmentTokens: number;
  /** A CSV preview: the header and at most this many rows. */
  csvSampleRows: number;
  /** Kept free for the model's reply and for this turn's tool results. */
  outputReserveTokens: number;
  toolReserveTokens: number;
  /** Tool-result images sent on one request (the most recent ones); older ones become references. */
  maxToolImagesPerRequest: number;
  /** One request's serialized body. */
  maxRequestBytes: number;
  /** Attachments named one per line in a manifest; the rest are counted. */
  manifestMaxItems: number;
};

export const DEFAULT_BUDGET: ContextBudget = {
  maxInlineImages: 4,
  imageMaxSide: PREVIEW_IMAGE_MAX_SIDE,
  maxImageBytes: MAX_PREVIEW_IMAGE_BYTES,
  previewTextTokens: 2000,
  perAttachmentTokens: 500,
  csvSampleRows: 5,
  outputReserveTokens: 16_000,
  toolReserveTokens: 8_000,
  maxToolImagesPerRequest: 4,
  maxRequestBytes: 8 * 1024 * 1024,
  manifestMaxItems: 20,
};

/** Bytes per token in the estimate (UTF-8 bytes / 4, rounded up). */
export const BYTES_PER_TOKEN = 4;

export function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

export function estimateTextTokens(text: string): number {
  return Math.ceil(utf8Bytes(text) / BYTES_PER_TOKEN);
}

/**
 * OpenAI's tile estimate for a `detail: auto` image: fit within 2048², shortest side to 768, then 85 + 170 per
 * 512-px tile. A 1536×1152 image is ~765 tokens. The real count may differ per model (compare with usage).
 */
export function estimateImageTokens(width: number, height: number): number {
  if (width <= 0 || height <= 0) return 85;
  let w = width;
  let h = height;
  const fit = Math.min(1, 2048 / Math.max(w, h));
  w *= fit;
  h *= fit;
  const short = Math.min(1, 768 / Math.min(w, h));
  w *= short;
  h *= short;
  return 85 + 170 * Math.ceil(w / 512) * Math.ceil(h / 512);
}
