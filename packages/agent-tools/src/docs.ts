// nsh_docs: NSH's documentation at the exact version this Host runs (third_party/nsh/VERSION), vendored
// into docs/vendored.json by docs/vendor.mjs. Shaped like NSH's own MCP `docs` tool: many topics per
// call, a long page answers with its outline unless one section is asked for (`topic#section`), and an
// unknown topic answers with close matches.
import vendored from "../docs/vendored.json";

export type DocPage = { group: string; title: string; description: string; text: string };
export type NshDocs = { tag: string; pages: Readonly<Record<string, DocPage>> };

/** The vendored docs: NSH's pages and the Bridge's .d.ts, as docs/vendor.mjs wrote them. */
const VENDORED = vendored as unknown as { nsh: { tag: string; commit: string }; bridge: string; pages: Record<string, DocPage> };

export const NSH_DOCS: NshDocs = { tag: VENDORED.nsh.tag, pages: VENDORED.pages };
/** packages/contracts/bridge/morph0.d.ts, as vendored with the docs (vendor.mjs --check keeps it current). */
export const BRIDGE_DTS: string = VENDORED.bridge;

/** Pages longer than this answer with their outline unless a section is asked for. */
export const LONG_PAGE_CHARS = 16_000;
/** The most text one nsh_docs call returns. */
const MAX_ANSWER_CHARS = 60_000;

/** One nsh_docs call: each topic's page, section, outline, or close matches, in order. */
export function lookUpDocs(docs: NshDocs, topics: readonly string[]): string {
  const parts: string[] = [];
  let used = 0;
  for (const raw of topics) {
    let part = lookUp(docs, raw.trim());
    if (used + part.length > MAX_ANSWER_CHARS) {
      const left = Math.max(0, MAX_ANSWER_CHARS - used);
      part = `${part.slice(0, left)}\n\n[Cut: this answer is over ${MAX_ANSWER_CHARS} characters. Ask for fewer topics, or one section with topic#section.]`;
    }
    parts.push(part);
    used += part.length;
    if (used >= MAX_ANSWER_CHARS) break;
  }
  return parts.join("\n\n---\n\n");
}

function lookUp(docs: NshDocs, raw: string): string {
  const hash = raw.indexOf("#");
  const name = normalizeTopic(hash === -1 ? raw : raw.slice(0, hash));
  const section = hash === -1 ? null : raw.slice(hash + 1).trim();
  const topic = resolveTopic(docs, name);
  if (!topic) {
    const close = closeMatches(docs, name);
    return `# ${raw}\nNo NSH ${docs.tag} page is called "${raw}".${close.length > 0 ? ` Close matches: ${close.join(", ")}.` : ""} Topics are listed in the instructions.`;
  }
  const page = docs.pages[topic];
  const header = `# ${page.title} (topic: ${topic}, NSH ${docs.tag})`;
  if (section) {
    const found = findSection(page.text, section);
    if (found) return `${header}\n\n${found}`;
    return `${header}\nNo section "${section}" on this page. Sections: ${sections(page.text).map((s) => s.title).join("; ")}.`;
  }
  if (page.text.length <= LONG_PAGE_CHARS) return `${header}\n\n${page.text}`;
  const outline = sections(page.text);
  const intro = page.text.slice(0, outline.length > 0 ? outline[0].at : page.text.length).trim().slice(0, 3000);
  return [
    header,
    intro,
    `This page is long (${page.text.length} characters). Its sections, each one readable with nsh_docs(["${topic}#<section>"]):`,
    outline.map((s) => `${"  ".repeat(s.level - 2)}- ${s.title}`).join("\n"),
  ].join("\n\n");
}

function normalizeTopic(name: string): string {
  return name.trim().toLowerCase().replace(/^topic:/, "").replace(/\.md$/, "").replace(/\s+/g, "-");
}

/** `button`, `elements/button`, `modules/nsh-base`, `nsh/base` (the module's import name) all find a page. */
function resolveTopic(docs: NshDocs, name: string): string | null {
  if (docs.pages[name]) return name;
  const slash = name.lastIndexOf("/");
  const short = slash === -1 ? name : name.slice(slash + 1);
  if (slash !== -1) {
    const group = name.slice(0, slash);
    if (docs.pages[name.replace(/^(docs|guides)\//, "docs/")]) return name.replace(/^(docs|guides)\//, "docs/");
    if (docs.pages[short] && (docs.pages[short].group === group || group === "guides")) return short;
  }
  const asModule = name.replace(/\//g, "-");
  if (docs.pages[asModule]) return asModule;
  return null;
}

function closeMatches(docs: NshDocs, name: string): string[] {
  const topics = Object.keys(docs.pages);
  const scored = topics
    .map((t) => ({ t, d: t.includes(name) || name.includes(t) ? 0 : distance(t, name) }))
    .filter((s) => s.d <= Math.max(2, Math.floor(name.length / 3)))
    .sort((a, b) => a.d - b.d || a.t.localeCompare(b.t));
  return scored.slice(0, 6).map((s) => s.t);
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

type Section = { title: string; level: number; at: number };

/** The page's `##`/`###` headings, outside code blocks. */
function sections(text: string): Section[] {
  const out: Section[] = [];
  let offset = 0;
  let inCode = false;
  for (const line of text.split("\n")) {
    if (/^`{3,}/.test(line)) inCode = !inCode;
    const m = inCode ? null : /^(#{2,3})\s+(.+)$/.exec(line);
    if (m) out.push({ title: m[2].trim(), level: m[1].length, at: offset });
    offset += line.length + 1;
  }
  return out;
}

/** A section by title or slug (`Storage`, `storage`, `registerFont`), up to the next heading of its level. */
function findSection(text: string, wanted: string): string | null {
  const all = sections(text);
  const slug = slugify(wanted);
  const index = all.findIndex((s) => slugify(s.title) === slug);
  const at = index !== -1 ? index : all.findIndex((s) => slugify(s.title).includes(slug));
  if (at === -1) return null;
  const start = all[at];
  const end = all.slice(at + 1).find((s) => s.level <= start.level);
  return text.slice(start.at, end ? end.at : text.length).trim();
}

function slugify(title: string): string {
  return title.toLowerCase().replace(/`/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
