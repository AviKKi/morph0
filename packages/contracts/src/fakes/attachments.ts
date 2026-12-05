import { MAX_ATTACHMENT_BYTES, MAX_CONVERSATION_ATTACHMENT_BYTES, MAX_PENDING_ATTACHMENTS } from "../attachments";
import type { AttachmentMime, AttachmentRef, Attachments, CommitResult, PendingAttachment } from "../attachments";

/**
 * In-memory Attachments: the picker plays `nextPick` (a queue: each pick takes the next list, or [] for a
 * cancel), and the test drives imports with `emit`. Commits and deletes are recorded, and the limits enforced.
 */
export class FakeAttachments implements Attachments {
  /** What the next picks hand over, in order. */
  readonly nextPick: PendingAttachment[][] = [];
  /** Every pick's options. */
  readonly picks: { conversationId: string | null; pendingBytes: number; pendingCount: number }[] = [];
  readonly commits: { conversationId: string; ids: string[] }[] = [];
  readonly discarded: string[] = [];
  readonly retried: string[] = [];
  readonly deletedConversations: string[] = [];
  /** The next commit's answer instead of the real one (once). */
  refuseNextCommit: Extract<CommitResult, { ok: false }> | null = null;
  private readonly staged = new Map<string, PendingAttachment>();
  private readonly committed = new Map<string, AttachmentRef[]>();
  private readonly listeners = new Set<(file: PendingAttachment) => void>();

  async pick(options: { conversationId: string | null; pendingBytes: number; pendingCount: number }): Promise<PendingAttachment[]> {
    this.picks.push({ ...options });
    let count = options.pendingCount;
    return (this.nextPick.shift() ?? []).map((file) => {
      const failed = (code: NonNullable<PendingAttachment["error"]>["code"], message: string): PendingAttachment => ({ ...file, state: "failed", error: { code, message } });
      let result = { ...file };
      if (file.state !== "failed") {
        if (count >= MAX_PENDING_ATTACHMENTS) result = failed("too_many", "Too many files.");
        else if (file.sizeBytes > MAX_ATTACHMENT_BYTES) result = failed("too_large", "Larger than 25 MB.");
        else count++;
      }
      this.staged.set(result.id, result);
      return { ...result };
    });
  }

  onState(listener: (file: PendingAttachment) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** An import's progress or end, as Kotlin's `attachments.state` would tell it. */
  emit(file: PendingAttachment): void {
    if (this.staged.has(file.id)) this.staged.set(file.id, { ...file });
    for (const listener of this.listeners) listener({ ...file });
  }

  /** Ends an import as ready, with a size and a sha256. */
  ready(id: string, extra: Partial<PendingAttachment> = {}): void {
    const file = this.staged.get(id);
    if (!file) throw new Error(`No staged attachment ${id}`);
    const size = extra.sizeBytes ?? (file.sizeBytes || 1);
    this.emit({ ...file, mimeType: file.mimeType === "application/octet-stream" ? "text/plain" : file.mimeType, sizeBytes: size, copiedBytes: size, sha256: "0".repeat(64), ...extra, state: "ready" });
  }

  async retry(id: string): Promise<PendingAttachment> {
    const file = this.staged.get(id);
    if (!file || file.state !== "failed") throw new Error("attachments.retry failed");
    this.retried.push(id);
    const { error: _, ...rest } = file;
    const importing: PendingAttachment = { ...rest, copiedBytes: 0, state: "importing" };
    this.staged.set(id, importing);
    return { ...importing };
  }

  async discard(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      this.discarded.push(id);
      this.staged.delete(id);
    }
  }

  async commit(conversationId: string, ids: readonly string[]): Promise<CommitResult> {
    this.commits.push({ conversationId, ids: [...ids] });
    if (this.refuseNextCommit) {
      const refused = this.refuseNextCommit;
      this.refuseNextCommit = null;
      return refused;
    }
    const files = ids.map((id) => this.staged.get(id));
    if (files.some((f) => !f)) return { ok: false, code: "missing", message: "A file is no longer available." };
    if (files.some((f) => f!.state !== "ready")) return { ok: false, code: "not_ready", message: "A file is still importing." };
    const existing = this.committed.get(conversationId) ?? [];
    const used = existing.reduce((sum, r) => sum + r.sizeBytes, 0) + files.reduce((sum, f) => sum + f!.sizeBytes, 0);
    if (used > MAX_CONVERSATION_ATTACHMENT_BYTES) return { ok: false, code: "conversation_quota", message: "This Conversation's attachments would pass 100 MB." };
    const taken = new Set(existing.map((r) => r.workspacePath));
    const refs = files.map((f): AttachmentRef => {
      let path = `/inputs/${f!.displayName.replace(/[^A-Za-z0-9._-]/g, "-")}`;
      for (let n = 2; taken.has(path); n++) path = path.replace(/(-\d+)?(\.[^.]*)?$/, (_m, _d, ext = "") => `-${n}${ext}`);
      taken.add(path);
      const ref: AttachmentRef = {
        id: f!.id, conversationId, displayName: f!.displayName, mimeType: f!.mimeType as AttachmentMime, sizeBytes: f!.sizeBytes,
        sha256: f!.sha256 ?? "0".repeat(64), workspacePath: path, state: "ready",
      };
      if (f!.metadata) ref.metadata = { ...f!.metadata };
      return ref;
    });
    for (const id of ids) this.staged.delete(id);
    this.committed.set(conversationId, [...existing, ...refs]);
    return { ok: true, refs };
  }

  async deleteConversation(conversationId: string): Promise<void> {
    this.deletedConversations.push(conversationId);
    this.committed.delete(conversationId);
  }

  async prune(keep: readonly string[]): Promise<number> {
    let removed = 0;
    for (const id of [...this.committed.keys()]) if (!keep.includes(id)) (this.committed.delete(id), removed++);
    this.staged.clear();
    return removed;
  }

  /** What a Conversation has committed. */
  refsOf(conversationId: string): AttachmentRef[] {
    return [...(this.committed.get(conversationId) ?? [])];
  }
}
