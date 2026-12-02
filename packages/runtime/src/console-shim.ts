// The console shim (#29): one line the runtime puts before every Mini App bundle, after the Bridge's
// prelude. NSH sends a view's
// `console.*` only to logcat, shared by every view, so the Mini App's own JS forwards each line to
// Kotlin as a `morph0.console` post (always granted, MiniAppGrants.ALWAYS). Kotlin stamps the view's app
// and version, keeps the last lines for crash reports and passes them on as `runtime.console`.
//
// NSH maps a view's stacks itself with the `bundle.js.map` beside the bundle, so that map is shifted
// down the header's lines (`shiftSourceMap`); the runtime keeps the linked map for stacks NSH left
// unmapped. Every level still prints to logcat; a refused or failing post is dropped and never breaks
// the Mini App.

type ShimHost = { post(name: string, data: unknown): void };
type ShimConsole = Record<string, (...args: unknown[]) => void>;

/**
 * Wraps each `console` level to post its line too. It goes into bundles as its own source text
 * (`Function.prototype.toString`), so it uses nothing from outside its body: no imports, no constants.
 */
export function installConsoleShim(host: ShimHost, target: ShimConsole): void {
  const max = 4000;
  const format = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack ? `${String(value)}\n${value.stack}` : String(value);
    if (typeof value === "function") return `[Function ${value.name || "(anonymous)"}]`;
    if (value !== null && typeof value === "object") {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  };
  for (const level of ["debug", "log", "info", "warn", "error"]) {
    const original = target[level];
    target[level] = (...args: unknown[]) => {
      try {
        original.apply(target, args);
      } catch {}
      try {
        let text = args.map(format).join(" ");
        if (text.length > max) text = `${text.slice(0, max)}…`;
        host.post("morph0.console", { lines: [{ level, text, at: Date.now() }] });
      } catch {}
    };
  }
}

/** The shim's line, after the prelude (its own name for `host`: the prelude imports it too). */
export function consoleShim(): string {
  const source = installConsoleShim.toString().replace(/\s*\n\s*/g, " ");
  return `import { host as __morph0_console_host } from "nsh"; (${source})(__morph0_console_host, console);`;
}

/** A linked v3 map as the map of the bundle with `lines` header lines before it: empty lines first. */
export function shiftSourceMap(sourceMap: string, lines: number): string {
  return editMappings(sourceMap, (m) => ";".repeat(lines) + m);
}

/** The linked map back from the bundle's (the inverse of [shiftSourceMap]). */
export function unshiftSourceMap(sourceMap: string, lines: number): string {
  const header = ";".repeat(lines);
  return editMappings(sourceMap, (m) => (m.startsWith(header) ? m.slice(lines) : m));
}

function editMappings(sourceMap: string, edit: (mappings: string) => string): string {
  try {
    const map = JSON.parse(sourceMap) as { mappings?: unknown };
    return typeof map.mappings === "string" ? JSON.stringify({ ...map, mappings: edit(map.mappings) }) : sourceMap;
  } catch {
    return sourceMap;
  }
}
