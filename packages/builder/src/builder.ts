// The Builder (#15, #27) over the on-device compiler's host.calls: `compiler.compile` (NSH's
// compile_module_with_map, one file) and `compiler.link` (the Host-side linker: one bundle, one joined
// source map). Kotlin answers both from libmorph0_compiler.so.
//
// The limits that need no compiler are checked here first (entry, paths, caps), so an over-large Mini
// App never crosses the bridge; the linker checks the rest (imports, cycles, `import()`) and the caps
// again. Every problem comes back as a Diagnostic: link() and compileFile() never throw.
import { ENTRY_FILE, MAX_FILES, MAX_SOURCE_BYTES, SOURCE_PATH } from "@morph0/contracts";
import type { Builder, CompileResult, Diagnostic, HostCall, LinkResult, SourceFiles } from "@morph0/contracts";

type Compiled = { ok: true; code: string; map: string } | { ok: false; errors: Diagnostic[] };
type Linked = { ok: true; bundle: string; map: string; warnings: Diagnostic[] } | { ok: false; errors: Diagnostic[] };

export function createBuilder(call: HostCall): Builder {
  async function compile(path: string, source: string): Promise<Compiled> {
    if (!SOURCE_PATH.test(path)) return { ok: false, errors: [notASourcePath(path)] };
    try {
      return (await call("compiler.compile", { path, source })) as Compiled;
    } catch (e) {
      return { ok: false, errors: [error(path, `internal error: the compiler failed (${messageOf(e)})`)] };
    }
  }

  return {
    async compileFile(path, source): Promise<CompileResult> {
      const compiled = await compile(path, source);
      return compiled.ok ? { ok: true } : compiled;
    },

    async link(files: SourceFiles): Promise<LinkResult> {
      const limits = checkLimits(files);
      if (limits.length > 0) return { ok: false, errors: limits };

      const paths = Object.keys(files).sort();
      const compiled = await Promise.all(paths.map((path) => compile(path, files[path])));
      const errors = compiled.flatMap((c) => (c.ok ? [] : c.errors));
      if (errors.length > 0) return { ok: false, errors };

      const modules = compiled.map((c, i) => {
        const { code, map } = c as Extract<Compiled, { ok: true }>;
        return { path: paths[i], code, map };
      });
      let linked: Linked;
      try {
        linked = (await call("compiler.link", { modules })) as Linked;
      } catch (e) {
        return { ok: false, errors: [error(ENTRY_FILE, `internal error: the linker failed (${messageOf(e)})`)] };
      }
      return linked.ok ? { ok: true, bundle: linked.bundle, sourceMap: linked.map, warnings: linked.warnings } : linked;
    },

    mapStack,
  };
}

/** Entry, paths and caps: what can be refused before compiling anything. */
function checkLimits(files: SourceFiles): Diagnostic[] {
  const paths = Object.keys(files).sort();
  const errors = paths.filter((p) => !SOURCE_PATH.test(p)).map(notASourcePath);
  if (!(ENTRY_FILE in files)) errors.push(error(ENTRY_FILE, `${ENTRY_FILE} is missing: it is every Mini App's entry`));
  if (paths.length > MAX_FILES) errors.push(error(ENTRY_FILE, `${paths.length} files: a Mini App has at most ${MAX_FILES}`));
  const encoder = new TextEncoder();
  const bytes = paths.reduce((n, p) => n + encoder.encode(files[p]).length, 0);
  if (bytes > MAX_SOURCE_BYTES) errors.push(error(ENTRY_FILE, `${bytes} bytes of source: a Mini App has at most ${MAX_SOURCE_BYTES}`));
  return errors;
}

/**
 * Rewrites every `bundle.js:<line>:<col>` in a stack trace (with or without a directory before it) to
 * the source position the bundle's v3 source map gives it. What it can't map stays as it is.
 */
export function mapStack(stack: string, sourceMap: string): string {
  let lookup: (line: number, col: number) => string | null;
  try {
    lookup = sourceMapLookup(JSON.parse(sourceMap));
  } catch {
    return stack;
  }
  return stack.replace(/(?:[^\s()]*\/)?bundle\.js:(\d+):(\d+)/g, (whole, line: string, col: string) => lookup(Number(line), Number(col)) ?? whole);
}

type Mapping = { col: number; source: number; line: number; sourceCol: number };

/** A lookup of 1-based bundle positions in a v3 map: the last mapping at or before the column. */
function sourceMapLookup(map: { sources: string[]; mappings: string }): (line: number, col: number) => string | null {
  const lines = decodeMappings(map.mappings);
  return (line, col) => {
    const mappings = lines[line - 1];
    if (!mappings) return null;
    let found: Mapping | null = null;
    for (const m of mappings) {
      if (m.col <= col - 1) found = m;
      else break;
    }
    found ??= mappings[0] ?? null; // a column before the line's first mapping: that mapping
    if (!found || map.sources[found.source] === undefined) return null;
    return `${map.sources[found.source]}:${found.line + 1}:${found.sourceCol + 1}`;
  };
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** v3 `mappings` → each generated line's mappings with a source, in column order. */
function decodeMappings(mappings: string): Mapping[][] {
  const out: Mapping[][] = [];
  let source = 0;
  let line = 0;
  let sourceCol = 0;
  for (const text of mappings.split(";")) {
    const segments: Mapping[] = [];
    let col = 0;
    for (const segment of text.split(",")) {
      if (segment === "") continue;
      const fields = decodeVlq(segment);
      col += fields[0];
      if (fields.length >= 4) {
        source += fields[1];
        line += fields[2];
        sourceCol += fields[3];
        segments.push({ col, source, line, sourceCol });
      }
    }
    segments.sort((a, b) => a.col - b.col);
    out.push(segments);
  }
  return out;
}

function decodeVlq(segment: string): number[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of segment) {
    const digit = BASE64.indexOf(char);
    if (digit === -1) throw new Error(`bad mapping ${segment}`);
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) {
      shift += 5;
    } else {
      values.push(value % 2 === 1 ? -Math.floor(value / 2) : value / 2);
      value = 0;
      shift = 0;
    }
  }
  return values;
}

function notASourcePath(path: string): Diagnostic {
  return error(path, `${JSON.stringify(path)} is not a source path: use relative .ts/.tsx paths like components/Chart.tsx`);
}

function error(path: string, message: string): Diagnostic {
  return { path, line: 1, col: 1, message, severity: "error" };
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
