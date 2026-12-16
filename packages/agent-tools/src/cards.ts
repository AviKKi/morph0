// The chat's one-line tool cards ("Edited `components/Chart.tsx`", "Built: 2 errors"): what a tool call
// looks like while it runs and once it has its result, from the TurnRunner's tool_start/tool_end events.
// Pure, so the Host UI renders it and tests read it without a turn.
import { ARTIFACT_ID } from "@morph0/contracts";
import type { AgentToolName, Json } from "@morph0/contracts";
import { MAX_FAILED_CYCLES } from "./tools";

export type ToolCard = {
  /** One line of Markdown. */
  text: string;
  /** The tool failed, or what it reports is broken (syntax errors, a Draft that doesn't build or run). */
  problem: boolean;
  /** The Mini App the call created, changed or ran, for the chat's Mini App card. */
  app: string | null;
  /** propose_keep (#31): the Agent asked the user to Keep `app`'s Draft; its Mini App card asks "Ready to keep?". */
  proposedKeep?: boolean;
  /** execute_python's published files (plan C3): an artifact card each once the turn has ended. */
  artifacts?: ArtifactCardRef[];
};

/**
 * A generated file for the chat's artifact card. `id` null: published before artifacts existed (an A2 log), so
 * there is no snapshot to preview, save or share; the card shows its metadata only.
 */
export type ArtifactCardRef = { id: string | null; name: string; path: string; mimeType: string | null; sizeBytes: number };

type Args = Record<string, unknown>;
type Details = Record<string, unknown>;

/** The card while the call runs (its arguments are complete). */
export function runningCard(name: string, args: Json): ToolCard {
  const a = (args ?? {}) as Args;
  const path = typeof a.path === "string" ? code(a.path) : "";
  const text = (() => {
    switch (name as AgentToolName) {
      case "create_app":
        return `Creating ${bold(a.name)}…`;
      case "write_file":
        return `Writing ${path}…`;
      case "edit_file":
        return `Editing ${path}…`;
      case "delete_file":
        return `Deleting ${path}…`;
      case "read_file":
        return `Reading ${path}…`;
      case "write_data":
        return "Updating mini-app data…";
      case "app_files":
        if (a.op === "read") return `Reading ${path}…`;
        if (a.op === "write") return `Writing ${path}…`;
        if (a.op === "delete") return `Deleting ${path}…`;
        return "Listing app files…";
      case "app_sql":
        return `Running SQL on ${code(String(a.db ?? "a database"))}…`;
      case "run_draft":
        return "Building and running the Draft…";
      case "nsh_docs":
        return `Reading NSH docs: ${topics(a.topics)}…`;
      case "execute_python":
        return "Running Python…";
      case "run_command":
        return `Running ${code(String(a.command ?? "a command"))} on ${code(commandTarget(a))}…`;
      case "list_attachments":
        return "Listing attachments…";
      case "list_artifacts":
        return "Listing generated files…";
      case "inspect_attachment":
        return `Inspecting ${code(String(a.id ?? "an attachment"))}${inspectRange(a)}…`;
      default:
        return `${humanize(name)}…`;
    }
  })();
  // execute_python shows the Mini App card only once it committed to the Draft; run_command never changes one, and
  // app_files and app_sql change data, not the Mini App.
  const noCard = name === "execute_python" || name === "run_command" || name === "app_files" || name === "app_sql";
  return { text, problem: false, app: typeof a.app === "string" && !noCard ? a.app : null };
}

/** " p. 3–4", " lines 10–49", " rows 1–20": what an inspect_attachment call asked for. */
function inspectRange(a: Args): string {
  const pages = Array.isArray(a.pages) ? a.pages.map(Number) : [];
  switch (a.kind) {
    case "pdf_pages":
    case "pdf_text":
      return pages.length > 0 ? ` p. ${pages.join("–")}` : "";
    case "text": {
      const start = typeof a.startLine === "number" ? a.startLine : 1;
      return ` lines ${start}–${start - 1 + (typeof a.lineCount === "number" ? a.lineCount : 200)}`;
    }
    case "csv": {
      const start = typeof a.startRow === "number" ? a.startRow : 0;
      return ` rows ${start + 1}–${start + (typeof a.rowCount === "number" ? a.rowCount : 20)}`;
    }
    case "image_crop":
      return " (crop)";
    default:
      return "";
  }
}

/** The card of the Host's own run of a Draft at the end of a turn (#32), while it runs. */
export function autoRunningCard(app: string): ToolCard {
  return { text: "Running the Draft at the end of the turn…", problem: false, app };
}

/** The card once the call returned (`text` is what the model saw, `details` the tool's own). */
export function doneCard(name: string, args: Json, result: { isError: boolean; text: string; details: Json }): ToolCard {
  const a = (args ?? {}) as Args;
  const d = (result.details ?? {}) as Details;
  const app = typeof d.app === "string" ? d.app : typeof a.app === "string" ? a.app : null;
  const path = typeof a.path === "string" ? code(a.path) : "";
  if (result.isError) return { text: `${failedLabel(name, a)}: ${firstLine(result.text)}`, problem: true, app: null };
  const errors = Array.isArray(d.errors) ? d.errors.length : 0;
  const syntax = errors > 0 ? `: ${plural(errors, "syntax error")}` : "";
  switch (name as AgentToolName) {
    case "create_app":
      return { text: `Created ${bold(d.name ?? a.name)}`, problem: false, app };
    case "update_app_info":
      return { text: `Updated ${bold(d.name ?? a.app)}`, problem: false, app };
    case "write_file":
      return { text: `Wrote ${path}${syntax}`, problem: errors > 0, app };
    case "edit_file":
      return { text: `Edited ${path}${syntax}`, problem: errors > 0, app };
    case "delete_file":
      return { text: `Deleted ${path}`, problem: false, app };
    case "read_file":
      return { text: `Read ${path}`, problem: false, app: null };
    case "list_files":
      return { text: "Listed files", problem: false, app: null };
    case "list_apps":
      return { text: "Listed Mini Apps", problem: false, app: null };
    case "run_draft": {
      const build = Array.isArray(d.buildErrors) ? d.buildErrors.length : 0;
      const runtime = d.runtimeError as { message?: string } | null | undefined;
      const levels = Array.isArray(d.console) ? (d.console as { level?: string }[]).map((l) => l.level) : [];
      const warnings = levels.filter((l) => l === "warn").length;
      const errors = levels.filter((l) => l === "error").length;
      const lint = Array.isArray(d.lintWarnings) ? d.lintWarnings.length : 0;
      const note =
        (warnings > 0 ? `, ${plural(warnings, "warning")}` : "") + (errors > 0 ? `, ${plural(errors, "console error")}` : "") + (lint > 0 ? `, ${plural(lint, "lint warning")}` : "");
      // The Host's own run at the end of a turn that changed files without running them (#32).
      if (d.auto === true) {
        const what = build > 0 ? plural(build, "build error") : runtime ? firstLine(runtime.message ?? "it threw") : `no errors${note}`;
        return { text: `Ran the Draft at the end of the turn: ${what}`, problem: build > 0 || !!runtime, app };
      }
      // The stopping rule fired on this run (#32).
      const stop = d.stopped === true ? `. Stopped after ${MAX_FAILED_CYCLES} failed runs in a row` : "";
      if (build > 0) return { text: `Built: ${plural(build, "error")}${stop}`, problem: true, app };
      if (runtime) return { text: `Ran: ${firstLine(runtime.message ?? "it threw")}${stop}`, problem: true, app };
      return { text: `Built and ran: no errors${note}`, problem: false, app };
    }
    case "read_logs":
      return { text: `Read the ${String(a.version)} logs`, problem: false, app: null };
    case "read_data":
      return { text: `Read the ${String(a.version)} data`, problem: false, app: null };
    case "write_data": {
      const storage = d.version === "draft" ? "Draft data" : "persistent data";
      const action = d.removed === true ? "Removed a key from" : "Updated";
      return { text: `${action} ${storage}`, problem: false, app: null };
    }
    case "app_files": {
      const storage = a.version === "draft" ? "Draft data" : "persistent data";
      if (a.op === "read") return { text: `Read ${path}`, problem: false, app: null };
      if (a.op === "write") return { text: `Wrote ${path} in ${storage}`, problem: false, app: null };
      if (a.op === "delete") return { text: d.deleted === false ? `Nothing to delete at ${path}` : `Deleted ${path}`, problem: false, app: null };
      return { text: `Listed the ${String(a.version)} files`, problem: false, app: null };
    }
    case "app_sql": {
      const db = code(String(a.db ?? "database"));
      if (typeof d.rows === "number") return { text: `Ran SQL on ${db}: ${plural(d.rows, "row")}`, problem: false, app: null };
      return { text: `Ran SQL on ${db}: ${typeof d.changes === "number" ? d.changes : 0} changed`, problem: false, app: null };
    }
    case "nsh_docs":
      return { text: `Read NSH docs: ${topics(a.topics)}`, problem: false, app: null };
    case "propose_keep":
      return { text: "Ready to keep?", problem: false, app, proposedKeep: true };
    case "discard_draft":
      return { text: "Discarded the Draft", problem: false, app: null };
    case "execute_python":
      return pythonCard(d, errors);
    case "run_command":
      return commandCard(a, d);
    case "list_attachments": {
      const total = typeof d.total === "number" ? d.total : 0;
      return { text: total === 0 ? "No attachments" : `Listed ${plural(total, "attachment")}`, problem: false, app: null };
    }
    case "list_artifacts": {
      const total = typeof d.total === "number" ? d.total : 0;
      return { text: total === 0 ? "No generated files" : `Listed ${plural(total, "generated file")}`, problem: false, app: null };
    }
    case "inspect_attachment": {
      const what = code(typeof d.name === "string" ? d.name : String(a.id ?? "attachment"));
      if (d.status === "unsupported") return { text: `Didn't view ${what}: the model can't view images`, problem: false, app: null };
      const verb = a.kind === "image" || a.kind === "image_crop" || a.kind === "pdf_pages" ? "Viewed" : "Read";
      const range = (() => {
        if (a.kind === "pdf_pages") return Array.isArray(d.pages) ? ` p. ${(d.pages as number[]).join("–")}` : "";
        if (a.kind === "text" && typeof d.startLine === "number" && typeof d.endLine === "number") return ` lines ${d.startLine}–${d.endLine}`;
        if (a.kind === "csv" && typeof d.startRow === "number" && typeof d.rows === "number") return ` rows ${d.startRow + 1}–${d.startRow + d.rows}`;
        return a.kind === "image_crop" ? " (crop)" : "";
      })();
      return { text: `${verb} ${what}${range}`, problem: false, app: null };
    }
    default:
      return { text: humanize(name), problem: false, app: null };
  }
}

/** What a run_command reads, for its card: `diff`'s two files, else its path (`/workspace` by default). */
function commandTarget(a: Args): string {
  if (a.command === "diff") return `${String(a.left ?? "")} and ${String(a.right ?? "")}`;
  return typeof a.path === "string" ? a.path : "/workspace";
}

/** "Searched `a.csv`: 12 matches", "Counted lines in `a.csv`: 42", "Listed `/workspace`". Built from args and details only. */
function commandCard(a: Args, d: Details): ToolCard {
  const command = String(d.command ?? a.command ?? "command");
  const target = commandTarget(a);
  const short = code(a.command === "diff" ? target : target.split("/").filter(Boolean).pop() ?? target);
  const count = typeof d.count === "number" ? d.count : null;
  const failed = (() => {
    switch (d.status) {
      case "error":
        return typeof d.exitCode === "number" ? `exit ${d.exitCode}` : "failed";
      case "timeout":
        return "timed out";
      case "denied":
        return "refused";
      case "unsupported":
        return "not available on this device";
      default:
        return null;
    }
  })();
  if (failed) return { text: `Ran ${code(command)}: ${failed}`, problem: true, app: null };
  if (d.status === "cancelled") return { text: `Ran ${code(command)}: cancelled`, problem: false, app: null };
  const truncated = d.truncated === true ? " (output cut)" : "";
  const text = (() => {
    switch (command) {
      case "grep":
        if (d.matched === false) return `Searched ${short}: no matches`;
        return `Searched ${short}${count !== null ? `: ${plural(count, "match", "matches")}` : ""}`;
      case "wc":
        return `Counted ${String(d.mode ?? a.mode ?? "lines")} in ${short}${count !== null ? `: ${count}` : ""}`;
      case "ls":
      case "find":
        return `Listed ${code(target)}`;
      case "cat":
      case "head":
      case "tail":
        return `Read ${short}`;
      case "diff":
        return `Compared ${short}`;
      default:
        return `Ran ${code(command)} on ${short}`;
    }
  })();
  return { text: text + truncated, problem: false, app: null };
}

/** "Ran Python: exit 0, 2 Draft files changed, 1 output (`report.csv`)". */
function pythonCard(d: Details, errors: number): ToolCard {
  const exitCode = typeof d.exitCode === "number" ? d.exitCode : null;
  const outcome = (() => {
    switch (d.status) {
      case "ok":
        return `exit ${exitCode ?? "?"}`;
      case "error":
        return exitCode === null ? "failed" : `exit ${exitCode}`;
      case "timeout":
        return "timed out";
      case "cancelled":
        return "cancelled";
      case "denied":
        return "refused";
      case "unsupported":
        return "not available";
      default:
        return "done";
    }
  })();
  const draft = d.draft as { app?: string; status?: string; changes?: unknown[] } | undefined;
  const outputs = Array.isArray(d.outputs) ? (d.outputs as Record<string, unknown>[]) : [];
  const committed = draft?.status === "committed";
  let text = `Ran Python: ${outcome}`;
  if (committed) text += `, ${plural(draft!.changes?.length ?? 0, "Draft file")} changed`;
  if (draft?.status === "conflict") text += ": Draft conflict";
  if (draft?.status === "invalid") text += ": Draft invalid";
  if (outputs.length === 1) text += `, 1 output (${code(String(outputs[0].path ?? "").replace(/^\/outputs\//, ""))})`;
  if (outputs.length > 1) text += `, ${outputs.length} outputs`;
  if (errors > 0) text += `, ${plural(errors, "syntax error")}`;
  const problem = d.status !== "ok" || exitCode !== 0 || draft?.status === "conflict" || draft?.status === "invalid" || errors > 0;
  const card: ToolCard = { text, problem, app: committed && typeof draft?.app === "string" ? draft.app : null };
  const artifacts = artifactRefsOf(outputs);
  if (artifacts.length > 0) card.artifacts = artifacts;
  return card;
}

/** The cards of a run's published files; a legacy output (no artifactId) gets a metadata-only one. */
function artifactRefsOf(outputs: readonly Record<string, unknown>[]): ArtifactCardRef[] {
  return outputs.flatMap((o) => {
    if (typeof o.path !== "string" || !o.path.startsWith("/outputs/")) return [];
    const id = typeof o.artifactId === "string" && ARTIFACT_ID.test(o.artifactId) ? o.artifactId : null;
    const name = typeof o.name === "string" && o.name !== "" ? o.name : o.path.slice(o.path.lastIndexOf("/") + 1);
    const mimeType = id !== null && typeof o.mimeType === "string" ? o.mimeType : null;
    return [{ id, name, path: o.path, mimeType, sizeBytes: typeof o.sizeBytes === "number" ? o.sizeBytes : 0 }];
  });
}

function failedLabel(name: string, a: Args): string {
  const path = typeof a.path === "string" ? ` ${code(a.path)}` : "";
  switch (name as AgentToolName) {
    case "create_app":
      return "Couldn't create the Mini App";
    case "write_file":
      return `Couldn't write${path}`;
    case "edit_file":
      return `Couldn't edit${path}`;
    case "delete_file":
      return `Couldn't delete${path}`;
    case "read_file":
      return `Couldn't read${path}`;
    case "run_draft":
      return "Couldn't run the Draft";
    case "execute_python":
      return "Couldn't run Python";
    case "run_command":
      return `Couldn't run ${code(String(a.command ?? "the command"))}`;
    case "inspect_attachment":
      return `Couldn't inspect ${code(String(a.id ?? "the attachment"))}`;
    case "app_files":
      return a.op === "list" || a.op === undefined ? "Couldn't list the app files" : `Couldn't ${String(a.op)}${path}`;
    case "app_sql":
      return `Couldn't run SQL on ${code(String(a.db ?? "the database"))}`;
    default:
      return `${humanize(name)} failed`;
  }
}

function humanize(name: string): string {
  const words = name.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function topics(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join(", ") : "";
}

function code(text: string): string {
  return `\`${text.replace(/`/g, "")}\``;
}

/** Bold, with the name's Markdown characters escaped. */
function bold(value: unknown): string {
  return `**${String(value ?? "").replace(/[\\`*_[\]<>#|~]/g, (c) => `\\${c}`)}**`;
}

function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}
