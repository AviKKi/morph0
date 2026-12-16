// The app-store over the Host's file storage: the AppStore contract, plus the on-disk layout other
// components rely on (the Bridge writes data files, the runtime keeps bundles beside the code).
import { describe, expect, test } from "nsh/test";
import { ENTRY_FILE, MAX_FILES, MAX_SOURCE_BYTES, SOURCE_PATH } from "@morph0/contracts";
import { appStoreContract } from "@morph0/contracts/contract";
import draftRules from "@morph0/contracts/schemas/draft-rules.examples.json";
import { FakeHostFiles } from "@morph0/contracts/fakes";
import { appPaths, createAppStore, dataKeyFile } from "../index";

const budget = { name: "Budget Tracker", description: "Track spending.", icon: { emoji: "💰", color: "#22aa55" }, capabilities: ["storage" as const] };

/** Plays the Bridge: one file per key in the version's data folder. */
async function writeData(files: FakeHostFiles, id: string, version: "stable" | "draft", key: string, value: string) {
  await files.write(`${appPaths(id).data(version)}/${dataKeyFile(key)}`, value);
}

appStoreContract("createAppStore over HostFiles", () => {
  const backing = FakeHostFiles.backing();
  const files = new FakeHostFiles(backing);
  return {
    open: () => createAppStore(new FakeHostFiles(backing)),
    writeData: (id, version, key, value) => writeData(files, id, version, key, value),
  };
});

describe("on disk", () => {
  test("one folder per Mini App: app.json, and Stable, Draft, data and Draft data apart", async () => {
    const files = new FakeHostFiles();
    const store = createAppStore(files);
    const { id } = await store.create(budget);
    await store.writeFile(id, "lib/util.ts", "util");
    await store.keep(id);
    await writeData(files, id, "stable", "entries", "[1]");
    await store.writeFile(id, "App.tsx", "v2");

    expect(JSON.parse((await files.read("apps/budget-tracker/app.json"))!)).toEqual({ id, ...budget });
    expect(await files.list("apps/budget-tracker")).toEqual(["app.json", "data/", "draft-data/", "draft/", "stable/"]);
    expect(await files.read("apps/budget-tracker/stable/lib/util.ts")).toBe("util");
    expect(await files.read("apps/budget-tracker/draft/App.tsx")).toBe("v2");
    expect(await files.read(`apps/budget-tracker/draft-data/${dataKeyFile("entries")}`)).toBe("[1]");
    expect(appPaths(id).bundle("draft")).toBe("apps/budget-tracker/build/draft");
  });

  test("any localStorage key has a file name of its own", () => {
    const keys = ["", "entries", "a/b", "..", "ünï ✓", "A", "a"];
    const names = keys.map(dataKeyFile);
    expect(new Set(names).size).toBe(keys.length);
    for (const name of names) expect(/^[A-Za-z0-9_@+=,-][A-Za-z0-9_@+=,.-]*$/.test(name)).toBe(true);
  });

  test("files in a data folder that aren't keys are not data", async () => {
    const files = new FakeHostFiles();
    const store = createAppStore(files);
    const { id } = await store.create(budget);
    await writeData(files, id, "draft", "k", "v");
    await files.write(`${appPaths(id).data("draft")}/_nsh/storage.json`, "{}");
    expect(await store.readData(id, "draft")).toEqual({ k: "v" });
  });

  test("deleteApp leaves no trace, built bundles included", async () => {
    const files = new FakeHostFiles();
    const store = createAppStore(files);
    const { id } = await store.create(budget);
    await files.write(`${appPaths(id).bundle("draft")}/bundle.js`, "built");
    await store.deleteApp(id);
    expect(await files.exists("apps/budget-tracker")).toBe(false);
  });

  test("Keep and Discard leave nothing of the old Draft for the next one: its bundle, logs and crash record go (#31)", async () => {
    for (const end of ["keep", "discard"] as const) {
      const files = new FakeHostFiles();
      const store = createAppStore(files);
      const { id } = await store.create(budget);
      await store.keep(id);
      await store.writeFile(id, "App.tsx", "v2");
      await files.write(`${appPaths(id).bundle("draft")}/bundle.js`, "built v2");
      await store.appendLogs(id, "draft", ["[error] v2 broke"]);
      await files.write(appPaths(id).crash("draft"), "{}");
      await store.appendLogs(id, "stable", ["[log] stable ran"]);

      await store[end](id);
      expect(await files.exists(appPaths(id).bundle("draft"))).toBe(false);
      expect(await files.exists(appPaths(id).crash("draft"))).toBe(false);
      expect(await store.readLogs(id, "draft")).toEqual([]);
      expect(await store.readLogs(id, "stable")).toEqual(["[log] stable ran"]);
    }
  });

  test("the Draft starts from Stable's data as it is at the first edit, not at Keep or open", async () => {
    const files = new FakeHostFiles();
    const store = createAppStore(files);
    const { id } = await store.create(budget);
    await writeData(files, id, "draft", "entries", "[draft only]");
    // Keeping a never-kept Mini App: its Draft data goes too, and Stable starts on empty real data.
    await store.keep(id);
    expect(await store.readData(id, "stable")).toEqual({});
    await writeData(files, id, "stable", "entries", "[1]");
    await store.writeFile(id, "App.tsx", "v2");
    await writeData(files, id, "stable", "entries", "[1,2]");
    expect(await store.readData(id, "draft")).toEqual({ entries: "[1]" });
  });

  test("one Draft per Mini App: a second Conversation's edit lands in the same Draft, after the first one's turn", async () => {
    const files = new FakeHostFiles();
    const store = createAppStore(files);
    const { id } = await store.create(budget);
    await store.keep(id);
    const first = await store.lockForEdit(id, "conversation-1");
    await store.writeFile(id, "App.tsx", "from 1");
    await expect(store.lockForEdit(id, "conversation-2")).rejects.toMatchObject({ code: "locked", message: "Budget Tracker is being edited in another Conversation" });
    first();
    const second = await store.lockForEdit(id, "conversation-2");
    await store.writeFile(id, "lib/more.ts", "from 2");
    second();
    expect(await store.listFiles(id, "draft")).toEqual(["App.tsx", "lib/more.ts"]);
    expect(await store.readFile(id, "draft", "App.tsx")).toBe("from 1");
  });

  test("a Mini App's own files and databases ride with its data: a Draft starts on a copy, Keep keeps the real ones, Discard and reset (#60)", async () => {
    const files = new FakeHostFiles();
    const store = createAppStore(files);
    const { id } = await store.create(budget);
    await store.keep(id);
    const data = appPaths(id).data("stable");
    const draftData = appPaths(id).data("draft");
    await files.write(`${data}/files/notes.db`, "SQLite format 3");
    await files.write(`${data}/files/photos/a.jpg`, "jpeg");
    await writeData(files, id, "stable", "entries", "[1]");
    await store.writeFile(id, "App.tsx", "v2");
    expect(await files.read(`${draftData}/files/notes.db`)).toBe("SQLite format 3");
    expect(await files.read(`${draftData}/files/photos/a.jpg`)).toBe("jpeg");
    // The files subfolder is never a localStorage key.
    expect(await store.readData(id, "draft")).toEqual({ entries: "[1]" });
    // The Draft's writes stay in the Draft data.
    await files.write(`${draftData}/files/notes.db`, "changed by the Draft");
    await files.write(`${draftData}/files/new.txt`, "draft only");
    expect(await files.read(`${data}/files/notes.db`)).toBe("SQLite format 3");
    await store.resetDraftData(id);
    expect(await files.read(`${draftData}/files/notes.db`)).toBe("SQLite format 3");
    expect(await files.exists(`${draftData}/files/new.txt`)).toBe(false);
    await files.write(`${draftData}/files/notes.db`, "changed again");
    await store.keep(id);
    expect(await files.exists(draftData)).toBe(false);
    expect(await files.read(`${data}/files/notes.db`)).toBe("SQLite format 3");
    expect(await files.read(`${data}/files/photos/a.jpg`)).toBe("jpeg");
    await store.writeFile(id, "App.tsx", "v3");
    await files.write(`${draftData}/files/notes.db`, "discarded");
    await store.discard(id);
    expect(await files.exists(draftData)).toBe(false);
    expect(await files.read(`${data}/files/notes.db`)).toBe("SQLite format 3");
    await store.deleteApp(id);
    expect(await files.exists(data)).toBe(false);
  });

  test("a folder without app.json is not a Mini App", async () => {
    const files = new FakeHostFiles();
    await files.write("apps/stray/draft/App.tsx", "x");
    expect(await createAppStore(files).list()).toEqual([]);
  });
});

// Kotlin checks a Draft execute_python wrote against its own copy of these rules (ExecutionWorkspace.kt):
// both sides run the same examples, so the copy can't drift from the store's.
describe("the Draft rules Kotlin mirrors", () => {
  test("limits and source paths match the shared examples", async () => {
    expect([draftRules.entryFile, draftRules.maxFiles, draftRules.maxSourceBytes]).toEqual([ENTRY_FILE, MAX_FILES, MAX_SOURCE_BYTES]);
    for (const path of draftRules.paths.valid) expect([path, SOURCE_PATH.test(path)]).toEqual([path, true]);
    for (const path of draftRules.paths.invalid) expect([path, SOURCE_PATH.test(path)]).toEqual([path, false]);
    const store = createAppStore(new FakeHostFiles());
    const { id } = await store.create(budget);
    for (const path of draftRules.paths.invalid) await expect(store.writeFile(id, path, "x")).rejects.toThrow("not a source path");
  });
});
