#!/usr/bin/env node
// Vendors NSH's documentation, at the pinned tag (third_party/nsh/VERSION), for the Agent's nsh_docs tool
// and the Bridge .d.ts for its instructions, into docs/vendored.json (committed, so the Host build needs
// no Node step and no NSH checkout).
//
//   node docs/vendor.mjs            regenerate from the pinned NSH source
//   node docs/vendor.mjs --check    fail when docs/vendored.json is stale (skipped when the NSH source
//                                   isn't checked out: scripts/build-compiler.sh fetches it)
//
// The pages are NSH's website markdown (website/docs, website/elements, website/modules) for writing TSX
// on Android: Rust-only code blocks and desktop/packaging pages are left out, `tsx tabs` blocks become
// plain `tsx`, and front matter keeps only the title and description.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
const [tag, commit] = readFileSync(join(root, "third_party/nsh/VERSION"), "utf8").trim().split(/\s+/);
const out = join(here, "vendored.json");
const check = process.argv.includes("--check");

const source = process.env.NSH_SRC ?? join(root, ".cache/nsh-src/current");
if (!existsSync(join(source, "website"))) {
  if (check) {
    console.log(`vendor-docs: no NSH source at ${source}; skipping the staleness check (scripts/build-compiler.sh fetches it)`);
    process.exit(0);
  }
  console.error(`vendor-docs: no NSH source at ${source}; run scripts/build-compiler.sh first (or set NSH_SRC)`);
  process.exit(1);
}
try {
  const head = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (!head.startsWith(commit)) throw new Error(`NSH source is at ${head}, expected ${tag} (${commit})`);
} catch (error) {
  console.error(`vendor-docs: ${error.message}`);
  process.exit(1);
}

/** Guides that are about the desktop, packaging, Rust or NSH itself, not a Mini App's TSX on Android. */
const SKIP_GUIDES = new Set([
  "app-updates", "architecture", "cli", "comparison", "design-guides", "dev-server-and-debugging", "embedding", "getting-started", "goals",
  "gpui", "index", "installation", "ios", "linux", "macos", "native-components", "nshm", "ota-updates", "packaging", "performance-report",
  "platform-extensions", "platforms", "project-structure", "publish", "rust", "sandbox-and-capabilities", "signed-packages", "testing-and-trace",
  "tui", "web", "web-view-and-video", "windows",
]);
/** Elements and modules a Mini App can't use or has no need of on a phone (desktop windows and menus, editors, web views). */
const SKIP_ELEMENTS = new Set([
  "index", "command", "diff-view", "dock", "editor", "hover-card", "resizable", "rich-editor", "scrollbar", "split-view", "terminal", "title-bar",
  "tooltip", "web-view",
]);
const SKIP_MODULES = new Set(["index", "nsh-desktop", "nsh-updater", "nsh-web", "nsh-webview"]);

/** Markdown for the Agent: no Rust (or other native) code, tsx tabs as plain tsx, no demo markers. */
function clean(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const kept = [];
  let fence = null; // { marker, drop }
  for (const line of lines) {
    const open = /^(`{3,})(.*)$/.exec(line);
    if (fence === null && open) {
      const info = open[2].trim();
      const lang = info.split(/\s+/)[0];
      const drop = ["rust", "swift", "java", "kotlin", "toml", "powershell", "wgsl", "yaml", "sh"].includes(lang);
      fence = { marker: open[1], drop };
      if (!drop) kept.push(`${open[1]}${lang}`);
      continue;
    }
    if (fence !== null) {
      if (line.startsWith(fence.marker) && line.slice(fence.marker.length).trim() === "") {
        if (!fence.drop) kept.push(line);
        fence = null;
      } else if (!fence.drop) kept.push(line);
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function frontMatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const kv = /^(\w+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
  }
  return { meta, body: text.slice(m[0].length) };
}

const pages = {};
for (const [group, skip] of [["elements", SKIP_ELEMENTS], ["modules", SKIP_MODULES], ["docs", SKIP_GUIDES]]) {
  const dir = join(source, "website", group);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const topic = file.slice(0, -3);
    if (skip.has(topic)) continue;
    const { meta, body } = frontMatter(readFileSync(join(dir, file), "utf8"));
    // Element pages and guides share some names (canvas, text): the element keeps the short name.
    const key = pages[topic] ? `${group}/${topic}` : topic;
    pages[key] = { group, title: meta.title ?? topic, description: meta.description ?? "", text: clean(body) };
  }
}

const bridge = readFileSync(join(root, "packages/contracts/bridge/morph0.d.ts"), "utf8");
const vendored = { nsh: { tag, commit, source: "github.com/longbridge/nsh website/ (Apache-2.0 / MIT)" }, bridge, pages };
const json = `${JSON.stringify(vendored, null, 1)}\n`;

if (check) {
  const current = existsSync(out) ? readFileSync(out, "utf8") : "";
  if (current !== json) {
    console.error("vendor-docs: packages/agent-tools/docs/vendored.json is stale; run `pnpm --filter @morph0/agent-tools vendor-docs`");
    process.exit(1);
  }
  process.exit(0);
}
writeFileSync(out, json);
const size = Buffer.byteLength(json);
console.log(`vendor-docs: ${Object.keys(pages).length} pages, ${(size / 1024).toFixed(0)} KB → ${out}`);
