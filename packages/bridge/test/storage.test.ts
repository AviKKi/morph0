// `files` and `sqlite` from the `morph0` module inside a Mini App view (#60), over morph0.files.* and
// morph0.sqlite.*. Kotlin is played by a fake that validates every request and reply against
// schemas/host-calls.json.
import { describe, expect, test } from "nsh/test";
import { MAX_FILE_CALL_BYTES } from "@morph0/contracts";
import { createFakeHost } from "@morph0/contracts/fakes";
import type { FakeHostHandler } from "@morph0/contracts/fakes";
import { bridgePrelude, startCapabilities, startStorage } from "../index";
import type { BridgeCall, BridgeRuntime } from "../index";

type Scope = { __morph0_bridge: BridgeRuntime };

const ok = (value: unknown) => ({ ok: true, value });
const fail = (code: string, message: string, path?: string) => ({ ok: false, error: { code, message, ...(path !== undefined ? { path } : {}) } });
const empty = { columns: [], rows: [], changes: 0, lastInsertRowid: 0 };
const info = { name: "today.txt", path: "notes/today.txt", type: "file", size: 5, modified: 1 };

/** A Mini App view with the Bridge's storage started over [handlers] (Kotlin), every call checked against the schemas. */
function view(handlers: Record<string, FakeHostHandler> = {}, options: { rejectAll?: boolean } = {}) {
  const host = createFakeHost(handlers);
  const call: BridgeCall = async (name, data) => {
    if (options.rejectAll) throw new Error(`${name} failed`);
    return host.call(name, data as any);
  };
  const scope = {} as Scope;
  startCapabilities(scope, call, { error: () => {} });
  startStorage(scope, call, MAX_FILE_CALL_BYTES);
  const module = scope.__morph0_bridge.module as any;
  return { files: module.files, sqlite: module.sqlite, StorageError: module.StorageError, calls: () => host.calls() };
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("files", () => {
  test("each call sends its exact request: base64 for bytes, append and recursive always there, \"\" for the root", async () => {
    const v = view({
      "morph0.files.read": (r) => ok(r.encoding === "utf8" ? "hello" : "AAEC/w=="),
      "morph0.files.write": () => ok(null),
      "morph0.files.list": () => ok([info]),
      "morph0.files.stat": (r) => ok(r.path === "missing" ? null : info),
      "morph0.files.mkdir": () => ok(null),
      "morph0.files.move": () => ok(null),
      "morph0.files.delete": (r) => ok(r.path === "a.txt"),
    });
    expect(await v.files.readText("notes/today.txt")).toBe("hello");
    expect([...(await v.files.readBytes("blob.bin"))]).toEqual([0, 1, 2, 255]);
    await v.files.readBytes("blob.bin", { offset: 2, length: 10 });
    await v.files.writeText("a.txt", "hi");
    await v.files.writeText("log.txt", "line\n", { append: true });
    await v.files.writeBytes("blob.bin", new Uint8Array([0, 1, 2, 255]));
    await v.files.writeBytes("buf.bin", new Uint8Array([9, 8, 7]).buffer, { append: true });
    await v.files.writeBytes("view.bin", new DataView(new Uint8Array([1, 2, 3, 4]).buffer, 1, 2));
    expect(await v.files.list()).toEqual([info]);
    await v.files.list("notes", { recursive: true });
    expect(await v.files.stat("missing")).toBe(null);
    expect(await v.files.exists("missing")).toBe(false);
    expect(await v.files.exists("notes/today.txt")).toBe(true);
    await v.files.mkdir("photos/2026");
    await v.files.move("a.txt", "b.txt");
    expect(await v.files.delete("a.txt")).toBe(true);
    expect(await v.files.delete("photos", { recursive: true })).toBe(false);
    expect(v.calls()).toEqual([
      { name: "morph0.files.read", data: { path: "notes/today.txt", encoding: "utf8" } },
      { name: "morph0.files.read", data: { path: "blob.bin", encoding: "base64" } },
      { name: "morph0.files.read", data: { path: "blob.bin", encoding: "base64", offset: 2, length: 10 } },
      { name: "morph0.files.write", data: { path: "a.txt", data: "hi", encoding: "utf8", append: false } },
      { name: "morph0.files.write", data: { path: "log.txt", data: "line\n", encoding: "utf8", append: true } },
      { name: "morph0.files.write", data: { path: "blob.bin", data: "AAEC/w==", encoding: "base64", append: false } },
      { name: "morph0.files.write", data: { path: "buf.bin", data: "CQgH", encoding: "base64", append: true } },
      { name: "morph0.files.write", data: { path: "view.bin", data: "AgM=", encoding: "base64", append: false } },
      { name: "morph0.files.list", data: { path: "", recursive: false } },
      { name: "morph0.files.list", data: { path: "notes", recursive: true } },
      { name: "morph0.files.stat", data: { path: "missing" } },
      { name: "morph0.files.stat", data: { path: "missing" } },
      { name: "morph0.files.stat", data: { path: "notes/today.txt" } },
      { name: "morph0.files.mkdir", data: { path: "photos/2026" } },
      { name: "morph0.files.move", data: { from: "a.txt", to: "b.txt" } },
      { name: "morph0.files.delete", data: { path: "a.txt", recursive: false } },
      { name: "morph0.files.delete", data: { path: "photos", recursive: true } },
    ]);
  });

  test("Kotlin's shaped failure is a StorageError with its code, message and path", async () => {
    const v = view({ "morph0.files.read": (r) => fail("not_found", `No file "${r.path}".`, r.path) });
    const e = await rejection(v.files.readText("a.txt"));
    expect(e instanceof v.StorageError).toBe(true);
    expect([e.name, e.code, e.message, e.path]).toEqual(["StorageError", "not_found", 'No file "a.txt".', "a.txt"]);
  });

  test("a rejected call is a StorageError io naming the call", async () => {
    const v = view({}, { rejectAll: true });
    const e = await rejection(v.files.stat("a.txt"));
    expect([e instanceof v.StorageError, e.code, e.message, e.path]).toEqual([true, "io", "morph0.files.stat failed", "a.txt"]);
  });

  test("wrong argument types are a TypeError or RangeError at once, nothing sent", async () => {
    const v = view();
    const cases: [() => Promise<unknown>, string][] = [
      [() => v.files.readText(1), "TypeError"],
      [() => v.files.writeText("a", 1), "TypeError"],
      [() => v.files.writeBytes("a", "text"), "TypeError"],
      [() => v.files.writeBytes(null, new Uint8Array()), "TypeError"],
      [() => v.files.readBytes("a", { offset: -1 }), "RangeError"],
      [() => v.files.readBytes("a", { length: 1.5 }), "RangeError"],
      [() => v.files.move("a", undefined), "TypeError"],
      [() => v.files.list(null), "TypeError"],
    ];
    for (const [run, name] of cases) expect((await rejection(run())).name).toBe(name);
    expect(v.calls()).toEqual([]);
  });

  test("over 8 MiB in one call is too_large before anything is encoded or sent", async () => {
    const v = view();
    const big = await rejection(v.files.writeBytes("big.bin", new Uint8Array(MAX_FILE_CALL_BYTES + 1)));
    expect([big instanceof v.StorageError, big.code, big.path]).toEqual([true, "too_large", "big.bin"]);
    expect((await rejection(v.files.readBytes("big.bin", { length: MAX_FILE_CALL_BYTES + 1 }))).code).toBe("too_large");
    expect(v.calls()).toEqual([]);
  });

  test("the module's objects are frozen", () => {
    const v = view();
    expect(Object.isFrozen(v.files)).toBe(true);
    expect(Object.isFrozen(v.sqlite)).toBe(true);
  });
});

describe("sqlite", () => {
  /** A view whose database answers `morph0.sqlite.query` with [answer]. */
  function withDb(answer: FakeHostHandler = () => ok(empty), more: Record<string, FakeHostHandler> = {}) {
    return view({
      "morph0.sqlite.open": (r) => ok({ name: r.db.endsWith(".db") ? r.db : `${r.db}.db` }),
      "morph0.sqlite.query": answer,
      "morph0.sqlite.exec": () => ok(null),
      "morph0.sqlite.close": () => ok(null),
      ...more,
    });
  }
  const queries = (v: ReturnType<typeof view>) => v.calls().filter((c) => c.name !== "morph0.sqlite.open").map((c) => [c.name, c.data]);

  test("open names the database by its file; every later call passes that name", async () => {
    const v = withDb();
    const db = await v.sqlite.open("budget");
    expect(db.name).toBe("budget.db");
    expect(Object.isFrozen(db)).toBe(true);
    await db.exec("CREATE TABLE t (x); CREATE INDEX i ON t (x)");
    expect(v.calls()).toEqual([
      { name: "morph0.sqlite.open", data: { db: "budget" } },
      { name: "morph0.sqlite.exec", data: { db: "budget.db", sql: "CREATE TABLE t (x); CREATE INDEX i ON t (x)" } },
    ]);
  });

  test("params: bigints, booleans and bytes are encoded; null and undefined are NULL", async () => {
    const v = withDb();
    const db = await v.sqlite.open("budget");
    await db.run("INSERT INTO t VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [BigInt("9007199254740993"), true, false, new Uint8Array([0, 255]), new Uint8Array([1]).buffer, null, undefined, 1.5, "x"]);
    expect(queries(v)).toEqual([
      ["morph0.sqlite.query", {
        db: "budget.db",
        sql: "INSERT INTO t VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: [{ $bigint: "9007199254740993" }, 1, 0, { $blob: "AP8=" }, { $blob: "AQ==" }, null, null, 1.5, "x"],
        rows: "none",
      }],
    ]);
  });

  test("params SQLite can't store are a TypeError or RangeError, nothing sent", async () => {
    const v = withDb();
    const db = await v.sqlite.open("budget");
    const cases: [unknown, string][] = [
      [[Number.NaN], "TypeError"],
      [[Number.POSITIVE_INFINITY], "TypeError"],
      [[new Date()], "TypeError"],
      [[{ a: 1 }], "TypeError"],
      [{ name: 1 }, "TypeError"],
      [[BigInt("9223372036854775808")], "RangeError"],
    ];
    for (const [params, name] of cases) {
      const e = await rejection(db.run("SELECT ?", params));
      expect([JSON.stringify(String(params)), e.name]).toEqual([JSON.stringify(String(params)), name]);
    }
    expect(queries(v)).toEqual([]);
  });

  test("cells and lastInsertRowid decode: $blob, $bigint, $real", async () => {
    const result = {
      columns: ["id", "data", "big", "inf", "nan", "body", "none"],
      rows: [[1, { $blob: "AAEC/w==" }, { $bigint: "-9007199254740993" }, { $real: "Infinity" }, { $real: "NaN" }, "text", null]],
      changes: 1,
      lastInsertRowid: { $bigint: "9007199254740993" },
    };
    const v = withDb(() => ok(result));
    const db = await v.sqlite.open("budget");
    const [row] = await db.query("SELECT * FROM t");
    expect([row.id, [...row.data], row.big, row.inf, Number.isNaN(row.nan), row.body, row.none]).toEqual([1, [0, 1, 2, 255], BigInt("-9007199254740993"), Number.POSITIVE_INFINITY, true, "text", null]);
    expect(await db.run("INSERT INTO t DEFAULT VALUES")).toEqual({ changes: 1, lastInsertRowid: BigInt("9007199254740993") });
  });

  test("run sends rows none, get rows first (undefined when there are none), query builds own-property objects", async () => {
    let next = { columns: ["__proto__", "n"], rows: [[1, 2]], changes: 0, lastInsertRowid: 0 };
    const v = withDb(() => ok(next));
    const db = await v.sqlite.open("budget");
    const [row] = await db.query("SELECT 1 AS __proto__, 2 AS n");
    expect(Object.prototype.hasOwnProperty.call(row, "__proto__")).toBe(true);
    expect(row.n).toBe(2);
    expect(Object.getPrototypeOf(row)).toBe(Object.prototype);
    expect(await db.get("SELECT 1")).toEqual(JSON.parse('{"__proto__":1,"n":2}'));
    next = empty;
    expect(await db.get("SELECT 1 WHERE 0")).toBe(undefined);
    await db.run("DELETE FROM t");
    expect(queries(v).map(([, data]) => (data as any).rows)).toEqual(["all", "first", "first", "none"]);
  });

  test("batch takes strings and { sql, params } and answers each statement's result", async () => {
    const v = withDb(undefined, {
      "morph0.sqlite.batch": () => ok([{ columns: [], rows: [], changes: 1, lastInsertRowid: 7 }, { columns: ["n"], rows: [[1]], changes: 0, lastInsertRowid: 7 }]),
    });
    const db = await v.sqlite.open("budget");
    const results = await db.batch(["INSERT INTO t VALUES (1)", { sql: "SELECT count(*) AS n FROM t WHERE x > ?", params: [0] }]);
    expect(results).toEqual([{ changes: 1, lastInsertRowid: 7, rows: [] }, { changes: 0, lastInsertRowid: 7, rows: [{ n: 1 }] }]);
    expect(queries(v)).toEqual([
      ["morph0.sqlite.batch", { db: "budget.db", statements: [{ sql: "INSERT INTO t VALUES (1)", params: [] }, { sql: "SELECT count(*) AS n FROM t WHERE x > ?", params: [0] }] }],
    ]);
    expect(await db.batch([])).toEqual([]);
  });

  test("a failed statement is a StorageError sqlite with SQLite's message", async () => {
    const v = withDb(() => fail("sqlite", "no such table: t", "budget.db"));
    const db = await v.sqlite.open("budget");
    const e = await rejection(db.query("SELECT * FROM t"));
    expect([e instanceof v.StorageError, e.code, e.message, e.path]).toEqual([true, "sqlite", "no such table: t", "budget.db"]);
  });

  test("after close every call is closed, with no host call", async () => {
    const v = withDb();
    const db = await v.sqlite.open("budget");
    await db.close();
    await db.close();
    for (const run of [() => db.exec("x"), () => db.run("x"), () => db.query("x"), () => db.get("x"), () => db.batch(["x"])]) {
      const e = await rejection(run());
      expect([e instanceof v.StorageError, e.code, e.path]).toEqual([true, "closed", "budget.db"]);
    }
    expect(queries(v)).toEqual([["morph0.sqlite.close", { db: "budget.db" }]]);
  });
});

describe("bridgePrelude", () => {
  test("puts files and sqlite on the morph0 module before freezing it, with no host.call timeout", () => {
    const prelude = bridgePrelude();
    expect(prelude).toContain("function startStorage");
    expect(prelude.indexOf("morph0.sqlite.query")).toBeLessThan(prelude.indexOf("Object.freeze(globalThis.__morph0_bridge.module);"));
    expect(prelude).toContain(`__morph0_host.call(name, data, { timeout: 0 }), ${MAX_FILE_CALL_BYTES});`);
  });
});
