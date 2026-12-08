// Generated files over Kotlin's artifacts.* calls (a schema-checking fake host): which calls wait for the user
// (no host.call timeout), which render, and the startup prune of deleted Conversations' files.
import { describe, expect, test } from "nsh/test";
import type { HostCall } from "@morph0/contracts";
import { createFakeHost, FakeArtifacts, FakeAttachments, FakeConversationStore } from "@morph0/contracts/fakes";
import { createArtifacts } from "./artifacts";
import { pruneDeleted } from "./services";
import { DEFAULT_CHOICE } from "./ui/chat-state";

const C = "mabc10-abc123";
const A = "art-mabc12-x7k2p9";
const ref = { id: A, conversationId: C, name: "report.csv", path: "/outputs/report.csv", mimeType: "text/csv", sizeBytes: 3, sha256: "a".repeat(64), runId: "py-a-1", createdAt: 1, current: true };

describe("createArtifacts", () => {
  test("Save… and Share wait for the user (the long call); list, previews and inspection render; prunes go the plain way", async () => {
    const host = createFakeHost({
      "artifacts.list": () => ({ artifacts: [ref] }),
      "artifacts.preview": () => ({ kind: "csv", columns: ["a"], rows: [["1"]], more: false }),
      "artifacts.inspect": () => ({ ok: true, kind: "text", text: "a", startLine: 1, endLine: 1, totalBytes: 1, eof: true }),
      "artifacts.export": () => ({ status: "cancelled" }),
      "artifacts.share": () => ({ status: "refused", message: "Apps can't be shared." }),
      "artifacts.pruneUnreferenced": () => ({ removed: 2 }),
      "artifacts.prune": () => ({ removed: 1 }),
    });
    const seen: Record<string, string[]> = { plain: [], long: [], render: [] };
    const via = (kind: string): HostCall => (name, data) => (seen[kind].push(name), host.call(name, data));
    const artifacts = createArtifacts(via("plain"), via("long"), via("render"));
    expect(await artifacts.list(C)).toEqual([ref]);
    expect(await artifacts.preview(C, A)).toEqual({ kind: "csv", columns: ["a"], rows: [["1"]], more: false });
    expect(await artifacts.inspect(C, A, { kind: "text", lineCount: 1 })).toMatchObject({ ok: true, text: "a" });
    expect(await artifacts.export(C, A)).toEqual({ status: "cancelled" });
    expect(await artifacts.share(C, A)).toEqual({ status: "refused", message: "Apps can't be shared." });
    expect(await artifacts.pruneUnreferenced(C, [A])).toBe(2);
    expect(await artifacts.prune([C])).toBe(1);
    expect(seen).toEqual({
      plain: ["artifacts.pruneUnreferenced", "artifacts.prune"],
      long: ["artifacts.export", "artifacts.share"],
      render: ["artifacts.list", "artifacts.preview", "artifacts.inspect"],
    });
    expect(host.calls().map((c) => c.data)).toEqual([
      { conversationId: C }, { conversationId: C, id: A }, { conversationId: C, id: A, representation: { kind: "text", lineCount: 1 } },
      { conversationId: C, id: A }, { conversationId: C, id: A }, { conversationId: C, keep: [A] }, { keep: [C] },
    ]);
  });

  test("a failed call rejects with only its name, as on a device", async () => {
    const host = createFakeHost({ "artifacts.export": () => { throw new Error("detail"); } });
    await expect(createArtifacts(host.call, host.call).export(C, A)).rejects.toThrow("artifacts.export failed");
  });
});

describe("the startup prune", () => {
  test("drops the attachments and the working files, outputs and artifacts of Conversations no longer listed", async () => {
    const conversations = new FakeConversationStore(DEFAULT_CHOICE);
    const kept = await conversations.create({});
    const attachments = new FakeAttachments();
    const artifacts = new FakeArtifacts();
    artifacts.record(kept.id, { path: "/outputs/a.csv", sizeBytes: 1 });
    artifacts.record("gone-1", { path: "/outputs/b.csv", sizeBytes: 1 });
    await pruneDeleted({ conversations, attachments, artifacts });
    expect(artifacts.prunes).toEqual([[kept.id]]);
    expect((await artifacts.list(kept.id)).length).toBe(1);
    expect(await artifacts.list("gone-1")).toEqual([]);
  });

  test("one prune failing doesn't stop the other", async () => {
    const conversations = new FakeConversationStore(DEFAULT_CHOICE);
    const attachments = new FakeAttachments();
    attachments.prune = async () => { throw new Error("attachments.prune failed"); };
    const artifacts = new FakeArtifacts();
    await pruneDeleted({ conversations, attachments, artifacts });
    expect(artifacts.prunes).toEqual([[]]);
  });
});
