// Bundles pi-agent-core + pi-ai (Codex API only) into app/pi.bundle.js, one
// ES module with no imports, for NSH's QuickJS.
import { build } from "esbuild";

const result = await build({
  entryPoints: ["src/pi-entry.js"],
  outfile: "app/pi.bundle.js",
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  minify: true,
  // Node-only paths are guarded by process.versions checks at run time.
  external: ["node:*"],
  mainFields: ["module", "main"],
  metafile: true,
  logLevel: "warning",
});
const out = result.metafile.outputs["app/pi.bundle.js"];
console.log(`app/pi.bundle.js: ${out.bytes} bytes, ${Object.keys(result.metafile.inputs).length} inputs, imports: ${JSON.stringify(out.imports)}`);
