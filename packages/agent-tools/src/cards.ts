// The chat's one-line tool cards ("Edited `components/Chart.tsx`", "Built: 2 errors"): what a tool call
// looks like while it runs and once it has its result, from the TurnRunner's tool_start/tool_end events.
// Pure, so the Host UI renders it and tests read it without a turn.
import type { AgentToolName, Json } from "@morph0/contracts";

export type ToolCard = {
  /** One line of Markdown. */
  text: string;
  /** The tool failed, or what it reports is broken (syntax errors, a Draft that doesn't build or run). */
  problem: boolean;
  /** The Mini App the call created, changed or ran, for the chat's Mini App card. */
  app: string | null;
};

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
      case "run_draft":
        return "Building and running the Draft…";
      case "nsh_docs":
        return `Reading NSH docs: ${topics(a.topics)}…`;
      default:
        return `${humanize(name)}…`;
    }
  })();
  return { text, problem: false, app: typeof a.app === "string" ? a.app : null };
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
      const note = (warnings > 0 ? `, ${plural(warnings, "warning")}` : "") + (errors > 0 ? `, ${plural(errors, "console error")}` : "");
      if (build > 0) return { text: `Built: ${plural(build, "error")}`, problem: true, app };
      if (runtime) return { text: `Ran: ${firstLine(runtime.message ?? "it threw")}`, problem: true, app };
      return { text: `Built and ran: no errors${note}`, problem: false, app };
    }
    case "read_logs":
      return { text: `Read the ${String(a.version)} logs`, problem: false, app: null };
    case "read_data":
      return { text: `Read the ${String(a.version)} data`, problem: false, app: null };
    case "nsh_docs":
      return { text: `Read NSH docs: ${topics(a.topics)}`, problem: false, app: null };
    case "propose_keep":
      return { text: "Ready to keep?", problem: false, app };
    case "discard_draft":
      return { text: "Discarded the Draft", problem: false, app: null };
    default:
      return { text: humanize(name), problem: false, app: null };
  }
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

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}
