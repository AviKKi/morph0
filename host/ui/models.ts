// The Codex models the chat offers (#25), the reasoning efforts, and when a Conversation is nearly full.
import type { ReasoningEffort, Usage } from "@morph0/contracts";
import { CODEX_MODEL_LIST } from "@morph0/turn-runner";
import type { CodexModel } from "@morph0/turn-runner";

/** Newest first. */
export const MODELS: readonly CodexModel[] = CODEX_MODEL_LIST;

/** The efforts the sheet offers. Every Codex model maps `minimal` to `low`, so it isn't offered on its own. */
export const EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh"];

const EFFORT_LABELS: Record<ReasoningEffort, string> = { minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high" };

/** Past this share of the context window the chat suggests a new Conversation. */
export const NEARLY_FULL = 0.8;

export function effortLabel(effort: ReasoningEffort): string {
  return EFFORT_LABELS[effort] ?? effort;
}

/** The model's name ("GPT-6.2 Sol"), or its id when the Host doesn't know it. */
export function modelName(id: string): string {
  return MODELS.find((m) => m.id === id)?.name ?? id;
}

/** How many tokens of Conversation the model takes, or null when unknown. */
export function contextWindowOf(id: string): number | null {
  const window = MODELS.find((m) => m.id === id)?.contextWindow ?? 0;
  return window > 0 ? window : null;
}

/** The Conversation's next request is past ~80% of the model's context window. */
export function isNearlyFull(usage: Usage | null, contextWindow: number | null): boolean {
  return usage !== null && contextWindow !== null && usage.totalTokens >= NEARLY_FULL * contextWindow;
}

/** "12.3k" / "500k" / "950": a token count as the chat shows it. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k < 100 ? Math.round(k * 10) / 10 : Math.round(k)}k`;
}
