// Every fake in `@morph0/contracts/fakes` passes the same contract suite its real implementation will.
import { describe, expect, test } from "nsh/test";
import { FakeAppData, FakeArtifacts, fakeAgentToolsWorld, FakeAppStore, FakeBuilder, FakeExecution, fakeAppStoreWorld, fakeRuntimeWorld, fakeTurnRunnerWorld, fakeConversationStoreWorld, FakeHostFiles, FakeTokenStore, fakeProviderAuthWorld } from "../src/fakes";
import { ARTIFACT_ID } from "../src/artifacts";
import { agentToolsContract, appStoreContract, builderContract, runtimeContract, turnRunnerContract, conversationStoreContract, hostFilesContract, providerAuthContract, tokenStoreContract } from "../src/contract";

tokenStoreContract("FakeTokenStore", () => {
  const backing = FakeTokenStore.backing();
  return () => new FakeTokenStore(backing);
});

hostFilesContract("FakeHostFiles", () => {
  const backing = FakeHostFiles.backing();
  return () => new FakeHostFiles(backing);
});

providerAuthContract("FakeProviderAuth", () => fakeProviderAuthWorld());

appStoreContract("FakeAppStore", () => fakeAppStoreWorld());

conversationStoreContract("FakeConversationStore", () => fakeConversationStoreWorld());

builderContract("FakeBuilder", () => new FakeBuilder());

runtimeContract("FakeRuntime", () => fakeRuntimeWorld());

turnRunnerContract("FakeTurnRunner over scripted Codex SSE", (setup) => fakeTurnRunnerWorld(setup));

agentToolsContract("createFakeAgentTools", () => fakeAgentToolsWorld());

describe("FakeExecution", () => {
  test("records requests and signals, plays its script, commits a successful app run, and honours an aborted signal", async () => {
    const apps = new FakeAppStore();
    const { id } = await apps.create({ name: "Budget", description: "x", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage"] });
    const execution = new FakeExecution(apps);
    execution.script.push({ stdout: "hi\n", files: { "lib/a.ts": "a" } }, { status: "error", exitCode: 1, files: { "lib/a.ts": "b" } });
    const controller = new AbortController();
    const first = await execution.runPython({ conversationId: "c-1", app: id, code: "1" }, controller.signal);
    expect(first).toMatchObject({ status: "ok", stdout: "hi\n", draft: { status: "committed", changes: [{ path: "lib/a.ts", change: "added" }] } });
    const second = await execution.runPython({ conversationId: "c-1", app: id, code: "2" });
    expect(second.draft).toEqual({ app: id, status: "skipped", changes: [] });
    expect(await apps.readFile(id, "draft", "lib/a.ts")).toBe("a");
    controller.abort();
    expect(await execution.runPython({ conversationId: "c-1", code: "3" }, controller.signal)).toMatchObject({ status: "cancelled" });
    expect(execution.requests.map((r) => r.code)).toEqual(["1", "2", "3"]);
    expect(execution.signals[0]).toBe(controller.signal);
    await execution.deleteConversation("c-1");
    expect(execution.deletedConversations).toEqual(["c-1"]);
  });
});

describe("FakeArtifacts", () => {
  test("snapshots a successful run's outputs, previews and inspects them, scripts export and share, and prunes", async () => {
    const artifacts = new FakeArtifacts();
    const execution = new FakeExecution(null, artifacts);
    execution.script.push(
      { outputs: [{ path: "/outputs/report.csv", sizeBytes: 9 }, { path: "/outputs/blob.bin", sizeBytes: 3 }], contents: { "/outputs/report.csv": "a,b\n1,2\n" } },
      { status: "error", exitCode: 1, outputs: [{ path: "/outputs/x.csv", sizeBytes: 1 }] },
    );
    const first = await execution.runPython({ conversationId: "c-1", code: "1" });
    const [csv, bin] = first.outputs;
    expect(ARTIFACT_ID.test(csv.artifactId!)).toBe(true);
    expect(csv).toMatchObject({ name: "report.csv", mimeType: "text/csv" });
    expect(bin.mimeType).toBe("application/octet-stream");
    expect((await execution.runPython({ conversationId: "c-1", code: "2" })).outputs).toEqual([]);
    expect((await artifacts.list("c-1")).map((a) => a.id)).toEqual([csv.artifactId, bin.artifactId]);
    expect(await artifacts.preview("c-1", csv.artifactId!)).toEqual({ kind: "csv", columns: ["a", "b"], rows: [["1", "2"]], more: false });
    expect(await artifacts.preview("c-1", bin.artifactId!)).toEqual({ kind: "none" });
    expect(await artifacts.inspect("c-1", csv.artifactId!, { kind: "csv" })).toMatchObject({ ok: true, rows: [["1", "2"]] });
    artifacts.nextExport = { status: "cancelled" };
    expect(await artifacts.export("c-1", csv.artifactId!)).toEqual({ status: "cancelled" });
    expect(await artifacts.export("c-1", csv.artifactId!)).toEqual({ status: "saved" });
    expect(await artifacts.share("c-1", bin.artifactId!)).toEqual({ status: "shared" });
    expect(await artifacts.pruneUnreferenced("c-1", [csv.artifactId!])).toBe(1);
    expect(await artifacts.preview("c-1", bin.artifactId!)).toEqual({ kind: "gone" });
    expect(await artifacts.prune([])).toBe(1);
    expect(await artifacts.export("c-1", csv.artifactId!)).toMatchObject({ status: "failed" });
  });
});

describe("FakeExecution.runCommand", () => {
  test("records requests and signals, plays its script, and resolves cancelled for an aborted signal", async () => {
    const execution = new FakeExecution();
    execution.commandScript.push({ stdout: "2\n", count: 2 });
    const request = { conversationId: "c-1", request: { command: "wc" as const, path: "a.txt", mode: "lines" as const } };
    expect(await execution.runCommand(request)).toEqual({ status: "ok", backend: "toybox", exitCode: 0, command: "wc", stdout: "2\n", stderr: "", truncated: false, durationMs: 0, count: 2 });
    expect(await execution.runCommand(request)).toMatchObject({ status: "ok", stdout: "" });
    const controller = new AbortController();
    controller.abort();
    expect(await execution.runCommand(request, controller.signal)).toEqual({ status: "cancelled", command: "wc", stdout: "", stderr: "", truncated: false, durationMs: 0 });
    expect(execution.commandRequests.length).toBe(3);
    expect(execution.commandSignals[2]).toBe(controller.signal);
    const during = new AbortController();
    execution.onCommand = () => during.abort();
    expect((await execution.runCommand(request, during.signal)).status).toBe("cancelled");
  });
});

describe("FakeAppData", () => {
  test("keeps each version's files apart, lists every level sorted, and reads text or base64 from an offset", async () => {
    const data = new FakeAppData();
    await data.write("budget", "draft", "notes/today.txt", "hello", { encoding: "utf8" });
    await data.write("budget", "draft", "notes/today.txt", " there", { encoding: "utf8", append: true });
    await data.write("budget", "draft", "blob.bin", "AAEC/w==", { encoding: "base64" });
    expect(await data.list("budget", "draft")).toEqual({
      entries: [
        { path: "blob.bin", type: "file", size: 4, modified: 0 },
        { path: "notes", type: "directory", size: 0, modified: 0 },
        { path: "notes/today.txt", type: "file", size: 11, modified: 0 },
      ],
      truncated: false,
    });
    expect(await data.list("budget", "stable")).toEqual({ entries: [], truncated: false });
    expect(await data.read("budget", "draft", "notes/today.txt", { encoding: "utf8", offset: 6 })).toEqual({ data: "there", encoding: "utf8", size: 11, offset: 6, bytesRead: 5 });
    expect((await data.read("budget", "draft", "blob.bin", { encoding: "base64" })).data).toBe("AAEC/w==");
    await expect(data.read("budget", "stable", "blob.bin", { encoding: "utf8" })).rejects.toThrow("No file");
    await expect(data.read("budget", "draft", "../x", { encoding: "utf8" })).rejects.toThrow("Invalid path");
  });

  test("delete needs recursive for a directory; a running version refuses changes; sql plays its script", async () => {
    const data = new FakeAppData();
    await data.write("budget", "draft", "a/b.txt", "x", { encoding: "utf8" });
    await expect(data.delete("budget", "draft", "a")).rejects.toThrow("recursive");
    expect(await data.delete("budget", "draft", "a", true)).toBe(true);
    expect(await data.delete("budget", "draft", "a")).toBe(false);
    data.running.add("budget/draft");
    await expect(data.write("budget", "draft", "a.txt", "x", { encoding: "utf8" })).rejects.toThrow("This version is running");
    await expect(data.sql("budget", "draft", "notes", "SELECT 1")).rejects.toThrow("This version is running");
    data.sqlScript.push({ columns: ["n"], rows: [[1]] });
    expect(await data.sql("budget", "stable", "notes", "SELECT ?", [1])).toEqual({ columns: ["n"], rows: [[1]], truncated: false, changes: 0, lastInsertRowid: 0 });
    expect(data.sqlRequests).toEqual([{ app: "budget", version: "stable", db: "notes", sql: "SELECT ?", params: [1] }]);
  });
});
