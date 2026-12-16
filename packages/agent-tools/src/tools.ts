// The Agent's tools (#30): the AgentToolSet contract (packages/contracts src/tools.ts) over the
// AppStore, the Builder and the Runtime. Every tool that changes a Mini App takes its edit lock for the
// Conversation's turn (held until `releaseLocks`). Source changes go into the Draft. A failure
// throws: Pi gives the message to the model as an error
// result. `details` is for the chat's tool cards (src/cards.ts), never for the model.
//
import { AGENT_TOOLS, ARTIFACT_ID, artifactRepresentationsOf, commandPaths, formatDiagnostic, MAX_AGENT_SQL_TEXT, MAX_INSPECT_TEXT_BYTES, representationsOf, validateCommandRequest } from "@morph0/contracts";
import type {
  AgentTool, AgentToolName, AgentToolParams, AgentToolSet, AppData, AppDataRead, AppSqlResult, AppStore, ArtifactRef, Artifacts, AttachmentRef, AttachmentRepresentation, Attachments, Builder, CommandRequest, CommandResult, Execution, ExecutionResult, InspectResult, Json,
  MiniAppDataUpdate, ModelCapabilities, ReleaseLock, RunResult, Runtime, SourceFiles, ToolContent, ToolResult, Version,
} from "@morph0/contracts";
import { lookUpDocs, NSH_DOCS } from "./docs";
import type { NshDocs } from "./docs";
import { applyEdits, prepareEditArguments } from "./edit-diff";
import { lintFiles } from "./lint";

export type AgentToolsDeps = {
  apps: AppStore;
  builder: Builder;
  runtime: Runtime;
  /** Changes one storage key if it still has the expected value. */
  writeData(update: MiniAppDataUpdate): Promise<void>;
  /** The Conversation whose turn uses these tools: the owner of the edit locks they take. */
  conversationId: string;
  /** Asks the user to confirm a discard (discard_draft). */
  confirmDiscard(app: string): Promise<boolean>;
  /** propose_keep: shows the user a Keep card now (without it, the turn's Mini App card has Keep). */
  proposeKeep?(app: string): void;
  /** The NSH docs nsh_docs serves; the vendored ones by default. */
  docs?: NshDocs;
  /** execute_python's sandbox (Kotlin). Without it, execute_python answers that Python is unavailable. */
  execution?: Execution;
  /** execute_python committed files to `app`'s Draft outside the AppStore: the launcher and Mini App cards refresh. */
  onDraftChanged?(app: string): void;
  /** The Conversation's attachments (Kotlin). Without them, list_attachments and inspect_attachment answer that they're unavailable. */
  attachments?: Pick<Attachments, "list" | "inspect">;
  /** The Conversation's generated files (Kotlin). Without them, list_artifacts answers that there are none to list. */
  artifacts?: Pick<Artifacts, "list" | "inspect">;
  /** What the turn's model may be sent: inspect_attachment shows images only with vision. Text-only when absent. */
  capabilities?: ModelCapabilities;
  /** Mini Apps' own files and databases (Kotlin's appData.*). Without it, app_files and app_sql answer that they're unavailable. */
  appData?: AppData;
};

export type AgentTools = {
  tools: AgentToolSet;
  /** Ends the turn's hold on the Mini Apps it edited. Safe to call twice. */
  releaseLocks(): void;
  /** The Mini Apps whose files this turn changed after their last run_draft (or never ran), in order. */
  unrun(): string[];
  /**
   * The turn-end auto-run (#32): runs each `unrun` Mini App's Draft as run_draft would and reports it,
   * `details.auto` set. A Mini App whose Draft is gone (discarded) is skipped. Never throws for a broken
   * Draft; a run that can't happen at all is reported as an error result.
   */
  autoRun(signal?: AbortSignal): Promise<AutoRun[]>;
};

/** One turn-end auto-run: what run_draft would have returned, for the chat's card and the Conversation. */
export type AutoRun = { app: string; isError: boolean; text: string; details: Json };

/** The stopping rule (spec "Agent tools and instructions"): failed build/run cycles in a row per turn. */
export const MAX_FAILED_CYCLES = 5;

const STOPPED = `Stopped after ${MAX_FAILED_CYCLES} failed build/run cycles in a row. Don't change or run the Draft again this turn: tell the user what is still broken and what you tried. They can say "keep trying" to let you go on.`;

/** One-line tool card labels (the contract wants a short label per tool). */
const LABELS: { [K in AgentToolName]: string } = {
  list_apps: "Listed Mini Apps",
  create_app: "Created",
  update_app_info: "Updated",
  list_files: "Listed files",
  read_file: "Read",
  write_file: "Wrote",
  edit_file: "Edited",
  delete_file: "Deleted",
  run_draft: "Ran the Draft",
  read_logs: "Read logs",
  read_data: "Read data",
  write_data: "Updated data",
  app_files: "App files",
  app_sql: "Ran SQL",
  nsh_docs: "Read NSH docs",
  propose_keep: "Proposed Keep",
  discard_draft: "Discarded the Draft",
  execute_python: "Ran Python",
  run_command: "Ran a command",
  list_attachments: "Listed attachments",
  list_artifacts: "Listed generated files",
  inspect_attachment: "Inspected",
};

/** Pi's read limits: at most this many lines or bytes per read_file, with a note on how to go on. */
const READ_MAX_LINES = 2000;
const READ_MAX_BYTES = 50 * 1024;

export function createAgentTools(deps: AgentToolsDeps): AgentTools {
  const { apps, builder, runtime } = deps;
  const vision = deps.capabilities?.vision === true;
  const docs = deps.docs ?? NSH_DOCS;
  const locks = new Map<string, ReleaseLock>();
  /** Mini Apps changed since their last run_draft this turn, in the order first changed. */
  const changed = new Set<string>();
  /** run_draft failures in a row this turn; at MAX_FAILED_CYCLES the turn stops changing and running. */
  let failedCycles = 0;
  let stopped = false;

  /** Takes the Mini App's edit lock for this turn, once. Refused once the stopping rule has fired. */
  async function editing(app: string) {
    if (stopped) throw new Error(STOPPED);
    if (!locks.has(app)) locks.set(app, await apps.lockForEdit(app, deps.conversationId));
  }

  /** Runs the Draft and reports it with the Host lint of its files: run_draft's result. */
  async function runAndReport(app: string, signal?: AbortSignal): Promise<{ result: RunResult; text: string; details: Record<string, Json> }> {
    const result = await runtime.runDraft(app, { signal });
    // It ran: nothing left for the turn-end auto-run (a run that threw leaves the app to it).
    changed.delete(app);
    // A Draft gone meanwhile (discarded) has nothing to lint; the run's report still stands.
    const lintWarnings = lintFiles(await draftFiles(apps, app).catch(() => ({}))).map(formatDiagnostic);
    const text = runReport(result) + (lintWarnings.length > 0 ? `\n\nLint warnings (common NSH mistakes: each renders wrong silently, so fix them):\n${lintWarnings.join("\n")}` : "");
    return { result, text, details: { app, ...(result as unknown as Record<string, Json>), lintWarnings } };
  }

  /** Compiles one file of the Draft alone and says how it went. */
  async function compiled(app: string, path: string, content: string, done: string, extra: Record<string, Json> = {}): Promise<ToolResult> {
    const result = await builder.compileFile(path, content);
    const errors = result.ok ? [] : result.errors.map(formatDiagnostic);
    const text = result.ok ? `${done} It compiles.` : `${done} It has syntax errors; fix them:\n${errors.join("\n")}`;
    return reply(text, { app, path, errors, ...extra });
  }

  const run: { [K in AgentToolName]: (p: AgentToolParams[K], signal?: AbortSignal) => Promise<ToolResult> } = {
    list_apps: async () => {
      const all = await apps.list();
      if (all.length === 0) return reply("No Mini Apps yet.", { count: 0 });
      const lines = all.map((a) => `${a.id}: ${a.name} [${[a.hasStable && "Stable", a.hasDraft && "Draft"].filter(Boolean).join(" + ")}] ${a.description}`);
      return reply(lines.join("\n"), { count: all.length });
    },

    create_app: async (p) => {
      if (stopped) throw new Error(STOPPED);
      const app = await apps.create({ name: p.name, description: p.description, icon: p.icon, capabilities: p.capabilities });
      await editing(app.id);
      changed.add(app.id);
      return reply(
        `Created ${app.name} with id ${app.id}. It exists only as a Draft holding a starter App.tsx; write its files, then run_draft. The id never changes.`,
        { app: app.id, name: app.name },
      );
    },

    update_app_info: async ({ app, ...patch }) => {
      await editing(app);
      const info = await apps.updateInfo(app, patch);
      return reply(`Updated app.json of ${info.id}:\n${JSON.stringify(info, null, 2)}`, { app, name: info.name });
    },

    list_files: async ({ app }) => {
      const version = await readable(apps, app);
      const files = await apps.listFiles(app, version);
      return reply(`${files.join("\n")}\n(${files.length} file${files.length === 1 ? "" : "s"}, ${version === "draft" ? "Draft" : "Stable: no Draft yet"})`, { app, count: files.length });
    },

    read_file: async ({ app, path, offset = 1, limit }) => {
      const content = await apps.readFile(app, await readable(apps, app), path);
      return reply(page(content, path, offset, limit), { app, path });
    },

    write_file: async ({ app, path, content }) => {
      await editing(app);
      await apps.writeFile(app, path, content);
      changed.add(app);
      return compiled(app, path, content, `Wrote ${path} (${lineCount(content)} lines).`);
    },

    edit_file: async ({ app, path, edits }) => {
      await editing(app);
      const before = await apps.readFile(app, await readable(apps, app), path);
      const { content, firstChangedLine } = applyEdits(before, edits, path);
      await apps.writeFile(app, path, content);
      changed.add(app);
      return compiled(app, path, content, `Successfully replaced ${edits.length} block(s) in ${path}.`, { firstChangedLine });
    },

    delete_file: async ({ app, path }) => {
      await editing(app);
      await apps.deleteFile(app, path);
      changed.add(app);
      return reply(`Deleted ${path}.`, { app, path });
    },

    run_draft: async ({ app }, signal) => {
      if (stopped) throw new Error(STOPPED);
      const { result, text, details } = await runAndReport(app, signal);
      failedCycles = result.ok ? 0 : failedCycles + 1;
      if (failedCycles < MAX_FAILED_CYCLES) return reply(text, details);
      stopped = true;
      const stop = `That is ${MAX_FAILED_CYCLES} failed build/run cycles in a row: stop now. Don't call more tools this turn. Tell the user in a few sentences what is still broken and what you tried; they can say "keep trying" to let you go on.`;
      return reply(`${text}\n\n${stop}`, { ...details, stopped: true });
    },

    read_logs: async ({ app, version, lines }) => {
      const logs = await apps.readLogs(app, version, lines);
      return reply(logs.length > 0 ? logs.join("\n") : `No console output from the ${version} yet.`, { app, version, count: logs.length });
    },

    read_data: async ({ app, version, key }) => {
      const data = await apps.readData(app, version, key);
      const keys = Object.keys(data);
      if (keys.length === 0) return reply(key === undefined ? `The ${version}'s localStorage is empty.` : `No key ${JSON.stringify(key)} in the ${version}'s localStorage.`, { app, version, keys: 0 });
      return reply(JSON.stringify(data, null, 2), { app, version, keys: keys.length });
    },
    write_data: async (update, signal) => {
      await editing(update.app);
      if (signal?.aborted) throw new Error("The data update was cancelled.");
      await deps.writeData(update);
      const { app, version, key, value } = update;
      const action = value === null ? "Removed" : "Saved";
      const storage = version === "stable" ? "persistent data" : "Draft data";
      return reply(`${action} ${JSON.stringify(key)} in ${app}'s ${storage}.`, { app, version, removed: value === null });
    },

    app_files: async ({ app, version, op, path, content, encoding = "utf8", append = false, offset, recursive = false }, signal) => {
      const appData = deps.appData;
      if (!appData) throw new Error(APP_DATA_UNAVAILABLE);
      const storage = version === "stable" ? "persistent data" : "Draft data";
      if (op === "list") {
        const { entries, truncated } = await appData.list(app, version, path);
        if (entries.length === 0) return reply(`No files in the ${version} data${path ? ` under ${path}` : ""} yet.`, { app, version, op, ...(path ? { path } : {}), count: 0 });
        const lines = entries.map((e) => (e.type === "directory" ? `${e.path}/` : `${e.path}  ${e.size} B`));
        if (truncated) lines.push(`… more: list a subdirectory (path) to see the rest.`);
        return reply(lines.join("\n"), { app, version, op, ...(path ? { path } : {}), count: entries.length });
      }
      if (path === undefined || path === "") throw new Error(`app_files ${op} needs a path.`);
      if (op === "read") {
        const read = await appData.read(app, version, path, { encoding, ...(offset !== undefined ? { offset } : {}) });
        return reply(readText(read), { app, version, op, path, bytes: read.bytesRead });
      }
      // Changes: the turn's edit lock, as write_data takes it, and none after the stopping rule.
      await editing(app);
      if (signal?.aborted) throw new Error("The change was cancelled.");
      if (op === "write") {
        if (content === undefined) throw new Error("app_files write needs content (the file's text, or base64 with encoding base64).");
        await appData.write(app, version, path, content, { encoding, ...(append ? { append } : {}) });
        const bytes = encoding === "base64" ? Math.floor((content.replace(/=+$/, "").length * 3) / 4) : new TextEncoder().encode(content).length;
        return reply(`${append ? "Appended to" : "Wrote"} ${path} (${bytes} bytes) in ${app}'s ${storage}.`, { app, version, op, path, bytes });
      }
      const deleted = await appData.delete(app, version, path, recursive);
      return reply(deleted ? `Deleted ${path}.` : `Nothing at ${path}.`, { app, version, op, path, deleted });
    },

    app_sql: async ({ app, version, db, sql, params }, signal) => {
      const appData = deps.appData;
      if (!appData) throw new Error(APP_DATA_UNAVAILABLE);
      // A statement's effect can't be told in advance: SQL counts as a change.
      await editing(app);
      if (signal?.aborted) throw new Error("The SQL was cancelled.");
      const result = await appData.sql(app, version, db, sql, params);
      return sqlReply(result, { app, version, db });
    },

    nsh_docs: async ({ topics }) => reply(lookUpDocs(docs, topics), { topics: topics as unknown as Json }),

    propose_keep: async ({ app }) => {
      const summary = await apps.get(app);
      if (!summary.hasDraft) throw new Error(`${summary.name} has no Draft to keep.`);
      deps.proposeKeep?.(app);
      return reply("The user gets a Keep card for the Draft. Only the user can Keep: don't keep asking.", { app });
    },

    discard_draft: async ({ app }) => {
      await editing(app);
      const summary = await apps.get(app);
      if (!summary.hasDraft) throw new Error(`${summary.name} has no Draft to discard.`);
      if (!(await deps.confirmDiscard(app))) throw new Error("The user chose to keep the Draft. It was not discarded.");
      await apps.discard(app);
      return reply(summary.hasStable ? "Discarded the Draft; Stable is unchanged." : `Discarded the Draft. ${summary.name} was never kept, so it is deleted.`, { app });
    },

    execute_python: async ({ code, args, timeoutMs, app }, signal) => {
      // With app, Python edits the Draft: the turn's edit lock first, and refused after the stopping rule. Without
      // one it touches only this Conversation's working files, so it may still run after the stop.
      if (app !== undefined) await editing(app);
      const execution = deps.execution;
      if (!execution) {
        return reply("Python isn't available in this Host: execute_python can't run. Do the work with the other tools.", { status: "unsupported", outputs: [], errors: [] });
      }
      const result = await execution.runPython({ conversationId: deps.conversationId, code, ...(app !== undefined ? { app } : {}), ...(args ? { args } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }, signal);
      const errors: string[] = [];
      if (app !== undefined && result.draft?.status === "committed") {
        // What write_file does after a write: the turn-end auto-run, the launcher, and each changed file compiled.
        changed.add(app);
        deps.onDraftChanged?.(app);
        for (const change of result.draft.changes) {
          if (change.change === "deleted") continue;
          const compiledFile = await builder.compileFile(change.path, await apps.readFile(app, "draft", change.path));
          if (!compiledFile.ok) errors.push(...compiledFile.errors.map(formatDiagnostic));
        }
      }
      // Python never counts toward the stopping rule: that is run_draft's build/run cycles.
      return reply(pythonReport(result, errors), pythonDetails(result, errors));
    },

    run_command: async ({ app, timeoutMs, ...params }, signal) => {
      // Read-only: no edit lock, nothing for the turn-end auto-run, and it still runs after the stopping rule.
      const request = validateCommandRequest(params);
      const execution = deps.execution;
      if (!execution) {
        return reply("run_command isn't available in this Host. Use read_file for a Mini App's source files.", { command: request.command, status: "unsupported", truncated: false, durationMs: 0, path: commandPaths(request)[0] });
      }
      const result = await execution.runCommand({ conversationId: deps.conversationId, request, ...(app !== undefined ? { app } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) }, signal);
      return reply(commandReport(request, result), commandDetails(request, result));
    },

    list_attachments: async ({ offset = 0, limit = DEFAULT_LIST_LIMIT }) => {
      const attachments = deps.attachments;
      if (!attachments) return reply("Attachments aren't available in this Host.", { total: 0, offset, count: 0 });
      const refs = await attachments.list(deps.conversationId);
      if (refs.length === 0) return reply("No files are attached in this Conversation.", { total: 0, offset, count: 0 });
      const shown = refs.slice(offset, offset + limit);
      const lines = shown.map((r) => `- ${describeRef(r)}. Representations: ${offered(r, vision)}`);
      const end = offset + shown.length;
      if (shown.length === 0) lines.push(`(offset ${offset} is past the end: ${refs.length} attachments)`);
      else if (end < refs.length) lines.push(`[Showing ${offset + 1}-${end} of ${refs.length}. Use offset=${end} for more.]`);
      return reply(lines.join("\n"), { total: refs.length, offset, count: shown.length });
    },

    list_artifacts: async ({ offset = 0, limit = DEFAULT_LIST_LIMIT }) => {
      const artifacts = deps.artifacts;
      if (!artifacts) return reply("Generated files aren't available in this Host.", { total: 0, offset, count: 0 });
      const refs = await artifacts.list(deps.conversationId);
      if (refs.length === 0) return reply("No generated files in this Conversation yet: execute_python publishes what it writes to /outputs.", { total: 0, offset, count: 0 });
      const shown = refs.slice(offset, offset + limit);
      const lines = shown.map((r) => `- ${describeArtifact(r)}. Representations: ${offeredKinds(artifactRepresentationsOf(r.mimeType), vision)}`);
      const end = offset + shown.length;
      if (shown.length === 0) lines.push(`(offset ${offset} is past the end: ${refs.length} generated files)`);
      else if (end < refs.length) lines.push(`[Showing ${offset + 1}-${end} of ${refs.length}. Use offset=${end} for more.]`);
      return reply(lines.join("\n"), { total: refs.length, offset, count: shown.length });
    },

    inspect_attachment: async (params, signal) => {
      if (ARTIFACT_ID.test(params.id)) return inspectArtifact(params, signal);
      const attachments = deps.attachments;
      if (!attachments) throw new Error("Attachments aren't available in this Host.");
      const representation = representationOf(params);
      const ref = (await attachments.list(deps.conversationId).catch(() => [] as AttachmentRef[])).find((r) => r.id === params.id);
      const base: Record<string, Json> = { attachmentId: params.id, kind: params.kind, ...(ref ? { name: ref.displayName } : {}) };
      if (IMAGE_KINDS.has(params.kind) && !vision) {
        return reply(
          "Not shown: the selected model can't view images, so this image or page can't be sent to it. Use the attachment's metadata, process the file with execute_python, or ask the user to describe it. Don't claim you saw it.",
          { ...base, status: "unsupported" },
        );
      }
      const result = await attachments.inspect(deps.conversationId, params.id, representation);
      if (signal?.aborted) throw new Error("Cancelled (the user stopped the turn).");
      if (!result.ok) throw new Error(inspectFailure(params.id, result));
      return inspected(params.id, result, base);
    },
  };

  /** inspect_attachment of a generated file (art-…): the same representations, ranges and vision gate. */
  async function inspectArtifact(params: AgentToolParams["inspect_attachment"], signal?: AbortSignal): Promise<ToolResult> {
    const artifacts = deps.artifacts;
    if (!artifacts) throw new Error("Generated files aren't available in this Host.");
    const representation = representationOf(params);
    const ref = (await artifacts.list(deps.conversationId).catch(() => [] as ArtifactRef[])).find((r) => r.id === params.id);
    if (!ref) throw new Error(`No generated file ${params.id} in this Conversation (list_artifacts shows them).`);
    const base: Record<string, Json> = { artifactId: params.id, kind: params.kind, name: ref.name };
    if (IMAGE_KINDS.has(params.kind) && !vision) {
      return reply(
        "Not shown: the selected model can't view images, so this image or page can't be sent to it. Use its metadata, process the file with execute_python, or ask the user to describe it. Don't claim you saw it.",
        { ...base, status: "unsupported" },
      );
    }
    const result = await artifacts.inspect(deps.conversationId, params.id, representation);
    if (signal?.aborted) throw new Error("Cancelled (the user stopped the turn).");
    if (!result.ok) throw new Error(result.code === "not_found" ? `No generated file ${params.id} in this Conversation (list_artifacts shows them).` : inspectFailure(params.id, result).replace("list_attachments", "list_artifacts"));
    return inspected(params.id, result, base);
  }

  const tools = Object.fromEntries(
    (Object.keys(AGENT_TOOLS) as AgentToolName[]).map((name) => {
      const tool: AgentTool & { prepareArguments?: (args: unknown) => unknown } = {
        name,
        label: LABELS[name],
        description: AGENT_TOOLS[name].description,
        parameters: AGENT_TOOLS[name].parameters,
        execute: (_id, params, signal) => run[name](params as never, signal),
      };
      // Pi (pi-agent-core 1.7.0) repairs a tool's arguments with this before it checks them.
      if (name === "edit_file") tool.prepareArguments = prepareEditArguments;
      return [name, tool];
    }),
  ) as AgentToolSet;

  return {
    tools,
    releaseLocks() {
      for (const release of locks.values()) release();
      locks.clear();
    },
    unrun: () => [...changed],
    async autoRun(signal) {
      const runs: AutoRun[] = [];
      for (const app of [...changed]) {
        const summary = await apps.get(app).catch(() => null);
        changed.delete(app);
        if (!summary?.hasDraft) continue;
        try {
          const { text, details } = await runAndReport(app, signal);
          runs.push({ app, isError: false, text, details: { ...details, auto: true } });
        } catch (error) {
          runs.push({ app, isError: true, text: error instanceof Error ? error.message : String(error), details: { app, auto: true } });
        }
      }
      return runs;
    },
  };
}

const APP_DATA_UNAVAILABLE = "Mini App files aren't available on this Host.";

/** app_files read's text: the data, and where to go on when the file has more. */
function readText(read: AppDataRead): string {
  const end = read.offset + read.bytesRead;
  const body = read.encoding === "base64" ? `base64:${read.data}` : read.data;
  if (end >= read.size) return body;
  return `${body}\n\n[bytes ${read.offset}–${end} of ${read.size}; read on with offset ${end}]`;
}

/** app_sql's result: rows as JSON objects, one per line (16 KB at most), or the change count. */
function sqlReply(result: AppSqlResult, base: Record<string, Json>): ToolResult {
  const rowid = typeof result.lastInsertRowid === "number" ? result.lastInsertRowid : result.lastInsertRowid.$bigint;
  if (result.columns.length === 0) {
    return reply(`OK: ${result.changes} row${result.changes === 1 ? "" : "s"} changed (last insert rowid ${rowid}).`, { ...base, changes: result.changes });
  }
  if (result.rows.length === 0) return reply("No rows.", { ...base, rows: 0 });
  const lines: string[] = [];
  let size = 0;
  for (const row of result.rows) {
    const line = JSON.stringify(Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
    size += line.length + 1;
    if (size > MAX_AGENT_SQL_TEXT && lines.length > 0) break;
    lines.push(line);
  }
  if (lines.length < result.rows.length) lines.push(`(first ${lines.length} of ${result.rows.length} rows shown; add LIMIT/OFFSET)`);
  else if (result.truncated) lines.push("(more rows: add LIMIT/OFFSET)");
  return reply(lines.join("\n"), { ...base, rows: result.rows.length });
}

/** The Draft's source files, for the lint. */
async function draftFiles(apps: AppStore, app: string): Promise<SourceFiles> {
  const files: Record<string, string> = {};
  for (const path of await apps.listFiles(app, "draft")) files[path] = await apps.readFile(app, "draft", path);
  return files;
}

/** What the Agent's read tools see: the Draft when there is one, else Stable. */
async function readable(apps: AppStore, app: string): Promise<Version> {
  return (await apps.get(app)).hasDraft ? "draft" : "stable";
}

/** read_file's text: lines `offset…`, at most `limit`, Pi's caps, and Pi's note when there is more. */
function page(content: string, path: string, offset: number, limit: number | undefined): string {
  const lines = content.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  if (offset > Math.max(lines.length, 1)) throw new Error(`offset ${offset} is past the end of ${path}, which has ${lines.length} lines.`);
  const max = Math.min(limit ?? READ_MAX_LINES, READ_MAX_LINES);
  const shown: string[] = [];
  let bytes = 0;
  for (let i = offset - 1; i < lines.length && shown.length < max; i++) {
    bytes += new TextEncoder().encode(lines[i]).length + 1;
    if (bytes > READ_MAX_BYTES && shown.length > 0) break;
    shown.push(lines[i]);
  }
  const last = offset - 1 + shown.length;
  const text = shown.join("\n");
  if (last >= lines.length) return text;
  return `${text}\n\n[Showing lines ${offset}-${last} of ${lines.length}. Use offset=${last + 1} to continue.]`;
}

/** run_draft's text for the Agent. */
function runReport(result: RunResult): string {
  const parts: string[] = [];
  if (result.buildErrors.length > 0) parts.push(`The Draft doesn't build. Build errors:\n${result.buildErrors.map(formatDiagnostic).join("\n")}`);
  else if (result.runtimeError) parts.push(`The Draft threw while running:\n${result.runtimeError.message}${result.runtimeError.stack ? `\n${result.runtimeError.stack}` : ""}`);
  else parts.push("The Draft builds and runs without errors.");
  const warnings = result.console.filter((l) => l.level === "warn" || l.level === "error");
  if (warnings.length > 0) parts.push(`Console warnings and errors:\n${warnings.map((l) => `${l.level}: ${l.text}`).join("\n")}`);
  return parts.join("\n\n");
}

/** execute_python's text for the Agent. */
function pythonReport(result: ExecutionResult, errors: string[]): string {
  const parts: string[] = [];
  switch (result.status) {
    case "ok":
      parts.push(`Python exited with code ${result.exitCode ?? "?"} in ${result.durationMs} ms.`);
      break;
    case "error":
      parts.push(`Python failed${result.exitCode !== undefined ? ` (exit code ${result.exitCode})` : ""} after ${result.durationMs} ms.`);
      break;
    case "timeout":
      parts.push(`Python timed out after ${result.durationMs} ms and was stopped. Make the code faster, or pass a larger timeoutMs (at most 120000).`);
      break;
    case "cancelled":
      parts.push("The run was cancelled (the user stopped the turn).");
      break;
    case "denied":
      parts.push(`The run was refused: ${result.message ?? "no reason given"}`);
      break;
    case "unsupported":
      parts.push(`Python isn't available: ${result.message ?? "this Host can't run it"}`);
      break;
  }
  if (result.stdout !== "") parts.push(`stdout:\n\`\`\`\n${result.stdout.replace(/\n$/, "")}\n\`\`\``);
  if (result.stderr !== "") parts.push(`stderr:\n\`\`\`\n${result.stderr.replace(/\n$/, "")}\n\`\`\``);
  if (result.truncated) parts.push("[Output truncated at 16 KB: print less, or write details to a file and read parts of it.]");
  const draft = result.draft;
  if (draft) {
    const list = draft.changes.map((c) => `${c.change} ${c.path}`).join(", ");
    switch (draft.status) {
      case "committed":
        parts.push(`Committed ${draft.changes.length} file${draft.changes.length === 1 ? "" : "s"} to the Draft of ${draft.app}: ${list}. Call run_draft to check it.`);
        break;
      case "unchanged":
        parts.push("The Draft is unchanged: the run changed no file.");
        break;
      case "skipped":
        parts.push("Draft not changed: the run didn't succeed, so nothing was committed.");
        break;
      case "conflict":
        parts.push("The Draft changed while Python ran; nothing was committed. Read the files again and rerun.");
        break;
      case "invalid":
        parts.push(`Nothing was committed: the result breaks the Draft rules. ${draft.message ?? ""}`.trim());
        break;
    }
  }
  if (result.outputs.length > 0) {
    const files = result.outputs.map((o) => `${o.path} (${[o.artifactId, o.mimeType, `${o.sizeBytes} bytes`].filter(Boolean).join(", ")})`);
    parts.push(`Output files${result.outputs.some((o) => o.artifactId) ? " (shown to the user as cards they can save or share)" : " for the user"}: ${files.join(", ")}.`);
  }
  if (result.message && result.status !== "denied" && result.status !== "unsupported") parts.push(result.message);
  if (errors.length > 0) parts.push(`The changed files have syntax errors; fix them:\n${errors.join("\n")}`);
  return parts.join("\n\n");
}

/** execute_python's details: small and self-sufficient (a reopened Conversation rebuilds its card from them). No stdout. */
function pythonDetails(result: ExecutionResult, errors: string[]): Json {
  const details: Record<string, Json> = { status: result.status, durationMs: result.durationMs, truncated: result.truncated, outputs: result.outputs as unknown as Json, errors };
  if (result.exitCode !== undefined) details.exitCode = result.exitCode;
  if (result.draft) {
    details.draft = result.draft as unknown as Json;
    details.app = result.draft.app;
  }
  return details;
}

/** run_command's text for the Agent: the outcome first (no match is not an error), then the output fenced. */
function commandReport(request: CommandRequest, result: CommandResult): string {
  const where = commandPaths(request).join(" and ");
  const parts: string[] = [];
  switch (result.status) {
    case "ok":
      if (request.command === "grep") {
        if (result.matched === false) parts.push(`No matches for ${request.patterns.map((p) => JSON.stringify(p)).join(" or ")} in ${where}.`);
        else if (result.count !== undefined) parts.push(`${result.count} matching line${result.count === 1 ? "" : "s"} in ${where}${result.files !== undefined ? ` (${result.files} file${result.files === 1 ? "" : "s"} searched)` : ""}.`);
      } else if (request.command === "wc" && result.count !== undefined) parts.push(`${result.count} ${request.mode} in ${where}.`);
      break;
    case "error":
      parts.push(`${request.command} failed${result.exitCode !== undefined ? ` (exit code ${result.exitCode})` : ""}.`);
      break;
    case "timeout":
      parts.push(`${request.command} timed out after ${result.durationMs} ms and was stopped. Narrow it (one file, fewer lines), or use execute_python.`);
      break;
    case "cancelled":
      parts.push("The command was cancelled (the user stopped the turn).");
      break;
    case "denied":
      parts.push(`The command was refused: ${result.message ?? "no reason given"}`);
      break;
    case "unsupported":
      parts.push(`${request.command} isn't available here: ${result.message ?? "use execute_python instead"}`);
      break;
  }
  if (result.stdout !== "") parts.push(`\`\`\`\n${result.stdout.replace(/\n$/, "")}\n\`\`\``);
  if (result.stderr !== "") parts.push(`stderr:\n\`\`\`\n${result.stderr.replace(/\n$/, "")}\n\`\`\``);
  if (result.truncated) parts.push("[Output truncated at 16 KB: narrow the command (head/tail lines, grep maxMatches, a glob), or use execute_python.]");
  if (result.message && result.status !== "denied" && result.status !== "unsupported") parts.push(result.message);
  if (parts.length === 0) parts.push(`${request.command} printed nothing.`);
  return parts.join("\n\n");
}

/** run_command's details: small and self-sufficient for its card. No stdout. */
function commandDetails(request: CommandRequest, result: CommandResult): Json {
  const details: Record<string, Json> = { command: request.command, status: result.status, truncated: result.truncated, durationMs: result.durationMs, path: commandPaths(request)[0] };
  if (result.matched !== undefined) details.matched = result.matched;
  if (result.count !== undefined) details.count = result.count;
  if (result.files !== undefined) details.files = result.files;
  if (request.command === "wc") details.mode = request.mode;
  if (result.exitCode !== undefined) details.exitCode = result.exitCode;
  return details;
}

function lineCount(content: string): number {
  return content === "" ? 0 : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
}

/** list_attachments' default page. */
const DEFAULT_LIST_LIMIT = 20;
const IMAGE_KINDS: ReadonlySet<string> = new Set(["image", "image_crop", "pdf_pages"]);

/** An attachment's metadata on one line: id, name, type, size, image size, pages, columns, its /inputs path. */
function describeRef(ref: AttachmentRef): string {
  const facts = [ref.mimeType, `${ref.sizeBytes} bytes`];
  const m = ref.metadata;
  if (m?.width && m.height) facts.push(`${m.width}×${m.height}`);
  if (m?.pageCount !== undefined) facts.push(`${m.pageCount} pages`);
  if (m?.columns?.length) facts.push(`columns: ${m.columns.slice(0, 12).join(", ")}${m.columns.length > 12 ? ", …" : ""}`);
  return `${ref.id} ${JSON.stringify(ref.displayName.slice(0, 120))} (${facts.join(", ")}) at ${ref.workspacePath}`;
}

/** A generated file's metadata on one line: id, name, type, size, the /outputs path, and whether it is still the file there. */
function describeArtifact(ref: ArtifactRef): string {
  const since = ref.current === false ? " (since replaced or deleted there: this is the earlier version)" : ref.current ? " (still the file there)" : "";
  return `${ref.id} ${JSON.stringify(ref.name.slice(0, 120))} (${ref.mimeType}, ${ref.sizeBytes} bytes) published at ${ref.path}${since}`;
}

/** What inspect_attachment offers for an attachment, for this model. */
function offered(ref: AttachmentRef, vision: boolean): string {
  return offeredKinds(representationsOf(ref.mimeType), vision);
}

function offeredKinds(kinds: readonly string[], vision: boolean): string {
  const usable = kinds.filter((k) => vision || !IMAGE_KINDS.has(k));
  const note = usable.length < kinds.length ? " (images can't be shown: the model can't view them)" : "";
  return usable.length > 0 ? `${usable.join(", ")}${note}` : `none, metadata only${note}`;
}

/** inspect_attachment's flat arguments as a typed representation, each kind's own fields checked. */
function representationOf(p: AgentToolParams["inspect_attachment"]): AttachmentRepresentation {
  switch (p.kind) {
    case "text":
      return { kind: "text", startLine: p.startLine ?? 1, lineCount: p.lineCount ?? 200, maxBytes: MAX_INSPECT_TEXT_BYTES };
    case "csv":
      return { kind: "csv", startRow: p.startRow ?? 0, rowCount: p.rowCount ?? 20, maxBytes: MAX_INSPECT_TEXT_BYTES };
    case "image":
      return { kind: "image", variant: p.variant ?? "resized" };
    case "image_crop":
      if (!p.crop) throw new Error("image_crop needs crop: {x, y, width, height} in pixels of the image as displayed (see its width×height in list_attachments).");
      return { kind: "image_crop", ...p.crop };
    case "pdf_pages":
    case "pdf_text": {
      const pages = [...new Set(p.pages ?? [])];
      if (pages.length === 0) throw new Error(`${p.kind} needs pages: one or two 1-based page numbers.`);
      return { kind: p.kind, pages };
    }
  }
}

function inspectFailure(id: string, result: Extract<InspectResult, { ok: false }>): string {
  switch (result.code) {
    case "not_found":
      return `No attachment ${id} in this Conversation (list_attachments shows them).`;
    case "unsupported":
      return `${result.message} Use list_attachments to see what each attachment offers.`;
    case "unavailable":
      return `${result.message} Render the pages as images (pdf_pages) instead, if the model can view images.`;
    case "encrypted":
      return "The PDF is password-protected: its pages can't be rendered. Tell the user.";
    case "malformed":
      return `The file can't be read: it looks corrupt or isn't what its type says. ${result.message}`.trim();
    case "out_of_range":
      return result.message;
    case "too_large":
      return `Too large to render: ${result.message} Try a crop, or fewer pages.`;
    default:
      return `Couldn't read the attachment: ${result.message}`;
  }
}

/** Fences a file's text: untrusted data whose own closing tag can't end the fence. */
function fence(attrs: string, body: string): string {
  return `<attachment_content ${attrs} untrusted="true">\n${body.replace(/<\/?attachment_content/gi, (t) => t.replace("<", "&lt;"))}\n</attachment_content>`;
}

function csvLine(cells: readonly string[]): string {
  return cells.map((c) => (/[",\n\r]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",");
}

/** inspect_attachment's result: text fenced as untrusted data, images as image blocks with a caption. Never base64 in details. */
function inspected(id: string, result: Exclude<InspectResult, { ok: false }>, base: Record<string, Json>): ToolResult {
  switch (result.kind) {
    case "text": {
      const range = result.endLine >= result.startLine ? `lines ${result.startLine}-${result.endLine}` : "no lines";
      const more = result.eof ? "End of file." : `More follows: startLine=${result.endLine + 1} continues.`;
      const text = `${id}: ${range} (the file is ${result.totalBytes} bytes). ${more}\n${fence(`id="${id}"`, result.text)}`;
      return reply(text, { ...base, startLine: result.startLine, endLine: result.endLine, eof: result.eof });
    }
    case "csv": {
      const last = result.startRow + result.rows.length;
      const notes = [result.more ? `More rows follow: startRow=${last} continues.` : "No more rows.", result.cellsCut ? "Long cells were cut at 200 characters." : ""].filter(Boolean).join(" ");
      const body = [csvLine(result.columns), ...result.rows.map(csvLine)].join("\n");
      const text = `${id}: the header and rows ${result.startRow + 1}-${last}. ${notes}\n${fence(`id="${id}"`, body)}`;
      return reply(text, { ...base, startRow: result.startRow, rows: result.rows.length, more: result.more });
    }
    case "image": {
      const what = result.crop ? `crop ${result.crop.width}×${result.crop.height} at (${result.crop.x}, ${result.crop.y}) of the ${result.source.width}×${result.source.height} image` : `the ${result.source.width}×${result.source.height} image`;
      const content: ToolContent[] = [
        { type: "text", text: `${id}: ${what}, rendered ${result.image.width}×${result.image.height} JPEG.` },
        { type: "image", data: result.image.data, mimeType: result.image.mimeType },
      ];
      return { content, details: { ...base, width: result.image.width, height: result.image.height, bytes: result.image.bytes } };
    }
    case "pdf_pages": {
      const content: ToolContent[] = [];
      for (const page of result.pages) {
        content.push({ type: "text", text: `${id}: page ${page.page} of ${result.pageCount}, rendered ${page.image.width}×${page.image.height} JPEG.` });
        content.push({ type: "image", data: page.image.data, mimeType: page.image.mimeType });
      }
      const pages = result.pages.map((p) => p.page);
      return { content, details: { ...base, pages, pageCount: result.pageCount, bytes: result.pages.reduce((n, p) => n + p.image.bytes, 0) } };
    }
  }
}

function reply(text: string, details: Json = null): ToolResult {
  return { content: [{ type: "text", text }], details };
}
