// Every fake in `@morph0/contracts/fakes` passes the same contract suite its real implementation will.
import { describe, expect, test } from "nsh/test";
import { fakeAgentToolsWorld, FakeAppStore, FakeBuilder, FakeExecution, fakeAppStoreWorld, fakeRuntimeWorld, fakeTurnRunnerWorld, fakeConversationStoreWorld, FakeHostFiles, FakeTokenStore, fakeProviderAuthWorld } from "../src/fakes";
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
