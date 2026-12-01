// Globals pi-ai/pi-agent-core use that NSH's QuickJS lacks. Imported before
// the bundle; `applied` lists what was actually filled in, for the report.
export const applied: string[] = [];

const g = globalThis as any;

if (typeof g.structuredClone !== "function") {
  // pi-ai's validateToolArguments clones tool-call arguments, which are parsed
  // JSON, so a JSON round trip is exact here.
  // shortcut: JSON-only clone (no Date/Map/cycles), upgrade if a tool ever passes non-JSON args.
  g.structuredClone = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  applied.push("structuredClone");
}
