// Generated files (plan C3) over Kotlin's artifacts.* host.calls: the chat's artifact cards and list_artifacts.
import type { ArtifactPreviewResult, ArtifactRef, Artifacts, ExportResult, HostCall, InspectResult, Json, ShareResult } from "@morph0/contracts";

/**
 * [Artifacts] over the host channel. `longCall` makes `artifacts.export` and `artifacts.share`, which answer only
 * once the user is done in the system's UI: give it no host.call timeout. `renderCall` makes `artifacts.preview`
 * and `artifacts.inspect`, which render on one Kotlin thread behind attachments' previews: give it 60 s.
 */
export function createArtifacts(call: HostCall, longCall: HostCall = call, renderCall: HostCall = call): Artifacts {
  return {
    list: async (conversationId) => ((await renderCall("artifacts.list", { conversationId })) as { artifacts: ArtifactRef[] }).artifacts,
    preview: async (conversationId, id) => (await renderCall("artifacts.preview", { conversationId, id })) as unknown as ArtifactPreviewResult,
    inspect: async (conversationId, id, representation) =>
      (await renderCall("artifacts.inspect", { conversationId, id, representation } as unknown as Json)) as unknown as InspectResult,
    export: async (conversationId, id) => (await longCall("artifacts.export", { conversationId, id })) as ExportResult,
    share: async (conversationId, id) => (await longCall("artifacts.share", { conversationId, id })) as ShareResult,
    pruneUnreferenced: async (conversationId, keep) => ((await call("artifacts.pruneUnreferenced", { conversationId, keep: [...keep] })) as { removed: number }).removed,
    prune: async (keep) => ((await call("artifacts.prune", { keep: [...keep] })) as { removed: number }).removed,
  };
}
