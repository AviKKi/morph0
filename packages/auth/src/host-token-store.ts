import type { HostCall, TokenStore } from "@morph0/contracts";

/**
 * The Host's TokenStore: Kotlin's Keystore-encrypted store (android/tokenstore) over
 * host.call("auth.tokens.*"). Only the Host's view is granted these calls; no Mini App view is.
 */
export function createHostTokenStore(call: HostCall): TokenStore {
  return {
    async load() {
      const value = await call("auth.tokens.load");
      return typeof value === "string" ? value : null;
    },
    async save(value) {
      await call("auth.tokens.save", value);
    },
    async clear() {
      await call("auth.tokens.clear");
    },
  };
}
