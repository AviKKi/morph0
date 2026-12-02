// @morph0/bridge: the Bridge's JS side inside Mini App views: localStorage (#28), Capabilities and fetch (#33).
export { startCapabilities, startFetch } from "./src/capabilities";
export type { BridgeCall, BridgeRuntime } from "./src/capabilities";
export { startLocalStorage } from "./src/local-storage";
export { bridgePrelude } from "./src/prelude";
