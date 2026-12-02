// The TokenStore contract: what auth relies on from any token store (the Kotlin-backed one over
// `auth.tokens.*`, or the fake). Run it with `tokenStoreContract("name", () => open)`.
import { describe, expect, test } from "nsh/test";
import type { TokenStore } from "../auth";

/**
 * `world()` makes fresh, empty backing storage and returns an opener: each `open()` is a new store
 * object over that same storage, as after a process restart.
 */
export function tokenStoreContract(name: string, world: () => () => TokenStore | Promise<TokenStore>) {
  describe(`TokenStore contract: ${name}`, () => {
    test("starts empty", async () => {
      const store = await world()();
      expect(await store.load()).toBe(null);
    });

    test("loads exactly what was saved, and a save replaces it", async () => {
      const store = await world()();
      const value = JSON.stringify({ access: "a.b.c", refresh: "r-1", expires: 1764633600000, note: "ünïcødé ✓" });
      await store.save(value);
      expect(await store.load()).toBe(value);
      await store.save("second");
      expect(await store.load()).toBe("second");
    });

    test("survives a restart", async () => {
      const open = world();
      await (await open()).save("kept");
      expect(await (await open()).load()).toBe("kept");
    });

    test("clear forgets it, and clearing an empty store is fine", async () => {
      const open = world();
      const store = await open();
      await store.save("x");
      await store.clear();
      expect(await store.load()).toBe(null);
      expect(await (await open()).load()).toBe(null);
      await store.clear();
    });
  });
}
