# Agent tools and instructions: Pi's coding agent and NSH's LLM guidance as models

Research for issue #16, which feeds #10 (Agent tools, instructions and fix loop). Question: what should the **Agent**'s tools and instructions be modelled on? This note looks at how Pi's coding agent defines its tools, edit format, error returns and system prompt, and which parts fit Mini App editing with no shell. It also covers what NSH ships to teach LLMs to write its TSX, how many tokens that is, and what evidence exists on edit-format reliability.

## Sources and pins

- **Pi**: [`earendil-works/pi@8a2fe6a`](https://github.com/earendil-works/pi/tree/8a2fe6a6d6a86f1524079755e3698d012176e841) (`main`, 2026-12-01). This is the same pin as [`agent-harness.md`](agent-harness.md).
- **NSH**: [`longbridge/nsh@e7f83a9`](https://github.com/longbridge/nsh/tree/e7f83a901887636e0f6c17b1b2dbec3666a8ad97) (`main`, 2026-12-01, workspace version `0.7.2`).
- **NSH MCP server**: `https://mcp.nsh.dev`, queried on 2026-12-02. `/health` reported `runtimeVersion 0.7.2`. Its prompt text is not in the NSH repo, so it can't be pinned to a commit. Where I quote it, it is live output from that date.
- **nsh.dev**: `https://nsh.dev/llms.txt` and `https://nsh.dev/llms-full.txt`, fetched 2026-12-02. They are generated from `website/` ([`website/src/lib/llms.ts`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/src/lib/llms.ts)).
- **OpenAI Codex CLI**, for the `apply_patch` format that GPT-5 Codex models use: [`openai/codex@6801507`](https://github.com/openai/codex/tree/6801507507252aeac986aacdb50960a956151eef) (`main`, 2026-12-01).
- **Aider**, for edit-format benchmark data: [`Aider-AI/aider@5dc9490`](https://github.com/Aider-AI/aider/tree/5dc9490bb35f9729ef2c95d00a19ccd30c26339c) (`main`, 2026-05-22).
- **taskmaster**: the owner's own React Native app, which runs `pi-agent-core` + `pi-ai` `0.74.2` on Android. Its source is local and is not linked here. I read it and did not change it.

**Verified** means I read it in source or docs at the pin, or I measured it. **Inference** means I reasoned from what I read and did not run it. **Token counts are approximate: characters ÷ 4**, measured on the exact text with `wc -c`. No tokenizer was run.

## Answer

**Model the tools on Pi's, cut down to what a Mini App needs, and model the instructions on NSH's MCP server, not on NSH's coding-agent skill.**

- **Tools:** Pi's `read` / `edit` / `write` semantics, scoped to Mini Apps instead of a filesystem. Drop `bash`, `grep`, `find` and `ls`: there is no shell, and a Mini App is one file (see [nsh-android-embedding](https://github.com/AviKKi/morph0/blob/research/nsh-android-embedding/docs/research/nsh-android-embedding.md), §2). Add a docs tool shaped like NSH MCP's `docs(topics[])`. Add a step that compiles and runs the Draft, and put its result into the edit tool's result.
- **Edit format:** Pi's `edit` with `edits[]`: exact, unique `oldText`→`newText` replacements, all matched against the original file, with a fuzzy fallback. Use whole-file `write` only to create a Mini App or to rewrite one. Reuse Pi's matching code as is (MIT, about 400 lines), including its argument repair and its error texts. Keep `apply_patch` as the measured alternative, because GPT-5 Codex models are trained on it and pi-ai can already send it as a grammar tool.
- **Instructions:** a short system prompt in Pi's shape (preamble, `<tools>`, `<rules>`, sections), about 0.6k tokens. Add NSH MCP's overview: the minimal app, the modules, what runs once, and the common mistakes. That is about 2.8k tokens, and it was written for the same limits Morph0 has: one file, no npm, no type check. NSH's `nsh` skill is the wrong model. A new app needs about 62k tokens of it, and it assumes a CLI, `nsh check`, tests and screenshots.

**Main risk:** the device has no type checker, so most wrong-API mistakes compile and render wrong without any error. NSH's own table shows that wrong props, nonexistent props and `item.title` instead of `item().title` are reported "by `nsh check` only". The fix loop sees only compile errors and runtime throws. So the docs in the prompt carry most of the weight, and the Agent cannot tell when it has failed. A second, smaller risk: GPT-5-class models produce malformed search/replace edits in about 1 case in 10 on Aider's benchmark. Pi's fuzzy matching, its error texts and a fallback to whole-file `write` cover this.

## 1. Pi's coding-agent tools (verified)

### Tool set and system prompt

- The default tools are `["read", "bash", "edit", "write"]` ([`system-prompt.ts` L14, L64](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/system-prompt.ts#L64)). `grep`, `find`, `ls` and `powershell` also exist ([`tools/index.ts`](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/index.ts)).
- The prompt is built from sections. An untagged preamble ("You are a coding assistant running inside pi…") is followed by `<tools>` (one line per tool, from each tool's `promptSnippet`), `<rules>` (each tool's `promptGuidelines`, then "Be concise" and "Show file paths clearly"), `<docs>`, `<project_context>`, `<skills>` and `<cwd>` ([L88-L192](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/system-prompt.ts#L88-L192)). Each section is wrapped in its own tag "so the model can match later updates to it". Changes are sent as a section diff, not as a new prompt ([L211-L228](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/system-prompt.ts#L211-L228)).
- **Each tool brings its own prompt text.** `promptSnippet` and `promptGuidelines` sit next to the schema (for example [`edit.ts` L40-L46](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit.ts#L40-L46)). The prompt then describes exactly the tools that are on.
- Skills are listed as name, description and location only. The model loads a skill's file with `read` "when the task matches its description" ([`skills.ts` L358-L388](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/skills.ts#L358-L388)).
- Size, measured: I rendered the default prompt for the four default tools with Pi's own `buildSystemPromptSections`. It is **2,273 chars ≈ 570 tokens**. Of that, the `<docs>` block about Pi itself is about 1.3k chars, and Morph0 would drop it. The four tool declarations as Responses-API JSON come to **2,790 chars ≈ 700 tokens**. I reconstructed that JSON from the schemas, so it is approximate.

### `read`, `write`, `bash`

- `read(path, offset?, limit?)` returns raw text with no line numbers. It truncates at 2,000 lines or 50 KB and appends `[Showing lines a-b of n. Use offset=N to continue.]` ([`read.ts` L14-L22, L239, L310-L340](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/read.ts#L310-L340); limits in [`truncate.ts` L11-L12](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/truncate.ts#L11-L12)). Raw text matters, because `edit` needs exact text.
- `write(path, content)` creates or overwrites a file. Its guideline is "Use write only for new files or complete rewrites" ([`write.ts` L10-L18](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/write.ts#L10-L18)).
- `bash(command, timeout?)` is the only way Pi runs anything: tests, builds, `rg` ([`bash.ts` L41-L47, L295](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/bash.ts#L41-L47)). When there is no `grep`/`find`/`ls`, the rules say "Use bash for file operations like ls, rg, find" ([`system-prompt.ts` L108-L116](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/system-prompt.ts#L108-L116)).

### `edit`: the edit format

- Schema: `{ path, edits: [{ oldText, newText }] }`. "Each edit is matched against the original file, not incrementally." Every `oldText` must be unique and must not overlap another ([`edit.ts` L18-L38](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit.ts#L18-L38)). It asks for strict JSON-schema sampling with `strict: "prefer"` ([L151](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit.ts#L151)).
- **Argument repair** (`prepareArguments`, [L98-L129](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit.ts#L98-L129)). It parses `edits` when a model sends it as a JSON string ("Some models (Opus 4.6, GLM-5.1) send edits as a JSON string"). It wraps a single edit object into an array. It folds the legacy top-level `oldText`/`newText` into `edits`. `pi-agent-core`'s `AgentTool` has the same `prepareArguments` hook ([`agent/src/types.ts` L485](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/agent/src/types.ts#L485)), so Morph0 tools can do this too.
- **Matching** ([`edit-diff.ts` L71-L98, L343-L400](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit-diff.ts#L343-L400)). It strips the BOM and normalizes to LF. It tries an exact match first. If that fails, it applies a fuzzy normalization: NFKC, trailing whitespace stripped, smart quotes, Unicode dashes and special spaces folded to ASCII. It then checks uniqueness and overlap, and applies the edits in reverse order. When the fuzzy path was used, it widens the replacements to whole lines so that untouched lines keep their bytes.
- **Error returns.** Tools throw. `pi-agent-core` turns the thrown message into a tool result with `isError: true` and never rejects the turn ([`agent-loop.ts` L805-L857](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/agent/src/agent-loop.ts#L805-L857)). The messages tell the model what to do next ([`edit-diff.ts` L296-L331](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit-diff.ts#L296-L331)):
  - "Could not find edits[i] in X. The oldText must match exactly including all whitespace and newlines."
  - "Found N occurrences of edits[i] in X. Each oldText must be unique. Please provide more context to make it unique."
  - "edits[i] and edits[j] overlap in X. Merge them into one edit or target disjoint regions."
  - "No changes made to X. The replacement produced identical content…"
- On success the model sees only "Successfully replaced N block(s) in X." The diff and a unified patch go in `details`, which is shown to the UI and not to the model ([`edit.ts` L204-L211](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit.ts#L204-L211)).
- Reuse: `edit-diff.ts` imports `fs` and `diff`, and `edit.ts` imports `fs/promises` ([L1-L9](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/src/core/tools/edit-diff.ts#L1-L9)). The matching functions themselves are pure string code. Inference: copy `normalizeForFuzzyMatch`, `fuzzyFindText`, `applyEditsToNormalizedContent` and the error helpers into the Host's tool. Don't bundle `pi-coding-agent`. The license is MIT.

### Edit-format history in Pi's changelog (verified; the evidence on reliability)

The changelog of [`coding-agent/CHANGELOG.md`](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md) shows what broke in practice. Read from oldest to newest:

- Edits failed on CRLF and on a BOM, because models never send those characters. Pi now normalizes before matching and restores them on write ([L5881-L5882](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L5881-L5882)).
- A fuzzy fallback was added for trailing whitespace, smart quotes, dashes and special spaces ([L4866](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L4866)), then NFKC "reducing false 'oldText not found' failures" ([L3733](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L3733)).
- Multi-edit was added, with all edits matched against the original ([L3522](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L3522)).
- Having both a single-edit and a multi-edit shape "caused repeated invalid tool calls and retries". Pi kept `edits[]` as the only shape ([L3461, L3470](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L3461-L3470)).
- Pi now accepts `edits` sent as a JSON string, so that models "no longer fall back to ad-hoc shell edits" ([L3098](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L3098)). It allows extra fields that models invent ([L1995](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L1995)), and it accepts a single object as a one-edit array ([L1313](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L1313)).

Lesson (inference): the edit *format* was settled early. The failures since then came from the *payload*: invisible characters, and models that don't follow the schema. Morph0 inherits all of these fixes by copying the code. A new edit tool would have to find them again.

## 2. Other edit formats (verified data, inferred fit)

- **`apply_patch` (Codex).** OpenAI's Codex CLI sends `apply_patch` as a *freeform* tool constrained by a Lark grammar. The tool is "well-suited for GPT-5 models", and "do not wrap the patch in JSON" ([`apply_patch_spec.rs`](https://github.com/openai/codex/blob/6801507507252aeac986aacdb50960a956151eef/codex-rs/core/src/tools/handlers/apply_patch_spec.rs), [`apply_patch.lark`](https://github.com/openai/codex/blob/6801507507252aeac986aacdb50960a956151eef/codex-rs/core/assets/tools/apply_patch.lark)). The format is `*** Begin Patch` / `*** Update File:` / `@@` context lines / `+`/`-`/` ` lines. Its matcher also relaxes step by step: exact, then trailing whitespace ignored, then leading and trailing whitespace ignored ([`seek_sequence.rs` L1-L6](https://github.com/openai/codex/blob/6801507507252aeac986aacdb50960a956151eef/codex-rs/apply-patch/src/seek_sequence.rs#L1-L6)). The GPT-5.2 Codex prompt says "Try to use apply_patch for single file edits" ([`gpt-5.2-codex_prompt.md` L11](https://github.com/openai/codex/blob/6801507507252aeac986aacdb50960a956151eef/codex-rs/core/gpt-5.2-codex_prompt.md#L11)).
- **pi-ai can send it.** Tools can declare `constrainedSampling: { type: 'grammar', variants: { openai_lark } }`. pi-ai emits OpenAI custom grammar tools for GPT-5+ on the OpenAI Codex endpoint, and its README uses `apply_patch` as the example ([`ai/README.md` L575-L605](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/README.md#L575-L605)). Pi's own coding agent does not use `apply_patch`: it is not in its tools at the pin.
- **Aider polyglot benchmark** ([`polyglot_leaderboard.yml`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/website/_data/polyglot_leaderboard.yml)). The "percent cases well formed" column ("Correct edit format") for Aider's `diff` format, which is plain-text SEARCH/REPLACE blocks: gpt-5 high 91.6%, medium 88.4%, low 86.7% ([L1715-L1725](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/website/_data/polyglot_leaderboard.yml#L1715-L1725), [L1746](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/website/_data/polyglot_leaderboard.yml#L1746), [L1775](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/website/_data/polyglot_leaderboard.yml#L1775)). gpt-4.1 scores 98.2% ([L1020](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/website/_data/polyglot_leaderboard.yml#L1020)). The `whole` format runs at about 94–100% across models, but it is used mostly for weak models. The formats are described in [`edit-formats.md`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/website/docs/more/edit-formats.md).
  - Caveats (inference): these are fenced text blocks in chat, not JSON tool calls with Pi's fuzzy fallback, and there is no Codex-model row. Read them as an upper bound on raw format errors, not as Morph0's rate.
- **NSH's own choice: whole project per call.** NSH's MCP `preview` tool takes "the complete project every time (all files, not a patch)" ([`mcp.md` L134, L224-L238](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/mcp.md#L224-L238)). It is a stateless server, though, with no stored file to patch.

**Fit for Mini Apps (inference).** A Mini App is one TSX file, likely a few hundred lines. At that size:

- A whole-file rewrite is affordable: 300 lines is about 3–4k output tokens. It also never mismatches. But it is slow on a phone, and it lets the model silently drop code it didn't mean to touch.
- Search/replace is cheaper per turn and leaves the rest of the file alone. Pi's tool already handles its known failure modes.
- `apply_patch` is the format Codex models are trained on. Using it means porting Codex's parser to TS and relying on pi-ai's grammar-tool path through the Codex endpoint, which nobody has tested on device.

So: start with Pi's `edits[]`. Include `write` for creation and as the fallback. Log edit failures from the start, and switch to or add `apply_patch` if the failure rate is high.

## 3. NSH's guidance for LLMs (verified)

| Material | What it is | Size (chars) | ≈ tokens |
|---|---|---:|---:|
| [`skills/nsh/SKILL.md`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/SKILL.md) | Coding-agent skill entry: modes, workflow, non-negotiables | 21,883 | 5.5k |
| [`references/tsx.md`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/references/tsx.md) | TSX mode reference | 32,284 | 8.1k |
| [`references/tsx-recipe.md`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/references/tsx-recipe.md) | One whole TSX app | 8,778 | 2.2k |
| [`references/coding-guides.md`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/references/coding-guides.md) | Coding Guides (a verbatim copy of the site page) | 67,117 | 16.8k |
| [`references/tooling.md`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/references/tooling.md) | CLI, debugging, packaging | 21,895 | 5.5k |
| [`skills/nsh-design-guides/`](https://github.com/longbridge/nsh/tree/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh-design-guides) | Design Guides skill and reference | 117,317 | 29.3k |
| All of `skills/` (including the Rust references) | | 399,353 | 100k |
| [`AGENTS.md`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/AGENTS.md) | For agents working **on** NSH itself, not on apps | 10,575 | 2.6k |
| `nsh.dev/llms.txt` | Index of every page, en + zh-CN | 67,467 | 16.9k |
| `nsh.dev/llms-full.txt` | Every English page | 3,308,334 | 827k |
| English `website/docs` + `elements` + `modules` | 57 + 64 + 17 pages | 3,456,662 | 864k |
| MCP `tools/list` (`docs` + `preview` schemas) | live | 3,158 | 0.8k |
| MCP `docs()` overview | live: minimal app, modules, what runs once, common mistakes, topic list | 11,340 | 2.8k |
| MCP `docs(topic)` pages | live: `button` 9.1k, `list` 13.9k, `layout` 14.7k, `nsh-base` 16.8k, `reactivity` 16.5k, `jsx-and-components` 19.7k, `tailwind-reference` 40.2k chars | 9–40k each | 2.3–10k each |

- **The `nsh` skill is built for a desktop coding agent with a CLI.**
  - It says to read the Design Guides and the Coding Guides first, "requirements, not inspiration", and to read the whole coding guide for a new app ([SKILL.md L92-L110](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/SKILL.md#L92-L110)). For a new TSX app that is SKILL + tsx + recipe + coding guides + design guides, **≈ 247k chars ≈ 62k tokens**.
  - Its loop is `nsh check`, `nsh test` and screenshots in light and dark ([L24-L44, L84-L90](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/SKILL.md#L84-L90)). Its first rule is "Never invent an API. Look the name up in … `.nsh/types`" ([L142-L146](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/SKILL.md#L142-L146)), and `.nsh/types` is generated by the CLI ([`tooling.md` L68](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/references/tooling.md#L68)). On the device Morph0 has no CLI, no `tsc` and no screenshots.
  - The design layer (an app-wide `src/ui/` set, a `DESIGN.md` motion inventory) is sized for a multi-screen app, not a one-file Mini App ([L16-L44](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/SKILL.md#L16-L44)).
- **The MCP server is built for Morph0's situation.** Its preview compiles "the entry file only", allows "NSH modules only" and no network, and "compiles without a type check" ([`mcp.md` L199-L206](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/mcp.md#L199-L206); live overview). Its two tools:
  - `docs({topics?: string[≤8], topic?, section?, version?})`. With no topic it returns the overview. Long pages return an outline unless you pass `section`, and an unknown topic returns close matches.
  - `preview({title, project: {schemaVersion, runtimeVersion, entry, files}})`.
  
  The live server already has a `topics[]` array parameter ("ask for every page you need in one call … each call is a round trip"). The docs page at the pin doesn't list it yet ([`mcp.md` L212-L222](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/mcp.md#L212-L222)).
- **The overview's "common mistakes"** are the ones that matter without a type checker:
  - reading a signal in the body
  - destructuring props
  - mutating arrays
  - deriving state with effects
  - effects outside components
  - `class` as a function
  - `numberOfLines` as a prop instead of a style key

  The overview says outright: "The preview compiles without a type check, so a wrong prop is not reported and may render wrong."
- **What reports what without `nsh check`.** NSH's tsx reference has a table, run at `nsh 0.4.0` ([`tsx.md` L610-L628](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/references/tsx.md#L610-L628)):
  - Reported by `nsh check` only: wrong or missing props; nonexistent props (`className`, `onClick`, `List`'s `data`/`renderItem`); `onChange={(t: string)…}`; `window`/`document`/`localStorage`; `item.title` instead of `item().title`.
  - Caught by the compiler (`nsh build`): lowercase tags, missing exports (`useState`, `FlatList`), bare packages, text directly in a `View`.

  Morph0's compiler is `nsh_bundler::compile_module`, which strips types without checking them (embedding note §2). So it catches only the second group.

## 4. On-device precedent: taskmaster (verified by reading; the owner reports it works on Android)

taskmaster is the closest working precedent. It runs Pi's `Agent` with app-owned tools on a phone, with no shell.

- **Tools are plain `AgentTool` objects over an app-owned store, named like shell commands.** `ls`, `cat`, `grep`, `mkdir`, `write`, `touch` and `rm` work on a *virtual* workspace (`/<folderId>/<taskId>.md`), and the system prompt says "Treat workspace paths as virtual paths, not device file-system paths" (`src/features/tasks/task-workspace-tools.ts`, `src/features/chat/chat-store.ts`). Each tool sets `executionMode: 'sequential'`. Each validates its input and throws a specific, actionable `Error`, for example "Folder deletion cascades … Set recursive: true to continue." or "Task id is immutable." `pi-agent-core` returns those to the model as error results.
- **Editing is whole-file `write`.** It is guarded by validating the content (frontmatter fields that must not change). There is no search/replace tool, so taskmaster gives no evidence on edit formats.
- **The system prompt is one short sentence plus one sentence per optional tool** (image generation, web search). Tools are switched per turn by setting `agent.state.tools` and `agent.state.systemPrompt` before `prompt()`.
- **Integration.** `streamFn` calls `streamOpenAICodexResponses` through deep imports (`src/lib/pi-ai-react-native.ts`), because "Pi's root entrypoint exports Node-only provider helpers that Metro eagerly parses". `getApiKey` returns the Codex token. No `transport` is set, so 0.74.2 defaults to `"auto"`. The UI listens to `text_delta`, `thinking_delta`, `toolcall_end` and `tool_execution_start`/`_end`. Tools stream progress with `onUpdate` and can return image content blocks.
- Inference: this runs on Hermes under React Native, not on NSH's QuickJS. It shows that the tool and agent shape works on Android with Codex. It does not settle the QuickJS/SSE risk from the harness note.

## 5. Recommendation for Morph0's Agent (inference from §1–§4)

**Tools.** Each is an `AgentTool` that calls the Host/Bridge. Each declares its own `promptSnippet`/guidelines in Pi's style and throws actionable errors.

| Tool | Modelled on | Notes |
|---|---|---|
| `list_apps()` | taskmaster `ls` | Mini Apps with id, name, Capabilities, and whether a Draft exists |
| `read_app(app, offset?, limit?)` | Pi `read` | Raw Draft source (Stable if there is no Draft), with no line numbers, so that `edit` text matches |
| `create_app(name, capabilities, source)` | Pi `write` | New Mini App as a Draft. The Host writes `app.json`/`capabilities.json` (the Agent never picks the storage id) |
| `edit_app(app, edits[{oldText,newText}])` | Pi `edit`, matching code copied | Then compile and run the Draft, and append the outcome: "Compiled and ran" or the `compile_module` code frame, plus any runtime error within N seconds |
| `write_app(app, source)` | Pi `write` | Complete rewrite only. It is the fallback after repeated edit failures, and it compiles and runs too |
| `nsh_docs(topics[], section?)` | NSH MCP `docs` | Serves pages vendored for the Host's pinned NSH version, with outlines for long pages and close matches for unknown topics |
| `bridge_docs()` or a system-prompt section | — | The Bridge API and the Capability names (`storage`, `network`, …), which no NSH doc covers |
| `promote_draft(app)` / `discard_draft(app)` | — | Gated by `beforeToolCall` for user approval (Draft → Stable) |

Leave out `bash`, `grep`, `find` and `ls`-over-files. Leave out multi-file projects until the bundling question in the embedding note is settled.

**Edit format:** Pi's `edits[]`, with the `prepareArguments` repair, the fuzzy fallback and the error texts copied as they are. Turn on `strict: "prefer"`. Add `apply_patch` as a grammar tool only if logged edit failures justify it.

**Instructions**, in Pi's sectioned shape:

| Section | Content | ≈ tokens |
|---|---|---:|
| preamble | Morph0's role, the GLOSSARY terms | — |
| `<tools>` / `<rules>` | Generated from the tools | — |
| `<nsh>` | NSH MCP's overview, adapted: minimal app, modules, what runs once, common mistakes, topic list | 2.8k |
| `<bridge>` | The Bridge API | — |
| `<app>` | The current Mini App's id, Capabilities and Draft state | — |
| **Total** | | **≈ 4–5k** |

NSH topic pages load on demand through `nsh_docs`. Don't put the `nsh` skill or `llms-full.txt` in the prompt.

**Main risk:** no type check on the device. Wrong props and wrong APIs compile and render wrong without an error. So the fix loop cannot tell the Agent it failed. Mitigations to try in #10:

- Keep the overview's common-mistake list in the prompt.
- Add a cheap Host-side lint for the known traps: `className`, `onClick`, destructured props, `.push(` on a signal value, `window`/`document`.
- Pass runtime `warn unsupported style property` logs back to the Agent.
- Bundle the generated `.nsh/types` and let `nsh_docs` look up props by element.

Inference: a real on-device type check is out of reach, because `tsc` is a desktop binary ([`tooling.md` L64-L65](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/skills/nsh/references/tooling.md#L64-L65)).

## Open questions for #10

1. Can the vendored NSH docs be generated from the pinned NSH `website/` at build time, the way `llms.ts` does it? The MCP overview text is not in the repo.
2. How long should the Host run a Draft before `edit_app` returns, and which runtime signals go back to the Agent? Candidates are `setErrorListener` errors, `warn` logs and an unhandled rejection.
3. Is a regex lint enough, or is it worth shipping `.nsh/types` and checking props against the declarations?
4. An eval: a fixed set of Mini App edit requests, scored on edit-failure rate (`edits[]` vs `apply_patch`) and on silent wrong-API rate.
