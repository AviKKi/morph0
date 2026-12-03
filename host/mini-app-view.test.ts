// The shown Mini App and what the Draft strip and the chat's Mini App cards do to it (#31), over the
// contracts' fake AppStore and a Runtime that records its views.
import { describe, expect, test } from "nsh/test";
import type { CrashReport, Runtime, Version } from "@morph0/contracts";
import { FakeAppStore } from "@morph0/contracts/fakes";
import { createMiniAppView } from "./mini-app-view";

const budget = { name: "Budget", description: "Spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage" as const] };

/** Kotlin's views as the Host sees them: what is shown, and its runtime.action events. */
function world() {
  const apps = new FakeAppStore();
  const views: string[] = [];
  const listeners = new Set<(data: unknown) => void>();
  const forgotten: string[] = [];
  const crashListeners = new Set<(report: CrashReport) => void>();
  /** The next open's build fails: the runtime reports a crash and shows nothing. */
  let failNext = false;
  const inner: Runtime = {
    open: async (app: string, version: Version) => {
      // Stable builds slower here, so two opens at once can finish out of order.
      await new Promise((r) => setTimeout(r, version === "stable" ? 10 : 0));
      if (failNext) {
        failNext = false;
        crashListeners.forEach((l) => l({ app, version, error: { message: "no build", stack: "" }, console: [], at: 1 }));
        return;
      }
      views.push(`open ${app}:${version}`);
    },
    close: async (app: string) => void views.push(`close ${app}`),
    restart: async (app: string) => void views.push(`restart ${app}`),
    runDraft: async () => ({ ok: true, buildErrors: [], runtimeError: null, console: [] }),
    onCrash: (listener: (report: CrashReport) => void) => (crashListeners.add(listener), () => void crashListeners.delete(listener)),
  };
  const view = createMiniAppView({
    apps,
    runtime: inner,
    on: (event, listener) => {
      if (event === "runtime.action") listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    forget: async (app) => void forgotten.push(app),
  });
  const action = (app: string, version: Version, action: string) => listeners.forEach((l) => l({ app, version, action }));
  const crash = (app: string, version: Version) => crashListeners.forEach((l) => l({ app, version, error: { message: "boom", stack: "" }, console: [], at: 1 }));
  return { apps, views, view, action, forgotten, crash, failNextOpen: () => void (failNext = true) };
}

/** A Mini App kept once with real data, then edited: Stable plus a Draft on a copy of the data. */
async function edited(w: ReturnType<typeof world>) {
  const { id } = await w.apps.create(budget);
  await w.apps.writeFile(id, "App.tsx", "v1");
  await w.apps.keep(id);
  await w.apps.writeData(id, "stable", "entries", "[1]");
  await w.apps.writeFile(id, "App.tsx", "v2");
  await w.apps.writeData(id, "draft", "entries", "[1,2]");
  return id;
}

describe("the shown Mini App", () => {
  test("follows open, close and Kotlin's Back", async () => {
    const w = world();
    const id = await edited(w);
    expect(w.view.shown()).toBe(null);
    await w.view.runtime.open(id, "stable");
    expect(w.view.shown()).toEqual({ app: id, version: "stable" });
    await w.view.runtime.open(id, "draft");
    expect(w.view.shown()).toEqual({ app: id, version: "draft" });
    w.action(id, "draft", "back");
    expect(w.view.shown()).toBe(null);
    await w.view.runtime.open(id, "stable");
    await w.view.runtime.close(id);
    expect(w.view.shown()).toBe(null);
  });

  test("a crash hides it (no strip over the crash screen) until Restart app; a build that fails on open shows nothing", async () => {
    const w = world();
    const id = await edited(w);
    await w.view.runtime.open(id, "draft");
    w.crash(id, "draft");
    expect(w.view.shown()).toBe(null);
    await w.view.runtime.restart(id);
    expect(w.view.shown()).toEqual({ app: id, version: "draft" });
    await w.view.runtime.close(id);
    w.failNextOpen();
    await w.view.runtime.open(id, "stable");
    expect(w.view.shown()).toBe(null);
  });

  test("of two opens at once, the later one is what shows", async () => {
    const w = world();
    const id = await edited(w);
    await Promise.all([w.view.runtime.open(id, "stable"), w.view.runtime.open(id, "draft")]);
    expect(w.view.shown()).toEqual({ app: id, version: "draft" });
  });

  test("Edit with chat closes the app and hands its id on, whichever version was shown", async () => {
    const w = world();
    const id = await edited(w);
    const asked: string[] = [];
    w.view.onEditWithChat((app) => asked.push(app));
    await w.view.runtime.open(id, "draft");
    w.action(id, "draft", "edit_with_chat");
    await new Promise((r) => setTimeout(r, 0));
    expect(asked).toEqual([id]);
    expect(w.views).toEqual([`open ${id}:draft`, `close ${id}`]);
    expect(w.view.shown()).toBe(null);
  });
});

describe("Keep, Discard, reset Draft data and Try Draft", () => {
  test("Keep replaces Stable, throws the Draft data away, and the shown Draft becomes the new Stable on the real data", async () => {
    const w = world();
    const id = await edited(w);
    await w.view.runtime.open(id, "draft");
    await w.view.keep(id);
    expect(await w.apps.readFile(id, "stable", "App.tsx")).toBe("v2");
    expect(await w.apps.get(id)).toMatchObject({ hasStable: true, hasDraft: false });
    expect(await w.apps.readData(id, "stable")).toEqual({ entries: "[1]" });
    // The Draft's view stopped before its Draft data went, then the new Stable opened.
    expect(w.views).toEqual([`open ${id}:draft`, `close ${id}`, `open ${id}:stable`]);
    expect(w.view.shown()).toEqual({ app: id, version: "stable" });
  });

  test("Keep from the chat while another app (or none) is shown opens nothing", async () => {
    const w = world();
    const id = await edited(w);
    await w.view.keep(id);
    expect(w.views).toEqual([]);
  });

  test("Discard leaves Stable and the real data alone; the shown Draft goes back to Stable", async () => {
    const w = world();
    const id = await edited(w);
    await w.view.runtime.open(id, "draft");
    expect(await w.view.discard(id)).toBe("discarded");
    expect(w.views).toEqual([`open ${id}:draft`, `close ${id}`, `open ${id}:stable`]);
    expect(await w.apps.get(id)).toMatchObject({ hasStable: true, hasDraft: false });
    expect(await w.apps.readFile(id, "stable", "App.tsx")).toBe("v1");
    expect(await w.apps.readData(id, "stable")).toEqual({ entries: "[1]" });
    expect(w.views.slice(-1)).toEqual([`open ${id}:stable`]);
    expect(w.forgotten).toEqual([]);
  });

  test("discarding a never-kept Mini App deletes it: its view closes and its consent is forgotten", async () => {
    const w = world();
    const { id } = await w.apps.create(budget);
    await w.view.runtime.open(id, "draft");
    expect(await w.view.discard(id)).toBe("deleted");
    expect(await w.apps.list()).toEqual([]);
    expect(w.views.slice(-1)).toEqual([`close ${id}`]);
    expect(w.view.shown()).toBe(null);
    expect(w.forgotten).toEqual([id]);
  });

  test("reset Draft data: a fresh copy of the real data, with the shown Draft closed first and opened again on it", async () => {
    const w = world();
    const id = await edited(w);
    await w.view.runtime.open(id, "draft");
    await w.view.resetDraftData(id);
    expect(await w.apps.readData(id, "draft")).toEqual({ entries: "[1]" });
    expect(w.views).toEqual([`open ${id}:draft`, `close ${id}`, `open ${id}:draft`]);
    expect(await w.apps.readData(id, "stable")).toEqual({ entries: "[1]" });
  });

  test("Try Draft opens the pending Draft over the Stable that was shown", async () => {
    const w = world();
    const id = await edited(w);
    await w.view.runtime.open(id, "stable");
    await w.view.tryDraft(id);
    expect(w.view.shown()).toEqual({ app: id, version: "draft" });
  });
});
