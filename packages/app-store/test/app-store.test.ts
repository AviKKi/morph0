// The app-store over the Host's file storage: the AppStore contract, plus the on-disk layout other
// components rely on (the Bridge writes data files, the runtime keeps bundles beside the code).
import { describe, expect, test } from "nsh/test";
import { appStoreContract } from "@morph0/contracts/contract";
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

  test("a folder without app.json is not a Mini App", async () => {
    const files = new FakeHostFiles();
    await files.write("apps/stray/draft/App.tsx", "x");
    expect(await createAppStore(files).list()).toEqual([]);
  });
});
