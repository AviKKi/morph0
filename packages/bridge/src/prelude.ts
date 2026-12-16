// The JS every Mini App bundle starts with (the runtime puts it first): NSH's host channel, the Bridge's
// Capabilities and `fetch` (#33), `sensors` and `location` (#34), `sms` (#35) and `files` and `sqlite` (#60) on
// the `morph0` module, then `localStorage` loaded and in place (#28), all before the Mini App's own modules run
// (a top-level `await`; the bundle is an ES module). Its names start with
// `__morph0_`, which the linker keeps for itself, so no Mini App name can clash.
import { MAX_FILE_CALL_BYTES, STORAGE_QUOTA_BYTES } from "@morph0/contracts";
import { startCapabilities, startFetch } from "./capabilities";
import { startDevices } from "./devices";
import { startLocalStorage } from "./local-storage";
import { startSms } from "./sms";
import { startStorage } from "./storage";

export function bridgePrelude(quota = STORAGE_QUOTA_BYTES): string {
  const sources = [
    source(startCapabilities, "function", "ERR_ACCESS_DENIED"),
    source(startFetch, "function", "morph0.network.fetch"),
    source(startDevices, "function", "morph0.sensors.watch"),
    source(startSms, "function", "morph0.sms.query"),
    source(startStorage, "function", "morph0.sqlite.query"),
    source(startLocalStorage, "async function", "morph0.storage.load"),
  ];
  return [
    `import { host as __morph0_host } from "nsh";`,
    // A fetch waits for the user's answer to the consent dialog: no host.call timeout.
    `(${sources[0]})(globalThis, (name, data) => __morph0_host.call(name, data, { timeout: 0 }), console);`,
    `(${sources[1]})(globalThis, (name, data) => __morph0_host.call(name, data));`,
    `(${sources[2]})(globalThis, (name, data) => __morph0_host.call(name, data), (name, listener) => __morph0_host.on(name, listener));`,
    // `sms` on the `morph0` module (#35); its calls wait on consent through the Capabilities' call.
    `(${sources[3]})(globalThis);`,
    // `files` and `sqlite` (#60): calls queue on Kotlin's storage thread, so no host.call timeout.
    `(${sources[4]})(globalThis, (name, data) => __morph0_host.call(name, data, { timeout: 0 }), ${MAX_FILE_CALL_BYTES});`,
    // The `morph0` module is complete: what `import … from "morph0"` reads (the linker), never changed.
    `Object.freeze(globalThis.__morph0_bridge.module);`,
    `await (${sources[5]})(globalThis, (name, data) => __morph0_host.call(name, data), ${quota});`,
    "",
  ].join("\n");
}

/** A function's source text, checked: a VM that strips it (`[native code]`) would make the prelude a syntax error. */
function source(fn: Function, start: string, marker: string): string {
  const text = fn.toString();
  if (!text.startsWith(start) || !text.includes(marker)) throw new Error("the Bridge's source is unavailable in this build");
  return text;
}
