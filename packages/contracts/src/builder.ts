// The builder seam: per-file compile, the multi-file linker, `path:line:col` errors and stack mapping
// (#15, spec "Builder"). The real one is TS over the on-device compiler (`compiler.*` host.calls).

/** One problem in a Mini App's source. Lines and columns are 1-based. */
export type Diagnostic = {
  path: string;
  line: number;
  col: number;
  message: string;
  severity: "error" | "warning";
};

/** `path:line:col: message`, the one form every error reaches the Agent in. */
export function formatDiagnostic(d: Diagnostic): string {
  return `${d.path}:${d.line}:${d.col}: ${d.severity === "warning" ? "warning: " : ""}${d.message}`;
}

/** A Mini App's source: file contents keyed by relative path (`App.tsx`, `components/Chart.tsx`). */
export type SourceFiles = Readonly<Record<string, string>>;

export type CompileResult = { ok: true } | { ok: false; errors: Diagnostic[] };

/** One runnable bundle and its source map (v3 JSON), whose `sources` are the source paths. */
export type LinkResult =
  | { ok: true; bundle: string; sourceMap: string; warnings: Diagnostic[] }
  | { ok: false; errors: Diagnostic[] };

/**
 * Compiles and links Mini App source. Never throws for bad source: every problem comes back as
 * `Diagnostic`s with the path the Agent's file tools use.
 *
 * `link` enforces the linker's limits, each as an error on the file at fault:
 * - `App.tsx` is the entry and must exist;
 * - imports are relative paths to files in the set, or NSH modules (`nsh`, `nsh/…`) or `morph0`;
 *   anything else (npm packages) is an error;
 * - no import cycles, no dynamic `import()` of local files;
 * - at most `MAX_FILES` files and `MAX_SOURCE_BYTES` of source.
 */
export interface Builder {
  /** Compiles one file alone: syntax errors only (no imports are followed). */
  compileFile(path: string, source: string): Promise<CompileResult>;
  link(files: SourceFiles): Promise<LinkResult>;
  /**
   * Rewrites every `bundle.js:<line>:<col>` position in a stack trace to the source position
   * (`components/Chart.tsx:12:5`) via the bundle's source map. Lines it can't map stay as they are.
   */
  mapStack(stack: string, sourceMap: string): string;
}
