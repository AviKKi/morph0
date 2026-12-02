// The AppStore contract: the Mini App lifecycle rules of #7 (Draft, Draft data, Keep, Discard, locks).
import { describe, expect, test } from "nsh/test";
import { ENTRY_FILE, MAX_FILES, MAX_SOURCE_BYTES, STARTER_APP_TSX } from "../apps";
import type { AppStore, NewApp, Version } from "../apps";

export type AppStoreWorld = {
  /** An AppStore over this world's storage; each call is a restart over the same storage. */
  open(): AppStore | Promise<AppStore>;
  /** Plays the Bridge: a Mini App's `localStorage.setItem` in Stable's real data or the Draft data. */
  writeData(id: string, version: Version, key: string, value: string): Promise<void>;
};

const budget: NewApp = { name: "Budget Tracker", description: "Track spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage"] };

export function appStoreContract(name: string, makeWorld: () => AppStoreWorld | Promise<AppStoreWorld>) {
  async function setup() {
    const world = await makeWorld();
    return { world, store: await world.open() };
  }

  /** A Mini App with a Stable (kept once) holding App.tsx and lib/util.ts. */
  async function kept(store: AppStore) {
    const { id } = await store.create(budget);
    await store.writeFile(id, "App.tsx", "app v1");
    await store.writeFile(id, "lib/util.ts", "util v1");
    await store.keep(id);
    return id;
  }

  describe(`AppStore contract: ${name}`, () => {
    test("a new Mini App exists only as a Draft holding the starter App.tsx", async () => {
      const { store } = await setup();
      const app = await store.create(budget);
      expect(app).toEqual({ id: "budget-tracker", ...budget, hasStable: false, hasDraft: true });
      expect(await store.listFiles(app.id, "draft")).toEqual([ENTRY_FILE]);
      expect(await store.readFile(app.id, "draft", ENTRY_FILE)).toBe(STARTER_APP_TSX);
      await expect(store.listFiles(app.id, "stable")).rejects.toMatchObject({ code: "no_stable" });
      expect(await store.list()).toEqual([app]);
    });

    test("ids are readable, permanent, and get a number suffix when taken", async () => {
      const { store } = await setup();
      expect((await store.create(budget)).id).toBe("budget-tracker");
      expect((await store.create({ ...budget, name: "Budget tracker!" })).id).toBe("budget-tracker-2");
      expect((await store.create({ ...budget, name: "  Step Counter 3000 " })).id).toBe("step-counter-3000");
      await store.updateInfo("budget-tracker", { name: "Money" });
      expect((await store.get("budget-tracker")).name).toBe("Money");
      expect((await store.list()).map((a) => a.id)).toEqual(["budget-tracker", "budget-tracker-2", "step-counter-3000"]);
    });

    test("app.json fields are checked", async () => {
      const { store } = await setup();
      await expect(store.create({ ...budget, name: " " })).rejects.toMatchObject({ code: "invalid_info" });
      await expect(store.create({ ...budget, icon: { emoji: "💰", color: "green" } })).rejects.toMatchObject({ code: "invalid_info" });
      await expect(store.create({ ...budget, capabilities: ["camera" as any] })).rejects.toMatchObject({ code: "invalid_info" });
      const { id } = await store.create(budget);
      await expect(store.updateInfo(id, { description: "two\nlines" })).rejects.toMatchObject({ code: "invalid_info" });
      expect(await store.updateInfo(id, { capabilities: ["storage", "sms.read"] })).toEqual({ id, ...budget, capabilities: ["storage", "sms.read"] });
    });

    test("Keep makes the Draft the Stable; the next edit starts a new Draft from Stable's files", async () => {
      const { store } = await setup();
      const id = await kept(store);
      expect(await store.get(id)).toMatchObject({ hasStable: true, hasDraft: false });
      expect(await store.listFiles(id, "stable")).toEqual(["App.tsx", "lib/util.ts"]);
      await expect(store.readFile(id, "draft", "App.tsx")).rejects.toMatchObject({ code: "no_draft" });

      await store.writeFile(id, "App.tsx", "app v2");
      expect(await store.get(id)).toMatchObject({ hasStable: true, hasDraft: true });
      expect(await store.readFile(id, "draft", "lib/util.ts")).toBe("util v1");
      expect(await store.readFile(id, "draft", "App.tsx")).toBe("app v2");
      expect(await store.readFile(id, "stable", "App.tsx")).toBe("app v1");
    });

    test("deleting a file also starts the Draft, and never touches Stable", async () => {
      const { store } = await setup();
      const id = await kept(store);
      await store.deleteFile(id, "lib/util.ts");
      expect(await store.listFiles(id, "draft")).toEqual(["App.tsx"]);
      expect(await store.listFiles(id, "stable")).toEqual(["App.tsx", "lib/util.ts"]);
    });

    test("the Draft runs on Draft data: a copy of Stable's data taken when the Draft starts", async () => {
      const { world, store } = await setup();
      const id = await kept(store);
      await world.writeData(id, "stable", "entries", "[1]");
      await store.writeFile(id, "App.tsx", "app v2");
      expect(await store.readData(id, "draft")).toEqual({ entries: "[1]" });

      await world.writeData(id, "draft", "entries", "[1,2]");
      await world.writeData(id, "stable", "theme", "dark");
      expect(await store.readData(id, "stable")).toEqual({ entries: "[1]", theme: "dark" });
      expect(await store.readData(id, "draft")).toEqual({ entries: "[1,2]" });
      expect(await store.readData(id, "draft", "entries")).toEqual({ entries: "[1,2]" });
      expect(await store.readData(id, "draft", "missing")).toEqual({});

      await store.resetDraftData(id);
      expect(await store.readData(id, "draft")).toEqual({ entries: "[1]", theme: "dark" });
    });

    test("Keep keeps the real data and throws the Draft data away", async () => {
      const { world, store } = await setup();
      const id = await kept(store);
      await world.writeData(id, "stable", "entries", "[1]");
      await store.writeFile(id, "App.tsx", "app v2");
      await world.writeData(id, "draft", "entries", "draft junk");
      await store.keep(id);
      expect(await store.readFile(id, "stable", "App.tsx")).toBe("app v2");
      expect(await store.readData(id, "stable")).toEqual({ entries: "[1]" });
      await expect(store.readData(id, "draft")).rejects.toMatchObject({ code: "no_draft" });
      await store.writeFile(id, "App.tsx", "app v3");
      expect(await store.readData(id, "draft")).toEqual({ entries: "[1]" });
    });

    test("Discard throws the Draft and Draft data away and leaves Stable and real data alone", async () => {
      const { world, store } = await setup();
      const id = await kept(store);
      await world.writeData(id, "stable", "entries", "[1]");
      await store.writeFile(id, "App.tsx", "broken");
      await world.writeData(id, "draft", "entries", "junk");
      await store.discard(id);
      expect(await store.get(id)).toMatchObject({ hasStable: true, hasDraft: false });
      expect(await store.readFile(id, "stable", "App.tsx")).toBe("app v1");
      expect(await store.readData(id, "stable")).toEqual({ entries: "[1]" });
      await expect(store.discard(id)).rejects.toMatchObject({ code: "no_draft" });
    });

    test("discarding the Draft of a never-kept Mini App deletes the Mini App", async () => {
      const { store } = await setup();
      const { id } = await store.create(budget);
      await store.discard(id);
      await expect(store.get(id)).rejects.toMatchObject({ code: "not_found" });
      expect(await store.list()).toEqual([]);
    });

    test("deleteApp removes code, Draft and data", async () => {
      const { world, store } = await setup();
      const id = await kept(store);
      await world.writeData(id, "stable", "entries", "[1]");
      await store.writeFile(id, "App.tsx", "v2");
      await store.deleteApp(id);
      await expect(store.get(id)).rejects.toMatchObject({ code: "not_found" });
      await expect(store.readData(id, "stable")).rejects.toMatchObject({ code: "not_found" });
      expect((await store.create(budget)).id).toBe("budget-tracker");
      expect(await store.readData("budget-tracker", "draft")).toEqual({});
    });

    test("source paths and caps are enforced", async () => {
      const { store } = await setup();
      const { id } = await store.create(budget);
      for (const path of ["../x.ts", "/abs.ts", "a/../b.ts", "notes.md", "a//b.ts", ".hidden.ts", ""]) {
        await expect(store.writeFile(id, path, "x")).rejects.toMatchObject({ code: "invalid_path" });
      }
      await expect(store.deleteFile(id, ENTRY_FILE)).rejects.toMatchObject({ code: "entry_required" });
      await expect(store.deleteFile(id, "nope.ts")).rejects.toMatchObject({ code: "file_not_found" });
      await expect(store.readFile(id, "draft", "nope.ts")).rejects.toMatchObject({ code: "file_not_found" });
      await expect(store.writeFile(id, "big.ts", "x".repeat(MAX_SOURCE_BYTES))).rejects.toMatchObject({ code: "too_large" });
      for (let i = 1; i < MAX_FILES; i++) await store.writeFile(id, `f${i}.ts`, "x");
      await expect(store.writeFile(id, "one-too-many.ts", "x")).rejects.toMatchObject({ code: "too_many_files" });
      await store.writeFile(id, "f1.ts", "replacing is fine");
    });

    test("an unknown id is not_found everywhere", async () => {
      const { store } = await setup();
      await expect(store.get("nope")).rejects.toMatchObject({ code: "not_found" });
      await expect(store.writeFile("nope", "App.tsx", "x")).rejects.toMatchObject({ code: "not_found" });
      await expect(store.listFiles("nope", "draft")).rejects.toMatchObject({ code: "not_found" });
      await expect(store.keep("nope")).rejects.toMatchObject({ code: "not_found" });
      await expect(store.lockForEdit("nope", "c1")).rejects.toMatchObject({ code: "not_found" });
    });

    test("logs keep the latest lines of each version", async () => {
      const { store } = await setup();
      const { id } = await store.create(budget);
      await store.appendLogs(id, "draft", ["one", "two"]);
      await store.appendLogs(id, "draft", ["three"]);
      expect(await store.readLogs(id, "draft")).toEqual(["one", "two", "three"]);
      expect(await store.readLogs(id, "draft", 2)).toEqual(["two", "three"]);
      expect(await store.readLogs(id, "stable")).toEqual([]);
    });

    test("one Conversation edits a Mini App at a time", async () => {
      const { store } = await setup();
      const { id } = await store.create(budget);
      const release = await store.lockForEdit(id, "conversation-1");
      const again = await store.lockForEdit(id, "conversation-1");
      const error = await store.lockForEdit(id, "conversation-2").then(() => null, (e) => e);
      expect(error).toMatchObject({ name: "AppStoreError", code: "locked", message: "Budget Tracker is being edited in another Conversation" });
      again();
      release();
      release();
      (await store.lockForEdit(id, "conversation-2"))();
    });

    test("everything survives a restart", async () => {
      const { world, store } = await setup();
      const id = await kept(store);
      await world.writeData(id, "stable", "entries", "[1]");
      await store.writeFile(id, "App.tsx", "v2");
      const restarted = await world.open();
      expect(await restarted.get(id)).toEqual(await store.get(id));
      expect(await restarted.readFile(id, "draft", "App.tsx")).toBe("v2");
      expect(await restarted.readData(id, "draft")).toEqual({ entries: "[1]" });
    });
  });
}
