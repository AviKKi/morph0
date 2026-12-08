// Artifact cards in chat (C3): each published file's name, type and size, a preview loaded once (an image,
// lines or CSV rows as plain text), Save… and Share, a legacy output's metadata only, a gone snapshot. The
// cards' only calls are preview, export and share: nothing opens a file.
import { describe, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const HARNESS = "./test/artifacts-harness.tsx";

async function harness(params: object = {}) {
  const app = await open(HARNESS, { host: { params } });
  await app.waitFor("id:artifact-card-art-h1-csv");
  return app;
}

async function calls(app: App): Promise<string[]> {
  await app.host.send("test.stats");
  return (JSON.parse(app.storage().stats!) as { calls: string[] }).calls;
}

describe("artifact cards", () => {
  test("one per file once the reply is done: name, type and size, and its preview as text or an image", async () => {
    const app = await harness();
    expect(app.shows("id:artifact-card-art-h1-csv >> text:report.csv")).toBe(true);
    expect(app.shows("id:artifact-card-art-h1-csv >> text:text/csv · 1.2 KB")).toBe(true);
    await app.waitFor("id:artifact-preview-art-h1-csv");
    expect(app.shows("id:artifact-preview-art-h1-csv >> text:date · amount")).toBe(true);
    expect(app.shows("id:artifact-preview-art-h1-csv >> text:2026-03-01 · 12")).toBe(true);
    await app.waitFor("id:artifact-preview-art-h2-png");
    expect(app.accessibility("id:artifact-preview-art-h2-png")?.label).toBe("Preview of chart.png");
    expect(app.shows("id:artifact-preview-art-h3-md >> text:# March")).toBe(true);
    // Markup is shown as its text, never rendered.
    expect(app.shows("id:artifact-preview-art-h4-html >> text:<script>alert(1)</script>")).toBe(true);
    // A binary: its type and size, no preview, but Save… and Share.
    expect(app.shows("id:artifact-card-art-h5-bin >> text:application/octet-stream · 4 B")).toBe(true);
    expect(app.shows("id:artifact-preview-art-h5-bin")).toBe(false);
    expect(app.shows("id:artifact-export-art-h5-bin")).toBe(true);
    expect(app.accessibility("id:artifact-export-art-h1-csv")?.label).toBe("Save report.csv");
    expect(app.accessibility("id:artifact-share-art-h1-csv")?.label).toBe("Share report.csv");
    // Each preview loads once.
    expect((await calls(app)).filter((c) => c === "preview art-h1-csv")).toEqual(["preview art-h1-csv"]);
  });

  test("an output from before artifacts shows its metadata only; a gone one says so; neither has buttons", async () => {
    const app = await harness();
    expect(app.shows("id:artifact-card-legacy-old.csv >> text:40 B · saved before artifacts")).toBe(true);
    expect(app.shows("id:artifact-export-legacy-old.csv")).toBe(false);
    expect(app.shows("id:artifact-share-legacy-old.csv")).toBe(false);
    await app.waitFor("id:artifact-card-art-h6-gone >> text:No longer available");
    expect(app.shows("id:artifact-export-art-h6-gone")).toBe(false);
    expect(app.shows("id:artifact-share-art-h6-gone")).toBe(false);
    expect((await calls(app)).some((c) => c.includes("legacy") || c.startsWith("export") || c.startsWith("share"))).toBe(false);
  });

  test("Save… exports once and says Saved; a second tap while the system UI is up is ignored", async () => {
    const app = await harness({ hold: true });
    await app.press("id:artifact-export-art-h1-csv");
    // Busy while the system UI is up: a second tap can't start another.
    await app.waitUntil(() => !app.enabled("id:artifact-export-art-h1-csv"));
    await app.host.send("test.release");
    await app.waitFor("id:artifact-note-art-h1-csv");
    expect(app.shows("text:Saved")).toBe(true);
    expect(app.enabled("id:artifact-export-art-h1-csv")).toBe(true);
    expect((await calls(app)).filter((c) => c.startsWith("export"))).toEqual(["export art-h1-csv"]);
  });

  test("a cancelled save shows nothing; a failed one says why", async () => {
    const cancelled = await harness({ exportResult: { status: "cancelled" } });
    await cancelled.press("id:artifact-export-art-h1-csv");
    await cancelled.waitUntil(async () => (await calls(cancelled)).includes("export art-h1-csv"));
    await cancelled.wait(50);
    expect(cancelled.shows("id:artifact-note-art-h1-csv")).toBe(false);

    const failed = await harness({ exportResult: { status: "failed", message: "Couldn't write the file." } });
    await failed.press("id:artifact-export-art-h3-md");
    await failed.waitFor("id:artifact-note-art-h3-md");
    expect(failed.shows("text:Couldn't save: Couldn't write the file.")).toBe(true);
  });

  test("Share hands the file to the system's share; a refusal says why", async () => {
    const app = await harness();
    await app.press("id:artifact-share-art-h2-png");
    await app.waitUntil(async () => (await calls(app)).includes("share art-h2-png"));
    await app.wait(50);
    expect(app.shows("id:artifact-note-art-h2-png")).toBe(false);

    const refused = await harness({ shareResult: { status: "refused", message: "Apps and executables can't be shared. Use Save… instead." } });
    await refused.press("id:artifact-share-art-h5-bin");
    await refused.waitFor("id:artifact-note-art-h5-bin");
    expect(refused.shows("text:Apps and executables can't be shared. Use Save… instead.")).toBe(true);
    // Only preview, export and share were ever called: nothing opens a file.
    expect((await calls(refused)).every((c) => /^(preview|export|share) /.test(c))).toBe(true);
  });
});
