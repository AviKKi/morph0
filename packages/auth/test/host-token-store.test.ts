// The TokenStore auth uses in the Host: host.call("auth.tokens.*"), played by a fake Kotlin side that
// checks every request and reply against the host.call schemas.
import { describe, expect, test } from "nsh/test";
import { tokenStoreContract } from "@morph0/contracts/contract";
import { createFakeHost } from "@morph0/contracts/fakes";
import { createHostTokenStore } from "../index";

/** Kotlin's encrypted file, as one value that outlives each store (a restart). */
function kotlinSide() {
  const file = { value: null as string | null };
  const host = createFakeHost({
    "auth.tokens.load": () => file.value,
    "auth.tokens.save": (value: string) => void (file.value = value),
    "auth.tokens.clear": () => void (file.value = null),
  });
  return { file, host };
}

tokenStoreContract("createHostTokenStore over auth.tokens.*", () => {
  const { host } = kotlinSide();
  return () => createHostTokenStore(host.call);
});

describe("createHostTokenStore", () => {
  test("speaks only auth.tokens.load/save/clear", async () => {
    const { host } = kotlinSide();
    const store = createHostTokenStore(host.call);
    await store.save("v");
    await store.load();
    await store.clear();
    expect(host.calls()).toEqual([
      { name: "auth.tokens.save", data: "v" },
      { name: "auth.tokens.load", data: undefined },
      { name: "auth.tokens.clear", data: undefined },
    ]);
  });

  test("a failed Kotlin call rejects", async () => {
    const host = createFakeHost({ "auth.tokens.load": () => { throw new Error("keystore"); } });
    await expect(createHostTokenStore(host.call).load()).rejects.toThrow("auth.tokens.load failed");
  });
});
