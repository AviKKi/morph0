// app_files and app_sql over Kotlin's appData.* calls (a schema-checking fake host): each call's exact request,
// its value, and a refusal thrown with Kotlin's message.
import { describe, expect, test } from "nsh/test";
import { createFakeHost } from "@morph0/contracts/fakes";
import { createAppData } from "./app-data";

const ok = (value: unknown) => ({ ok: true, value });

describe("createAppData", () => {
  test("sends each call's exact request and answers its value", async () => {
    const listed = { entries: [{ path: "notes.db", type: "file", size: 8192, modified: 1 }], truncated: false };
    const read = { data: "1", encoding: "utf8", size: 1, offset: 0, bytesRead: 1 };
    const rows = { columns: ["n"], rows: [[1]], truncated: false, changes: 0, lastInsertRowid: 0 };
    const host = createFakeHost({
      "appData.list": () => ok(listed),
      "appData.read": () => ok(read),
      "appData.write": () => ok(null),
      "appData.delete": () => ok(true),
      "appData.sql": () => ok(rows),
    });
    const data = createAppData(host.call);
    expect(await data.list("budget", "draft")).toEqual(listed);
    await data.list("budget", "stable", "photos");
    expect(await data.read("budget", "draft", "runs.txt", { encoding: "utf8" })).toEqual(read);
    await data.read("budget", "draft", "a.bin", { encoding: "base64", offset: 10 });
    expect(await data.write("budget", "stable", "seed.txt", "hello", { encoding: "utf8" })).toBe(undefined);
    await data.write("budget", "draft", "log.txt", "x", { encoding: "utf8", append: true });
    expect(await data.delete("budget", "draft", "blob.bin")).toBe(true);
    await data.delete("budget", "draft", "photos", true);
    expect(await data.sql("budget", "draft", "notes", "SELECT count(*) AS n FROM notes")).toEqual(rows);
    await data.sql("budget", "draft", "notes", "INSERT INTO t VALUES (?)", ["a"]);
    expect(host.calls()).toEqual([
      { name: "appData.list", data: { app: "budget", version: "draft" } },
      { name: "appData.list", data: { app: "budget", version: "stable", path: "photos" } },
      { name: "appData.read", data: { app: "budget", version: "draft", path: "runs.txt", encoding: "utf8" } },
      { name: "appData.read", data: { app: "budget", version: "draft", path: "a.bin", encoding: "base64", offset: 10 } },
      { name: "appData.write", data: { app: "budget", version: "stable", path: "seed.txt", content: "hello", encoding: "utf8", append: false } },
      { name: "appData.write", data: { app: "budget", version: "draft", path: "log.txt", content: "x", encoding: "utf8", append: true } },
      { name: "appData.delete", data: { app: "budget", version: "draft", path: "blob.bin", recursive: false } },
      { name: "appData.delete", data: { app: "budget", version: "draft", path: "photos", recursive: true } },
      { name: "appData.sql", data: { app: "budget", version: "draft", db: "notes", sql: "SELECT count(*) AS n FROM notes" } },
      { name: "appData.sql", data: { app: "budget", version: "draft", db: "notes", sql: "INSERT INTO t VALUES (?)", params: ["a"] } },
    ]);
  });

  test("a refusal throws Kotlin's message", async () => {
    const host = createFakeHost({ "appData.write": () => ({ ok: false, error: { code: "busy", message: "This version is running. Close it or wait for its preview run to end, then try again." } }) });
    await expect(createAppData(host.call).write("budget", "draft", "a", "b", { encoding: "utf8" })).rejects.toThrow("This version is running.");
  });
});
