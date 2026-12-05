// The composer's attachment manager (the UI only: nothing reads an attached file yet).
import { describe, expect, open, test } from "nsh/test";

describe("attaching files in the composer", () => {
  test("the attach button adds one chip per file, and a chip's × removes it", async () => {
    const app = await open("./test/attach-harness.tsx");
    await app.waitFor("id:attach-button");
    expect(app.shows("id:attachments")).toBe(false);
    await app.press("id:attach-button");
    await app.waitFor("id:attachments");
    expect(app.shows("id:attachment-a >> text:report.pdf")).toBe(true);
    expect(app.shows("id:attachment-a >> text:2.3 MB")).toBe(true);
    expect(app.shows("id:attachment-b >> text:812 B")).toBe(true);
    await app.press("id:remove-a");
    await app.waitFor("id:attachment-a", { state: "gone" });
    expect(app.shows("id:attachment-b")).toBe(true);
  });

  test("picking the same file again does not duplicate it", async () => {
    const app = await open("./test/attach-harness.tsx");
    await app.waitFor("id:attach-button");
    await app.press("id:attach-button");
    await app.waitFor("id:attachment-a");
    await app.press("id:attach-button");
    expect(app.shows("id:attachment-a")).toBe(true);
    await app.press("id:remove-a");
    await app.waitFor("id:attachment-a", { state: "gone" });
  });
});
