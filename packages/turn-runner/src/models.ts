// What each Codex model may be sent (spec §6.3): the capability flag, from verified endpoint behaviour only.
import type { ModelCapabilities } from "@morph0/contracts";
import { OPENAI_CODEX_MODELS } from "../pi/pi.bundle.js";

/**
 * What the opt-in live smoke (live/vision.test.tsx) has verified on chatgpt.com's Codex endpoint. Pi's
 * catalog claims image input for every Codex model; images are sent only once the smoke's LIVE_RESULT is
 * recorded here. Verified 2026-12-16 on emulator-5560 for gpt-6-luna and gpt-6.2-sol:
 * LIVE_RESULT {"ok":true,"userImages":true,"toolResultNative":true,"toolResultUserMessage":true}
 */
export const CODEX_IMAGE_SUPPORT: {
  userImages: "verified" | "unverified";
  toolResultImages: "native" | "user_message" | "unverified";
} = { userImages: "verified", toolResultImages: "native" };

/** No vision: the model isn't listed with image input, or the endpoint isn't verified. */
export const TEXT_ONLY: Omit<ModelCapabilities, "contextWindow"> = { vision: false, toolResultImages: "none" };

/** A Codex model's capabilities by id: vision only where Pi lists image input and the smoke verified it. */
export function modelCapabilities(id: string, support: typeof CODEX_IMAGE_SUPPORT = CODEX_IMAGE_SUPPORT): ModelCapabilities {
  const model = OPENAI_CODEX_MODELS[id] as { input?: unknown; contextWindow?: unknown } | undefined;
  const window = typeof model?.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : null;
  const listed = Array.isArray(model?.input) && model.input.includes("image");
  const vision = listed && support.userImages === "verified";
  if (!vision) return { ...TEXT_ONLY, contextWindow: window };
  return { vision, toolResultImages: support.toolResultImages === "unverified" ? "none" : support.toolResultImages, contextWindow: window };
}
