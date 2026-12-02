// localStorage inside a Mini App view, over the morph0.storage.* host.calls. Kotlin is played by a fake
// that keeps one Mini App's keys in a map (its data folder) and validates every request and reply
// against schemas/host-calls.json, so the JS side can't drift from the contract Kotlin is tested on.
import { describe, expect, test } from "nsh/test";
import { STORAGE_QUOTA_BYTES } from "@morph0/contracts";
import { createFakeHost } from "@morph0/contracts/fakes";
import { bridgePrelude, startLocalStorage } from "../index";

/** What a Mini App's global scope gets. */
type Storage = {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
};
type Scope = { localStorage: Storage; QuotaExceededError: new (message?: string) => Error };

/** One Mini App version's data folder, and Kotlin's morph0.storage.* handlers over it. */
function kotlin(disk = new Map<string, string>(), options: { failLoad?: boolean; failWrites?: boolean } = {}) {
  const host = createFakeHost({
    "morph0.storage.load": () => {
      if (options.failLoad) throw new Error("disk on fire");
      return { ok: true, value: Object.fromEntries(disk) };
    },
    "morph0.storage.set": ({ key, value }: { key: string; value: string }) => {
      if (options.failWrites) throw new Error("disk full");
      disk.set(key, value);
      return { ok: true, value: null };
    },
    "morph0.storage.remove": ({ key }: { key: string }) => {
      disk.delete(key);
      return { ok: true, value: null };
    },
    "morph0.storage.clear": () => {
      disk.clear();
      return { ok: true, value: null };
    },
  });
  return { disk, host };
}

/** A view starting: its scope once localStorage is in place. */
async function start(k = kotlin(), quota = STORAGE_QUOTA_BYTES): Promise<Scope> {
  const scope = {} as Scope;
  await startLocalStorage(scope, k.host.call, quota);
  return scope;
}

/** Lets background writes reach the fake disk. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("localStorage: Web Storage semantics, synchronously", () => {
  test("keys on disk are there, in memory, when the Mini App's code starts", async () => {
    const k = kotlin(new Map([["entries", "[1,2]"], ["theme", "dark"]]));
    const { localStorage } = await start(k);
    expect(localStorage.getItem("entries")).toBe("[1,2]");
    expect(localStorage.getItem("theme")).toBe("dark");
    expect(localStorage.getItem("missing")).toBe(null);
    expect(localStorage.length).toBe(2);
    expect(k.host.calls().map((c) => c.name)).toEqual(["morph0.storage.load"]);
  });

  test("setItem, getItem, removeItem and clear change what the next line reads", async () => {
    const { localStorage } = await start();
    localStorage.setItem("a", "1");
    expect(localStorage.getItem("a")).toBe("1");
    localStorage.setItem("a", "2");
    expect(localStorage.getItem("a")).toBe("2");
    expect(localStorage.length).toBe(1);
    localStorage.setItem("b", "x");
    localStorage.removeItem("a");
    expect(localStorage.getItem("a")).toBe(null);
    expect(localStorage.length).toBe(1);
    localStorage.removeItem("never-set");
    localStorage.clear();
    expect(localStorage.length).toBe(0);
    expect(localStorage.getItem("b")).toBe(null);
  });

  test("keys and values are strings, as on the web", async () => {
    const { localStorage } = await start();
    localStorage.setItem(1 as unknown as string, 2 as unknown as string);
    expect(localStorage.getItem("1")).toBe("2");
    localStorage.setItem("obj", { a: 1 } as unknown as string);
    expect(localStorage.getItem("obj")).toBe("[object Object]");
    localStorage.setItem("nothing", null as unknown as string);
    expect(localStorage.getItem("nothing")).toBe("null");
    localStorage.setItem("empty", "");
    expect(localStorage.getItem("empty")).toBe("");
    expect(localStorage.getItem(1 as unknown as string)).toBe("2");
  });

  test("key(index) walks the keys; out of range is null", async () => {
    const { localStorage } = await start(kotlin(new Map([["first", "1"]])));
    localStorage.setItem("second", "2");
    localStorage.setItem("third", "3");
    const keys = [0, 1, 2].map((i) => localStorage.key(i));
    expect([...keys].sort()).toEqual(["first", "second", "third"]);
    expect(localStorage.key(3)).toBe(null);
    expect(localStorage.key(-1)).toBe(null);
    expect(localStorage.key("1" as unknown as number)).toBe(keys[1]);
    // Setting an existing key keeps its place.
    localStorage.setItem(keys[0]!, "again");
    expect(localStorage.key(0)).toBe(keys[0]);
  });

  test("calls missing their arguments throw a TypeError and change nothing", async () => {
    const { localStorage } = await start();
    const s = localStorage as unknown as Record<string, (...args: unknown[]) => unknown>;
    expect(() => s.getItem()).toThrow(TypeError);
    expect(() => s.setItem("k")).toThrow(TypeError);
    expect(() => s.removeItem()).toThrow(TypeError);
    expect(() => s.key()).toThrow(TypeError);
    expect(localStorage.length).toBe(0);
  });

  test("keys are also properties: localStorage.x, localStorage.x = v, delete, Object.keys", async () => {
    const { localStorage } = await start(kotlin(new Map([["saved", "yes"]])));
    const s = localStorage as unknown as Record<string, unknown>;
    expect(s.saved).toBe("yes");
    expect(s.missing).toBe(undefined);
    s.count = 3;
    expect(localStorage.getItem("count")).toBe("3");
    expect("count" in s).toBe(true);
    expect(Object.keys(s).sort()).toEqual(["count", "saved"]);
    delete s.count;
    expect(localStorage.getItem("count")).toBe(null);
    Object.defineProperty(s, "defined", { value: 7 });
    expect(localStorage.getItem("defined")).toBe("7");
    expect(() => Object.defineProperty(s, "getter", { get: () => "no" })).toThrow(TypeError);
    expect(localStorage.getItem("getter")).toBe(null);
    // The methods win over a key of the same name.
    localStorage.setItem("getItem", "shadow?");
    expect(typeof s.getItem).toBe("function");
    expect(localStorage.getItem("getItem")).toBe("shadow?");
  });

  test("storage is the Mini App's own: no prompt, no Capability check, nothing but morph0.storage.*", async () => {
    const k = kotlin();
    const { localStorage } = await start(k);
    localStorage.setItem("a", "1");
    localStorage.removeItem("a");
    localStorage.clear();
    await settle();
    expect(k.host.calls().every((c) => c.name.startsWith("morph0.storage."))).toBe(true);
  });
});

describe("persistence", () => {
  test("every change is saved in the background, in order, one key at a time", async () => {
    const k = kotlin();
    const { localStorage } = await start(k);
    localStorage.setItem("a", "1");
    localStorage.setItem("b", "2");
    localStorage.setItem("a", "3");
    localStorage.removeItem("b");
    await settle();
    expect(k.host.calls().slice(1)).toEqual([
      { name: "morph0.storage.set", data: { key: "a", value: "1" } },
      { name: "morph0.storage.set", data: { key: "b", value: "2" } },
      { name: "morph0.storage.set", data: { key: "a", value: "3" } },
      { name: "morph0.storage.remove", data: { key: "b" } },
    ]);
    expect(Object.fromEntries(k.disk)).toEqual({ a: "3" });
  });

  test("what one run writes, the next run reads (a restart over the same data)", async () => {
    const disk = new Map<string, string>();
    const first = await start(kotlin(disk));
    first.localStorage.setItem("entries", JSON.stringify([{ amount: 12 }]));
    first.localStorage.setItem("gone", "soon");
    first.localStorage.removeItem("gone");
    await settle();
    const second = await start(kotlin(disk));
    expect(second.localStorage.getItem("entries")).toBe('[{"amount":12}]');
    expect(second.localStorage.getItem("gone")).toBe(null);
    second.localStorage.clear();
    await settle();
    expect((await start(kotlin(disk))).localStorage.length).toBe(0);
  });

  test("removing a missing key, or setting a key to the value it has, saves nothing", async () => {
    const k = kotlin(new Map([["a", "1"]]));
    const { localStorage } = await start(k);
    localStorage.removeItem("nope");
    localStorage.setItem("a", "1");
    await settle();
    expect(k.host.calls().length).toBe(1);
  });

  test("a view whose data can't be loaded doesn't start on empty storage (that would overwrite it)", async () => {
    await expect(start(kotlin(new Map([["a", "1"]]), { failLoad: true }))).rejects.toThrow(/localStorage/);
  });

  test("a write Kotlin fails is reported on the console; memory keeps the value", async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.join(" "));
    try {
      const { localStorage } = await start(kotlin(new Map(), { failWrites: true }));
      localStorage.setItem("a", "1");
      await settle();
      expect(localStorage.getItem("a")).toBe("1");
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain("localStorage");
      expect(errors[0]).toContain('"a"');
    } finally {
      console.error = original;
    }
  });
});

describe("the 5 MB quota", () => {
  test("a write past the quota throws QuotaExceededError and changes nothing, in memory or on disk", async () => {
    const k = kotlin();
    const scope = await start(k, 100);
    const { localStorage } = scope;
    localStorage.setItem("k", "x".repeat(90)); // 91 bytes
    await settle();
    const calls = k.host.calls().length;
    let thrown: unknown;
    try {
      localStorage.setItem("k2", "x".repeat(8)); // 91 + 10 = 101 bytes
    } catch (e) {
      thrown = e;
    }
    expect(thrown instanceof scope.QuotaExceededError).toBe(true);
    expect(thrown instanceof Error).toBe(true);
    expect((thrown as Error).name).toBe("QuotaExceededError");
    expect(localStorage.getItem("k2")).toBe(null);
    expect(localStorage.length).toBe(1);
    await settle();
    expect(k.host.calls().length).toBe(calls);
    expect(Object.fromEntries(k.disk)).toEqual({ k: "x".repeat(90) });
    // Exactly at the quota is fine.
    localStorage.setItem("k2", "x".repeat(7));
    expect(localStorage.getItem("k2")).toBe("xxxxxxx");
  });

  test("the quota counts UTF-8 bytes of keys and values; replacing a value counts only the new one", async () => {
    const { localStorage, QuotaExceededError } = await start(kotlin(), 20);
    localStorage.setItem("é", "€€€"); // 2 + 9 = 11 bytes
    localStorage.setItem("é", "€€€€€€"); // 2 + 18 = 20 bytes: replaces, still fits
    expect(() => localStorage.setItem("a", "")).toThrow(QuotaExceededError);
    localStorage.removeItem("é");
    localStorage.setItem("a", "😀😀😀😀"); // 1 + 16 bytes
    expect(localStorage.length).toBe(1);
  });

  test("the real quota is 5 MB of the Mini App's keys and values", async () => {
    const { localStorage, QuotaExceededError } = await start();
    const mb = "x".repeat(1024 * 1024);
    for (let i = 0; i < 4; i++) localStorage.setItem(`chunk${i}`, mb);
    expect(() => localStorage.setItem("chunk4", mb)).toThrow(QuotaExceededError);
    localStorage.setItem("chunk4", mb.slice(0, 1024 * 1024 - 100));
    expect(localStorage.length).toBe(5);
  });

  test("data already over the quota loads, and may shrink, but not grow", async () => {
    const { localStorage, QuotaExceededError } = await start(kotlin(new Map([["big", "x".repeat(50)]])), 10);
    expect(localStorage.getItem("big")!.length).toBe(50);
    expect(() => localStorage.setItem("big", "x".repeat(51))).toThrow(QuotaExceededError);
    localStorage.setItem("big", "x".repeat(20));
    expect(localStorage.getItem("big")).toBe("x".repeat(20));
  });

  test("a key too long to be a file name is refused, as nothing could save it", async () => {
    const k = kotlin();
    const { localStorage } = await start(k);
    localStorage.setItem("k".repeat(190), "ok");
    expect(() => localStorage.setItem("k".repeat(191), "no")).toThrow(/190 bytes/);
    expect(localStorage.length).toBe(1);
  });
});

describe("the prelude every Mini App bundle starts with", () => {
  test("loads storage before any Mini App code runs, over NSH's host channel", () => {
    const prelude = bridgePrelude();
    expect(prelude.startsWith('import { host as __morph0_host } from "nsh";\n')).toBe(true);
    expect(prelude).toContain("await (async function");
    expect(prelude).toContain("morph0.storage.load");
    expect(prelude).toContain(`(globalThis, (name, data) => __morph0_host.call(name, data), ${STORAGE_QUOTA_BYTES});`);
    expect(prelude.endsWith("\n")).toBe(true);
    expect(prelude).not.toContain("[native code]");
  });
});
