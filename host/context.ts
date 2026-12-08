// One turn's context projection (plan C2): the router picks what of the current message's attachments to
// preview, Kotlin renders those previews (attachments.inspect, off the UI thread, one at a time), and the
// pure projection builds the model messages. The Conversation's log is never changed by it.
import type { AgentTool, Attachments, ConversationEntry, InspectResult, ModelCapabilities } from "@morph0/contracts";
import { buildModelMessages, DEFAULT_BUDGET, estimateTextTokens, modelCapabilities, planRoutes, previewRequests } from "@morph0/turn-runner";
import type { Projection } from "@morph0/turn-runner";

export type ProjectTurn = {
  entries: readonly ConversationEntry[];
  /** The current user entry's index. */
  at: number;
  model: string;
  /** The Conversation the files belong to; null when it couldn't be saved (no previews then). */
  conversationId: string | null;
  attachments?: Pick<Attachments, "inspect">;
  systemPrompt: string;
  tools: readonly AgentTool[];
  /** The model's capabilities; the verified flag by default. */
  capabilities?: ModelCapabilities;
};

/** Builds the turn's model messages, or the context-limit error to show instead of sending anything. */
export async function projectTurn(turn: ProjectTurn): Promise<Projection> {
  const entry = turn.entries[turn.at];
  const caps = turn.capabilities ?? modelCapabilities(turn.model);
  const refs = entry?.type === "user" ? (entry.attachments ?? []) : [];
  const previews = new Map<string, InspectResult>();
  if (refs.length > 0 && turn.attachments && turn.conversationId !== null) {
    for (const { id, representation } of previewRequests(planRoutes(refs, caps, DEFAULT_BUDGET))) {
      try {
        previews.set(id, await turn.attachments.inspect(turn.conversationId, id, representation));
      } catch {
        previews.set(id, { ok: false, code: "io", message: "The preview failed." });
      }
    }
  }
  const systemTokens = estimateTextTokens(turn.systemPrompt) + turn.tools.reduce((n, t) => n + estimateTextTokens(t.description + JSON.stringify(t.parameters)), 0);
  const projection = buildModelMessages({ entries: turn.entries, current: turn.at, capabilities: caps, previews, systemTokens });
  if (refs.length > 0 || !projection.ok) {
    // Diagnostics only: ids, types, estimates and reasons. Never names, text or bytes.
    const d = projection.diagnostics;
    console.log(`context: ${JSON.stringify({ ok: projection.ok, images: d.images, promptTokens: d.promptTokens, historyTokens: d.historyTokens, attachments: d.attachments.map(({ id, decision, estTokens, bytes }) => ({ id, decision, estTokens, bytes })) })}`);
  }
  return projection;
}
