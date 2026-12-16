// run_command's tool cards: what each command looks like running and done, which outcomes are problems, and
// that a card rebuilt from the stored args and details (a reopened Conversation) equals the live one.
import { describe, expect, test } from "nsh/test";
import { FakeExecution } from "@morph0/contracts/fakes";
import { FakeAppStore, FakeBuilder, FakeRuntime } from "@morph0/contracts/fakes";
import type { CommandResult, Json } from "@morph0/contracts";
import { createAgentTools, doneCard, runningCard } from "../index";

async function card(args: Record<string, unknown>, result: Partial<CommandResult>) {
  const apps = new FakeAppStore();
  const execution = new FakeExecution(apps);
  const builder = new FakeBuilder();
  const { tools } = createAgentTools({ apps, builder, runtime: new FakeRuntime(apps, builder), writeData: async () => {}, conversationId: "c1", confirmDiscard: async () => true, execution });
  execution.commandScript.push(result);
  const reply = await tools.run_command.execute("t", args as never);
  const text = reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
  const live = doneCard("run_command", args as Json, { isError: false, text, details: reply.details });
  // Rebuilt from what the Conversation stores (args and details, JSON round-tripped).
  const stored = JSON.parse(JSON.stringify({ args, details: reply.details }));
  expect(doneCard("run_command", stored.args, { isError: false, text: "", details: stored.details })).toEqual(live);
  return live;
}

describe("run_command cards", () => {
  test("running: the command and what it reads, never the Mini App card", () => {
    expect(runningCard("run_command", { command: "grep", path: "/inputs/a.csv", patterns: ["x"], app: "budget" })).toEqual({ text: "Running `grep` on `/inputs/a.csv`…", problem: false, app: null });
    expect(runningCard("run_command", { command: "ls" }).text).toBe("Running `ls` on `/workspace`…");
    expect(runningCard("run_command", { command: "diff", left: "a.ts", right: "b.ts" }).text).toBe("Running `diff` on `a.ts and b.ts`…");
  });

  test("done: per command, with counts; no match isn't a problem", async () => {
    const grep = { command: "grep", path: "/inputs/a.csv", patterns: ["Leave"], count: true };
    expect(await card(grep, { command: "grep", matched: true, count: 12 })).toEqual({ text: "Searched `a.csv`: 12 matches", problem: false, app: null });
    expect(await card(grep, { command: "grep", matched: true, count: 1 })).toMatchObject({ text: "Searched `a.csv`: 1 match" });
    expect(await card(grep, { command: "grep", exitCode: 1, matched: false })).toEqual({ text: "Searched `a.csv`: no matches", problem: false, app: null });
    expect(await card({ command: "wc", path: "/inputs/a.csv", mode: "lines" }, { command: "wc", count: 42 })).toMatchObject({ text: "Counted lines in `a.csv`: 42", problem: false });
    expect(await card({ command: "ls", path: "/workspace" }, { command: "ls", backend: "broker" })).toMatchObject({ text: "Listed `/workspace`" });
    expect(await card({ command: "head", path: "lib/a.ts", lines: 3 }, { command: "head" })).toMatchObject({ text: "Read `a.ts`" });
    expect(await card({ command: "diff", left: "a.ts", right: "b.ts" }, { command: "diff", backend: "broker" })).toMatchObject({ text: "Compared `a.ts and b.ts`" });
    expect(await card({ command: "sha256sum", path: "a.ts" }, { command: "sha256sum", truncated: true })).toMatchObject({ text: "Ran `sha256sum` on `a.ts` (output cut)" });
  });

  test("problems: error, timeout, refused, not available; cancelled is not one", async () => {
    const sort = { command: "sort", path: "a.txt" };
    expect(await card(sort, { command: "sort", status: "unsupported", message: "sort isn't available on this device: use execute_python." })).toEqual({ text: "Ran `sort`: not available on this device", problem: true, app: null });
    expect(await card(sort, { command: "sort", status: "timeout" })).toMatchObject({ text: "Ran `sort`: timed out", problem: true });
    expect(await card(sort, { command: "sort", status: "denied" })).toMatchObject({ text: "Ran `sort`: refused", problem: true });
    expect(await card(sort, { command: "sort", status: "error", exitCode: 2 })).toMatchObject({ text: "Ran `sort`: exit 2", problem: true });
    expect(await card(sort, { command: "sort", status: "cancelled" })).toMatchObject({ text: "Ran `sort`: cancelled", problem: false });
  });

  test("a refused request (the tool threw) is a problem card naming the command", () => {
    expect(doneCard("run_command", { command: "grep" }, { isError: true, text: "grep needs path.", details: null })).toEqual({ text: "Couldn't run `grep`: grep needs path.", problem: true, app: null });
  });
});

describe("attachment cards", () => {
  test("running and done, from args and the stored details alone", () => {
    expect(runningCard("list_attachments", {}).text).toBe("Listing attachments…");
    expect(runningCard("inspect_attachment", { id: "att-m1-a", kind: "pdf_pages", pages: [3, 4] }).text).toBe("Inspecting `att-m1-a` p. 3–4…");
    const done = (args: Json, details: Json, isError = false) => doneCard("inspect_attachment", args, { isError, text: isError ? "The PDF is password-protected." : "", details });
    expect(done({ id: "att-m1-a", kind: "pdf_pages", pages: [3, 4] }, { attachmentId: "att-m1-a", name: "report.pdf", pages: [3, 4] })).toEqual({ text: "Viewed `report.pdf` p. 3–4", problem: false, app: null });
    expect(done({ id: "att-m1-a", kind: "text" }, { name: "notes.md", startLine: 1, endLine: 40 }).text).toBe("Read `notes.md` lines 1–40");
    expect(done({ id: "att-m1-a", kind: "csv" }, { name: "a.csv", startRow: 0, rows: 20 }).text).toBe("Read `a.csv` rows 1–20");
    expect(done({ id: "att-m1-a", kind: "image" }, { name: "p.jpg", status: "unsupported" }).text).toBe("Didn't view `p.jpg`: the model can't view images");
    expect(done({ id: "att-m1-a", kind: "pdf_pages", pages: [1] }, null, true)).toEqual({ text: "Couldn't inspect `att-m1-a`: The PDF is password-protected.", problem: true, app: null });
    expect(doneCard("list_attachments", {}, { isError: false, text: "", details: { total: 2, offset: 0, count: 2 } }).text).toBe("Listed 2 attachments");
  });
});

describe("artifact cards", () => {
  const py = (outputs: Json, status = "ok") => doneCard("execute_python", { code: "1" }, { isError: false, text: "", details: { status, exitCode: status === "ok" ? 0 : 1, durationMs: 5, truncated: false, outputs, errors: [] } });

  test("a run's snapshotted outputs give its artifact cards, with the same one-line card", () => {
    const outputs = [
      { path: "/outputs/report.csv", sizeBytes: 1234, artifactId: "art-m1-aaa", name: "report.csv", mimeType: "text/csv", sha256: "a".repeat(64) },
      { path: "/outputs/charts/a.png", sizeBytes: 64, artifactId: "art-m1-bbb", name: "a.png", mimeType: "image/png", sha256: "b".repeat(64) },
    ];
    const card = py(outputs);
    expect(card.text).toBe("Ran Python: exit 0, 2 outputs");
    expect(card.artifacts).toEqual([
      { id: "art-m1-aaa", name: "report.csv", path: "/outputs/report.csv", mimeType: "text/csv", sizeBytes: 1234 },
      { id: "art-m1-bbb", name: "a.png", path: "/outputs/charts/a.png", mimeType: "image/png", sizeBytes: 64 },
    ]);
    // Rebuilt from what the Conversation stores, it is the same.
    expect(py(JSON.parse(JSON.stringify(outputs)))).toEqual(card);
  });

  test("legacy outputs give metadata-only cards; a failed run, or none, gives no cards; a bad id is no id", () => {
    expect(py([{ path: "/outputs/old.csv", sizeBytes: 3 }]).artifacts).toEqual([{ id: null, name: "old.csv", path: "/outputs/old.csv", mimeType: null, sizeBytes: 3 }]);
    expect(py([], "error").artifacts).toBe(undefined);
    expect(py([]).artifacts).toBe(undefined);
    expect(py([{ path: "/outputs/x.bin", sizeBytes: 1, artifactId: "../x", mimeType: "text/html" }]).artifacts).toEqual([{ id: null, name: "x.bin", path: "/outputs/x.bin", mimeType: null, sizeBytes: 1 }]);
    expect(py([{ path: "/etc/passwd", sizeBytes: 1 }]).artifacts).toBe(undefined);
  });

  test("list_artifacts and inspect_attachment of a generated file", () => {
    expect(runningCard("list_artifacts", {}).text).toBe("Listing generated files…");
    expect(doneCard("list_artifacts", {}, { isError: false, text: "", details: { total: 3, offset: 0, count: 3 } }).text).toBe("Listed 3 generated files");
    expect(doneCard("list_artifacts", {}, { isError: false, text: "", details: { total: 0, offset: 0, count: 0 } }).text).toBe("No generated files");
    expect(doneCard("inspect_attachment", { id: "art-m1-aaa", kind: "csv" }, { isError: false, text: "", details: { artifactId: "art-m1-aaa", name: "report.csv", startRow: 0, rows: 5 } }).text).toBe("Read `report.csv` rows 1–5");
  });
});

describe("app_files and app_sql cards", () => {
  test("running: what each op touches, never the Mini App card", () => {
    expect(runningCard("app_files", { app: "budget", version: "draft", op: "list" })).toEqual({ text: "Listing app files…", problem: false, app: null });
    expect(runningCard("app_files", { app: "budget", version: "draft", op: "read", path: "a.txt" }).text).toBe("Reading `a.txt`…");
    expect(runningCard("app_files", { app: "budget", version: "draft", op: "write", path: "a.txt" }).text).toBe("Writing `a.txt`…");
    expect(runningCard("app_files", { app: "budget", version: "draft", op: "delete", path: "a.txt" }).text).toBe("Deleting `a.txt`…");
    expect(runningCard("app_sql", { app: "budget", version: "stable", db: "notes", sql: "SELECT 1" })).toEqual({ text: "Running SQL on `notes`…", problem: false, app: null });
  });

  test("done, from the args and stored details alone; a failure is a problem card", () => {
    const done = (name: string, args: Json, details: Json) => doneCard(name, args, { isError: false, text: "", details });
    expect(done("app_files", { app: "budget", version: "draft", op: "list" }, { count: 2 })).toEqual({ text: "Listed the draft files", problem: false, app: null });
    expect(done("app_files", { app: "budget", version: "draft", op: "read", path: "a.txt" }, { bytes: 3 }).text).toBe("Read `a.txt`");
    expect(done("app_files", { app: "budget", version: "draft", op: "write", path: "a.txt" }, { app: "budget", bytes: 3 })).toEqual({ text: "Wrote `a.txt` in Draft data", problem: false, app: null });
    expect(done("app_files", { app: "budget", version: "stable", op: "write", path: "a.txt" }, {}).text).toBe("Wrote `a.txt` in persistent data");
    expect(done("app_files", { app: "budget", version: "draft", op: "delete", path: "a.txt" }, { deleted: true }).text).toBe("Deleted `a.txt`");
    expect(done("app_sql", { app: "budget", version: "draft", db: "notes" }, { rows: 3 }).text).toBe("Ran SQL on `notes`: 3 rows");
    expect(done("app_sql", { app: "budget", version: "draft", db: "notes" }, { changes: 2 }).text).toBe("Ran SQL on `notes`: 2 changed");
    expect(doneCard("app_sql", { db: "notes" }, { isError: true, text: "This version is running.", details: null })).toEqual({ text: "Couldn't run SQL on `notes`: This version is running.", problem: true, app: null });
    expect(doneCard("app_files", { op: "write", path: "a.txt" }, { isError: true, text: "Invalid path.", details: null }).text).toBe("Couldn't write `a.txt`: Invalid path.");
  });
});
