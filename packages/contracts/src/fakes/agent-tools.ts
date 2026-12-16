import { formatDiagnostic } from "../builder";
import { validateCommandRequest } from "../command";
import { AGENT_TOOLS } from "../tools";
import type { AppStore, ReleaseLock } from "../apps";
import type { Builder } from "../builder";
import type { Json } from "../json";
import type { Runtime } from "../runtime";
import type { AgentTool, AgentToolName, AgentToolParams, AgentToolSet, MiniAppDataUpdate, ToolResult } from "../tools";
import type { AgentToolsWorld } from "../contract/agent-tools";
import type { Execution } from "../execution";
import type { AppData } from "../app-data";
import { FakeAppData } from "./app-data";
import { FakeExecution } from "./execution";
import { FakeAppStore } from "./app-store";
import { FakeBuilder } from "./builder";
import { FakeRuntime } from "./runtime";

export type FakeAgentToolsDeps = {
  apps: AppStore;
  builder: Builder;
  runtime: Runtime;
  writeData(update: MiniAppDataUpdate): Promise<void>;
  /** The Conversation whose turn uses these tools: the owner of the edit locks they take. */
  conversationId: string;
  /** Asks the user to confirm a discard. */
  confirmDiscard(app: string): Promise<boolean>;
  /** Called by propose_keep: shows the Keep card. */
  proposeKeep?(app: string): void;
  /** execute_python's sandbox. */
  execution?: Execution;
  /** app_files and app_sql. */
  appData?: AppData;
};

/**
 * The Agent's tools over the given AppStore/Builder/Runtime, without agent-tools' extras (no lint, no
 * fuzzy edit matching, a one-line stand-in for NSH docs). Edit locks are held until `releaseLocks()`,
 * as agent-tools holds them until the turn ends.
 */
export function createFakeAgentTools(deps: FakeAgentToolsDeps): { tools: AgentToolSet; releaseLocks(): void } {
  const locks = new Map<string, ReleaseLock>();
  const editing = async (app: string) => {
    if (!locks.has(app)) locks.set(app, await deps.apps.lockForEdit(app, deps.conversationId));
  };
  const compiled = async (app: string, path: string): Promise<ToolResult> => {
    const result = await deps.builder.compileFile(path, await deps.apps.readFile(app, "draft", path));
    return result.ok ? reply(`Wrote ${path}. It compiles.`) : reply(`Wrote ${path}. Syntax errors:\n${result.errors.map(formatDiagnostic).join("\n")}`);
  };

  const run: { [K in AgentToolName]: (p: AgentToolParams[K], signal?: AbortSignal) => Promise<ToolResult> } = {
    list_apps: async () => {
      const apps = await deps.apps.list();
      return reply(apps.map((a) => `${a.id}: ${a.name} (${[a.hasStable && "Stable", a.hasDraft && "Draft"].filter(Boolean).join(" + ")}) ${a.description}`).join("\n") || "No Mini Apps yet.");
    },
    create_app: async (p) => {
      const app = await deps.apps.create(p);
      await editing(app.id);
      return reply(`Created ${app.name} as a Draft with id ${app.id}.`, { app: app.id });
    },
    update_app_info: async ({ app, ...patch }) => {
      await editing(app);
      return reply(JSON.stringify(await deps.apps.updateInfo(app, patch)));
    },
    list_files: async ({ app }) => reply((await deps.apps.listFiles(app, await version(deps.apps, app))).join("\n")),
    read_file: async ({ app, path, offset = 1, limit }) => {
      const lines = (await deps.apps.readFile(app, await version(deps.apps, app), path)).split("\n");
      return reply(lines.slice(offset - 1, limit === undefined ? undefined : offset - 1 + limit).join("\n"));
    },
    write_file: async ({ app, path, content }) => {
      await editing(app);
      await deps.apps.writeFile(app, path, content);
      return compiled(app, path);
    },
    edit_file: async ({ app, path, edits }) => {
      await editing(app);
      let content = await deps.apps.readFile(app, await version(deps.apps, app), path);
      for (const { oldText, newText } of edits) {
        const at = content.indexOf(oldText);
        if (at === -1) throw new Error(`Could not find the exact text in ${path}. The old text must match exactly.`);
        if (content.indexOf(oldText, at + 1) !== -1) throw new Error(`The text appears more than once in ${path}. Add context to make it unique.`);
        content = content.slice(0, at) + newText + content.slice(at + oldText.length);
      }
      await deps.apps.writeFile(app, path, content);
      return compiled(app, path);
    },
    delete_file: async ({ app, path }) => {
      await editing(app);
      await deps.apps.deleteFile(app, path);
      return reply(`Deleted ${path}.`);
    },
    run_draft: async ({ app }) => {
      const result = await deps.runtime.runDraft(app);
      const parts = [result.ok ? "The Draft runs without errors." : "The Draft has problems."];
      if (result.buildErrors.length > 0) parts.push(`Build errors:\n${result.buildErrors.map(formatDiagnostic).join("\n")}`);
      if (result.runtimeError) parts.push(`Runtime error: ${result.runtimeError.message}\n${result.runtimeError.stack}`);
      const warnings = result.console.filter((l) => l.level === "warn" || l.level === "error");
      if (warnings.length > 0) parts.push(`Console:\n${warnings.map((l) => `${l.level}: ${l.text}`).join("\n")}`);
      return reply(parts.join("\n\n"), result as unknown as Json);
    },
    read_logs: async ({ app, version: v, lines }) => reply((await deps.apps.readLogs(app, v, lines)).join("\n") || "No console output."),
    read_data: async ({ app, version: v, key }) => reply(JSON.stringify(await deps.apps.readData(app, v, key), null, 2)),
    write_data: async (update) => {
      await editing(update.app);
      await deps.writeData(update);
      return reply(`Updated ${update.version} data.`, { app: update.app, version: update.version });
    },
    app_files: async ({ app, version: v, op, path, content, encoding = "utf8", append, offset, recursive }) => {
      if (!deps.appData) throw new Error("Mini App files aren't available on this Host.");
      if (op === "list") return reply((await deps.appData.list(app, v, path)).entries.map((e) => (e.type === "directory" ? `${e.path}/` : `${e.path}  ${e.size} B`)).join("\n") || "No files yet.");
      if (path === undefined) throw new Error(`app_files ${op} needs a path.`);
      if (op === "read") return reply((await deps.appData.read(app, v, path, { encoding, ...(offset !== undefined ? { offset } : {}) })).data);
      await editing(app);
      if (op === "write") {
        if (content === undefined) throw new Error("app_files write needs content.");
        await deps.appData.write(app, v, path, content, { encoding, ...(append ? { append } : {}) });
        return reply(`Wrote ${path}.`, { app, version: v });
      }
      return reply((await deps.appData.delete(app, v, path, recursive)) ? `Deleted ${path}.` : `Nothing at ${path}.`, { app, version: v });
    },
    app_sql: async ({ app, version: v, db, sql, params }) => {
      if (!deps.appData) throw new Error("Mini App files aren't available on this Host.");
      await editing(app);
      const result = await deps.appData.sql(app, v, db, sql, params);
      return reply(result.columns.length > 0 ? JSON.stringify(result.rows) : `OK: ${result.changes} rows changed.`, { app, version: v });
    },
    nsh_docs: async ({ topics }) => reply(topics.map((t) => `# ${t}\n(NSH documentation for ${t} is served here by agent-tools.)`).join("\n\n")),
    propose_keep: async ({ app }) => {
      await deps.apps.get(app);
      deps.proposeKeep?.(app);
      return reply("Showed the user a Keep card. Only the user can Keep.");
    },
    discard_draft: async ({ app }) => {
      await editing(app);
      if (!(await deps.confirmDiscard(app))) throw new Error("The user chose to keep the Draft.");
      await deps.apps.discard(app);
      return reply("Discarded the Draft.");
    },
    execute_python: async ({ code, args, timeoutMs, app }, signal) => {
      if (app !== undefined) await editing(app);
      if (!deps.execution) throw new Error("Python isn't available in this Host.");
      const result = await deps.execution.runPython({ conversationId: deps.conversationId, code, ...(app !== undefined ? { app } : {}), ...(args ? { args } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }, signal);
      return reply(`Python: ${result.status}${result.exitCode !== undefined ? ` (exit ${result.exitCode})` : ""}. Draft: ${result.draft?.status ?? "none"}.\n${result.stdout}${result.stderr}`, { status: result.status, ...(result.draft ? { app: result.draft.app } : {}) });
    },
    run_command: async ({ app, timeoutMs, ...request }, signal) => {
      // Read-only: no edit lock, nothing changed.
      const checked = validateCommandRequest(request);
      if (!deps.execution) throw new Error("run_command isn't available in this Host.");
      const result = await deps.execution.runCommand({ conversationId: deps.conversationId, request: checked, ...(app !== undefined ? { app } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }, signal);
      return reply(`${result.command}: ${result.status}.\n${result.stdout}${result.stderr}`, { command: result.command, status: result.status });
    },
    list_attachments: async () => reply("No attachments in this Conversation.", { total: 0, offset: 0, count: 0 }),
    list_artifacts: async () => reply("No generated files in this Conversation.", { total: 0, offset: 0, count: 0 }),
    inspect_attachment: async () => {
      throw new Error("Attachments aren't available in this Host.");
    },
  };

  const tools = Object.fromEntries(
    (Object.keys(AGENT_TOOLS) as AgentToolName[]).map((name) => {
      const tool: AgentTool = { name, label: name.replace(/_/g, " "), ...AGENT_TOOLS[name], execute: (_id, params, signal) => run[name](params as never, signal) };
      return [name, tool];
    }),
  ) as AgentToolSet;
  return {
    tools,
    releaseLocks() {
      for (const release of locks.values()) release();
      locks.clear();
    },
  };
}

/** The AgentToolSet contract's world over fakes. */
export function fakeAgentToolsWorld(): AgentToolsWorld {
  const apps = new FakeAppStore();
  const builder = new FakeBuilder();
  const runtime = new FakeRuntime(apps, builder);
  const execution = new FakeExecution(apps);
  const appData = new FakeAppData();
  let confirm = true;
  return {
    apps,
    execution,
    appData,
    toolsFor: (conversationId) => createFakeAgentTools({ apps, builder, runtime, writeData: (update) => apps.updateData(update), conversationId, confirmDiscard: async () => confirm, execution, appData }).tools,
    writeData: (id, version, key, value) => apps.writeData(id, version, key, value),
    answerDiscard: (answer) => (confirm = answer),
  };
}

/** The Draft when there is one, else Stable: what the Agent's read tools see. */
async function version(apps: AppStore, app: string) {
  return (await apps.get(app)).hasDraft ? ("draft" as const) : ("stable" as const);
}

function reply(text: string, details: Json = null): ToolResult {
  return { content: [{ type: "text", text }], details };
}
