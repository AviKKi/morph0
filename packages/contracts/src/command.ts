// The command seam (Morph0_Harness_Expansion_Spec.md §5; plan B): `run_command` runs one read-only text command
// (a Toybox applet fed a file on stdin, or Kotlin's own broker) over the Conversation's files, without Python.
// The model picks a command from a fixed set and typed options; never an executable, a shell, a pipe or a flag
// string. Paths are logical (/workspace/…, /inputs/<name>, /outputs/…, or relative to /workspace): Kotlin
// resolves them inside the scope the Host picked. Kotlin checks every request again (CommandAdapters.kt).
import { validate } from "./schema";
import type { ExecutionStatus } from "./execution";
import type { Schema } from "./schema";

export type CommandName =
  | "ls" | "stat" | "find" | "cat" | "head" | "tail" | "grep" | "wc" | "sort" | "uniq" | "cut" | "tr" | "sha256sum" | "base64" | "diff";

/** A field range of `cut`: 1-based; `to` omitted is to the end of the line. */
export type FieldRange = { from: number; to?: number };

/** Paths are logical: /workspace/…, /inputs/<name>, /outputs/…, or relative to /workspace. */
export type CommandRequest =
  | { command: "ls"; path?: string; recursive?: boolean; maxDepth?: number; glob?: string; maxResults?: number }
  | { command: "stat"; path: string }
  | { command: "find"; path?: string; name?: string; type?: "file" | "dir"; maxDepth?: number; maxResults?: number }
  | { command: "cat"; path: string; maxBytes?: number }
  | { command: "head"; path: string; lines?: number; bytes?: number }
  | { command: "tail"; path: string; lines?: number; bytes?: number; fromLine?: number }
  | {
      command: "grep"; path: string; patterns: string[]; mode?: "fixed" | "regex"; ignoreCase?: boolean; invert?: boolean; wholeWord?: boolean;
      wholeLine?: boolean; count?: boolean; onlyMatching?: boolean; lineNumbers?: boolean; maxMatches?: number; context?: number; glob?: string; recursive?: boolean;
    }
  | { command: "wc"; path: string; mode: "lines" | "words" | "bytes" | "chars" }
  | {
      command: "sort"; path: string; reverse?: boolean; numeric?: boolean; version?: boolean; ignoreCase?: boolean; unique?: boolean; stable?: boolean;
      separator?: string; keyField?: number;
    }
  | { command: "uniq"; path: string; mode?: "all" | "duplicates" | "unique"; count?: boolean; ignoreCase?: boolean }
  | { command: "cut"; path: string; delimiter?: string; fields?: FieldRange[]; chars?: FieldRange[]; onlyDelimited?: boolean }
  | { command: "tr"; path: string; from: string; to?: string; delete?: boolean; squeeze?: boolean; complement?: boolean }
  | { command: "sha256sum"; path: string }
  /** Encode only in v1. */
  | { command: "base64"; path: string }
  | { command: "diff"; left: string; right: string; context?: number };

/** Which side answered: a Toybox applet over stdin, or Kotlin's broker (listing, cat, diff, fallbacks). */
export type CommandBackend = "toybox" | "broker";

export interface CommandResult {
  /** grep with no match is `ok` with `matched: false`. `unsupported`: this device can't run it (use execute_python). */
  status: ExecutionStatus;
  command: CommandName;
  backend?: CommandBackend;
  exitCode?: number;
  stdout: string;
  stderr: string;
  /** The output passed its cap (16 KiB) and was cut. */
  truncated: boolean;
  durationMs: number;
  /** grep: a line matched. */
  matched?: boolean;
  /** wc's number; grep's count (with `count`), or matching lines. */
  count?: number;
  /** grep over a directory: files searched. */
  files?: number;
  /** Why it was denied or unsupported, or a note (skipped files) (≤ 300 characters). */
  message?: string;
}

export type RunCommandRequest = { conversationId: string; app?: string; request: CommandRequest; timeoutMs?: number };

/** Ids the Host makes for `execution.runCommand`/`execution.cancel`: `cmd-`, base36 time, a dash, base36 random. */
export const COMMAND_RUN_ID = /^cmd-[a-z0-9]+-[a-z0-9]+$/;
export const MAX_COMMAND_TIMEOUT_MS = 30_000;
export const MIN_COMMAND_TIMEOUT_MS = 1_000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const MAX_GREP_PATTERNS = 16;
/** One grep pattern, in characters: no newline, carriage return or NUL. */
export const MAX_PATTERN_LENGTH = 1000;
export const COMMAND_NAMES: readonly CommandName[] = [
  "ls", "stat", "find", "cat", "head", "tail", "grep", "wc", "sort", "uniq", "cut", "tr", "sha256sum", "base64", "diff",
];

const int = (minimum: number, maximum: number, description?: string): Schema => ({ type: "integer", minimum, maximum, ...(description ? { description } : {}) });
const bool = (description?: string): Schema => ({ type: "boolean", ...(description ? { description } : {}) });
const pathField: Schema = { type: "string", minLength: 1, maxLength: 500, pattern: "^[^\\u0000-\\u001f\\u007f\\\\]+$" };
const glob: Schema = { type: "string", minLength: 1, maxLength: 200, pattern: "^[^\\u0000-\\u001f\\u007f\\\\]+$" };
const asciiChar: Schema = { type: "string", pattern: "^[ -~]$" };
const asciiSet: Schema = { type: "string", pattern: "^[ -~]{1,256}$" };
const ranges: Schema = {
  type: "array",
  minItems: 1,
  maxItems: 20,
  items: { type: "object", required: ["from"], additionalProperties: false, properties: { from: int(1, 10_000), to: int(1, 10_000) } },
};

/**
 * Every command's fields and their schemas: the one source for the tool's flat schema (tools.ts), the
 * host.call's `$defs.commandRequest` (kept equal by test/command.test.ts) and [validateCommandRequest].
 */
export const COMMAND_FIELDS: { readonly [K in CommandName]: { readonly required: readonly string[]; readonly properties: { readonly [field: string]: Schema } } } = {
  ls: { required: [], properties: { path: pathField, recursive: bool(), maxDepth: int(1, 8), glob, maxResults: int(1, 1000) } },
  stat: { required: ["path"], properties: { path: pathField } },
  find: { required: [], properties: { path: pathField, name: glob, type: { enum: ["file", "dir"] }, maxDepth: int(1, 8), maxResults: int(1, 1000) } },
  cat: { required: ["path"], properties: { path: pathField, maxBytes: int(1, 65_536) } },
  head: { required: ["path"], properties: { path: pathField, lines: int(1, 1_000_000), bytes: int(1, 1_048_576) } },
  tail: { required: ["path"], properties: { path: pathField, lines: int(1, 1_000_000), bytes: int(1, 1_048_576), fromLine: int(1, 10_000_000) } },
  grep: {
    required: ["path", "patterns"],
    properties: {
      path: pathField,
      patterns: {
        type: "array",
        minItems: 1,
        maxItems: MAX_GREP_PATTERNS,
        items: { type: "string", minLength: 1, maxLength: MAX_PATTERN_LENGTH, pattern: "^[^\\n\\r\\u0000]+$" },
      },
      mode: { enum: ["fixed", "regex"] },
      ignoreCase: bool(),
      invert: bool(),
      wholeWord: bool(),
      wholeLine: bool(),
      count: bool(),
      onlyMatching: bool(),
      lineNumbers: bool(),
      maxMatches: int(1, 1000),
      context: int(0, 5),
      glob,
      recursive: bool(),
    },
  },
  wc: { required: ["path", "mode"], properties: { path: pathField, mode: { enum: ["lines", "words", "bytes", "chars"] } } },
  sort: {
    required: ["path"],
    properties: {
      path: pathField, reverse: bool(), numeric: bool(), version: bool(), ignoreCase: bool(), unique: bool(), stable: bool(), separator: asciiChar, keyField: int(1, 100),
    },
  },
  uniq: { required: ["path"], properties: { path: pathField, mode: { enum: ["all", "duplicates", "unique"] }, count: bool(), ignoreCase: bool() } },
  cut: { required: ["path"], properties: { path: pathField, delimiter: asciiChar, fields: ranges, chars: ranges, onlyDelimited: bool() } },
  tr: { required: ["path", "from"], properties: { path: pathField, from: asciiSet, to: asciiSet, delete: bool(), squeeze: bool(), complement: bool() } },
  sha256sum: { required: ["path"], properties: { path: pathField } },
  base64: { required: ["path"], properties: { path: pathField } },
  diff: { required: ["left", "right"], properties: { left: pathField, right: pathField, context: int(0, 10) } },
};

/** The host.call schema of one command: `command` pinned, its own fields, nothing else. */
export function commandBranchSchema(name: CommandName): Schema {
  const { required, properties } = COMMAND_FIELDS[name];
  return { type: "object", required: ["command", ...required], additionalProperties: false, properties: { command: { const: name }, ...properties } };
}

/**
 * Checks a request as Kotlin will, with messages for the Agent: the fields of its command only, each within
 * its schema, and the rules between fields. Returns it; throws an Error saying what to change.
 */
export function validateCommandRequest(value: unknown): CommandRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("run_command takes an object with a command.");
  const request = value as Record<string, unknown>;
  const name = request.command;
  if (typeof name !== "string" || !(COMMAND_NAMES as readonly string[]).includes(name)) {
    throw new Error(`Unknown command ${JSON.stringify(name)}. run_command runs one of: ${COMMAND_NAMES.join(", ")}. There is no shell: for anything else use execute_python.`);
  }
  const command = name as CommandName;
  const { required, properties } = COMMAND_FIELDS[command];
  const extra = Object.keys(request).filter((key) => key !== "command" && !(key in properties));
  if (extra.length > 0) throw new Error(`${command} doesn't take ${extra.join(", ")}. It takes: ${Object.keys(properties).join(", ") || "nothing else"}.`);
  const missing = required.filter((key) => request[key] === undefined);
  if (missing.length > 0) throw new Error(`${command} needs ${missing.join(" and ")}.`);
  for (const [key, field] of Object.entries(request)) {
    if (key === "command") continue;
    const errors = validate(properties[key], field);
    if (errors.length > 0) throw new Error(`${command}: ${key} ${errors[0].replace(/^\$(?:\[\d+\]|\.\w+)*: /, "")}${hint(key)}.`);
  }
  const rule = crossFieldProblem(request, command);
  if (rule) throw new Error(`${command}: ${rule}`);
  return request as unknown as CommandRequest;
}

function hint(field: string): string {
  switch (field) {
    case "patterns":
      return " (1–16 patterns of 1–1000 characters, no newline: pass several patterns instead)";
    case "separator":
    case "delimiter":
      return " (one printable ASCII character)";
    case "from":
    case "to":
      return " (printable ASCII only, up to 256 characters)";
    case "path":
    case "left":
    case "right":
      return " (a path like /workspace/lib/a.ts, /inputs/<name> or /outputs/<file>)";
    default:
      return "";
  }
}

/** The rules a per-field schema can't say: exclusive options and options that need another. */
function crossFieldProblem(r: Record<string, unknown>, command: CommandName): string | null {
  switch (command) {
    case "head":
      return r.lines !== undefined && r.bytes !== undefined ? "pass lines or bytes, not both." : null;
    case "tail":
      return [r.lines, r.bytes, r.fromLine].filter((v) => v !== undefined).length > 1 ? "pass one of lines, bytes or fromLine." : null;
    case "sort":
      if (r.numeric === true && r.version === true) return "pass numeric or version, not both.";
      return null;
    case "cut": {
      const fields = r.fields !== undefined;
      const chars = r.chars !== undefined;
      if (fields === chars) return "pass fields or chars (exactly one).";
      if (chars && (r.delimiter !== undefined || r.onlyDelimited !== undefined)) return "delimiter and onlyDelimited go with fields.";
      for (const range of ((r.fields ?? r.chars) as FieldRange[])) if (range.to !== undefined && range.to < range.from) return `the range ${range.from}-${range.to} ends before it starts.`;
      return null;
    }
    case "tr":
      if (r.delete === true && r.to !== undefined) return "with delete, pass only from.";
      if (r.delete !== true && r.squeeze !== true && r.to === undefined) return "pass to (or delete/squeeze).";
      return null;
    default:
      return null;
  }
}

/** The paths a request reads, for cards and reports. */
export function commandPaths(request: CommandRequest): string[] {
  if (request.command === "diff") return [request.left, request.right];
  return "path" in request && typeof request.path === "string" ? [request.path] : ["/workspace"];
}
