// Bundles the Host's TS (codex-auth, spike) + pi-agent-core + pi-ai (Codex API
// only) into one IIFE with no imports, for NSH's QuickJS. Kotlin prepends it to
// the on-device-compiled Host.tsx (which imports "nsh").
import { build } from "esbuild";

const outfile = "android/app/src/main/assets/host/host.js";
const result = await build({
  entryPoints: ["host/src/entry.ts"],
  outfile,
  bundle: true,
  format: "iife",
  platform: "neutral",
  target: "es2022",
  minify: true,
  external: ["node:*"],
  mainFields: ["module", "main"],
  metafile: true,
  logLevel: "warning",
});
const out = result.metafile.outputs[outfile];
console.log(`${outfile}: ${out.bytes} bytes, ${Object.keys(result.metafile.inputs).length} inputs, imports: ${JSON.stringify(out.imports)}`);
