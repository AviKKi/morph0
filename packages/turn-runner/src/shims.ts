// What NSH's QuickJS lacks and Pi needs (#17). Imported before Pi runs.

const g = globalThis as { structuredClone?: (value: unknown) => unknown };

if (typeof g.structuredClone !== "function") {
  // pi-ai 1.7.0 clones tool-call arguments (validateToolArguments) and tool schemas with it. Both are
  // parsed JSON, so a JSON round trip is exact for them. Not a general structuredClone: no Date, Map,
  // cycles or binary data.
  g.structuredClone = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
}

export {};
