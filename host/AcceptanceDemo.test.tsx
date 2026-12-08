// The acceptance demo (#36), headless: the whole Host (App.tsx) over a fake device, driven like
// scripts/e2e-demo.sh drives the emulator, with the same script. Sign in (a scripted device code) →
// "Build me a budget tracker" → data persists across a restart → "Add a monthly chart by category" with
// the data intact after Keep → a broken edit fixed by the Agent's fix loop → a Draft crash fixed through
// "Ask Agent to fix", Stable never touched in between.
import { describe, expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { FakeHostFiles } from "@morph0/contracts/fakes";
import { lintFiles } from "@morph0/agent-tools";
import { appPaths, createAppStore, dataKeyFile } from "@morph0/app-store";
import build from "../packages/agent-tools/test/fixtures/build-budget-tracker.json";
import demo from "../packages/agent-tools/test/fixtures/acceptance-demo.json";
import { SCRIPT_PATH, TOKENS_PATH } from "./scripted-agent";
import { fakeDevice } from "./test/fake-device";
import type { HiddenResult, HiddenRun } from "./test/fake-device";

type Backing = ReturnType<typeof FakeHostFiles.backing>;

async function start(backing: Backing, script: unknown, runHidden?: (run: HiddenRun) => HiddenResult | Promise<HiddenResult>) {
  const d = fakeDevice({ backing, runHidden });
  if (script !== undefined) await d.files.write(SCRIPT_PATH, JSON.stringify(script));
  const app: App = await open("./App.tsx", { host: { handlers: d.handlers } });
  return { app, d };
}

describe("the scripted Agent's sign-in (#36)", () => {
  test("with signIn, the Host starts on sign-in; the scripted device code approves itself; the fake session outlives a restart", async () => {
    const backing = FakeHostFiles.backing();
    const { app, d } = await start(backing, { signIn: "device-code", steps: [] });
    await app.waitFor("text:Sign in with ChatGPT");
    expect(app.shows("id:chat-input")).toBe(false);
    await app.press("text:Sign in with ChatGPT");
    await app.waitFor("id:user-code");
    expect(app.shows("text:/^FAKE-/")).toBe(true);
    // Approved on its own, as a person would in the browser: home.
    await app.waitFor("id:nav-apps", { timeout: 10_000 });
    expect(await d.files.read(TOKENS_PATH)).toContain("fake-access");

    const again = await start(backing, undefined);
    await again.app.waitFor("id:nav-apps");
    expect(again.app.shows("text:Sign in with ChatGPT")).toBe(false);
  });

  test("without signIn, the scripted session is signed in from the start and keeps nothing (as e2e-agent.sh expects)", async () => {
    const backing = FakeHostFiles.backing();
    const { app, d } = await start(backing, { steps: [] });
    await app.waitFor("id:nav-apps");
    expect(await d.files.exists(TOKENS_PATH)).toBe(false);
  });
});

type Step = { tool: string; args: Record<string, unknown> } | { text: string };
type Turn = { name: string; ask: string; steps: Step[] };
const TURNS: Turn[] = [{ name: "build", ask: build.ask, steps: build.steps as Step[] }, ...(demo.turns as Turn[])];
function turnIndex(name: string): number {
  const i = TURNS.findIndex((t) => t.name === name);
  if (i < 0) throw new Error(`no turn ${name}`);
  return i;
}
const turn = (name: string) => TURNS[turnIndex(name)];
/** The script from turn `from` on (as scripts/e2e-demo.sh's script_from): the scripted backend starts at its first step again after a restart. */
const scriptFrom = (from: string) => ({ signIn: "device-code", steps: TURNS.slice(turnIndex(from)).flatMap((t) => t.steps) });

const APP = "budget-tracker";
const ENTRIES = dataKeyFile("entries");
const REAL_DATA = `${appPaths(APP).data("stable")}/${ENTRIES}`;

/**
 * Kotlin's hidden run of a Draft, as far as this demo needs it: a Draft whose App.tsx calls `biggest` without
 * importing it throws there (as QuickJS words it on the emulator) (the linker keeps each file in its own scope); others run clean.
 */
function runHidden(files: FakeHostFiles) {
  return async (run: HiddenRun): Promise<HiddenResult> => {
    const app = (await files.read(`${appPaths(run.app).code("draft")}/App.tsx`)) ?? "";
    const imported = /import \{[^}]*\bbiggest\b[^}]*\} from "\.\/lib\/money"/.test(app);
    const line = app.split("\n").findIndex((l) => l.includes("biggest(entries())")) + 1;
    if (line > 0 && !imported) return { runtimeError: { message: "Error: biggest is not defined", stack: `Error: biggest is not defined\n    at <anonymous> (App.tsx:${line}:73)` }, console: [] };
    return { runtimeError: null, console: [] };
  };
}

async function snapshot(files: FakeHostFiles, dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of await files.list(dir)) {
    if (name.endsWith("/")) Object.assign(out, await snapshot(files, `${dir}/${name.slice(0, -1)}`));
    else out[`${dir}/${name}`] = (await files.read(`${dir}/${name}`)) ?? "";
  }
  return out;
}

/** Everything on screen as one text, tool cards' Markdown code marks dropped. */
const screenText = (app: App) => app.texts().join("\n").replace(/`/g, "");

async function ask(app: App, text: string) {
  await app.type("id:chat-input", text);
  await app.press("id:chat-send");
}

/** "Edit with chat" over the shown Mini App (Kotlin's floating button): a new Conversation about it. */
async function editWithChat(app: App, text: string) {
  await app.host.send("runtime.action", { app: APP, action: "edit_with_chat" });
  await app.waitFor("id:chat-editing");
  await ask(app, text);
}

test("chat populates persistent mini-app records without creating a Draft", async () => {
  const backing = FakeHostFiles.backing();
  const files = new FakeHostFiles(backing);
  const apps = createAppStore(files);
  const { id } = await apps.create({ name: "Budget Tracker", description: "Tracks spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage"] });
  await apps.keep(id);
  const existing = '[{"label":"Coffee","amount":5}]';
  const populated = '[{"label":"Coffee","amount":5},{"label":"Lunch","amount":12}]';
  await files.write(REAL_DATA, existing);
  const { app, d } = await start(backing, { steps: [
    { tool: "read_data", args: { app: id, version: "stable", key: "entries" } },
    { tool: "write_data", args: { app: id, version: "stable", key: "entries", expected: existing, value: populated } },
    { tool: "read_data", args: { app: id, version: "stable", key: "monthlyLimit" } },
    { tool: "write_data", args: { app: id, version: "stable", key: "monthlyLimit", expected: null, value: "250" } },
    { text: "Added Lunch for $12 to Budget Tracker." },
  ] });
  await app.waitFor("id:nav-apps");
  await editWithChat(app, "Add Lunch for $12 and set my monthly limit to $250.");
  await app.waitFor("text:/Added Lunch/");
  // The reply's activity collapses once the turn ends: toggling before that races it.
  await app.waitFor("label:Show activity");
  await app.press("id:activity-toggle");
  await app.waitFor("text:Updated persistent data");
  expect(await apps.readData(id, "stable")).toEqual({ entries: populated, monthlyLimit: "250" });
  expect(await apps.get(id)).toMatchObject({ hasDraft: false, hasStable: true });
  expect(d.hidden).toEqual([]);
});

describe("the acceptance demo (#36), headless", () => {
  test("sign in → build → data across a restart → chart kept with the data → broken edit fixed by the fix loop → Draft crash fixed via Ask Agent to fix", async () => {
    const backing = FakeHostFiles.backing();
    const files = new FakeHostFiles(backing);
    const hidden = runHidden(files);

    // 1. Sign in with the scripted device code.
    let { app, d } = await start(backing, scriptFrom("build"), hidden);
    await app.press("text:Sign in with ChatGPT");
    await app.waitFor("id:user-code");
    await app.waitFor("id:nav-apps", { timeout: 10_000 });

    // 2. "Build me a budget tracker": a Draft; Keep makes it Stable.
    await app.press("id:create-app");
    await ask(app, turn("build").ask);
    await app.waitFor(`id:keep-${APP}`, { timeout: 15_000 });
    await app.press("id:activity-toggle");
    expect(screenText(app)).toContain("Built and ran: no errors");
    await app.press(`id:keep-${APP}`);
    await app.waitFor("text:Kept");

    // The user logs three entries in the Stable (the Bridge writes its localStorage there).
    const now = Date.now();
    const entries = JSON.stringify([{ label: "Coffee", amount: 4.5, at: now }, { label: "Lunch", amount: 12, at: now }, { label: "Coffee", amount: 4.5, at: now }]);
    await files.write(REAL_DATA, entries);

    // 3. A restart: still signed in, the Mini App on the launcher, its data there.
    ({ app, d } = await start(backing, scriptFrom("chart"), hidden));
    await app.waitFor(`id:app-${APP}`);
    expect(app.shows("text:Sign in with ChatGPT")).toBe(false);
    await app.press(`id:app-${APP}`);
    await app.waitUntil(() => d.opened.length === 1);
    expect(d.opened[0]).toMatchObject({ app: APP, version: "stable", dataDir: appPaths(APP).data("stable") });

    // 4. "Add a monthly chart by category", from Edit with chat: a Draft on a copy of the data; Keep.
    await editWithChat(app, turn("chart").ask);
    await app.waitFor(`id:ready-to-keep-${APP}`, { timeout: 15_000 });
    await app.press("id:activity-toggle");
    expect(screenText(app)).toContain("Wrote components/Chart.tsx");
    expect(await files.read(`${appPaths(APP).data("draft")}/${ENTRIES}`)).toBe(entries);
    expect(await files.read(`${appPaths(APP).code("stable")}/App.tsx`)).not.toContain("MonthlyChart");
    await app.press(`id:keep-${APP}`);
    await app.waitFor(`id:keep-${APP}`, { state: "gone" });
    expect(await files.read(`${appPaths(APP).code("stable")}/App.tsx`)).toContain("<MonthlyChart entries={entries()} />");
    expect(await files.read(REAL_DATA)).toBe(entries);

    // 5. A broken edit: a syntax error, then a Draft that throws; the Agent fixes both in the same turn.
    //    Stable is untouched until Keep.
    const stableBefore = await snapshot(files, appPaths(APP).code("stable"));
    await editWithChat(app, turn("broken").ask);
    await app.waitFor(`id:ready-to-keep-${APP}`, { timeout: 15_000 });
    await app.press("id:activity-toggle");
    const broken = screenText(app);
    expect(broken).toContain("Edited App.tsx: 1 syntax error");
    expect(broken).toContain("Ran: Error: biggest is not defined");
    expect(broken.indexOf("Ran: Error")).toBeLessThan(broken.lastIndexOf("Built and ran: no errors"));
    expect(await snapshot(files, appPaths(APP).code("stable"))).toEqual(stableBefore);
    expect(await files.read(REAL_DATA)).toBe(entries);
    await app.press(`id:keep-${APP}`);
    await app.waitFor(`id:keep-${APP}`, { state: "gone" });
    expect(await files.read(`${appPaths(APP).code("stable")}/App.tsx`)).toContain('import { biggest, formatMoney, loadEntries, saveEntries, total } from "./lib/money";');

    // 6. An edit that runs clean but crashes when used: Undo last throws in the Draft.
    const keptBefore = await snapshot(files, appPaths(APP).code("stable"));
    await editWithChat(app, turn("undo").ask);
    await app.waitFor(`id:keep-${APP}`, { timeout: 15_000 });
    await app.host.send("runtime.crashed", {
      app: APP,
      version: "draft",
      error: { message: "Error: cannot read property 'label' of undefined", stack: "Error: cannot read property 'label' of undefined\n    at undo (App.tsx:16:27)" },
      console: [],
    });
    await app.waitFor("id:crash-screen");
    expect(app.texts()).toContain("Draft");
    await app.press("text:Ask Agent to fix");
    await app.waitFor("id:crash-attachment");
    await ask(app, turn("fix").ask);
    await app.waitFor(`id:ready-to-keep-${APP}`, { timeout: 15_000 });
    expect(app.shows("id:crash-card")).toBe(true);
    await app.press("id:activity-toggle");
    expect(screenText(app)).toContain("Built and ran: no errors");
    expect(await snapshot(files, appPaths(APP).code("stable"))).toEqual(keptBefore);
    await app.press(`id:keep-${APP}`);
    await app.waitFor(`id:keep-${APP}`, { state: "gone" });

    // The Stable at the end: every change, lint clean, on the data entered before the chart.
    const stable = await snapshot(files, appPaths(APP).code("stable"));
    const sources = Object.fromEntries(Object.entries(stable).map(([p, s]) => [p.slice(appPaths(APP).code("stable").length + 1), s]));
    expect(Object.keys(sources).sort()).toEqual(["App.tsx", "components/AddButton.tsx", "components/Chart.tsx", "components/EntryRow.tsx", "lib/money.ts"]);
    expect(sources["App.tsx"]).toContain("entries()[entries().length - 1]");
    expect(lintFiles(sources)).toEqual([]);
    expect(await files.read(REAL_DATA)).toBe(entries);
    expect(await files.exists(appPaths(APP).code("draft"))).toBe(false);
    // Since the restart, five hidden runs: chart, broken × 2, undo, fix.
    expect(d.hidden.length).toBe(5);
  });
});
