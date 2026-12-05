// Capability consent in the Host UI (#33), headless, over a fake Kotlin side: the dialog a Mini App's
// first call waits on (played with `app.host.send("bridge.consent.request")`), the per-Mini-App toggles
// in settings and a deleted app's consent going with it. Kotlin's consent store is a map here; every
// call and reply is checked against the host.call schemas.
import { describe, expect, open, test } from "nsh/test";
import { createAppStore } from "@morph0/app-store";
import { validateHostMessage } from "@morph0/contracts";
import { createFakeHost, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import type { FakeHostHandler } from "@morph0/contracts/fakes";

const FILES = ["files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove", "files.copy", "files.move"];
const BRIDGE = ["bridge.consent.answer", "bridge.grants.get", "bridge.grants.set", "bridge.forget"];

/** Kotlin, faked: files in memory, and the Bridge's consent store as a map (app → capability → state). */
function kotlin(backing = FakeHostFiles.backing()) {
  const files = new FakeHostFiles(backing);
  const builder = new FakeBuilder();
  const grants = new Map<string, Record<string, string>>();
  const fake = createFakeHost({
    "files.read": ({ path }) => files.read(path),
    "files.write": ({ path, content }) => files.write(path, content),
    "files.append": ({ path, content }) => files.append(path, content),
    "files.list": ({ path }) => files.list(path),
    "files.exists": ({ path }) => files.exists(path),
    "files.remove": ({ path }) => files.remove(path),
    "files.copy": ({ from, to }) => files.copy(from, to),
    "files.move": ({ from, to }) => files.move(from, to),
    "runtime.close": () => null,
    "runtime.open": () => null,
    "compiler.compile": async ({ path, source }) => {
      const result = await builder.compileFile(path, source);
      return result.ok ? { ok: true, code: source, map: JSON.stringify({ version: 3, sources: [path], sourcesContent: [source], mappings: "" }) } : result;
    },
    "compiler.link": async ({ modules }: { modules: { path: string; map: string }[] }) => {
      const sources = Object.fromEntries(modules.map((m) => [m.path, JSON.parse(m.map).sourcesContent[0] as string]));
      const result = await builder.link(sources);
      return result.ok ? { ok: true, bundle: result.bundle, map: result.sourceMap, warnings: [] } : result;
    },
    "bridge.consent.answer": () => null,
    "bridge.grants.get": ({ app }) => ({ grants: { network: "ask", "sms.read": "ask", sensors: "ask", location: "ask", ...grants.get(app) } }),
    "bridge.grants.set": ({ app, capability, state }) => void grants.set(app, { ...grants.get(app), [capability]: state }),
    "bridge.forget": ({ app }) => void grants.delete(app),
  });
  const handlers: Record<string, FakeHostHandler> = { "host.ping": () => ({ pong: true, shell: "test-shell" }), "auth.tokens.load": () => null };
  for (const name of [...FILES, ...BRIDGE, "runtime.close", "runtime.open", "compiler.compile", "compiler.link"]) handlers[name] = (data) => fake.call(name, data);
  return { handlers, grants, calls: (name: string) => fake.calls().filter((c) => c.name === name).map((c) => c.data) };
}

const rates = { name: "Rates", description: "Currency rates.", icon: { emoji: "💱", color: "#22aa55" }, capabilities: ["storage" as const, "network" as const] };
const notes = { name: "Notes", description: "Notes.", icon: { emoji: "📝", color: "#2255aa" }, capabilities: ["storage" as const] };

async function installed() {
  const backing = FakeHostFiles.backing();
  const store = createAppStore(new FakeHostFiles(backing));
  for (const app of [rates, notes]) await store.keep((await store.create(app)).id);
  return backing;
}

/** The Host on home, signed out. */
async function home(k: ReturnType<typeof kotlin>) {
  const app = await open("../App.tsx", { host: { handlers: k.handlers } });
  await app.press("text:Not now");
  await app.waitFor("id:app-rates");
  return app;
}

const request = (capability = "network", requestId = "c1") => {
  const data = { requestId, app: "rates", capability };
  expect(validateHostMessage("bridge.consent.request", "data", data)).toEqual([]);
  return data;
};

describe("the consent dialog", () => {
  test("a Mini App's first network call asks Allow / Not now / Deny, and Allow answers Kotlin", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    await app.host.send("bridge.consent.request", request());
    await app.waitFor("id:consent-screen");
    expect(app.shows("text:Allow Rates to use the internet?")).toBe(true);
    expect(app.shows("text:💱")).toBe(true);
    for (const label of ["Allow", "Not now", "Deny"]) expect(app.shows(`text:${label}`)).toBe(true);
    await app.press("text:Allow");
    await app.waitFor("id:consent-screen", { state: "gone" });
    await app.waitUntil(() => k.calls("bridge.consent.answer").length === 1);
    expect(k.calls("bridge.consent.answer")).toEqual([{ requestId: "c1", answer: "allow" }]);
    expect(app.shows("id:app-rates")).toBe(true);
  });

  for (const [label, answer] of [["Not now", "not_now"], ["Deny", "deny"]] as const) {
    test(`${label} answers ${answer}, once`, async () => {
      const k = kotlin(await installed());
      const app = await home(k);
      await app.host.send("bridge.consent.request", request("location", "c7"));
      await app.waitFor("text:Allow Rates to use your location?");
      await app.press(`text:${label}`);
      await app.waitFor("id:consent-screen", { state: "gone" });
      await app.waitUntil(() => k.calls("bridge.consent.answer").length === 1);
      await new Promise((r) => setTimeout(r, 20));
      expect(k.calls("bridge.consent.answer")).toEqual([{ requestId: "c7", answer }]);
    });
  }

  test("Back from the dialog is Not now", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    await app.host.send("bridge.consent.request", request());
    await app.waitFor("id:consent-screen");
    await app.back();
    await app.waitFor("id:consent-screen", { state: "gone" });
    await app.waitUntil(() => k.calls("bridge.consent.answer").length === 1);
    expect(k.calls("bridge.consent.answer")).toEqual([{ requestId: "c1", answer: "not_now" }]);
  });
});

describe("Mini App permissions in settings", () => {
  test("each Mini App's declared Capabilities have a switch; turning one off or on takes effect at once", async () => {
    const k = kotlin(await installed());
    k.grants.set("rates", { network: "granted" });
    const app = await home(k);
    await app.press("id:settings");
    await app.waitFor("id:grant-rates-network");
    expect(app.shows("text:💱 Rates")).toBe(true);
    // Notes declares nothing that asks: no switches for it.
    expect(app.shows("text:📝 Notes")).toBe(false);
    expect(app.accessibility("id:grant-rates-network")?.checked).toBe("true");

    await app.press("id:grant-rates-network");
    await app.waitUntil(() => k.calls("bridge.grants.set").length === 1);
    expect(k.calls("bridge.grants.set")).toEqual([{ app: "rates", capability: "network", state: "denied" }]);
    await app.waitUntil(() => app.accessibility("id:grant-rates-network")?.checked === "false");

    await app.press("id:grant-rates-network");
    await app.waitUntil(() => k.calls("bridge.grants.set").length === 2);
    expect(k.calls("bridge.grants.set")[1]).toEqual({ app: "rates", capability: "network", state: "granted" });
  });

  test("a Mini App never asked shows its switch off", async () => {
    const k = kotlin(await installed());
    const app = await home(k);
    await app.press("id:settings");
    await app.waitFor("id:grant-rates-network");
    expect(app.accessibility("id:grant-rates-network")?.checked).toBe("false");
  });
});

test("deleting a Mini App drops its consent too", async () => {
  const k = kotlin(await installed());
  k.grants.set("rates", { network: "denied" });
  const app = await home(k);
  app.onDialog(() => "Delete");
  await app.longPress("id:app-rates");
  await app.waitUntil(() => k.calls("bridge.forget").length === 1);
  expect(k.calls("bridge.forget")).toEqual([{ app: "rates" }]);
  expect(k.grants.has("rates")).toBe(false);
});

test("the network demo installs, declares network, builds and opens", async () => {
  const k = kotlin(await installed());
  const app = await home(k);
  await app.press("id:discover-apps");
  await app.press("id:install-net-demo");
  await app.press("id:nav-apps");
  await app.waitFor("id:app-net-demo");
  await app.press("id:app-net-demo");
  await app.waitUntil(() => k.calls("runtime.open").length === 1);
  expect(k.calls("runtime.open")[0]).toMatchObject({ app: "net-demo", version: "stable", capabilities: ["storage", "network"] });
});

test("the sensors demo installs, declares sensors and location, builds and opens", async () => {
  const k = kotlin(await installed());
  const app = await home(k);
  await app.press("id:discover-apps");
  await app.press("id:install-sensors-demo");
  await app.press("id:nav-apps");
  await app.waitFor("id:app-sensors-demo");
  await app.press("id:app-sensors-demo");
  await app.waitUntil(() => k.calls("runtime.open").length === 1);
  expect(k.calls("runtime.open")[0]).toMatchObject({ app: "sensors-demo", version: "stable", capabilities: ["storage", "sensors", "location"] });
});
