import { ENTRY_FILE, MAX_FILES, MAX_SOURCE_BYTES } from "../apps";
import type { Builder, CompileResult, Diagnostic, LinkResult, SourceFiles } from "../builder";

/**
 * A Builder with no compiler. Its "syntax check" is bracket balance (strings and comments skipped),
 * enough for the contract's cases; its bundle is the files concatenated in dependency order, and its
 * source map records whole lines (`x_morph0_lines`), which `mapStack` reads. It enforces the real
 * linker's limits: entry, relative/NSH/morph0 imports only, no cycles, no local `import()`, caps.
 */
export class FakeBuilder implements Builder {
  async compileFile(path: string, source: string): Promise<CompileResult> {
    const errors = bracketErrors(path, source);
    return errors.length === 0 ? { ok: true } : { ok: false, errors };
  }

  async link(files: SourceFiles): Promise<LinkResult> {
    const errors: Diagnostic[] = [];
    const paths = Object.keys(files);
    if (!(ENTRY_FILE in files)) errors.push(error(ENTRY_FILE, 1, 1, `${ENTRY_FILE} is missing: it is every Mini App's entry`));
    if (paths.length > MAX_FILES) errors.push(error(ENTRY_FILE, 1, 1, `${paths.length} files: a Mini App has at most ${MAX_FILES}`));
    const bytes = paths.reduce((n, p) => n + new TextEncoder().encode(files[p]).length, 0);
    if (bytes > MAX_SOURCE_BYTES) errors.push(error(ENTRY_FILE, 1, 1, `${bytes} bytes of source: a Mini App has at most ${MAX_SOURCE_BYTES}`));
    if (errors.length > 0) return { ok: false, errors };

    const graph = new Map<string, string[]>();
    for (const path of paths.sort()) {
      errors.push(...bracketErrors(path, files[path]));
      const deps: string[] = [];
      for (const ref of importsOf(files[path])) {
        if (ref.dynamic && isRelative(ref.spec)) {
          errors.push(error(path, ref.line, ref.col, `import("${ref.spec}"): dynamic import of local files isn't supported; use a static import`));
        } else if (isRelative(ref.spec)) {
          const target = resolve(path, ref.spec, files);
          if (target) deps.push(target);
          else errors.push(error(path, ref.line, ref.col, `Cannot find "${ref.spec}" (no such file in this Mini App)`));
        } else if (!isPlatformModule(ref.spec)) {
          errors.push(error(path, ref.line, ref.col, `"${ref.spec}" is not available: only relative imports, NSH modules (nsh, nsh/…) and morph0`));
        }
      }
      graph.set(path, deps);
    }
    if (errors.length > 0) return { ok: false, errors };

    const order: string[] = [];
    const state = new Map<string, "visiting" | "done">();
    const visit = (path: string, chain: string[]) => {
      if (state.get(path) === "done") return;
      if (state.get(path) === "visiting") {
        const cycle = [...chain.slice(chain.indexOf(path)), path];
        errors.push(error(chain[chain.length - 1], 1, 1, `Import cycle: ${cycle.join(" → ")}`));
        return;
      }
      state.set(path, "visiting");
      for (const dep of graph.get(path)!) visit(dep, [...chain, path]);
      state.set(path, "done");
      order.push(path);
    };
    visit(ENTRY_FILE, []);
    if (errors.length > 0) return { ok: false, errors };

    const out: string[] = [];
    const segments: [number, number, number][] = [];
    for (const path of order) {
      out.push(`// ${path}`);
      const lines = files[path].split("\n");
      segments.push([out.length + 1, order.indexOf(path), lines.length]);
      out.push(...lines);
    }
    const sourceMap = { version: 3, file: "bundle.js", sources: order, names: [], mappings: "", x_morph0_lines: segments };
    return { ok: true, bundle: out.join("\n"), sourceMap: JSON.stringify(sourceMap), warnings: [] };
  }

  mapStack(stack: string, sourceMap: string): string {
    const map = JSON.parse(sourceMap) as { sources: string[]; x_morph0_lines?: [number, number, number][] };
    return stack.replace(/bundle\.js:(\d+):(\d+)/g, (whole, l: string, c: string) => {
      const line = Number(l);
      const segment = map.x_morph0_lines?.find(([start, , count]) => line >= start && line < start + count);
      return segment ? `${map.sources[segment[1]]}:${line - segment[0] + 1}:${c}` : whole;
    });
  }
}

type ImportRef = { spec: string; line: number; col: number; dynamic: boolean };

function importsOf(source: string): ImportRef[] {
  const refs: ImportRef[] = [];
  source.split("\n").forEach((text, i) => {
    const line = i + 1;
    const fixed = /^\s*(?:import|export)\b[^"'`]*?\bfrom\s*["']([^"']+)["']/.exec(text) ?? /^\s*import\s*["']([^"']+)["']/.exec(text);
    if (fixed) refs.push({ spec: fixed[1], line, col: text.indexOf(fixed[1]), dynamic: false });
    for (const m of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) refs.push({ spec: m[1], line, col: (m.index ?? 0) + 1, dynamic: true });
  });
  return refs;
}

const isRelative = (spec: string) => spec.startsWith("./") || spec.startsWith("../");
const isPlatformModule = (spec: string) => spec === "nsh" || spec.startsWith("nsh/") || spec === "morph0";

function resolve(from: string, spec: string, files: SourceFiles): string | null {
  const parts = from.split("/").slice(0, -1);
  for (const segment of spec.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment !== ".") parts.push(segment);
  }
  const base = parts.join("/");
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (candidate in files) return candidate;
  }
  return null;
}

const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function bracketErrors(path: string, source: string): Diagnostic[] {
  const stack: { char: string; line: number; col: number }[] = [];
  let line = 1;
  let col = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    col++;
    if (c === "\n") {
      line++;
      col = 0;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      while (i + 1 < source.length && source[i + 1] !== "\n") i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const skipped = source.slice(i, end === -1 ? source.length : end + 2);
      line += skipped.split("\n").length - 1;
      i += skipped.length - 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const start = { line, col };
      let j = i + 1;
      while (j < source.length && source[j] !== c && (c === "`" || source[j] !== "\n")) j += source[j] === "\\" ? 2 : 1;
      if (j >= source.length || source[j] !== c) return [error(path, start.line, start.col, "Unterminated string literal")];
      const skipped = source.slice(i, j + 1);
      line += skipped.split("\n").length - 1;
      i = j;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") stack.push({ char: c, line, col });
    if (c in PAIRS) {
      const open = stack.pop();
      if (!open || open.char !== PAIRS[c]) return [error(path, open?.line ?? line, open?.col ?? col, `Unexpected '${c}'`)];
    }
  }
  const open = stack.pop();
  return open ? [error(path, open.line, open.col, `'${open.char}' is never closed`)] : [];
}

function error(path: string, line: number, col: number, message: string): Diagnostic {
  return { path, line, col: Math.max(1, col), message, severity: "error" };
}
