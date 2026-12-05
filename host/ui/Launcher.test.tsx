// The launcher (#27), in the whole Host UI played headless against a fake Kotlin side: `host.handlers`
// stands in for the android-shell's router (files.*, compiler.*, runtime.*, every call and reply checked
// against the host.call schemas) and an empty token store, so home is reached with "Not now".
import { expect, open, test } from "nsh/test";
import { createAppStore } from "@morph0/app-store";
import { createFakeHost, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import type { FakeHostHandler } from "@morph0/contracts/fakes";
import { DEMO_FILES } from "./demo-app";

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
  const handlers: Record<string, FakeHostHandler> = {
    "host.ping": () => ({ pong: true, shell: "test-shell" }),
    "auth.tokens.load": () => null,
  };
  for (const name of SCHEMA_CHECKED) handlers[name] = (data) => fake.call(name, data);
  return { handlers, files, opened, calls: (name: string) => fake.calls().filter((c) => c.name === name).length };
}

const budget = { name: "Budget", description: "Spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage" as const] };

/** The Host UI on home, signed out (Mini Apps don't need ChatGPT). */
async function home(handlers: Record<string, FakeHostHandler>) {
  const app = await open("../App.tsx", { host: { handlers } });
  await app.press("text:Not now");
  await app.waitFor("id:create-app");
  return app;
}

test("kept apps appear in the grid and new drafts appear in the review section", async () => {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  const kept = await store.create(budget);
  await store.keep(kept.id);
  await store.create({ ...budget, name: "Steps", icon: { emoji: "👟", color: "#2255aa" } });

  const app = await home(kotlin(backing).handlers);
  await app.waitFor("id:draft-steps");
  expect(app.shows("id:app-budget >> text:💰")).toBe(true);
  expect(app.shows("id:app-budget >> text:Budget")).toBe(true);
  expect(app.shows("id:app-budget >> text:Draft")).toBe(false);
  expect(app.shows("id:app-steps")).toBe(false);
  expect(app.shows("id:draft-steps >> text:New app")).toBe(true);
});

test("the demo installs as a kept ten-file Mini App, and opening it builds it into one bundle", async () => {
  const k = kotlin();
  const app = await home(k.handlers);
  await app.press("id:discover-apps");
  await app.press("id:install-demo");
  await app.press("id:nav-apps");
  await app.waitFor("id:app-demo");
  expect(Object.keys(DEMO_FILES).length).toBe(10);
  for (const [path, source] of Object.entries(DEMO_FILES)) expect(await k.files.read(`apps/demo/stable/${path}`)).toBe(source);
  expect(await k.files.exists("apps/demo/draft")).toBe(false);

  await app.press("id:app-demo");
  await app.waitUntil(() => k.opened.length === 1);
  expect(k.opened[0]).toEqual({ app: "demo", version: "stable", bundleDir: "apps/demo/build/stable", dataDir: "apps/demo/data", capabilities: ["storage"] });
  expect(k.calls("compiler.compile")).toBe(10);
  expect(k.calls("compiler.link")).toBe(1);
  // The Bridge's prelude comes first: fetch is the Bridge's (#33) and localStorage is loaded (#28)
  // before the demo's code runs.
  const bundle = (await k.files.read("apps/demo/build/stable/bundle.js"))!;
  expect(bundle.startsWith('import { host as __morph0_host } from "nsh";\n')).toBe(true);
  expect(bundle.indexOf("morph0.network.fetch")).toBeLessThan(bundle.indexOf("morph0.storage.load"));
  expect(bundle.indexOf("morph0.storage.load")).toBeLessThan(bundle.indexOf('localStorage.getItem("taps")'));
  expect(bundle).toContain('localStorage.getItem("taps")');
});

test("bundles are a cache: opening again reuses it, and deleting it rebuilds from source", async () => {
  const k = kotlin();
  const app = await home(k.handlers);
  await app.waitFor("id:create-app");
  await app.press("id:discover-apps");
  await app.press("id:install-demo");
  await app.press("id:nav-apps");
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

test("a Mini App that doesn't build says where on the crash screen, and opens nothing", async () => {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  const { id } = await store.create(budget);
  await store.writeFile(id, "App.tsx", `import { mount } from "nsh";\nmount(() => (;\n`);
  const k = kotlin(backing);
  const app = await home(k.handlers);
  await app.waitFor("id:draft-budget");
  await app.press("id:draft-budget");
  await app.waitFor("id:crash-screen");
  expect(app.texts().some((t) => t.startsWith("App.tsx:2:"))).toBe(true);
  expect(k.opened).toEqual([]);
});

test("a delete that fails says so and keeps the card", async () => {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  await store.create(budget);
  const k = kotlin(backing, { "files.remove": () => { throw new Error("disk full"); } });
  const app = await home(k.handlers);
  await app.waitFor("id:draft-budget");
  app.onDialog(() => "Delete");
  await app.longPress("id:draft-budget");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Couldn't delete Budget")));
  expect(app.shows("id:draft-budget")).toBe(true);
});

test("deleting asks first: Cancel keeps the Mini App, Delete removes its code, Draft and data", async () => {
  const backing = FakeHostFiles.backing();
  const files = new FakeHostFiles(backing);
  const store = createAppStore(files);
  const { id } = await store.create(budget);
  await store.keep(id);
  await files.write(`apps/${id}/data/kZW50cmllcw`, "[1]");
  await store.writeFile(id, "App.tsx", "draft");
  const app = await home(kotlin(backing).handlers);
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
  expect(app.shows("id:create-app")).toBe(true);
});

test("a never-kept Mini App's long press offers Keep, which makes it Stable (#30)", async () => {
  const backing = FakeHostFiles.backing();
  const files = new FakeHostFiles(backing);
  const store = createAppStore(files);
  await store.create(budget);
  const app = await home(kotlin(backing).handlers);
  await app.waitFor("id:draft-budget");

  app.onDialog(() => "Keep");
  await app.longPress("id:draft-budget");
  expect(app.dialogs().map((d) => d.title)).toEqual(["Budget"]);
  await app.waitFor("id:draft-budget", { state: "gone" });
  expect(await store.get("budget")).toMatchObject({ hasStable: true, hasDraft: false });
  expect(app.shows("text:Kept Budget")).toBe(true);
});
