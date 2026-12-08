// The composer's attachments over Kotlin's attachments.* calls (a schema-checking fake host), and deleting a
// Conversation deleting its attachments.
import { describe, expect, test } from "nsh/test";
import { createFakeHost, FakeHostFiles } from "@morph0/contracts/fakes";
import type { PendingAttachment } from "@morph0/contracts";
import { createConversationStore } from "@morph0/conversations";
import { createAttachments } from "./attachments";
import { DEFAULT_CHOICE } from "./ui/chat-state";

const importing: PendingAttachment = { id: "att-mabc12-x7k2p9", displayName: "report.pdf", mimeType: "application/pdf", sizeBytes: 2_400_000, copiedBytes: 0, state: "importing" };
const ready: PendingAttachment = { ...importing, copiedBytes: 2_400_000, state: "ready", sha256: "e".repeat(64), metadata: { pageCount: 3 } };
const ref = {
  id: importing.id, conversationId: "mabc10-abc123", displayName: "report.pdf", mimeType: "application/pdf", sizeBytes: 2_400_000,
  sha256: "e".repeat(64), workspacePath: "/inputs/report.pdf", metadata: { pageCount: 3 }, state: "ready",
};

function events() {
  const listeners = new Map<string, (data: unknown) => void>();
  return { on: (event: string, listener: (data: unknown) => void) => (listeners.set(event, listener), () => listeners.delete(event)), send: (event: string, data: unknown) => listeners.get(event)?.(data) };
}

describe("createAttachments", () => {
  test("maps each call and its payload, all within the schemas", async () => {
    const host = createFakeHost({
      "attachments.pick": () => ({ files: [importing] }),
      "attachments.retry": () => importing,
      "attachments.discard": () => null,
      "attachments.commit": () => ({ ok: true, refs: [ref] }),
      "attachments.deleteConversation": () => null,
      "attachments.prune": () => ({ removed: 2 }),
    });
    const attachments = createAttachments(host.call, events().on);
    expect(await attachments.pick({ conversationId: null, pendingBytes: 0, pendingCount: 0 })).toEqual([importing]);
    expect(await attachments.retry(importing.id)).toEqual(importing);
    await attachments.discard([importing.id]);
    expect(await attachments.commit("mabc10-abc123", [importing.id])).toEqual({ ok: true, refs: [ref] } as never);
    await attachments.deleteConversation("mabc10-abc123");
    expect(await attachments.prune(["mabc10-abc123"])).toBe(2);
    expect(host.calls().map((c) => c.name)).toEqual([
      "attachments.pick", "attachments.retry", "attachments.discard", "attachments.commit", "attachments.deleteConversation", "attachments.prune",
    ]);
  });

  test("list and inspect: inspect goes through the render call (its own timeout)", async () => {
    const image = { mimeType: "image/jpeg", data: "/9j/4AAQ", width: 10, height: 20, bytes: 6 };
    const host = createFakeHost({
      "attachments.list": () => ({ refs: [ref] }),
      "attachments.inspect": () => ({ ok: true, kind: "pdf_pages", pageCount: 3, pages: [{ page: 2, image }] }),
    });
    const rendered: string[] = [];
    const attachments = createAttachments(host.call, events().on, host.call, (name, data) => (rendered.push(name), host.call(name, data)));
    expect(await attachments.list("mabc10-abc123")).toEqual([ref] as never);
    const result = await attachments.inspect("mabc10-abc123", importing.id, { kind: "pdf_pages", pages: [2] });
    expect(result).toMatchObject({ ok: true, kind: "pdf_pages", pages: [{ page: 2 }] });
    expect(rendered).toEqual(["attachments.inspect"]);
    expect(host.calls()[1]).toEqual({ name: "attachments.inspect", data: { conversationId: "mabc10-abc123", id: importing.id, representation: { kind: "pdf_pages", pages: [2] } } });
  });

  test("attachments.state reaches the listeners; an import that ended before its pick answered is answered as it ended", async () => {
    const bus = events();
    let answer: (value: unknown) => void = () => {};
    const host = createFakeHost({ "attachments.pick": () => new Promise((resolve) => (answer = resolve)) });
    const attachments = createAttachments(host.call, bus.on);
    const seen: PendingAttachment[] = [];
    const stop = attachments.onState((file) => seen.push(file));
    const picked = attachments.pick({ conversationId: null, pendingBytes: 0, pendingCount: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    bus.send("attachments.state", { file: ready });
    answer({ files: [importing] });
    expect(await picked).toEqual([ready]);
    expect(seen).toEqual([ready]);
    stop();
    bus.send("attachments.state", { file: importing });
    expect(seen.length).toBe(1);
  });

  test("a pick goes through pickCall (the one with no timeout, as services.ts wires it); the rest don't", async () => {
    const host = createFakeHost({ "attachments.pick": () => ({ files: [] }), "attachments.prune": () => ({ removed: 0 }) });
    const picks: string[] = [];
    const attachments = createAttachments(host.call, events().on, (name, data) => (picks.push(name), host.call(name, data)));
    await attachments.pick({ conversationId: null, pendingBytes: 0, pendingCount: 0 });
    await attachments.prune([]);
    expect(picks).toEqual(["attachments.pick"]);
  });

  test("a rejected call rejects with only its name", async () => {
    const attachments = createAttachments(createFakeHost({ "attachments.pick": () => { throw new Error("detail"); } }).call, events().on);
    await expect(attachments.pick({ conversationId: null, pendingBytes: 0, pendingCount: 0 })).rejects.toThrow("attachments.pick failed");
  });

  test("deleting a Conversation deletes its attachments, as services.ts wires it", async () => {
    const host = createFakeHost({ "attachments.deleteConversation": () => null });
    const attachments = createAttachments(host.call, events().on);
    const conversations = createConversationStore(new FakeHostFiles(), { defaultChoice: DEFAULT_CHOICE, onDelete: (id) => attachments.deleteConversation(id) });
    const { id } = await conversations.create();
    await conversations.delete(id);
    expect(host.calls()).toEqual([{ name: "attachments.deleteConversation", data: { conversationId: id } }]);
  });
});
