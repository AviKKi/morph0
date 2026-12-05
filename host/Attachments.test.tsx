// The composer's attachments (C1): chips that import, fail and retry; a send that waits for imports and
// carries the ready files; a sent message's file chips.
import { describe, expect, open, test } from "nsh/test";

const HARNESS = "./test/attach-harness.tsx";

describe("attaching files in the composer", () => {
  test("a pick adds one chip per file: importing with progress until ready, ready with its size, failed with why", async () => {
    const app = await open(HARNESS);
    await app.waitFor("id:attach-button");
    expect(app.shows("id:attachments")).toBe(false);
    await app.press("id:attach-button");
    await app.waitFor("id:attachments");
    expect(app.shows("id:attachment-att-a-1 >> text:report.pdf")).toBe(true);
    await app.waitFor("id:attachment-att-a-1 >> text:40%");
    expect(app.shows("id:attachment-att-b-1 >> text:812 B")).toBe(true);
    expect(app.shows("text:The file's contents don't match its type.")).toBe(true);
    await app.host.send("test.finish");
    await app.waitFor("id:attachment-progress-att-a-1", { state: "gone" });
    expect(app.shows("id:attachment-att-a-1 >> text:2.3 MB · 12 pages")).toBe(true);
  });

  test("a failed file offers Retry, which imports it again; × removes a chip", async () => {
    const app = await open(HARNESS);
    await app.waitFor("id:attach-button");
    await app.press("id:attach-button");
    await app.waitFor("id:retry-att-c-1");
    await app.press("id:retry-att-c-1");
    await app.waitFor("id:attachment-progress-att-c-1");
    expect(app.shows("id:retry-att-c-1")).toBe(false);
    await app.press("id:remove-att-b-1");
    await app.waitFor("id:attachment-att-b-1", { state: "gone" });
    expect(app.shows("id:attachment-att-a-1")).toBe(true);
  });

  test("picking the same file again does not duplicate it", async () => {
    const app = await open(HARNESS);
    await app.waitFor("id:attach-button");
    await app.press("id:attach-button");
    await app.waitFor("id:attachment-att-a-1");
    await app.press("id:attach-button");
    expect(app.shows("id:attachment-att-a-1")).toBe(true);
    await app.press("id:remove-att-a-1");
    await app.waitFor("id:attachment-att-a-1", { state: "gone" });
  });

  test("Send waits while a file imports, then sends the ready files with no text; the failed one stays", async () => {
    const app = await open(HARNESS);
    await app.waitFor("id:attach-button");
    await app.press("id:attach-button");
    await app.waitFor("id:attachment-att-a-1");
    expect(app.enabled("id:chat-send")).toBe(false);
    await app.host.send("test.finish");
    await app.waitFor("id:attachment-progress-att-a-1", { state: "gone" });
    expect(app.enabled("id:chat-send")).toBe(true);
    await app.press("id:chat-send");
    await app.waitFor("id:sent-attachments");
    expect(app.shows("id:sent-attachment-att-a-1 >> text:report.pdf")).toBe(true);
    expect(app.shows("id:sent-attachment-att-b-1 >> text:data.csv")).toBe(true);
    expect(app.shows("id:sent-attachment-att-c-1")).toBe(false);
    await app.waitFor("text:Got them.");
    expect(app.shows("id:attachment-att-a-1")).toBe(false);
    expect(app.shows("id:attachment-att-c-1")).toBe(true);
  });

  test("without an attachment store the composer has no attach button", async () => {
    const app = await open(HARNESS, { host: { params: { attachments: false } } });
    await app.waitFor("id:chat-input");
    expect(app.shows("id:attach-button")).toBe(false);
  });
});
