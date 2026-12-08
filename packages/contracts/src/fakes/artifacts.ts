import { artifactRepresentationsOf } from "../artifacts";
import type { AttachmentRepresentation, InspectResult } from "../attachments";
import type { ArtifactPreviewResult, ArtifactRef, Artifacts, ExportResult, ShareResult } from "../artifacts";
import type { OutputFile } from "../execution";
import { FAKE_JPEG_BASE64 } from "./attachments";

/** Types the fake names from an output's extension (Kotlin also checks images' and PDFs' bytes). */
const MIME_BY_EXTENSION: Record<string, string> = {
  csv: "text/csv", txt: "text/plain", md: "text/markdown", json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  webp: "image/webp", pdf: "application/pdf", svg: "image/svg+xml", html: "text/html", htm: "text/html", xml: "application/xml",
};

/**
 * In-memory Artifacts: `record` snapshots a published output (FakeExecution calls it), with the text the
 * test gives as its contents. Export and share answer what the test scripts (`nextExport`, `nextShare`, once
 * each), else `saved` and `shared`; both are recorded. A removed Conversation's artifacts are `gone`.
 */
export class FakeArtifacts implements Artifacts {
  readonly exports: { conversationId: string; id: string }[] = [];
  readonly shares: { conversationId: string; id: string }[] = [];
  readonly previews: { conversationId: string; id: string }[] = [];
  readonly inspected: { conversationId: string; id: string; representation: AttachmentRepresentation }[] = [];
  readonly pruned: { conversationId: string; keep: string[] }[] = [];
  readonly prunes: string[][] = [];
  nextExport: ExportResult | null = null;
  nextShare: ShareResult | null = null;
  /** Called while an export is "in the system UI", before it answers: a test can tap again here. */
  onExport: ((conversationId: string, id: string) => void | Promise<void>) | null = null;
  private readonly byConversation = new Map<string, ArtifactRef[]>();
  private readonly contents = new Map<string, string>();
  private next = 0;

  /** Snapshots an output of `conversationId` (with its own `artifactId` if it has one) and returns it with its artifact fields. */
  record(conversationId: string, output: OutputFile, contents = "", runId = "py-fake-1"): OutputFile {
    const name = output.path.split("/").pop() ?? "file";
    const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
    const ref: ArtifactRef = {
      id: output.artifactId ?? `art-fake${(this.next++).toString(36)}-${Math.random().toString(36).slice(2, 8) || "x"}`,
      conversationId, name, path: output.path, mimeType: MIME_BY_EXTENSION[ext] ?? "application/octet-stream", sizeBytes: output.sizeBytes,
      sha256: (this.next.toString(16) + "0".repeat(64)).slice(0, 64), runId, createdAt: Date.now(),
    };
    this.byConversation.set(conversationId, [...(this.byConversation.get(conversationId) ?? []), ref]);
    this.contents.set(ref.id, contents);
    return { ...output, artifactId: ref.id, name: ref.name, mimeType: ref.mimeType, sha256: ref.sha256 };
  }

  /** Outputs a later run deleted (by `/outputs/…` path): their snapshots are no longer current. */
  readonly deletedOutputs = new Set<string>();

  /** Kotlin's list: each with `current` (the newest snapshot of its path, while that output is still there). */
  async list(conversationId: string): Promise<ArtifactRef[]> {
    const refs = this.byConversation.get(conversationId) ?? [];
    const latest = new Map(refs.map((r) => [r.path, r.id]));
    return refs.map((r) => ({ ...r, current: latest.get(r.path) === r.id && !this.deletedOutputs.has(r.path) }));
  }

  private find(conversationId: string, id: string): ArtifactRef | undefined {
    return this.byConversation.get(conversationId)?.find((r) => r.id === id);
  }

  async preview(conversationId: string, id: string): Promise<ArtifactPreviewResult> {
    this.previews.push({ conversationId, id });
    const ref = this.find(conversationId, id);
    if (!ref) return { kind: "gone" };
    const text = this.contents.get(id) ?? "";
    if (ref.mimeType.startsWith("image/") && ref.mimeType !== "image/svg+xml") {
      return { kind: "image", image: { mimeType: "image/jpeg", data: FAKE_JPEG_BASE64, width: 1, height: 1, bytes: 160 } };
    }
    if (ref.mimeType === "text/csv") {
      const [header = "", ...rest] = text.split("\n").filter((l) => l !== "");
      return { kind: "csv", columns: header.split(","), rows: rest.slice(0, 5).map((r) => r.split(",")), more: rest.length > 5 };
    }
    if (ref.mimeType.startsWith("text/") || ref.mimeType === "application/json" || ref.mimeType === "application/xml" || ref.mimeType === "image/svg+xml") {
      const lines = text.split("\n");
      return { kind: "text", lines: lines.slice(0, 8), cut: lines.length > 8 };
    }
    return { kind: "none" };
  }

  async inspect(conversationId: string, id: string, representation: AttachmentRepresentation): Promise<InspectResult> {
    this.inspected.push({ conversationId, id, representation });
    const ref = this.find(conversationId, id);
    if (!ref) return { ok: false, code: "not_found", message: "No such generated file in this Conversation." };
    if (!artifactRepresentationsOf(ref.mimeType).includes(representation.kind)) return { ok: false, code: "unsupported", message: `A ${ref.mimeType} file has no ${representation.kind} representation.` };
    const text = this.contents.get(id) ?? "";
    switch (representation.kind) {
      case "text": {
        const lines = text.split("\n");
        const start = representation.startLine ?? 1;
        const end = Math.min(lines.length, start - 1 + (representation.lineCount ?? 200));
        return { ok: true, kind: "text", text: lines.slice(start - 1, end).join("\n"), startLine: start, endLine: end, totalBytes: text.length, eof: end >= lines.length };
      }
      case "csv": {
        const [header = "", ...rest] = text.split("\n").filter((l) => l !== "");
        const start = representation.startRow ?? 0;
        const count = representation.rowCount ?? 20;
        return { ok: true, kind: "csv", columns: header.split(","), rows: rest.slice(start, start + count).map((r) => r.split(",")), startRow: start, more: rest.length > start + count, cellsCut: false };
      }
      case "image":
        return { ok: true, kind: "image", image: { mimeType: "image/jpeg", data: FAKE_JPEG_BASE64, width: 1, height: 1, bytes: 160 }, source: { width: 1, height: 1 } };
      default:
        return { ok: false, code: "unsupported", message: `No ${representation.kind} for generated files in this fake.` };
    }
  }

  async export(conversationId: string, id: string): Promise<ExportResult> {
    this.exports.push({ conversationId, id });
    await this.onExport?.(conversationId, id);
    if (!this.find(conversationId, id)) return { status: "failed", message: "The file is no longer available." };
    const next = this.nextExport ?? { status: "saved" as const };
    this.nextExport = null;
    return next;
  }

  async share(conversationId: string, id: string): Promise<ShareResult> {
    this.shares.push({ conversationId, id });
    if (!this.find(conversationId, id)) return { status: "failed", message: "The file is no longer available." };
    const next = this.nextShare ?? { status: "shared" as const };
    this.nextShare = null;
    return next;
  }

  async pruneUnreferenced(conversationId: string, keep: readonly string[]): Promise<number> {
    this.pruned.push({ conversationId, keep: [...keep] });
    const refs = this.byConversation.get(conversationId) ?? [];
    const kept = refs.filter((r) => keep.includes(r.id));
    this.byConversation.set(conversationId, kept);
    return refs.length - kept.length;
  }

  async prune(keep: readonly string[]): Promise<number> {
    this.prunes.push([...keep]);
    let removed = 0;
    for (const id of [...this.byConversation.keys()]) if (!keep.includes(id)) (this.byConversation.delete(id), removed++);
    return removed;
  }

  /** Removes a Conversation's artifacts, as deleting it does. */
  deleteConversation(conversationId: string): void {
    this.byConversation.delete(conversationId);
  }
}
