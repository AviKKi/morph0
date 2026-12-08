// The composer's attachments over Kotlin's attachments.* host.calls and its attachments.state event.
import type { AttachmentRef, Attachments, CommitResult, HostCall, InspectResult, Json, PendingAttachment } from "@morph0/contracts";

/**
 * [Attachments] over the host channel. An import can end before the pick that started it has answered in
 * JS (the event can overtake the reply), so the last state of each file is kept and a pick or retry answers
 * with it. `pickCall` makes `attachments.pick`, which answers only once the user closes the picker: give it
 * no timeout (NSH's default of 30 s would drop a slow pick's files). `renderCall` makes `attachments.inspect`, which
 * renders images and PDF pages on one Kotlin thread: give it 60 s.
 */
export function createAttachments(call: HostCall, on: (event: string, listener: (data: unknown) => void) => () => void, pickCall: HostCall = call, renderCall: HostCall = call): Attachments {
  const seen = new Map<string, PendingAttachment>();
  const listeners = new Set<(file: PendingAttachment) => void>();
  on("attachments.state", (data) => {
    const file = (data as { file: PendingAttachment }).file;
    seen.set(file.id, file);
    for (const listener of listeners) listener(file);
  });
  /** Events come after the reply's snapshot was taken in Kotlin: one seen already is newer. */
  const latest = (file: PendingAttachment) => seen.get(file.id) ?? file;
  const forget = (ids: readonly string[]) => ids.forEach((id) => seen.delete(id));
  return {
    pick: async (options) => ((await pickCall("attachments.pick", options)) as { files: PendingAttachment[] }).files.map(latest),
    onState: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    retry: async (id) => {
      seen.delete(id);
      return latest((await call("attachments.retry", { id })) as PendingAttachment);
    },
    discard: async (ids) => {
      forget(ids);
      await call("attachments.discard", { ids: [...ids] });
    },
    commit: async (conversationId, ids) => {
      const result = (await call("attachments.commit", { conversationId, ids: [...ids] })) as CommitResult;
      if (result.ok) forget(ids);
      return result;
    },
    deleteConversation: async (conversationId) => void (await call("attachments.deleteConversation", { conversationId })),
    prune: async (keep) => ((await call("attachments.prune", { keep: [...keep] })) as { removed: number }).removed,
    list: async (conversationId) => ((await call("attachments.list", { conversationId })) as { refs: AttachmentRef[] }).refs,
    inspect: async (conversationId, id, representation) =>
      (await renderCall("attachments.inspect", { conversationId, id, representation } as unknown as Json)) as unknown as InspectResult,
  };
}
