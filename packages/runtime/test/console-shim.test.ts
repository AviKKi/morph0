// The console shim the runtime puts before every Mini App bundle, run here against a fake console and a
// fake `host`: each console line still reaches the real console and is posted to Kotlin as
// `morph0.console`, in the shape its schema takes.
import { describe, expect, test } from "nsh/test";
import { validateHostMessage } from "@morph0/contracts";
import { consoleShim, installConsoleShim, shiftSourceMap, unshiftSourceMap } from "../src/console-shim";

type Posted = { name: string; data: any };

function run(options: { post?: (name: string, data: unknown) => void } = {}) {
  const printed: [string, unknown[]][] = [];
  const posted: Posted[] = [];
  const console: Record<string, (...args: unknown[]) => void> = {};
  for (const level of ["debug", "log", "info", "warn", "error"]) console[level] = (...args) => void printed.push([level, args]);
  const host = { post: options.post ?? ((name: string, data: unknown) => void posted.push({ name, data })) };
  installConsoleShim(host, console);
  return { console, printed, posted };
}

describe("the console shim", () => {
  test("goes into the bundle as one line, with its own name for host (the prelude imports host too)", () => {
    const line = consoleShim();
    expect(line.includes("\n")).toBe(false);
    expect(line.startsWith('import { host as __morph0_console_host } from "nsh"; (function installConsoleShim(')).toBe(true);
    expect(line.endsWith(")(__morph0_console_host, console);")).toBe(true);
    expect(line).toContain('"morph0.console"');
  });

  test("the map beside the bundle is shifted down the header's lines (NSH maps stacks with it), and back", () => {
    const linked = JSON.stringify({ version: 3, sources: ["App.tsx"], names: [], mappings: ";AAAA;AACA" });
    const beside = shiftSourceMap(linked, 3);
    expect(JSON.parse(beside)).toEqual({ version: 3, sources: ["App.tsx"], names: [], mappings: ";;;;AAAA;AACA" });
    // The linked map's own empty first line survives the round trip.
    expect(unshiftSourceMap(beside, 3)).toBe(linked);
    expect(shiftSourceMap("not json", 1)).toBe("not json");
    expect(unshiftSourceMap("not json", 1)).toBe("not json");
  });

  test("every level still prints, and is posted as one schema-valid morph0.console line", () => {
    const { console, printed, posted } = run();
    console.log("hello", 42);
    console.warn("careful");
    console.debug("details");
    expect(printed.map(([level]) => level)).toEqual(["log", "warn", "debug"]);
    expect(posted.map((p) => p.name)).toEqual(["morph0.console", "morph0.console", "morph0.console"]);
    expect(posted.map((p) => [p.data.lines[0].level, p.data.lines[0].text])).toEqual([["log", "hello 42"], ["warn", "careful"], ["debug", "details"]]);
    for (const p of posted) expect(validateHostMessage("morph0.console", "request", p.data)).toEqual([]);
    expect(typeof posted[0].data.lines[0].at).toBe("number");
  });

  test("formats like a browser console: objects as JSON, errors with their stack", () => {
    const { console, posted } = run();
    console.log({ a: 1 }, [1, "x"], null, undefined);
    const error = new Error("bad");
    console.error(error);
    expect(posted[0].data.lines[0].text).toBe('{"a":1} [1,"x"] null undefined');
    expect(posted[1].data.lines[0].text).toContain("bad");
  });

  test("a cyclic object or a huge line doesn't break logging", () => {
    const { console, posted } = run();
    const cyclic: any = { name: "loop" };
    cyclic.self = cyclic;
    console.log(cyclic);
    console.log("x".repeat(20000));
    expect(posted[0].data.lines[0].text).toBe("[object Object]");
    expect(posted[1].data.lines[0].text.length).toBeLessThan(5000);
  });

  test("a refused post never breaks the Mini App's logging", () => {
    const { console, printed } = run({ post: () => { throw new TypeError("ERR_ACCESS_DENIED"); } });
    console.log("still works");
    expect(printed).toEqual([["log", ["still works"]]]);
  });
});
