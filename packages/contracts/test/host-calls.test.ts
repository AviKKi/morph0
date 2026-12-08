// Every host.call message has a schema, and the validator agrees with the shared examples Kotlin's
// validator also runs (android/contracts). A validating fake host fails tests that break the schemas.
import { describe, expect, test } from "nsh/test";
import examples from "../schemas/host-calls.examples.json";
import { createFakeHost, HOST_MESSAGES, hostMessage, validateHostMessage } from "../src/host-calls";
import { ARTIFACT_ID } from "../src/artifacts";
import type { HostMessagePart } from "../src/host-calls";

const shared = (examples as any).examples as Record<string, Record<HostMessagePart, { valid: unknown[]; invalid: unknown[] }>>;

describe("host.call schemas", () => {
  test("every message has examples, and every example names a known message", () => {
    expect(Object.keys(shared).sort()).toEqual([...HOST_MESSAGES].sort());
  });

  for (const name of HOST_MESSAGES) {
    test(`${name}: valid examples pass, invalid ones fail`, () => {
      const parts = hostMessage(name).kind === "call" ? (["request", "reply"] as const) : (["data"] as const);
      expect(Object.keys(shared[name]).sort()).toEqual([...parts].sort());
      for (const part of parts) {
        const { valid, invalid } = shared[name][part];
        expect(valid.length > 0 && invalid.length > 0).toBe(true);
        for (const value of valid) expect([part, validateHostMessage(name, part, value)]).toEqual([part, []]);
        for (const value of invalid) expect([part, validateHostMessage(name, part, value).length > 0]).toEqual([part, true]);
      }
    });
  }

  test("the namespaces stay apart: Mini App views send only morph0.*, never host.*/auth.*", () => {
    for (const name of HOST_MESSAGES) {
      const message = hostMessage(name);
      if (message.from === "miniapp") expect(name.startsWith("morph0.")).toBe(true);
      if (name.startsWith("morph0.")) expect(message.from === "miniapp" || (message.kind === "event" && message.to === "miniapp")).toBe(true);
    }
  });

  test("an unknown message name is an error, not a pass", () => {
    expect(() => validateHostMessage("host.nope", "request", null)).toThrow("unknown host.call message host.nope");
  });
});

describe("createFakeHost", () => {
  test("answers calls with the handlers and records them", async () => {
    const host = createFakeHost({ "files.read": ({ path }) => (path === "a.txt" ? "hi" : null) });
    expect(await host.call("files.read", { path: "a.txt" })).toBe("hi");
    expect(host.calls()).toEqual([{ name: "files.read", data: { path: "a.txt" } }]);
  });

  test("rejects a request that breaks its schema before the handler sees it", async () => {
    let seen = false;
    const host = createFakeHost({ "files.read": () => ((seen = true), null) });
    await expect(host.call("files.read", { path: "../etc" })).rejects.toThrow("files.read request: $.path: does not match");
    expect(seen).toBe(false);
  });

  test("rejects when the fake's own reply breaks the schema, so fakes can't drift", async () => {
    const host = createFakeHost({ "files.exists": () => "yes" as any });
    await expect(host.call("files.exists", { path: "a" })).rejects.toThrow("files.exists reply: $: expected boolean");
  });

  test("a call with no handler, or of an event, fails as on a device", async () => {
    const host = createFakeHost({});
    await expect(host.call("host.ping")).rejects.toThrow("host.ping failed");
    await expect(host.call("runtime.crashed", {})).rejects.toThrow("runtime.crashed is an event, not a call");
  });

  test("a handler that throws rejects with only the call's name, like the android-shell router", async () => {
    const host = createFakeHost({ "auth.tokens.load": () => { throw new Error("secret detail"); } });
    await expect(host.call("auth.tokens.load")).rejects.toThrow("auth.tokens.load failed");
  });
});

describe("attachment references", () => {
  const ref = {
    id: "att-mabc12-x7k2p9", conversationId: "mabc10-abc123", displayName: "a.csv", mimeType: "text/csv", sizeBytes: 1,
    sha256: "a".repeat(64), workspacePath: "/inputs/a.csv", state: "ready",
  };
  const reply = (r: object) => ({ ok: true, refs: [r] });

  test("only a ready reference with a logical /inputs path is one", () => {
    expect(validateHostMessage("attachments.commit", "reply", reply(ref))).toEqual([]);
    for (const bad of [{ state: "importing" }, { workspacePath: "/data/user/0/dev.morph0/files/attachments/x/original" }, { workspacePath: "/inputs/../a.csv" }, { id: "../a" }]) {
      expect(validateHostMessage("attachments.commit", "reply", reply({ ...ref, ...bad })).length > 0).toBe(true);
    }
  });
});

describe("execution results", () => {
  const ok = { status: "ok", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputs: [] };
  const valid = (r: object) => validateHostMessage("execution.runPython", "reply", r);

  test("paths are logical: outputs under /outputs/, Draft changes relative source paths", () => {
    expect(valid({ ...ok, outputs: [{ path: "/outputs/charts/a.png", sizeBytes: 1 }], draft: { app: "budget", status: "committed", changes: [{ path: "lib/a.ts", change: "added" }] } })).toEqual([]);
    for (const path of ["/data/user/0/dev.morph0/files/workspaces/c/outputs/a", "/outputs/../x", "/outputs/", "outputs/a", "/outputs/.hidden"]) {
      expect([path, valid({ ...ok, outputs: [{ path, sizeBytes: 1 }] }).length > 0]).toEqual([path, true]);
    }
    for (const path of ["/abs/App.tsx", "../App.tsx", "notes.txt"]) {
      expect([path, valid({ ...ok, draft: { app: "budget", status: "committed", changes: [{ path, change: "added" }] } }).length > 0]).toEqual([path, true]);
    }
  });

  test("the model never picks mounts or limits beyond the ceilings", () => {
    const request = { runId: "py-a-b", conversationId: "mabc10-abc123", code: "1" };
    expect(validateHostMessage("execution.runPython", "request", request)).toEqual([]);
    for (const extra of [{ mounts: {} }, { writeQuotaBytes: 1 }, { timeoutMs: 0 }, { timeoutMs: 120_001 }, { args: Array(33).fill("a") }]) {
      expect(validateHostMessage("execution.runPython", "request", { ...request, ...extra }).length > 0).toBe(true);
    }
  });
});

describe("artifacts", () => {
  const ok = { status: "ok", exitCode: 0, stdout: "", stderr: "", truncated: false, durationMs: 1, outputs: [] };
  const output = { path: "/outputs/report.csv", sizeBytes: 1, artifactId: "art-mabc12-x7k2p9", name: "report.csv", mimeType: "text/csv", sha256: "a".repeat(64) };

  test("ARTIFACT_ID takes only art- ids, and the schema agrees", () => {
    for (const id of ["art-mabc12-x7k2p9", "art-a-b"]) expect([id, ARTIFACT_ID.test(id), validateHostMessage("artifacts.preview", "request", { conversationId: "a-b", id })]).toEqual([id, true, []]);
    for (const id of ["att-mabc12-x7k2p9", "art-../x", "art-A-b", "art-a", "../art-a-b", "art-a-b/c"]) {
      expect([id, ARTIFACT_ID.test(id), validateHostMessage("artifacts.preview", "request", { conversationId: "a-b", id }).length > 0]).toEqual([id, false, true]);
    }
  });

  test("an output carries its snapshot's id, and a result from before artifacts still validates", () => {
    expect(validateHostMessage("execution.runPython", "reply", { ...ok, outputs: [output] })).toEqual([]);
    expect(validateHostMessage("execution.runPython", "reply", { ...ok, outputs: [{ path: "/outputs/report.csv", sizeBytes: 1 }] })).toEqual([]);
    for (const bad of [{ artifactId: "att-a-b" }, { mimeType: "text/csv; charset=utf-8" }, { sha256: "x" }, { name: "../a" }]) {
      expect(validateHostMessage("execution.runPython", "reply", { ...ok, outputs: [{ ...output, ...bad }] }).length > 0).toBe(true);
    }
  });

  test("a preview is a thumbnail, lines, CSV rows, none or gone: never markup to render", () => {
    for (const kind of ["html", "svg", "markdown"]) expect(validateHostMessage("artifacts.preview", "reply", { kind, text: "<b>x</b>" }).length > 0).toBe(true);
    expect(validateHostMessage("artifacts.preview", "reply", { kind: "text", lines: Array(9).fill("x"), cut: true }).length > 0).toBe(true);
  });
});

describe("command results", () => {
  test("execution.cancel takes a Python run's id or a command's, nothing else", () => {
    for (const runId of ["py-a-b", "cmd-a-b"]) expect(validateHostMessage("execution.cancel", "request", { runId })).toEqual([]);
    for (const runId of ["sh-a-b", "cmd-", "cmd-A-b", "cmd-a-b; rm"]) expect(validateHostMessage("execution.cancel", "request", { runId }).length > 0).toBe(true);
  });

  test("execution.runCommand takes only a cmd- id, a typed request and a bounded timeout", () => {
    const request = { runId: "cmd-a-b", conversationId: "mabc10-abc123", request: { command: "ls" } };
    expect(validateHostMessage("execution.runCommand", "request", request)).toEqual([]);
    for (const extra of [{ runId: "py-a-b" }, { timeoutMs: 999 }, { timeoutMs: 30_001 }, { argv: ["ls"] }, { request: { command: "ls", path: "/x", argv: [] } }]) {
      expect(validateHostMessage("execution.runCommand", "request", { ...request, ...extra }).length > 0).toBe(true);
    }
  });

  test("a result's output is capped and its fields typed", () => {
    const ok = { status: "ok", command: "wc", stdout: "2\n", stderr: "", truncated: false, durationMs: 1, count: 2 };
    expect(validateHostMessage("execution.runCommand", "reply", ok)).toEqual([]);
    for (const bad of [{ count: -1 }, { stdout: "x".repeat(16_385) }, { message: "x".repeat(301) }, { command: "sh" }]) {
      expect(validateHostMessage("execution.runCommand", "reply", { ...ok, ...bad }).length > 0).toBe(true);
    }
  });
});
