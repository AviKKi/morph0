// `localStorage` in a Mini App view (spec "Bridge", #28): the web's synchronous string storage over the
// morph0.storage.* host.calls (packages/contracts/schemas/host-calls.json).
//
// - When the view starts, every key of its data is loaded into memory (`morph0.storage.load`) before any
//   Mini App code runs; reads never leave memory after that.
// - Each change updates memory at once and is saved in the background, in order, one file per key
//   (`morph0.storage.set` / `remove` / `clear`). Kotlin decides where: the view's data folder, which the
//   Host chose from the app id (Draft data for a Draft). Nothing here names a folder or an app.
// - 5 MB (STORAGE_QUOTA_BYTES) of UTF-8 keys and values per Mini App: a `setItem` past it throws
//   `QuotaExceededError` and changes nothing. Kotlin checks again, for a Mini App calling host.call itself.
//
// `startLocalStorage` runs inside the Mini App's VM, not the Host's: the runtime puts its source text
// (`bridgePrelude`) before every Mini App bundle. So it is self-contained: it may use nothing from this
// module or any other, only its parameters and the VM's globals.

import { STORAGE_QUOTA_BYTES } from "@morph0/contracts";
import type { HostCall, Json } from "@morph0/contracts";

/** Starts `localStorage` and `QuotaExceededError` on `scope` (a Mini App's `globalThis`). */
export async function startLocalStorage(scope: object, call: HostCall, quota: number): Promise<void> {
  type Reply = { ok: true; value: unknown } | { ok: false; error: { code: string; capability: string; message: string } };
  /** The longest key (in UTF-8 bytes) whose file name (`k` + base64url) fits in 255 bytes. */
  const MAX_KEY_BYTES = 190;

  /** UTF-8 bytes of a string. A lone surrogate counts 3 (U+FFFD); Kotlin stores it as `?`, so never less. */
  const utf8 = (text: string): number => {
    // ASCII is one byte a character: count only what's left once it's gone (fast for typical data).
    const rest = text.replace(/[\x00-\x7f]+/g, "");
    let n = text.length - rest.length;
    for (let i = 0; i < rest.length; i++) {
      const c = rest.charCodeAt(i);
      if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < rest.length && (rest.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  };
  const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  let loaded: Reply;
  try {
    loaded = (await call("morph0.storage.load", null)) as Reply;
  } catch (e) {
    throw new Error(`localStorage could not be loaded: ${messageOf(e)}`);
  }
  // Starting on empty storage would let the Mini App overwrite its real data: it doesn't start at all.
  if (!loaded.ok) throw new Error(`localStorage could not be loaded: ${loaded.error.message}`);

  const items = new Map<string, string>();
  let used = 0;
  for (const [key, value] of Object.entries(loaded.value as Record<string, string>)) {
    items.set(key, value);
    used += utf8(key) + utf8(value);
  }

  /** Saves one change in the background. A failure goes to the console; memory keeps the change. */
  const save = (name: string, data: Json, what: string) => {
    call(name, data).then(
      (reply) => {
        const r = reply as Reply;
        if (!r.ok) console.error(`localStorage: couldn't save ${what}: ${r.error.message}`);
      },
      (e) => console.error(`localStorage: couldn't save ${what}: ${messageOf(e)}`),
    );
  };

  class QuotaExceededError extends Error {
    constructor(message?: string) {
      super(message);
      this.name = "QuotaExceededError";
    }
    /** DOMException's legacy code for QuotaExceededError, which web code sometimes checks. */
    get code() {
      return 22;
    }
  }

  const required = (method: string, needed: number, given: number) => {
    if (given < needed) {
      throw new TypeError(`Failed to execute '${method}' on 'Storage': ${needed} argument${needed > 1 ? "s" : ""} required, but only ${given} present.`);
    }
  };

  const storage = {
    get length() {
      return items.size;
    },
    key(...args: unknown[]): string | null {
      required("key", 1, args.length);
      // WebIDL `unsigned long`: -1 wraps far out of range, "1" is 1.
      const index = Number(args[0]) >>> 0;
      if (index >= items.size) return null;
      let i = 0;
      for (const key of items.keys()) if (i++ === index) return key;
      return null;
    },
    getItem(...args: unknown[]): string | null {
      required("getItem", 1, args.length);
      const value = items.get(String(args[0]));
      return value === undefined ? null : value;
    },
    setItem(...args: unknown[]): void {
      required("setItem", 2, args.length);
      const key = String(args[0]);
      const value = String(args[1]);
      const old = items.get(key);
      if (old === value) return;
      const keyBytes = utf8(key);
      if (keyBytes > MAX_KEY_BYTES) throw new Error(`localStorage keys are at most ${MAX_KEY_BYTES} bytes (UTF-8); this one is ${keyBytes}`);
      const next = used - (old === undefined ? 0 : keyBytes + utf8(old)) + keyBytes + utf8(value);
      if (next > quota && next > used) {
        throw new QuotaExceededError(`Failed to execute 'setItem' on 'Storage': setting '${key}' exceeds this Mini App's ${quota} byte quota.`);
      }
      items.set(key, value);
      used = next;
      save("morph0.storage.set", { key, value }, JSON.stringify(key));
    },
    removeItem(...args: unknown[]): void {
      required("removeItem", 1, args.length);
      const key = String(args[0]);
      const old = items.get(key);
      if (old === undefined) return;
      items.delete(key);
      used -= utf8(key) + utf8(old);
      save("morph0.storage.remove", { key }, JSON.stringify(key));
    },
    clear(): void {
      if (items.size === 0) return;
      items.clear();
      used = 0;
      save("morph0.storage.clear", null, "clear()");
    },
  };

  // Keys are properties too (`localStorage.theme`, `localStorage.theme = "dark"`, `delete`,
  // `Object.keys(localStorage)`). The methods and `length` win over a key of the same name, as on the web.
  const target = Object.create(storage) as object;
  const isMember = (prop: string | symbol) => typeof prop === "symbol" || prop in target;
  const proxy = new Proxy(target, {
    get: (t, prop) => (isMember(prop) ? Reflect.get(t, prop) : items.get(prop as string)),
    set: (t, prop, value) => {
      if (typeof prop === "symbol") return Reflect.set(t, prop, value);
      storage.setItem(prop, value);
      return true;
    },
    has: (t, prop) => isMember(prop) || items.has(prop as string),
    deleteProperty: (t, prop) => {
      if (typeof prop === "symbol") return Reflect.deleteProperty(t, prop);
      storage.removeItem(prop);
      return true;
    },
    ownKeys: () => [...items.keys()],
    getOwnPropertyDescriptor: (t, prop) => {
      if (typeof prop === "symbol" || !items.has(prop)) return undefined;
      return { value: items.get(prop), writable: true, enumerable: true, configurable: true };
    },
    defineProperty: (t, prop, descriptor) => {
      if (typeof prop === "symbol") return Reflect.defineProperty(t, prop, descriptor);
      // Only a value can be stored: a getter or setter is refused (a TypeError in strict code).
      if (!("value" in descriptor)) return false;
      storage.setItem(prop, descriptor.value);
      return true;
    },
  });

  Object.defineProperty(scope, "localStorage", { value: proxy, enumerable: true, configurable: true });
  Object.defineProperty(scope, "QuotaExceededError", { value: QuotaExceededError, writable: true, configurable: true });
}

/**
 * The JS every Mini App bundle starts with: NSH's host channel, then `localStorage` loaded and in place
 * before the Mini App's own modules run (a top-level `await`; the bundle is an ES module). Its names
 * start with `__morph0_`, which the linker keeps for itself, so no Mini App name can clash.
 */
export function bridgePrelude(quota = STORAGE_QUOTA_BYTES): string {
  const source = startLocalStorage.toString();
  // A VM that strips function source (`[native code]`) would make the prelude a syntax error.
  if (!source.startsWith("async function") || !source.includes("morph0.storage.load")) {
    throw new Error("the Bridge's localStorage source is unavailable in this build");
  }
  return `import { host as __morph0_host } from "nsh";\nawait (${source})(globalThis, (name, data) => __morph0_host.call(name, data), ${quota});\n`;
}
