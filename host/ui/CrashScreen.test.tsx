// The crash screen (#29) in the whole Host UI, headless, over a fake Kotlin side (files.*, compiler.*,
// runtime.*, every call checked against the host.call schemas). A fixture Mini App throws from a file of
// its own; Kotlin's `runtime.crashed` is played with `app.host.send`, its stack in bundle.js positions.
import { describe, expect, open, test } from "nsh/test";
import { createAppStore } from "@morph0/app-store";
import { validateHostMessage } from "@morph0/contracts";
import { createFakeHost, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import type { FakeHostHandler } from "@morph0/contracts/fakes";

const CALLS = [
  "files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove", "files.copy", "files.move",
  "compiler.compile", "compiler.link", "runtime.open", "runtime.close", "runtime.restart",
];

/** Kotlin, faked: files in memory, a compiler from FakeBuilder, views recorded as calls. */
function kotlin(backing = FakeHostFiles.backing(), extra: Record<string, FakeHostHandler> = {}) {
  const files = new FakeHostFiles(backing);
  const builder = new FakeBuilder();
  const fake = createFakeHost({
    "files.read": ({ path }) => files.read(path),
    "files.write": ({ path, content }) => files.write(path, content),
    "files.append": ({ path, content }) => files.append(path, content),
    "files.list": ({ path }) => files.list(path),
    "files.exists": ({ path }) => files.exists(path),
    "files.remove": ({ path }) => files.remove(path),
    "files.copy": ({ from, to }) => files.copy(from, to),
    "files.move": ({ from, to }) => files.move(from, to),
    "compiler.compile": async ({ path, source }) => {
      const result = await builder.compileFile(path, source);
      return result.ok ? { ok: true, code: source, map: JSON.stringify({ version: 3, sources: [path], sourcesContent: [source], mappings: "" }) } : result;
    },
    "compiler.link": async ({ modules }: { modules: { path: string; map: string }[] }) => {
      const sources = Object.fromEntries(modules.map((m) => [m.path, JSON.parse(m.map).sourcesContent[0] as string]));
      const result = await builder.link(sources);
      return result.ok ? { ok: true, bundle: result.bundle, map: v3Map(result.sourceMap, result.bundle), warnings: [] } : result;
    },
    "runtime.open": () => null,
    "runtime.close": () => null,
    "runtime.restart": () => null,
    ...extra,
  });
  const handlers: Record<string, FakeHostHandler> = { "host.ping": () => ({ pong: true, shell: "test-shell" }), "auth.tokens.load": () => null };
  for (const name of CALLS) handlers[name] = (data) => fake.call(name, data);
  return { handlers, files, calls: (name: string) => fake.calls().filter((c) => c.name === name).map((c) => c.data) };
}

/**
 * FakeBuilder's line map as a real v3 map, as the on-device linker gives the Host's builder: each module
 * line starts with a segment at column 0 of its source line (so positions map to `path:line:1`).
 */
function v3Map(fakeMap: string, bundle: string): string {
  const { sources, x_morph0_lines: modules } = JSON.parse(fakeMap) as { sources: string[]; x_morph0_lines: [number, number, number][] };
  const lines: string[] = [];
  let prev = [0, 0];
  bundle.split("\n").forEach((_, i) => {
    const module = modules.find(([start, , count]) => i + 1 >= start && i + 1 < start + count);
    if (!module) return void lines.push("");
    const at = [module[1], i + 1 - module[0]];
    lines.push([0, at[0] - prev[0], at[1] - prev[1], 0].map(vlq).join(""));
    prev = at;
  });
  return JSON.stringify({ version: 3, sources, names: [], mappings: lines.join(";") });
}

function vlq(n: number): string {
  const digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let v = n < 0 ? (-n << 1) | 1 : n << 1;
  let out = "";
  do {
    let digit = v & 31;
    v >>>= 5;
    if (v > 0) digit |= 32;
    out += digits[digit];
  } while (v > 0);
  return out;
}

/** The fixture: logs, then throws from lib/total.ts line 4 when it renders. */
const THROWING = {
  "App.tsx": `import { mount, Text } from "nsh";\nimport { total } from "./lib/total";\n\nconsole.log("starting");\nmount(() => <Text>{total([1, 2])}</Text>);\n`,
  "lib/total.ts": `export function total(values: number[]): number {\n  let sum = 0;\n  for (const v of values) sum += v;\n  if (sum > 2) throw new Error("total-overflow");\n  return sum;\n}\n`,
};
const meta = { name: "Totals", description: "Sums.", icon: { emoji: "➕", color: "#2255aa" }, capabilities: [] };

async function installed(files: Record<string, string>, keep = true) {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  const { id } = await store.create(meta);
  for (const [path, source] of Object.entries(files)) await store.writeFile(id, path, source);
  if (keep) await store.keep(id);
  return { backing, store, id };
}

/** The Host on home (signed out), with the Mini App opened from its card. */
async function opened(k: ReturnType<typeof kotlin>, id: string, version: "stable" | "draft" = "stable") {
  const app = await open("../App.tsx", { host: { handlers: k.handlers } });
  await app.press("text:Not now");
  const appCard = `id:${version === "draft" ? "draft" : "app"}-${id}`;
  await app.waitFor(appCard);
  await app.press(appCard);
  return app;
}

/** Kotlin's runtime.crashed for the shown view: thrown at the bundle line holding `marker`. */
async function crashed(k: ReturnType<typeof kotlin>, id: string, version: "stable" | "draft", console: string[]) {
  const lines = (await k.files.read(`apps/${id}/build/${version}/bundle.js`))!.split("\n");
  const index = lines.findIndex((l) => l.includes("total-overflow"));
  const data = {
    app: id,
    version,
    error: { message: "Error: total-overflow", stack: `Error: total-overflow\n    at total (bundle.js:${index + 1}:${lines[index].indexOf("throw") + 1})` },
    console: console.map((text, i) => ({ level: "log", text, at: i })),
  };
  expect(validateHostMessage("runtime.crashed", "data", data)).toEqual([]);
  return data;
}

describe("the crash screen", () => {
  test("a Mini App that throws shows its error, its stack mapped to source files, its console and Stable", async () => {
    const { backing, id } = await installed(THROWING);
    const k = kotlin(backing);
    const app = await opened(k, id);
    await app.waitUntil(() => k.calls("runtime.open").length === 1);
    await app.host.send("runtime.crashed", await crashed(k, id, "stable", ["starting", "rendering"]));
    await app.waitFor("id:crash-screen");
    expect(app.shows("text:Totals stopped")).toBe(true);
    expect(app.texts()).toContain("Stable");
    expect(app.texts()).toContain("Error: total-overflow");
    expect(app.texts()).toContain("at total (lib/total.ts:4:1)");
    expect(app.texts()).toContain("[log] starting\n[log] rendering");
    // The crash record, where the Agent's tools read it.
    for (let i = 0; i < 100 && !(await k.files.exists(`apps/${id}/logs/stable.log`)); i++) await new Promise((r) => setTimeout(r, 10));
    const record = JSON.parse((await k.files.read(`apps/${id}/logs/stable.crash.json`))!);
    expect(record).toMatchObject({ app: id, version: "stable", error: { message: "Error: total-overflow", stack: "Error: total-overflow\n    at total (lib/total.ts:4:1)" } });
    expect(record.console.map((l: { text: string }) => l.text)).toEqual(["starting", "rendering"]);
    expect((await k.files.read(`apps/${id}/logs/stable.log`))!).toContain("[crash]     at total (lib/total.ts:4:1)");
  });

  test("Restart app reloads the hidden view and leaves the crash screen; it closes nothing", async () => {
    const { backing, id } = await installed(THROWING, false);
    const k = kotlin(backing);
    const app = await opened(k, id, "draft");
    await app.waitUntil(() => k.calls("runtime.open").length === 1);
    await app.host.send("runtime.crashed", await crashed(k, id, "draft", []));
    await app.waitFor("id:crash-screen");
    expect(app.texts()).toContain("Draft");
    await app.press("text:Restart app");
    await app.waitFor("id:crash-screen", { state: "gone" });
    expect(k.calls("runtime.restart")).toEqual([{ app: id }]);
    expect(k.calls("runtime.close")).toEqual([]);
    expect(app.shows(`id:draft-${id}`)).toBe(true);
  });

  test("Back from the crash screen closes the crashed view", async () => {
    const { backing, id } = await installed(THROWING);
    const k = kotlin(backing);
    const app = await opened(k, id);
    await app.waitUntil(() => k.calls("runtime.open").length === 1);
    await app.host.send("runtime.crashed", await crashed(k, id, "stable", []));
    await app.waitFor("id:crash-screen");
    await app.back();
    await app.waitFor("id:crash-screen", { state: "gone" });
    await app.waitUntil(() => k.calls("runtime.close").length === 1);
    expect(k.calls("runtime.close")).toEqual([{ app: id }]);
    expect(k.calls("runtime.restart")).toEqual([]);
  });

  test("a failed build shows where; once fixed, Restart app builds and opens it", async () => {
    const { backing, store, id } = await installed({ ...THROWING, "lib/total.ts": "export function total( {\n" }, false);
    const k = kotlin(backing);
    const app = await opened(k, id, "draft");
    await app.waitFor("id:crash-screen");
    expect(app.shows("text:It couldn't be built.")).toBe(true);
    expect(app.texts().some((t) => t.startsWith("lib/total.ts:1:"))).toBe(true);
    expect(app.shows("id:crash-stack")).toBe(false);
    expect(k.calls("runtime.open")).toEqual([]);

    await store.writeFile(id, "lib/total.ts", THROWING["lib/total.ts"]);
    await app.press("text:Restart app");
    await app.waitUntil(() => k.calls("runtime.open").length === 1);
    expect(app.shows("id:crash-screen")).toBe(false);
    expect(k.calls("runtime.restart")).toEqual([]);
  });

  test("a restart that fails says so, stays on the crash screen and keeps the view", async () => {
    const { backing, id } = await installed(THROWING);
    const k = kotlin(backing, { "runtime.restart": () => { throw new Error("bundle refused"); } });
    const app = await opened(k, id);
    await app.waitUntil(() => k.calls("runtime.open").length === 1);
    await app.host.send("runtime.crashed", await crashed(k, id, "stable", []));
    await app.waitFor("id:crash-screen");
    await app.press("text:Restart app");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("Couldn't restart")));
    await app.press("text:Restart app");
    await app.waitUntil(() => k.calls("runtime.restart").length === 2);
    await app.waitFor("id:crash-note");
    expect(app.shows("id:crash-screen")).toBe(true);
    expect(app.texts()).toContain("Error: total-overflow");
    expect(app.texts().filter((t) => t.includes("Couldn't restart")).length).toBe(1);
    // The crashed view stays for another try: nothing closed it.
    expect(k.calls("runtime.close")).toEqual([]);
  });

  test("Ask Agent to fix: a new Conversation with the crash card in the composer, the crashed view closed, nothing sent", async () => {
    const { backing, id } = await installed(THROWING);
    const k = kotlin(backing);
    const app = await opened(k, id);
    await app.waitUntil(() => k.calls("runtime.open").length === 1);
    await app.host.send("runtime.crashed", await crashed(k, id, "stable", ["starting", "rendering"]));
    await app.waitFor("id:crash-screen");
    await app.press("text:Ask Agent to fix");

    await app.waitFor("id:crash-screen", { state: "gone" });
    await app.waitFor("id:crash-attachment");
    expect(app.shows("id:crash-attachment >> text:Error: total-overflow")).toBe(true);
    expect(app.shows("id:crash-attachment >> text:at total (lib/total.ts:4:1)")).toBe(true);
    expect(app.shows("id:crash-attachment >> text:Stable")).toBe(true);
    expect(app.shows("id:crash-attachment >> text:/2 console lines attached/")).toBe(true);
    expect(app.shows("text:New conversation")).toBe(true);
    // Nothing went: no message in the chat, and the user can add a note.
    expect(app.count("id:crash-card")).toBe(0);
    expect(app.shows("label:Send")).toBe(true);
    await app.waitUntil(() => k.calls("runtime.close").length === 1);
    expect(k.calls("runtime.close")).toEqual([{ app: id }]);
    // A Stable crash starts a Draft, a copy of Stable, where the fix goes; Stable is untouched.
    for (let i = 0; i < 100 && !(await k.files.exists(`apps/${id}/draft/App.tsx`)); i++) await new Promise((r) => setTimeout(r, 10));
    for (const path of Object.keys(THROWING)) expect(await k.files.read(`apps/${id}/draft/${path}`)).toBe(THROWING[path as keyof typeof THROWING]);
    expect(await k.files.read(`apps/${id}/stable/App.tsx`)).toBe(THROWING["App.tsx"]);
  });

  test("the crash card can be removed before sending", async () => {
    const { backing, id } = await installed(THROWING, false);
    const k = kotlin(backing);
    const app = await opened(k, id, "draft");
    await app.waitUntil(() => k.calls("runtime.open").length === 1);
    await app.host.send("runtime.crashed", await crashed(k, id, "draft", []));
    await app.waitFor("id:crash-screen");
    await app.press("text:Ask Agent to fix");
    await app.waitFor("id:crash-attachment");
    expect(app.shows("id:crash-attachment >> text:Draft")).toBe(true);
    await app.press("label:Remove the crash report");
    await app.waitFor("id:crash-attachment", { state: "gone" });
    // A Draft crash is fixed in that Draft: no Stable to copy, nothing new written.
    expect(await k.files.exists(`apps/${id}/stable`)).toBe(false);
  });
});
