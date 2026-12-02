// The Host's UI, played headless against a fake Kotlin side: `host.handlers` stands in for the
// android-shell's host.call router, every call and reply checked against the host.call schemas.
import { expect, open, test } from "nsh/test";
import { createAppStore } from "@morph0/app-store";
import { createFakeHost, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import type { FakeHostHandler } from "@morph0/contracts/fakes";
import { DEMO_FILES } from "./src/demo-app";

const SCHEMA_CHECKED = [
  "files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove", "files.copy", "files.move",
  "compiler.compile", "compiler.link", "runtime.open", "runtime.close", "runtime.restart",
];

/** Kotlin, faked: files over in-memory storage, a compiler from the contracts' FakeBuilder, views recorded. */
function kotlin(backing = FakeHostFiles.backing(), extra: Record<string, FakeHostHandler> = {}) {
  const files = new FakeHostFiles(backing);
  const builder = new FakeBuilder();
  const opened: unknown[] = [];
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
      return result.ok ? { ok: true, bundle: result.bundle, map: result.sourceMap, warnings: [] } : result;
    },
    "runtime.open": (request) => void opened.push(request),
    "runtime.close": () => null,
    ...extra,
  });
  const handlers: Record<string, FakeHostHandler> = { "host.ping": () => ({ pong: true, shell: "test-shell" }) };
  for (const name of SCHEMA_CHECKED) handlers[name] = (data) => fake.call(name, data);
  return { handlers, files, opened, calls: (name: string) => fake.calls().filter((c) => c.name === name).length };
}

const budget = { name: "Budget", description: "Spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage" as const] };

test("shows Morph0 and the shell's reply to host.ping", async () => {
  const app = await open("./App.tsx", { host: { handlers: kotlin().handlers } });
  await app.waitUntil(() => app.texts().some((t) => t.includes("test-shell")));
  expect(app.texts()).toContain("Morph0");
  expect(app.host.calls().filter((c) => c.name.startsWith("host.")).map((c) => c.name)).toEqual(["host.ping"]);
});

test("says so when the shell doesn't answer host.ping", async () => {
  const handlers = { ...kotlin().handlers, "host.ping": () => { throw new Error("no shell"); } };
  const app = await open("./App.tsx", { host: { handlers } });
  await app.waitUntil(() => app.texts().some((t) => t.includes("Shell unreachable")));
  expect(app.texts()).toContain("Morph0");
});

test("the launcher shows each Mini App as a card; a never-kept one says Draft", async () => {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  const kept = await store.create(budget);
  await store.keep(kept.id);
  await store.create({ ...budget, name: "Steps", icon: { emoji: "👟", color: "#2255aa" } });

  const app = await open("./App.tsx", { host: { handlers: kotlin(backing).handlers } });
  await app.waitFor("id:app-steps");
  expect(app.shows("id:app-budget >> text:💰")).toBe(true);
  expect(app.shows("id:app-budget >> text:Budget")).toBe(true);
  expect(app.shows("id:app-budget >> text:Draft")).toBe(false);
  expect(app.shows("id:app-steps >> text:Draft")).toBe(true);
});

test("the demo installs as a kept ten-file Mini App, and opening it builds it into one bundle", async () => {
  const k = kotlin();
  const app = await open("./App.tsx", { host: { handlers: k.handlers } });
  await app.waitFor("No Mini Apps yet.");
  await app.press("id:install-demo");
  await app.waitFor("id:app-demo");
  expect(Object.keys(DEMO_FILES).length).toBe(10);
  for (const [path, source] of Object.entries(DEMO_FILES)) expect(await k.files.read(`apps/demo/stable/${path}`)).toBe(source);
  expect(await k.files.exists("apps/demo/draft")).toBe(false);

  await app.press("id:app-demo");
  await app.waitUntil(() => k.opened.length === 1);
  expect(k.opened[0]).toEqual({ app: "demo", version: "stable", bundleDir: "apps/demo/build/stable", dataDir: "apps/demo/data", capabilities: ["storage"] });
  expect(k.calls("compiler.compile")).toBe(10);
  expect(k.calls("compiler.link")).toBe(1);
  expect(await k.files.exists("apps/demo/build/stable/bundle.js")).toBe(true);
});

test("bundles are a cache: opening again reuses it, and deleting it rebuilds from source", async () => {
  const k = kotlin();
  const app = await open("./App.tsx", { host: { handlers: k.handlers } });
  await app.waitFor("id:install-demo");
  await app.press("id:install-demo");
  await app.waitFor("id:app-demo");
  await app.press("id:app-demo");
  await app.waitUntil(() => k.opened.length === 1);
  await app.press("id:app-demo");
  await app.waitUntil(() => k.opened.length === 2);
  expect(k.calls("compiler.link")).toBe(1);

  await k.files.remove("apps/demo/build");
  await app.press("id:app-demo");
  await app.waitUntil(() => k.opened.length === 3);
  expect(k.calls("compiler.link")).toBe(2);
  expect(await k.files.exists("apps/demo/build/stable/bundle.js")).toBe(true);
});

test("a Mini App that doesn't build says where, and opens nothing", async () => {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  const { id } = await store.create(budget);
  await store.writeFile(id, "App.tsx", `import { mount } from "nsh";\nmount(() => (;\n`);
  const k = kotlin(backing);
  const app = await open("./App.tsx", { host: { handlers: k.handlers } });
  await app.waitFor("id:app-budget");
  await app.press("id:app-budget");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Budget stopped: App.tsx:")));
  expect(k.opened).toEqual([]);
});

test("a delete that fails says so and keeps the card", async () => {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  await store.create(budget);
  const k = kotlin(backing, { "files.remove": () => { throw new Error("disk full"); } });
  const app = await open("./App.tsx", { host: { handlers: k.handlers } });
  await app.waitFor("id:app-budget");
  app.onDialog(() => "Delete");
  await app.longPress("id:app-budget");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Couldn't delete Budget")));
  expect(app.shows("id:app-budget")).toBe(true);
});

test("deleting asks first: Cancel keeps the Mini App, Delete removes its code, Draft and data", async () => {
  const backing = FakeHostFiles.backing();
  const files = new FakeHostFiles(backing);
  const store = createAppStore(files);
  const { id } = await store.create(budget);
  await store.keep(id);
  await files.write(`apps/${id}/data/kZW50cmllcw`, "[1]");
  await store.writeFile(id, "App.tsx", "draft");
  const app = await open("./App.tsx", { host: { handlers: kotlin(backing).handlers } });
  await app.waitFor("id:app-budget");

  app.onDialog(() => "Cancel");
  await app.longPress("id:app-budget");
  expect(app.dialogs().map((d) => d.title)).toEqual(["Delete Budget?"]);
  expect(app.shows("id:app-budget")).toBe(true);
  expect(await files.exists(`apps/${id}`)).toBe(true);

  app.onDialog(() => "Delete");
  await app.longPress("id:app-budget");
  await app.waitFor("id:app-budget", { state: "gone" });
  expect(await files.exists(`apps/${id}`)).toBe(false);
  expect(app.shows("No Mini Apps yet.")).toBe(true);
});
