// The SMS onboarding in the whole Host UI (#35), headless, over a fake Kotlin side (files.*, the Bridge's
// consent calls and shell.openAppInfo, every call checked against the host.call schemas). Kotlin's
// `bridge.osDenied` (Android refused READ_SMS, e.g. Android 15+ restricted settings for a sideloaded Host)
// is played with `app.host.send`.
import { describe, expect, open, test } from "nsh/test";
import { createAppStore } from "@morph0/app-store";
import { validateHostMessage } from "@morph0/contracts";
import { createFakeHost, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import type { FakeHostHandler } from "@morph0/contracts/fakes";

const CALLS = [
  "files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove", "files.copy", "files.move",
  "compiler.compile", "compiler.link", "runtime.open", "runtime.close",
  "bridge.consent.answer", "bridge.grants.get", "bridge.grants.set", "bridge.forget", "shell.openAppInfo",
];

/** Kotlin, faked: files in memory, consent always "ask", App info opening recorded. */
function kotlin(backing = FakeHostFiles.backing()) {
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
      return result.ok ? { ok: true, bundle: result.bundle, map: result.sourceMap, warnings: [] } : result;
    },
    "runtime.open": () => null,
    "runtime.close": () => null,
    "bridge.consent.answer": () => null,
    "bridge.grants.get": () => ({ grants: { network: "ask", "sms.read": "ask", sensors: "ask", location: "ask" } }),
    "bridge.grants.set": () => null,
    "bridge.forget": () => null,
    "shell.openAppInfo": () => null,
  });
  const handlers: Record<string, FakeHostHandler> = { "host.ping": () => ({ pong: true, shell: "test-shell" }), "auth.tokens.load": () => null };
  for (const name of CALLS) handlers[name] = (data) => fake.call(name, data);
  return { handlers, calls: (name: string) => fake.calls().filter((c) => c.name === name).map((c) => c.data) };
}

const spend = { name: "Spend Log", description: "Expenses from bank SMS.", icon: { emoji: "💸", color: "#16a34a" }, capabilities: ["storage" as const, "sms.read" as const] };

async function installed() {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  await store.keep((await store.create(spend)).id);
  return backing;
}

/** The Host on home, signed out. */
async function home(k: ReturnType<typeof kotlin>) {
  const app = await open("../App.tsx", { host: { handlers: k.handlers } });
  await app.press("text:Not now");
  await app.waitFor("id:app-spend-log");
  return app;
}

const osDenied = (capability = "sms.read", app = "spend-log") => {
  const data = { app, capability };
  expect(validateHostMessage("bridge.osDenied", "data", data)).toEqual([]);
  return data;
};

describe("the SMS onboarding", () => {
  test("Android refusing sms.read shows the onboarding: restricted settings explained, steps, the app named", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    await app.host.send("bridge.osDenied", osDenied());
    await app.waitFor("id:sms-onboarding");
    expect(app.shows("text:Let Spend Log read your SMS")).toBe(true);
    expect(app.shows("text:💸")).toBe(true);
    expect(app.shows("text:/Allow restricted settings/")).toBe(true);
    expect(app.shows("text:/Permissions → SMS → Allow/")).toBe(true);
    expect(app.shows("text:/adb install -g/")).toBe(true);
    expect(app.shows("text:Open App info")).toBe(true);
  });

  test("Open App info deep-links to Morph0's App info and leaves the onboarding", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    await app.host.send("bridge.osDenied", osDenied());
    await app.waitFor("id:sms-onboarding");
    await app.press("text:Open App info");
    await app.waitUntil(() => k.calls("shell.openAppInfo").length === 1);
    expect(k.calls("shell.openAppInfo")).toEqual([null]);
    await app.waitFor("id:sms-onboarding", { state: "gone" });
    expect(app.shows("id:app-spend-log")).toBe(true);
  });

  test("Back leaves it without opening anything", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    await app.host.send("bridge.osDenied", osDenied());
    await app.waitFor("id:sms-onboarding");
    await app.back();
    await app.waitFor("id:sms-onboarding", { state: "gone" });
    expect(k.calls("shell.openAppInfo")).toEqual([]);
  });

  test("repeated refusals of the same app show it once", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    for (let i = 0; i < 3; i++) await app.host.send("bridge.osDenied", osDenied());
    await app.waitFor("id:sms-onboarding");
    await app.back();
    await app.waitFor("id:sms-onboarding", { state: "gone" });
    await new Promise((r) => setTimeout(r, 20));
    expect(app.shows("id:sms-onboarding")).toBe(false);
  });

  test("other Capabilities Android refuses show no SMS onboarding", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    await app.host.send("bridge.osDenied", osDenied("location"));
    await new Promise((r) => setTimeout(r, 20));
    expect(app.shows("id:sms-onboarding")).toBe(false);
  });
});

test("the SMS demo installs, declares sms.read, builds and opens", async () => {
  const k = kotlin(await installed());
  const app = await home(k);
  await app.press("id:discover-apps");
  await app.press("id:install-sms-demo");
  await app.press("id:nav-apps");
  await app.waitFor("id:app-sms-demo");
  await app.press("id:app-sms-demo");
  await app.waitUntil(() => k.calls("runtime.open").length === 1);
  expect(k.calls("runtime.open")[0]).toMatchObject({ app: "sms-demo", version: "stable", capabilities: ["storage", "sms.read"] });
});
