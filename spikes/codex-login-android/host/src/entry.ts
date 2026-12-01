// Host logic bundle: esbuild turns this into one IIFE that Kotlin prepends to
// the on-device-compiled Host.tsx module. Host.tsx reaches it via globalThis.
import { run } from "./spike";

(globalThis as any).__morph0 = { run };
