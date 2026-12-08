// run_command's request contract: TS's validateCommandRequest, the host.call schema ($defs.commandRequest) and the
// tool's flat schema agree on the shared examples Kotlin's parser also runs (CommandRequestParseTest).
import { describe, expect, test } from "nsh/test";
import examples from "../schemas/command-requests.examples.json";
import hostCalls from "../schemas/host-calls.json";
import hostExamples from "../schemas/host-calls.examples.json";
import { COMMAND_NAMES, commandBranchSchema, commandPaths, validateCommandRequest } from "../src/command";
import { validateHostMessage } from "../src/host-calls";
import { validate } from "../src/schema";
import { AGENT_TOOLS } from "../src/tools";

const { valid, invalid } = examples as { valid: unknown[]; invalid: unknown[] };
const wrap = (request: unknown) => ({ runId: "cmd-mabc12-x7k2p9", conversationId: "mabc10-abc123", request });

describe("run_command requests", () => {
  test("every valid example passes the TS check, the host.call schema and the tool schema", () => {
    for (const request of valid) {
      expect(validateCommandRequest(request)).toEqual(request);
      expect([request, validateHostMessage("execution.runCommand", "request", wrap(request))]).toEqual([request, []]);
      expect([request, validate(AGENT_TOOLS.run_command.parameters, request)]).toEqual([request, []]);
    }
  });

  test("every invalid example is refused by the TS check with a message for the Agent", () => {
    for (const request of invalid) {
      let message = "";
      try {
        validateCommandRequest(request);
      } catch (error) {
        message = (error as Error).message;
      }
      expect([request, message.length > 0]).toEqual([request, true]);
    }
  });

  test("an invalid example that breaks a field's schema breaks the host.call schema too", () => {
    for (const request of invalid) {
      const rule = /not both|exactly one|one of lines|go with fields|ends before|with delete|pass to/;
      let message = "";
      try {
        validateCommandRequest(request);
      } catch (error) {
        message = (error as Error).message;
      }
      if (rule.test(message)) continue;
      expect([request, validateHostMessage("execution.runCommand", "request", wrap(request)).length > 0]).toEqual([request, true]);
    }
  });

  test("$defs.commandRequest is exactly one branch per command, generated from COMMAND_FIELDS", () => {
    const defs = (hostCalls as any).$defs.commandRequest;
    expect(defs.oneOf).toEqual(COMMAND_NAMES.map(commandBranchSchema));
  });

  test("the tool schema is flat (no top-level oneOf) with a required command enum", () => {
    const schema = AGENT_TOOLS.run_command.parameters as Record<string, any>;
    expect(schema.oneOf).toBe(undefined);
    expect(schema.required).toEqual(["command"]);
    expect(schema.properties.command.enum).toEqual([...COMMAND_NAMES]);
    expect(schema.additionalProperties).toBe(false);
  });

  test("messages name the command, the field and what to do", () => {
    const message = (request: unknown) => {
      try {
        validateCommandRequest(request);
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(message({ command: "head", path: "a", lines: 0 })).toBe("head: lines less than 1.");
    expect(message({ command: "grep", path: "a", patterns: ["a\nb"] })).toContain("no newline: pass several patterns instead");
    expect(message({ command: "sh" })).toContain("There is no shell");
    expect(message({ command: "wc", path: "a" })).toBe("wc needs mode.");
    expect(message({ command: "tr", path: "a", from: "é", to: "e" })).toContain("printable ASCII only");
  });

  test("commandPaths names what a request reads", () => {
    expect(commandPaths({ command: "ls" })).toEqual(["/workspace"]);
    expect(commandPaths({ command: "cat", path: "a.ts" })).toEqual(["a.ts"]);
    expect(commandPaths({ command: "diff", left: "a", right: "b" })).toEqual(["a", "b"]);
  });

  test("no valid runCommand example carries a native path", () => {
    const { request, reply } = (hostExamples as any).examples["execution.runCommand"];
    const text = JSON.stringify([request.valid, reply.valid]);
    expect(text.includes("/data/") || text.includes("/storage/")).toBe(false);
  });
});
