// execute_python's sandbox over Kotlin's execution.* calls (a schema-checking fake host): the run id, no
// host.call timeout on the run, cancel on abort, and a deleted Conversation's files going with it.
import { describe, expect, test } from "nsh/test";
import { COMMAND_RUN_ID, PYTHON_RUN_ID } from "@morph0/contracts";
import type { CommandResult, ExecutionResult, HostCall } from "@morph0/contracts";
import { createFakeHost, FakeHostFiles } from "@morph0/contracts/fakes";
import { createConversationStore } from "@morph0/conversations";
import { createExecution, newCommandRunId, newRunId } from "./execution";
import { DEFAULT_CHOICE } from "./ui/chat-state";

const ok: ExecutionResult = { status: "ok", exitCode: 0, stdout: "1\n", stderr: "", truncated: false, durationMs: 4, outputs: [] };
const cancelled: ExecutionResult = { status: "cancelled", stdout: "", stderr: "", truncated: false, durationMs: 9, outputs: [], draft: { app: "budget", status: "skipped", changes: [] } };

describe("createExecution", () => {
  test("runs with a fresh run id through the long call (no timeout); other calls go the plain way", async () => {
    const host = createFakeHost({ "execution.runPython": () => ok, "execution.deleteConversation": () => null });
    const long: string[] = [];
    const plain: string[] = [];
    const call: HostCall = (name, data) => (plain.push(name), host.call(name, data));
    const longCall: HostCall = (name, data) => (long.push(name), host.call(name, data));
    const execution = createExecution(call, longCall);
    expect(await execution.runPython({ conversationId: "mabc10-abc123", app: "budget", code: "print(1)", args: ["a"], timeoutMs: 5000 })).toEqual(ok);
    await execution.deleteConversation("mabc10-abc123");
    expect([long, plain]).toEqual([["execution.runPython"], ["execution.deleteConversation"]]);
    const sent = host.calls()[0].data as Record<string, unknown>;
    expect(PYTHON_RUN_ID.test(sent.runId as string)).toBe(true);
    expect(sent).toEqual({ runId: sent.runId, conversationId: "mabc10-abc123", app: "budget", code: "print(1)", args: ["a"], timeoutMs: 5000 });
    expect(newRunId() === newRunId()).toBe(false);
  });

  test("an abort mid-run sends execution.cancel with the same id and resolves with Kotlin's cancelled result", async () => {
    let finish: (result: ExecutionResult) => void = () => {};
    const host = createFakeHost({
      "execution.runPython": () => new Promise<ExecutionResult>((resolve) => (finish = resolve)),
      "execution.cancel": () => (finish(cancelled), true),
    });
    const execution = createExecution(host.call);
    const controller = new AbortController();
    const running = execution.runPython({ conversationId: "mabc10-abc123", app: "budget", code: "while True: pass" }, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(await running).toEqual(cancelled);
    const [run, cancel] = host.calls();
    expect(cancel).toEqual({ name: "execution.cancel", data: { runId: (run.data as { runId: string }).runId } });
  });

  test("an already-aborted turn makes no host call; a later abort sends nothing more", async () => {
    const host = createFakeHost({ "execution.runPython": () => ok, "execution.cancel": () => false });
    const execution = createExecution(host.call);
    const controller = new AbortController();
    controller.abort();
    expect(await execution.runPython({ conversationId: "mabc10-abc123", code: "1" }, controller.signal)).toMatchObject({ status: "cancelled", outputs: [] });
    expect(host.calls()).toEqual([]);
    const later = new AbortController();
    await execution.runPython({ conversationId: "mabc10-abc123", code: "1" }, later.signal);
    later.abort();
    expect(host.calls().map((c) => c.name)).toEqual(["execution.runPython"]);
  });

  test("a reply that breaks the schema (a native path) fails the call", async () => {
    const host = createFakeHost({ "execution.runPython": () => ({ ...ok, outputs: [{ path: "/data/user/0/dev.morph0/files/x", sizeBytes: 1 }] }) });
    await expect(createExecution(host.call).runPython({ conversationId: "mabc10-abc123", code: "1" })).rejects.toThrow("execution.runPython");
  });

  test("deleting a Conversation deletes its Python files", async () => {
    const host = createFakeHost({ "execution.deleteConversation": () => null });
    const execution = createExecution(host.call);
    const conversations = createConversationStore(new FakeHostFiles(), { defaultChoice: DEFAULT_CHOICE, onDelete: (id) => execution.deleteConversation(id) });
    const { id } = await conversations.create();
    await conversations.delete(id);
    expect(host.calls()).toEqual([{ name: "execution.deleteConversation", data: { conversationId: id } }]);
  });
});

describe("createExecution.runCommand", () => {
  const grep: CommandResult = { status: "ok", command: "grep", backend: "toybox", exitCode: 0, stdout: "1:alpha\n", stderr: "", truncated: false, durationMs: 9, matched: true };
  const request = { conversationId: "mabc10-abc123", app: "budget", request: { command: "grep" as const, path: "/workspace/App.tsx", patterns: ["alpha"] }, timeoutMs: 5000 };

  test("runs with a fresh cmd- id through the long call", async () => {
    const host = createFakeHost({ "execution.runCommand": () => grep });
    const long: string[] = [];
    const execution = createExecution(host.call, (name, data) => (long.push(name), host.call(name, data)));
    expect(await execution.runCommand(request)).toEqual(grep);
    expect(long).toEqual(["execution.runCommand"]);
    const sent = host.calls()[0].data as Record<string, unknown>;
    expect(COMMAND_RUN_ID.test(sent.runId as string)).toBe(true);
    expect(sent).toEqual({ runId: sent.runId, ...request });
    expect(newCommandRunId() === newCommandRunId()).toBe(false);
  });

  test("an abort mid-command sends execution.cancel with its id and resolves with Kotlin's answer", async () => {
    const cancelled: CommandResult = { status: "cancelled", command: "grep", stdout: "", stderr: "", truncated: false, durationMs: 3 };
    let finish: (result: CommandResult) => void = () => {};
    const host = createFakeHost({
      "execution.runCommand": () => new Promise<CommandResult>((resolve) => (finish = resolve)),
      "execution.cancel": () => (finish(cancelled), true),
    });
    const controller = new AbortController();
    const running = createExecution(host.call).runCommand(request, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(await running).toEqual(cancelled);
    const [run, cancel] = host.calls();
    expect(cancel).toEqual({ name: "execution.cancel", data: { runId: (run.data as { runId: string }).runId } });
  });

  test("an already-aborted turn makes no host call", async () => {
    const host = createFakeHost({ "execution.runCommand": () => grep });
    const controller = new AbortController();
    controller.abort();
    expect(await createExecution(host.call).runCommand(request, controller.signal)).toMatchObject({ status: "cancelled", command: "grep" });
    expect(host.calls()).toEqual([]);
  });
});
