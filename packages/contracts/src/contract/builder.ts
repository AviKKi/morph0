// The Builder contract: per-file syntax errors, the linker's limits, and stack mapping (#15).
import { describe, expect, test } from "nsh/test";
import { MAX_FILES, MAX_SOURCE_BYTES } from "../apps";
import type { Builder, Diagnostic, LinkResult } from "../builder";

const APP = `import { mount, Text, View } from "nsh";
import { Chart } from "./components/Chart";
import { total } from "./lib/util";

function App() {
  return (
    <View class="flex-1">
      <Text>{total([1, 2])}</Text>
      <Chart />
    </View>
  );
}

mount(App);
`;
const CHART = `import { Text } from "nsh";
import { label } from "../lib/util";

export function Chart() {
  return <Text>{label("chart")}</Text>;
}
`;
const UTIL = `export function total(xs: number[]): number {
  if (xs.length > 99) {
    throw new Error("boom-marker");
  }
  return xs.reduce((a, b) => a + b, 0);
}

export const label = (s: string) => s.toUpperCase();
`;
const OK = { "App.tsx": APP, "components/Chart.tsx": CHART, "lib/util.ts": UTIL };

function errorsOf(result: LinkResult): Diagnostic[] {
  if (result.ok) throw new Error("expected the link to fail");
  return result.errors;
}

export function builderContract(name: string, make: () => Builder | Promise<Builder>) {
  describe(`Builder contract: ${name}`, () => {
    test("compiles a valid TSX file on its own", async () => {
      const builder = await make();
      expect(await builder.compileFile("App.tsx", APP)).toEqual({ ok: true });
      expect(await builder.compileFile("lib/util.ts", UTIL)).toEqual({ ok: true });
    });

    test("a syntax error comes back as path:line:col on that file", async () => {
      const builder = await make();
      const result = await builder.compileFile("lib/broken.ts", "const a = 1;\nconst b = 2;\nconst c = [1, 2;\n");
      expect(result.ok).toBe(false);
      const [error] = (result as { errors: Diagnostic[] }).errors;
      expect(error).toMatchObject({ path: "lib/broken.ts", line: 3, severity: "error" });
      expect(error.col >= 1 && error.message.length > 0).toBe(true);
    });

    test("links several files into one bundle with a source map naming them", async () => {
      const builder = await make();
      const result = await builder.link(OK);
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      expect(result.bundle.length > 0).toBe(true);
      const map = JSON.parse(result.sourceMap);
      expect(map.version).toBe(3);
      for (const path of Object.keys(OK)) expect(map.sources.some((s: string) => s.endsWith(path))).toBe(true);
    });

    test("NSH modules and morph0 are importable", async () => {
      const builder = await make();
      const app = `import { Button } from "nsh/base";\nimport { sms } from "morph0";\nimport { mount } from "nsh";\nmount(() => <Button onPress={() => sms.query()} />);\n`;
      expect((await builder.link({ "App.tsx": app })).ok).toBe(true);
    });

    test("App.tsx is required", async () => {
      const builder = await make();
      expect(errorsOf(await builder.link({ "lib/util.ts": UTIL }))[0]).toMatchObject({ path: "App.tsx", severity: "error" });
    });

    test("a missing relative import is an error at the import", async () => {
      const builder = await make();
      const errors = errorsOf(await builder.link({ "App.tsx": APP, "lib/util.ts": UTIL }));
      expect(errors.some((e) => e.path === "App.tsx" && e.line === 2 && e.message.includes("./components/Chart"))).toBe(true);
    });

    test("npm packages are refused", async () => {
      const builder = await make();
      const errors = errorsOf(await builder.link({ "App.tsx": `import _ from "lodash";\n${APP}`, "components/Chart.tsx": CHART, "lib/util.ts": UTIL }));
      expect(errors.some((e) => e.path === "App.tsx" && e.line === 1 && e.message.includes("lodash"))).toBe(true);
    });

    test("import cycles are refused", async () => {
      const builder = await make();
      const errors = errorsOf(
        await builder.link({
          "App.tsx": `import { a } from "./a";\nimport { mount, Text } from "nsh";\nmount(() => <Text>{a}</Text>);\n`,
          "a.ts": `import { b } from "./b";\nexport const a = b + 1;\n`,
          "b.ts": `import { a } from "./a";\nexport const b = 1;\nexport const c = () => a;\n`,
        }),
      );
      expect(errors.some((e) => (e.path === "a.ts" || e.path === "b.ts") && /cycle/i.test(e.message))).toBe(true);
    });

    test("dynamic import() of local files is refused", async () => {
      const builder = await make();
      const app = `import { mount, Text } from "nsh";\nconst load = () => import("./lib/util");\nmount(() => <Text>{String(load)}</Text>);\n`;
      const errors = errorsOf(await builder.link({ "App.tsx": app, "lib/util.ts": UTIL }));
      expect(errors.some((e) => e.path === "App.tsx" && e.line === 2)).toBe(true);
    });

    test("a syntax error in any file fails the link with that file's path", async () => {
      const builder = await make();
      const errors = errorsOf(await builder.link({ ...OK, "lib/util.ts": "export const total = (xs) => {\n" }));
      expect(errors.some((e) => e.path === "lib/util.ts")).toBe(true);
    });

    test("too many files, or too much source, is refused", async () => {
      const builder = await make();
      const many: Record<string, string> = { "App.tsx": APP, "components/Chart.tsx": CHART, "lib/util.ts": UTIL };
      for (let i = 0; Object.keys(many).length <= MAX_FILES; i++) many[`extra/f${i}.ts`] = `export const v${i} = ${i};\n`;
      expect((await builder.link(many)).ok).toBe(false);
      const huge = `export const big = "${"x".repeat(MAX_SOURCE_BYTES)}";\n`;
      expect((await builder.link({ ...OK, "lib/big.ts": huge })).ok).toBe(false);
    });

    test("maps bundle positions in a stack trace back to source paths", async () => {
      const builder = await make();
      const result = await builder.link(OK);
      if (!result.ok) throw new Error(JSON.stringify(result.errors));
      const lines = result.bundle.split("\n");
      const index = lines.findIndex((l) => l.includes("boom-marker"));
      expect(index >= 0).toBe(true);
      const col = lines[index].indexOf("boom-marker") + 1;
      const stack = `Error: boom-marker\n    at total (bundle.js:${index + 1}:${col})\n    at <native>`;
      const mapped = builder.mapStack(stack, result.sourceMap);
      expect(mapped).toContain("lib/util.ts:3:");
      expect(mapped).toContain("Error: boom-marker");
      expect(mapped).toContain("at <native>");
    });
  });
}
