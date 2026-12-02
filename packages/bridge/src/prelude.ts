// The JS every Mini App bundle starts with (the runtime puts it first): NSH's host channel, the Bridge's
// Capabilities and `fetch` (#33), then `localStorage` loaded and in place (#28), all before the Mini
// App's own modules run (a top-level `await`; the bundle is an ES module). Its names start with
// `__morph0_`, which the linker keeps for itself, so no Mini App name can clash.
import { STORAGE_QUOTA_BYTES } from "@morph0/contracts";
import { startCapabilities, startFetch } from "./capabilities";
import { startLocalStorage } from "./local-storage";

export function bridgePrelude(quota = STORAGE_QUOTA_BYTES): string {
  const sources = [
    source(startCapabilities, "function", "ERR_ACCESS_DENIED"),
    source(startFetch, "function", "morph0.network.fetch"),
    source(startLocalStorage, "async function", "morph0.storage.load"),
  ];
  return [
    `import { host as __morph0_host } from "nsh";`,
    // A fetch waits for the user's answer to the consent dialog: no host.call timeout.
    `(${sources[0]})(globalThis, (name, data) => __morph0_host.call(name, data, { timeout: 0 }), console);`,
    `(${sources[1]})(globalThis, (name, data) => __morph0_host.call(name, data));`,
    `await (${sources[2]})(globalThis, (name, data) => __morph0_host.call(name, data), ${quota});`,
    "",
  ].join("\n");
}

/** A function's source text, checked: a VM that strips it (`[native code]`) would make the prelude a syntax error. */
function source(fn: Function, start: string, marker: string): string {
  const text = fn.toString();
  if (!text.startsWith(start) || !text.includes(marker)) throw new Error("the Bridge's source is unavailable in this build");
  return text;
}
