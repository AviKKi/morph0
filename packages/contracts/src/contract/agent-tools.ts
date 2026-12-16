// The AgentToolSet contract: the tools' names and schemas, and the rules #10 puts on them (Draft-only
// edits, compile on write, the edit lock, confirmation before discard, nothing the Agent may not do).
import { describe, expect, test } from "nsh/test";
import { AGENT_TOOL_NAMES, AGENT_TOOLS } from "../tools";
import type { AppStore, Version } from "../apps";
import type { AgentToolParams, AgentToolSet, ToolResult } from "../tools";
import type { FakeExecution } from "../fakes/execution";
import type { FakeAppData } from "../fakes/app-data";

export type AgentToolsWorld = {
  /** The tools as one Conversation's turn gets them (they lock Mini Apps for that Conversation). */
  toolsFor(conversationId: string): AgentToolSet;
  /** The store the tools act on. */
  apps: AppStore;
  /** Plays the Bridge writing a Mini App's storage. */
  writeData(id: string, version: Version, key: string, value: string): Promise<void>;
  /** How the user answers discard_draft's confirmation from now on. */
  answerDiscard(confirm: boolean): void;
  /** execute_python's sandbox, scripted: the tools must be given it. */
  execution: FakeExecution;
  /** A Mini App's files and databases (app_files, app_sql): the tools must be given it. */
  appData: FakeAppData;
};

const text = (result: ToolResult) => result.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
const newApp: AgentToolParams["create_app"] = { name: "Budget Tracker", description: "Track spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage"] };

export function agentToolsContract(name: string, makeWorld: () => AgentToolsWorld | Promise<AgentToolsWorld>) {
  async function setup() {
    const world = await makeWorld();
    const tools = world.toolsFor("conversation-1");
    const created = await tools.create_app.execute("t0", newApp);
    const id = (await world.apps.list())[0].id;
    return { world, tools, id, created };
  }

  describe(`AgentToolSet contract: ${name}`, () => {
    test("has exactly the contract's tools, each with its contract schema", async () => {
      const { tools } = await setup();
      expect(Object.keys(tools).sort()).toEqual([...AGENT_TOOL_NAMES].sort());
      for (const tool of AGENT_TOOL_NAMES) {
        expect(tools[tool].name).toBe(tool);
        expect(tools[tool].parameters).toEqual(AGENT_TOOLS[tool].parameters);
        expect(tools[tool].label.length > 0 && tools[tool].description.length > 0).toBe(true);
      }
    });

    test("create_app makes a Draft-only Mini App and tells the Agent its id; list_apps shows it", async () => {
      const { tools, id, created } = await setup();
      expect(id).toBe("budget-tracker");
      expect(text(created)).toContain("budget-tracker");
      const listed = text(await tools.list_apps.execute("t1", {}));
      expect(listed).toContain("budget-tracker");
      expect(listed).toContain("Budget Tracker");
    });

    test("write_file writes into the Draft and returns the file's syntax errors as path:line:col", async () => {
      const { world, tools, id } = await setup();
      const clean = await tools.write_file.execute("t1", { app: id, path: "lib/util.ts", content: "export const one = 1;\n" });
      expect(await world.apps.readFile(id, "draft", "lib/util.ts")).toBe("export const one = 1;\n");
      expect(text(clean).length > 0).toBe(true);
      const broken = await tools.write_file.execute("t2", { app: id, path: "lib/bad.ts", content: "const a = 1;\nconst b = [1, 2;\n" });
      expect(text(broken)).toContain("lib/bad.ts:2:");
    });

    test("read_file and list_files see the Draft; offset/limit pick lines", async () => {
      const { tools, id } = await setup();
      await tools.write_file.execute("t1", { app: id, path: "lib/util.ts", content: "one\ntwo\nthree\n" });
      expect(text(await tools.list_files.execute("t2", { app: id }))).toContain("lib/util.ts");
      const part = text(await tools.read_file.execute("t3", { app: id, path: "lib/util.ts", offset: 2, limit: 1 }));
      expect(part).toContain("two");
      expect(part).not.toContain("three");
      await expect(tools.read_file.execute("t4", { app: id, path: "nope.ts" })).rejects.toThrow("nope.ts");
    });

    test("edit_file replaces exact text, and says so when the text isn't there", async () => {
      const { world, tools, id } = await setup();
      await tools.write_file.execute("t1", { app: id, path: "lib/util.ts", content: "export const one = 1;\nexport const two = 2;\n" });
      await tools.edit_file.execute("t2", { app: id, path: "lib/util.ts", edits: [{ oldText: "two = 2", newText: "two = 22" }] });
      expect(await world.apps.readFile(id, "draft", "lib/util.ts")).toBe("export const one = 1;\nexport const two = 22;\n");
      await expect(tools.edit_file.execute("t3", { app: id, path: "lib/util.ts", edits: [{ oldText: "three", newText: "3" }] })).rejects.toThrow("lib/util.ts");
    });

    test("delete_file can't delete App.tsx", async () => {
      const { tools, id } = await setup();
      await expect(tools.delete_file.execute("t1", { app: id, path: "App.tsx" })).rejects.toThrow("App.tsx");
    });

    test("run_draft reports build errors to the Agent", async () => {
      const { tools, id } = await setup();
      await tools.write_file.execute("t1", { app: id, path: "App.tsx", content: 'import { mount } from "nsh";\nmount(() => (\n' });
      const report = text(await tools.run_draft.execute("t2", { app: id }));
      expect(report).toContain("App.tsx:2:");
    });

    test("read_data reads storage and writes nothing", async () => {
      const { world, tools, id } = await setup();
      await world.writeData(id, "draft", "entries", '[{"amount":5}]');
      const data = text(await tools.read_data.execute("t1", { app: id, version: "draft" }));
      expect(data).toContain("entries");
      expect(data).toContain("amount");
      expect(await world.apps.readData(id, "draft")).toEqual({ entries: '[{"amount":5}]' });
    });

    test("write_data updates one key in the chosen data, rejects stale edits and keeps seed data on Keep", async () => {
      const { world, tools, id } = await setup();
      const update = { app: id, version: "stable" as const, key: "entries", expected: null, value: "[1]" };
      await tools.write_data.execute("seed", update);
      await tools.write_data.execute("retry", update);
      await world.writeData(id, "draft", "entries", "[2]");
      await expect(tools.write_data.execute("stale", { ...update, value: "[3]" })).rejects.toThrow("stored value changed");
      expect(await world.apps.readData(id, "draft")).toEqual({ entries: "[2]" });
      await world.apps.keep(id);
      expect(await world.apps.readData(id, "stable")).toEqual({ entries: "[1]" });
      await tools.write_data.execute("remove", { ...update, expected: "[1]", value: null });
      expect(await world.apps.readData(id, "stable")).toEqual({});
    });

    test("app_files writes, lists and reads a version's files; writes take the edit lock and reads don't", async () => {
      const { world, tools, id } = await setup();
      await tools.app_files.execute("t1", { app: id, version: "draft", op: "write", path: "notes/today.txt", content: "hello" });
      expect(text(await tools.app_files.execute("t2", { app: id, version: "draft", op: "list" }))).toContain("notes/today.txt");
      expect(text(await tools.app_files.execute("t3", { app: id, version: "draft", op: "read", path: "notes/today.txt" }))).toContain("hello");
      expect(world.appData.area(id, "stable").size).toBe(0);
      const other = world.toolsFor("conversation-2");
      expect(text(await other.app_files.execute("t4", { app: id, version: "draft", op: "read", path: "notes/today.txt" }))).toContain("hello");
      await expect(other.app_files.execute("t5", { app: id, version: "draft", op: "delete", path: "notes/today.txt" })).rejects.toThrow("Budget Tracker is being edited in another Conversation");
      await expect(other.app_sql.execute("t6", { app: id, version: "draft", db: "notes", sql: "DELETE FROM t" })).rejects.toThrow("Budget Tracker is being edited in another Conversation");
      expect(world.appData.sqlRequests).toEqual([]);
    });

    test("another Conversation can't change a Mini App this one is editing", async () => {
      const { world, tools, id } = await setup();
      await tools.write_file.execute("t1", { app: id, path: "lib/a.ts", content: "export {};\n" });
      const other = world.toolsFor("conversation-2");
      const busy = "Budget Tracker is being edited in another Conversation";
      await expect(other.write_file.execute("t2", { app: id, path: "lib/b.ts", content: "export {};\n" })).rejects.toThrow(busy);
      await expect(other.edit_file.execute("t3", { app: id, path: "lib/a.ts", edits: [{ oldText: "export", newText: "x" }] })).rejects.toThrow(busy);
      await expect(other.delete_file.execute("t4", { app: id, path: "lib/a.ts" })).rejects.toThrow(busy);
      await expect(other.update_app_info.execute("t5", { app: id, name: "Mine" })).rejects.toThrow(busy);
      await expect(other.write_data.execute("data", { app: id, version: "draft", key: "entries", expected: null, value: "[]" })).rejects.toThrow(busy);
      await expect(other.discard_draft.execute("t6", { app: id })).rejects.toThrow(busy);
      expect(await world.apps.get(id)).toMatchObject({ name: "Budget Tracker", hasDraft: true });
    });

    test("update_app_info changes app.json but never the id", async () => {
      const { world, tools, id } = await setup();
      await tools.update_app_info.execute("t1", { app: id, name: "Money", capabilities: ["storage", "sms.read"] });
      expect(await world.apps.get(id)).toMatchObject({ id, name: "Money", capabilities: ["storage", "sms.read"] });
    });

    test("read_logs reads a version's console lines", async () => {
      const { world, tools, id } = await setup();
      await world.apps.appendLogs(id, "draft", ["warn: total is NaN"]);
      expect(text(await tools.read_logs.execute("t1", { app: id, version: "draft" }))).toContain("total is NaN");
    });

    test("propose_keep never keeps: only the user does", async () => {
      const { world, tools, id } = await setup();
      await tools.propose_keep.execute("t1", { app: id });
      expect(await world.apps.get(id)).toMatchObject({ hasStable: false, hasDraft: true });
    });

    test("discard_draft asks the user first, and does nothing when they say no", async () => {
      const { world, tools, id } = await setup();
      await tools.write_file.execute("t1", { app: id, path: "App.tsx", content: "v1" });
      await world.apps.keep(id);
      await tools.write_file.execute("t2", { app: id, path: "App.tsx", content: "v2" });
      world.answerDiscard(false);
      await expect(tools.discard_draft.execute("t3", { app: id })).rejects.toThrow();
      expect((await world.apps.get(id)).hasDraft).toBe(true);
      world.answerDiscard(true);
      await tools.discard_draft.execute("t4", { app: id });
      expect(await world.apps.get(id)).toMatchObject({ hasStable: true, hasDraft: false });
    });

    test("an unknown Mini App id is an error naming it", async () => {
      const { tools } = await setup();
      await expect(tools.list_files.execute("t1", { app: "nope" })).rejects.toThrow("nope");
    });

    test("execute_python runs in the turn's Conversation; with app it takes the edit lock", async () => {
      const { world, tools, id } = await setup();
      world.execution.script.push({ stdout: "42\n", files: { "lib/data.ts": "export const d = 1;\n" } });
      const result = text(await tools.execute_python.execute("t1", { app: id, code: "print(42)" }));
      expect(result).toContain("42");
      expect(world.execution.requests.map((r) => [r.conversationId, r.app, r.code])).toEqual([["conversation-1", id, "print(42)"]]);
      expect(await world.apps.readFile(id, "draft", "lib/data.ts")).toBe("export const d = 1;\n");
      const other = world.toolsFor("conversation-2");
      await expect(other.execute_python.execute("t2", { app: id, code: "print(1)" })).rejects.toThrow("Budget Tracker is being edited in another Conversation");
      // Without app it touches no Mini App: no lock needed.
      await other.execute_python.execute("t3", { code: "print(1)" });
      expect(world.execution.requests.length).toBe(2);
    });

    test("a failed execute_python leaves the Draft as it was", async () => {
      const { world, tools, id } = await setup();
      const before = await world.apps.readFile(id, "draft", "App.tsx");
      world.execution.script.push({ status: "error", exitCode: 1, stderr: "Traceback", files: { "App.tsx": "broken" } });
      expect(text(await tools.execute_python.execute("t1", { app: id, code: "raise SystemExit(1)" }))).toContain("Traceback");
      expect(await world.apps.readFile(id, "draft", "App.tsx")).toBe(before);
    });

    test("run_command runs in the turn's Conversation, takes no edit lock, and refuses a command outside its set", async () => {
      const { world, tools, id } = await setup();
      world.execution.commandScript.push({ command: "grep", stdout: "1:alpha\n", matched: true });
      // Another Conversation holds the app's edit lock: a read still runs.
      const other = world.toolsFor("conversation-2");
      expect(text(await other.run_command.execute("t1", { command: "grep", path: "/workspace/App.tsx", patterns: ["alpha"], app: id }))).toContain("1:alpha");
      expect(world.execution.commandRequests).toEqual([{ conversationId: "conversation-2", app: id, request: { command: "grep", path: "/workspace/App.tsx", patterns: ["alpha"] } }]);
      await expect(tools.run_command.execute("t2", { command: "sh", path: "a" } as never)).rejects.toThrow("Unknown command");
      await expect(tools.run_command.execute("t3", { command: "cat", path: "a", patterns: ["x"] } as never)).rejects.toThrow("cat doesn't take patterns");
      expect(world.execution.commandRequests.length).toBe(1);
    });

    test("nsh_docs answers with documentation text", async () => {
      const { tools } = await setup();
      expect(text(await tools.nsh_docs.execute("t1", { topics: ["signal"] })).length > 0).toBe(true);
    });
  });
}
