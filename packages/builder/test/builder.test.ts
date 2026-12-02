// The Builder over compiler.* host.calls. The real compiler is Rust (native/compiler, whose own tests
// run every case of the Builder contract on NSH's compiler); here Kotlin's side is played by a fake
// compiler built from the contracts' FakeBuilder, so this checks the TS half: what is sent, what comes
// back, the limits checked before anything is compiled, and stack mapping through a real v3 map.
import { describe, expect, test } from "nsh/test";
import { MAX_FILES, MAX_SOURCE_BYTES } from "@morph0/contracts";
import type { Diagnostic, LinkResult } from "@morph0/contracts";
import { builderContract } from "@morph0/contracts/contract";
import { createFakeHost, FakeBuilder } from "@morph0/contracts/fakes";
import type { FakeHostHandler } from "@morph0/contracts/fakes";
import { createBuilder, mapStack } from "../index";
import { encodeMappings } from "./vlq";
import type { Segment } from "./vlq";

/**
 * Kotlin's compiler.* calls, faked: `compile` checks syntax as FakeBuilder does and "compiles" a file
 * to itself, with its source in the map; `link` links the sources the maps carry with FakeBuilder and
 * answers with a real v3 source map (one mapping per bundle line).
 */
function fakeCompiler(overrides: Record<string, FakeHostHandler> = {}) {
  const fake = new FakeBuilder();
  return createFakeHost({
    "compiler.compile": async ({ path, source }) => {
      const result = await fake.compileFile(path, source);
      if (!result.ok) return result;
      return { ok: true, code: source, map: JSON.stringify({ version: 3, sources: [path], sourcesContent: [source], names: [], mappings: "" }) };
    },
    "compiler.link": async ({ modules }: { modules: { path: string; code: string; map: string }[] }) => {
      const files: Record<string, string> = {};
      for (const m of modules) files[m.path] = JSON.parse(m.map).sourcesContent[0];
      const result = await fake.link(files);
      if (!result.ok) return result;
      const fakeMap = JSON.parse(result.sourceMap) as { sources: string[]; x_morph0_lines: [number, number, number][] };
      const lines = result.bundle.split("\n").map((_, i): Segment[] => {
        const segment = fakeMap.x_morph0_lines.find(([start, , count]) => i + 1 >= start && i + 1 < start + count);
        return segment ? [[0, segment[1], i + 1 - segment[0], 0]] : [];
      });
      const map = { version: 3, sources: fakeMap.sources, names: [], mappings: encodeMappings(lines) };
      return { ok: true, bundle: result.bundle, map: JSON.stringify(map), warnings: [] };
    },
    ...overrides,
  });
}

builderContract("createBuilder over compiler.* host.calls", () => createBuilder(fakeCompiler().call));

const APP = `import { mount, Text } from "nsh";\nimport { label } from "./lib/label";\nmount(() => <Text>{label}</Text>);\n`;
const LABEL = `export const label = "hi";\n`;

function errorsOf(result: LinkResult): Diagnostic[] {
  if (result.ok) throw new Error("expected the link to fail");
  return result.errors;
}

describe("link", () => {
  test("compiles every file once, then links the compiled modules, sorted by path", async () => {
    const host = fakeCompiler();
    const result = await createBuilder(host.call).link({ "lib/label.ts": LABEL, "App.tsx": APP });
    expect(result.ok).toBe(true);
    const calls = host.calls();
    expect(calls.map((c) => c.name)).toEqual(["compiler.compile", "compiler.compile", "compiler.link"]);
    expect((calls[2].data as any).modules.map((m: { path: string }) => m.path)).toEqual(["App.tsx", "lib/label.ts"]);
  });

  test("every broken file is reported, and nothing is linked", async () => {
    const host = fakeCompiler();
    const errors = errorsOf(await createBuilder(host.call).link({ "App.tsx": APP, "lib/label.ts": "export const label = (;\n", "lib/other.ts": "export const x = [;\n" }));
    expect(errors.map((e) => e.path).sort()).toEqual(["lib/label.ts", "lib/other.ts"]);
    expect(host.calls().some((c) => c.name === "compiler.link")).toBe(false);
  });

  test("limits are checked before anything is compiled", async () => {
    const host = fakeCompiler();
    const builder = createBuilder(host.call);
    expect(errorsOf(await builder.link({ "lib/label.ts": LABEL }))[0]).toMatchObject({ path: "App.tsx", line: 1, col: 1 });
    const many: Record<string, string> = { "App.tsx": APP };
    for (let i = 0; i < MAX_FILES; i++) many[`f${i}.ts`] = "export {};\n";
    expect(errorsOf(await builder.link(many))[0].message).toContain(`at most ${MAX_FILES}`);
    expect(errorsOf(await builder.link({ "App.tsx": APP, "big.ts": "x".repeat(MAX_SOURCE_BYTES) }))[0].message).toContain(`at most ${MAX_SOURCE_BYTES}`);
    expect(errorsOf(await builder.link({ "App.tsx": APP, "../escape.ts": LABEL, "notes.md": "x" })).map((e) => e.path)).toEqual(["../escape.ts", "notes.md"]);
    expect(host.calls()).toEqual([]);
  });

  test("a compiler that can't be reached is an error on the file, never a throw", async () => {
    const host = fakeCompiler({
      "compiler.compile": () => {
        throw new Error("JNI exploded");
      },
    });
    const builder = createBuilder(host.call);
    const errors = errorsOf(await builder.link({ "App.tsx": APP }));
    expect(errors).toEqual([{ path: "App.tsx", line: 1, col: 1, severity: "error", message: "internal error: the compiler failed (compiler.compile failed)" }]);
    expect(await builder.compileFile("App.tsx", APP)).toEqual({ ok: false, errors });
  });

  test("a linker that can't be reached is an error on App.tsx", async () => {
    const host = fakeCompiler({
      "compiler.link": () => {
        throw new Error("boom");
      },
    });
    expect(errorsOf(await createBuilder(host.call).link({ "App.tsx": APP, "lib/label.ts": LABEL }))).toEqual([
      { path: "App.tsx", line: 1, col: 1, severity: "error", message: "internal error: the linker failed (compiler.link failed)" },
    ]);
  });
});

describe("compileFile", () => {
  test("a path that is not a source path is an error, not a call", async () => {
    const host = fakeCompiler();
    const result = await createBuilder(host.call).compileFile("notes.md", "x");
    expect(result).toMatchObject({ ok: false, errors: [{ path: "notes.md", line: 1, col: 1, severity: "error" }] });
    expect(host.calls()).toEqual([]);
  });
});

describe("mapStack", () => {
  // bundle.js line 1 is the registry; lines 2-3 are App.tsx lines 5-6; line 4 col 0 → lib/a.ts 1:0,
  // col 10 → lib/a.ts 2:4.
  const map = JSON.stringify({
    version: 3,
    sources: ["App.tsx", "lib/a.ts"],
    names: [],
    mappings: encodeMappings([[], [[0, 0, 4, 0]], [[0, 0, 5, 2]], [[0, 1, 0, 0], [10, 1, 1, 4]], []]),
  });

  test("rewrites bundle.js positions, wherever the bundle lives, to source positions", () => {
    const stack = "Error: x\n    at f (bundle.js:2:1)\n    at g (/data/user/0/dev.morph0/files/apps/a/build/draft/bundle.js:3:7)\n    at h (bundle.js:4:15)\n    at i (bundle.js:4:3)";
    expect(mapStack(stack, map)).toBe("Error: x\n    at f (App.tsx:5:1)\n    at g (App.tsx:6:3)\n    at h (lib/a.ts:2:5)\n    at i (lib/a.ts:1:1)");
  });

  test("leaves what it can't map as it is", () => {
    const stack = "Error: x\n    at a (bundle.js:1:1)\n    at b (bundle.js:99:1)\n    at <native>\n    at c (lib/a.ts:3:1)";
    expect(mapStack(stack, map)).toBe(stack);
    expect(mapStack(stack, "not json")).toBe(stack);
  });
});
