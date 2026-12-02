import type { TokenStore } from "../auth";

/** In-memory TokenStore. Stores over one `backing` share their value, as a restart over the same file. */
export class FakeTokenStore implements TokenStore {
  static backing(): { value: string | null } {
    return { value: null };
  }

  constructor(readonly storage: { value: string | null } = FakeTokenStore.backing()) {}

  async load() {
    return this.storage.value;
  }

  async save(value: string) {
    this.storage.value = value;
  }

  async clear() {
    this.storage.value = null;
  }
}
