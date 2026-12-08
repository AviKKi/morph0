# Plan C3: artifacts (cards, preview, export/share, `list_artifacts`)

Spec: `spec.md` §6.4 (last paragraph), §3.3 (storage and lifetime), Gate C ("artifact refs", "generated artifact preview/export and reopening conversation", "user-controlled export"), §8.2 (`attachments-result` fixture).

**Order.** C2 is uncommitted while this was written: `AttachmentInspector.kt` is untracked, and `tools.ts`, `cards.ts`, `chat-state.ts`, `MainActivity.kt`, `host-calls.json` and `nsh.json` have C2 diffs. Implement C3 only after C2 is committed, then re-check the line numbers below. Citations for C2 files refer to the working tree on 2026-12-09.

---

## 0. Findings

### 0.1 Publishing path (A2, `3165544`)

- **Storage layout.** `WorkspaceScope.kt:26-30` and `:47-49` set the layout. `workspaces/<conv>/work` is `/workspace` when there is no `app`. `workspaces/<conv>/outputs` holds the kept outputs. `workspacesRoot` is `filesDir/workspaces` (`MainActivity.kt:151`), and scratch lives under `cacheDir/execution`.
- **Staging.** `ExecutionWorkspace.stage` (`ExecutionWorkspace.kt:121-180`) copies the kept outputs into the run's `/outputs` (`:163-168`) and records `outputsBefore` (path → sha256, `:172`). The quota check is at `:126-128`: `QUOTA - attachments - usage(work) - usage(keptOutputs)`.
- **Finish.** `finish` (`:184-192`) publishes only on success and only when the Draft committed or was unchanged (`:188`).
- **Publishing.** `publishOutputs` (`:320-352`):
  - It walks the staged `/outputs` with NOFOLLOW and rejects links and special files.
  - It mirrors deletions (`:327`).
  - It skips files whose sha256 has not changed (`:335`).
  - It writes each new or changed file to a `.part` file, then does an **ATOMIC_MOVE over the kept path** (`:337-345`). A replaced output is therefore a new inode, and the kept file is never modified in place.
  - It reports only `{path:"/outputs/…", sizeBytes}` (`:347`).
  - Limits are in `:423-424`: 25 MiB per file and 200 files.
- **Deleting a Conversation.** `ExecutionWorkspace.deleteConversation` deletes `workspaces/<conv>` (`:224-227`). It is reached through `execution.deleteConversation` (`ExecutionCalls.kt:238-249`), which is called from `ConversationStore.onDelete` (`host/services.ts:142`). The startup prune covers **attachments only** (`host/App.tsx:20`), so a workspace whose `onDelete` failed is never removed.
- **Contracts and schema.** `packages/contracts/src/execution.ts:23`: `OutputFile = { path; sizeBytes }`, and `ExecutionResult.outputs` is at `:36`. `host-calls.json:542-560`: `outputs` items have `additionalProperties:false` with only `path` and `sizeBytes`.
- **Agent tool.** In `packages/agent-tools/src/tools.ts`:
  - `pythonReport` adds "Output files for the user: …" (`:430`).
  - `pythonDetails` (`:436-445`) stores `outputs` in `details`. The comment there says a reopened Conversation rebuilds its card from `details`.
- **Card.** `cards.ts:225-260` `pythonCard` gives one line: "1 output (`report.csv`)" or "N outputs".

**Problem: `/outputs` is mutable.** A later run that rewrites or deletes `report.csv` changes what an older card points to. A card that refers to a path would show the wrong bytes when the Conversation is reopened. C3 therefore needs **immutable per-run artifact snapshots**, with the card referring to an artifact id (§1.1).

### 0.2 How cards persist and are rebuilt

- **Persistence.** The turn's messages, including `toolResult` with `details`, are appended verbatim (`turn-runner.ts:142`). Live `tool_end` carries `details` (`turn-runner.ts:159-161`).
- **Live rendering.** In `chat-state.ts`:
  - `tool_start` → `runningCard` (`:322-327`).
  - `tool_end` → `doneCard(name, args, event)` (`:329-336`).
  - At the turn's end, `reply.apps.set(appsOf(…))` (`:386`).
- **Rebuilding on reopen.** `openChat` → `createChat(deps, {meta, entries})` → `rowsOf(entries)` (`chat-state.ts:709-747`). For each `toolResult` it calls `doneCard(toolName, args, {details})` (`:730-734`). `replyRow` derives `apps` from the cards (`:665-685`).
- **UI.** In `Chat.tsx`, `Reply` renders `ToolLine`s (`:466`) and, once the reply is `done`, a `MiniAppCard` per `row.apps()` (`:470-472`). `MiniAppCard` (`:535-595`) is the pattern to copy: it fetches lazily in an `effect`, has a `gone` state, a busy guard, and a note on failure. Its `Image` takes a `data:` URL (`services.ts:148` reads `preview.txt`, which `NshMiniAppScreen.kt:250` writes as `data:image/png;base64,…`), so data URLs are the proven way to show an image in NSH.
- **Conclusion.** Artifact cards fit the same path. `doneCard` returns `artifacts` from `details.outputs`, `ReplyRow.artifacts` is derived like `apps`, and the Conversation log gets no new entry type.

### 0.3 C1 activity-result plumbing

- `ActivityDocumentPicker` (`AndroidAttachments.kt:32-69`) keeps `waiting: Map<Int, callback>` with request codes from `0x4100`. It calls `startActivityForResult` on the UI thread, maps `ActivityNotFoundException` to `done(null)`, and dispatches results in `onResult(code, resultCode, data)`.
- `MainActivity` creates it at `:145` and routes `onActivityResult` at `:259-261`: `if (!documents.onResult(...)) super...`.
- The host.call side is `registerAttachmentCalls` (`AttachmentCalls.kt:92-120`). It uses a `picking` AtomicBoolean so only one pick is open at a time, and it answers once the picker closes. TS calls it with `{ timeout: 0 }` (`services.ts:131-134`).
- **No androidx.** `app/build.gradle` has only nsh/runtime/bridge/tokenstore, and Custom Tabs is implemented by hand (`MainActivity.kt:300-310`). **FileProvider is not available**, so share needs a small custom `ContentProvider`. minSdk is 26 and targetSdk is 36.

### 0.4 Inspection that can be reused (C2, in flux)

- `AttachmentInspector.inspect` (`AttachmentInspector.kt:52-101`) resolves `ref → file`. It then dispatches on `kind` against `KINDS[mime]` (`:121-128`) to `TextPreview`, `CsvPreview` or `AttachmentRenderer.image/pdfPages`, which return JSON maps. Failures are `InspectFailure` maps.
- `registerAttachmentInspectCalls` (`:133-150`) runs on `attachmentRender`, one thread (`MainActivity.kt:52`).
- Everything after the file lookup depends only on `(File, mime, representation)`. Split that part out as `FileInspector.inspect(file, mime, representation)`; `AttachmentInspector` then delegates to it, and so does `ArtifactInspector`.
- In `tools.ts:282-298`, `inspect_attachment` resolves the ref through `attachments.list` and gates images on `vision`. Its `id` schema is `ATTACHMENT_ID` (`contracts/src/tools.ts:315`).
- `AttachmentTypes.kt:9-20` (`AttachmentKind`, mime, extensions) and `:74` (`sniff`) can be reused for an output's MIME type.

---

## 1. Design decisions

### 1.1 Artifacts are immutable snapshots, hard-linked

- **Where they are stored.** `workspaces/<conv>/artifacts/`, which sits beside `work/` and `outputs/` and is never mounted or scoped:
  - `<artId>` is the bytes. A hard link to the published output's inode, made just after the ATOMIC_MOVE; copied when linking fails (`Files.createLink` with a copy fallback, as `ExecutionWorkspace.kt:155-161` does for `/inputs`).
  - `<artId>.json` holds `{id, conversationId, name, path, mimeType, sizeBytes, sha256, runId, createdAt}`. It is written to `.part`, then renamed, **after** the bytes. A blob without its `.json` is an orphan that `recover()` removes.
- **Why the link is safe.** A later publish replaces the kept path through rename (a new inode), and a deletion unlinks only the `outputs/` name. Python only ever writes the staged copy. `run_command` is read-only.
- **Artifact id.** `art-<base36 time>-<base36 random>`, as `ATTACHMENT_ID` is built. In TS it is `ARTIFACT_ID = /^art-[a-z0-9]+-[a-z0-9]+$/` (≤ 40 characters).
- **What gets a snapshot.** Only files `publishOutputs` actually published, which means new or changed files. If a file is unchanged it gets no new artifact.
- **Quota.** Count artifact bytes whose sha256 is not among the current outputs' hashes. `stage` already hashes the kept outputs (`:172`). Move the quota check after that scan:
  `remaining = QUOTA - attachments - usage(work) - usage(outputs) - artifacts.extraBytes(conv, before.values)`.
  The 100 MiB per Conversation now covers superseded snapshots. The denial message adds "…or delete the Conversation".
- **Alternative rejected.** Cards that refer to `/outputs` paths, with a "changed since" sha check. That is simpler, but reopened history would lose its bytes, and export would hand over the wrong version.

### 1.2 The MIME type is decided in Kotlin at publish time (`ArtifactTypes`, pure JVM)

- **Mapping by extension.** Use the `AttachmentKind` mapping (csv, txt, md, json, png, jpg/jpeg, webp, pdf) plus a small table of extra types: `svg` → `image/svg+xml`, `html`/`htm` → `text/html`, `tsv` → `text/tab-separated-values`, `xml`, `zip`, `xlsx`, `docx`. Anything else is `application/octet-stream`.
- **Image and PDF check.** Image and PDF types must match their magic bytes (`AttachmentTypes.sniff`). A file that fails becomes `application/octet-stream`, so a `.png` holding HTML is never treated as an image.
- **What gets a preview.**

  | Type | Preview |
  |---|---|
  | PNG, JPEG, WebP | Decoded image |
  | PDF | Page 1 |
  | CSV | Rows |
  | text, markdown, JSON | Lines |
  | SVG, HTML, XML | Text lines only, **never rendered** |
  | Everything else | Metadata only |

### 1.3 Export and share are user-controlled. Nothing is ever opened.

- **Save (`artifacts.export`).** Opens `ACTION_CREATE_DOCUMENT` with `CATEGORY_OPENABLE`, `type = mime`, and `EXTRA_TITLE = name`. On `RESULT_OK` it stream-copies the blob to `contentResolver.openOutputStream(uri, "wt")`, falling back to `"w"`. It answers `{status:"saved"|"cancelled"|"failed", message?}`.
- **Share (`artifacts.share`).** Sends `ACTION_SEND` through `Intent.createChooser`:
  - `EXTRA_STREAM` is `content://${applicationId}.artifacts/<conv>/<artId>/<name>`, with `ClipData` set and `FLAG_GRANT_READ_URI_PERMISSION`.
  - **Share MIME allowlist:** `text/plain`, `text/csv`, `text/markdown`, `application/json`, `image/png`, `image/jpeg`, `image/webp`, `application/pdf`. Everything else, including HTML and SVG, is shared as `application/octet-stream`.
  - APK and DEX bytes (sniffed by the `PK…AndroidManifest`/`dex\n` magic, or a `.apk` name) are refused for share and can only be saved.
- **Never opened.** There is no `ACTION_VIEW` anywhere and no "Open" button. Nothing is launched without a tap, so there is no auto-launch.
- **Provider (`ArtifactProvider`).** A minimal `ContentProvider` without androidx:
  - Manifest: `exported="false"`, `grantUriPermissions="true"`, `authorities="${applicationId}.artifacts"`.
  - `openFile`: read-only only; any other mode throws `SecurityException`.
  - `query`: `OpenableColumns` only (`DISPLAY_NAME`, `SIZE`).
  - `getType`: the meta's MIME type.
  - Insert, update and delete throw.
  - The path is parsed by pure `ArtifactUris.parse`: two segments matched against the conversation-id regex and `ARTIFACT_ID`, with the name ignored. It is resolved through `ArtifactStore`.
  - A deleted Conversation gives `FileNotFoundException`. Grants end when the receiving activity does.

### 1.4 Cards

- **Shape.** One card per artifact, shown once the reply is `done`, as Mini App cards are. It shows:
  - the name;
  - "`text/csv · 1.2 KB`", using `formatFileSize` (`Chat.tsx:302`);
  - a lazily loaded preview;
  - **Save…** and **Share** buttons.
- **Duplicates in one reply.** The last artifact per `path` wins, so a script that rewrote `report.csv` twice shows one card. Earlier replies keep their own cards, which still show the old snapshot.
- **Legacy outputs.** Logs from A2 have `outputs` without `artifactId`. They still get the text line, but no card: there is no snapshot, and old logs are read unchanged (no migration write).
- **Missing artifacts.** When the artifact is gone (Conversation pruned, or the file removed), the card says "No longer available" and has no buttons.

### 1.5 Agent access

- **`list_artifacts` (included; small).** Paginated like `list_attachments`. For each artifact it gives `id`, `name`, `/outputs` path at publish, MIME type, size, the run, "current" (whether its sha still equals the file at that `/outputs` path), and representations.
- **`inspect_attachment` also accepts `art-` ids.** Its `id` pattern becomes `^(att|art)-…$`, and the description says "an attachment, or a generated file from list_artifacts". In TS, an `art-` id goes to `artifacts.inspect`, with the same `representationsOf(mime)` and the same vision gate. This adds no third tool and makes image outputs (charts) viewable on demand.
- **Python report.** `pythonReport` now names the artifact ids: "Output files (shown to the user as cards): /outputs/report.csv (art-…, text/csv, 1234 bytes)".
- **Instructions (§7).** One line: outputs appear as cards automatically; don't paste their contents into the reply; the user can save or share them.

---

## 2. Contracts (`packages/contracts`)

- **`src/artifacts.ts` (new; export it from `index.ts`):**

  ```ts
  ARTIFACT_ID
  ArtifactRef = { id; conversationId; name; path; mimeType; sizeBytes; sha256; runId; createdAt }
  ArtifactPreview =
    | { kind: "image"; image: EncodedImage }
    | { kind: "text"; lines: string[]; cut: boolean }
    | { kind: "csv"; columns: string[]; rows: string[][]; more: boolean }
    | { kind: "none" }
  ExportResult = { status: "saved" | "cancelled" | "failed"; message?: string }
  interface Artifacts {
    list(conv): Promise<ArtifactRef[]>
    preview(conv, id): Promise<ArtifactPreview | { gone: true }>
    inspect(conv, id, representation): Promise<InspectResult>
    export(conv, id): Promise<ExportResult>
    share(conv, id): Promise<{ status: "shared" | "refused" | "failed"; message?: string }>
    prune(keepConversations): Promise<number>
  }
  ```

  Preview limits:

  | Preview | Limit |
  |---|---|
  | Image thumbnail | Longest side ≤ 512 px, ≤ 96 KiB |
  | Text | ≤ 8 lines, ≤ 2 KiB |
  | CSV | Header plus ≤ 5 rows, ≤ 2 KiB |
- **`src/execution.ts:23`.** `OutputFile` becomes `{ path; sizeBytes; artifactId?; name?; mimeType?; sha256? }`. The new fields are optional so old logs still type-check.
- **`schemas/host-calls.json` plus examples.**
  - Extend the `outputs` item (`:546-560`) with the optional fields; `artifactId` uses the `ARTIFACT_ID` pattern.
  - Add `artifacts.list`, `artifacts.preview`, `artifacts.inspect`, `artifacts.export`, `artifacts.share` and `artifacts.prune`, each with a valid and an invalid example (unknown property, bad id, `../` in an id).
- **`host/nsh.json:26`.** Add `"artifacts.*"` to `capabilities.host`.
- **`src/tools.ts`.**
  - Add `list_artifacts: { offset?; limit? }` to the params map and `AGENT_TOOLS`.
  - Widen the `inspect_attachment.id` pattern to attachment or artifact ids, and update its description.
  - Update `contract/agent-tools.ts`, `fakes/agent-tools.ts` and `fakes/execution.ts` (outputs carry an `artifactId`).
  - Add `fakes/artifacts.ts`, an in-memory `Artifacts` with export and share outcomes the test can script.

## 3. Kotlin (`android/app`, package `dev.morph0.shell`)

1. **`ArtifactTypes.kt` (pure).** `classify(name, head): String` returns the MIME type. Also `previewKind(mime)`, `shareMime(mime, head, name): String?` (null means refused), and `KINDS` (representations by MIME type, shared with C2's table).
2. **`ArtifactStore.kt` (pure; root is `workspacesRoot`).**
   - `record(conv, runId, logicalPath, published: File, sha256): Map` (link, else copy, then the meta).
   - `list(conv)`, sorted by id.
   - `refOf(conv, id)`.
   - `fileOf(conv, id)`: a NOFOLLOW check that it is a regular file, through `FileAccess`.
   - `extraBytes(conv, currentShas)`.
   - `recover()`: deletes `.part` files and blobs without a meta, or metas without a blob.
   - `prune(keepConversations)`: deletes `workspaces/<x>` for each Conversation not in the list. It goes in `ExecutionWorkspace`, since it owns the tree.
   - Ids are validated before any path is built.
3. **`ExecutionWorkspace.kt`.**
   - Take `ArtifactStore`.
   - In `publishOutputs`, compute the sha once (`:335` already hashes), call `record` after the move, and add `artifactId`, `name`, `mimeType` and `sha256` to the published map (`:347`).
   - Move the quota check after the outputs scan and include `extraBytes` (§1.1).
   - `recover()` also runs `artifacts.recover()`.
   - If `record` fails, the output stays published without `artifactId` and the message says "not snapshotted". It never fails the run.
4. **`FileInspector.kt` (refactor C2).** `inspect(file, mime, representation)`, cut from `AttachmentInspector.kt:55-101`, plus `preview(file, mime)` for card thumbnails. `preview` uses `renderer.image(file, 512, 96 KiB, null)`, `renderer.pdfPages(file, [1], 512, 96 KiB)`, and `TextPreview` and `CsvPreview` with small limits. `AttachmentInspector` then delegates to it.
5. **`ArtifactCalls.kt`.**
   - `registerArtifactCalls(router, store, inspector, creator, sharer, render: Executor, copy: Executor)`.
   - `list`, `preview` and `inspect` run on `attachmentRender` (one thread, because of PdfRenderer).
   - `export`:
     - Validate the request.
     - Check that the artifact exists on `copy`.
     - Call `creator.create(name, mime) { sink -> … }` on the UI thread.
     - On a sink, copy on `copy`, which is `attachmentIo`.
     - Allow one export at a time (an AtomicBoolean, as `picking` does in `AttachmentCalls.kt:93`).
   - `share` builds a `ShareRequest(uri, mime, name)` and hands it to `sharer`.
   - `prune` runs on `io`.
   - Pure interfaces:
     - `DocumentCreator { create(name, mime, done: (OutputSink?) -> Unit) }`
     - `OutputSink { open(): OutputStream; delete() }`
     - `ArtifactSharer { share(ShareRequest): Boolean }`
6. **`AndroidArtifacts.kt`.**
   - `ActivityDocumentCreator(activity)` uses the picker's pattern (`AndroidAttachments.kt:32-69`) with request codes from `0x4200`. A failed copy calls `DocumentsContract.deleteDocument` so a half-written file isn't left behind (best effort).
   - `ActivityArtifactSharer` builds the chooser intent.
   - `ArtifactProvider` (§1.3) and `ArtifactUris`.
   - Logs carry ids, sizes and milliseconds only, never names or URIs.
7. **`MainActivity.kt`.**
   - Build `ArtifactStore(File(filesDir,"workspaces"))` and pass it to `ExecutionWorkspace` (`:151`).
   - Add `creator = ActivityDocumentCreator(this)`.
   - In `onActivityResult` (`:259-261`): `documents.onResult(...) || creator.onResult(...) || super`.
   - Register the calls after `registerExecutionCalls` (`:154`).
   - Add a debug fixture key `morph0-debug://artifacts-fixture` to the fixture list (`:81-88`).
8. **`AndroidManifest.xml`.** Add the provider element.

## 4. TS

- **`host/artifacts.ts`.** `createArtifacts(call, longCall)`. `export` and `share` use `longCall` (`{timeout: 0}`), because the user is in system UI. Add `artifacts?: Artifacts` to `Services` (`services.ts:18-35`), and call `artifacts.prune(ids)` next to the attachments prune in `App.tsx:20`.
- **`packages/agent-tools`.**
  - **`cards.ts`.** `ToolCard.artifacts?: ArtifactRef-lite[]` (`{id, name, path, mimeType, sizeBytes}`). `pythonCard` fills it from `d.outputs` entries that have an `artifactId`. Add cards for `list_artifacts` ("Listed N generated files"). For `inspect_attachment` with an `art-` id, use the name from `details`.
  - **`tools.ts`.**
    - Add `deps.artifacts?: Pick<Artifacts,"list"|"inspect">`.
    - Implement `list_artifacts`.
    - Route `inspect_attachment` for `art-` ids.
    - Update the `pythonReport` text (§1.5).
    - `pythonDetails` already passes `outputs` through.
  - **`instructions.ts`.** Add the line from §1.5.
  - **`host/agent.ts:31`.** Pass `artifacts: services.artifacts`.
- **`host/ui/chat-state.ts`.**
  - `ReplyRow.artifacts: Signal<readonly ArtifactCardRef[]>`.
  - `artifactsOf(cards)` takes the last artifact per path, in order of first appearance.
  - Set it in `replyRow` (`:665-678`) and at the turn's end beside `reply.apps.set` (`:386`).
  - Expose `chat.id()` for the card's calls. The id already exists.
- **`host/ui/Chat.tsx`.**
  - Add `ArtifactActions = { preview, export, share }` as an optional prop, beside `miniApps` (`:27-34`), wired in `HostUI.tsx`.
  - Add `ArtifactCard`, modelled on `MiniAppCard` (`:535-595`):
    - It loads `preview` once, in an `effect` with a request guard.
    - An image preview uses `<Image src={"data:image/jpeg;base64,"+data} style={{width:"100%",height:160,objectFit:"contain"}}>`.
    - A text or CSV preview uses mono `Text` lines, with CSV shown as a header and `·`-joined rows. Everything is NSH `Text`; no Markdown or HTML is ever rendered.
    - **Save…** is a `QuietButton`, and **Share** an icon button.
    - A busy guard and a note show "Saved", "Not saved" or "Couldn't save: …". Cancelling shows nothing.
    - testIDs: `artifact-card-<id>`, `artifact-preview-<id>`, `artifact-export-<id>`, `artifact-share-<id>`, `artifact-note-<id>`.
  - Render the cards in `Reply` after the Mini App cards (`:470-472`) when `phase()==="done"`.
- **Fixture.** `host/test/artifacts-preview-fixture.tsx` (spec §8.2 `attachments-result`): a seeded reply with CSV, PNG, MD and BIN artifacts, for screenshots.

## 5. Tests

### 5.1 TS (`pnpm -r test`, fakes only)

- **contracts.**
  - Schema examples for every `artifacts.*` call and the extended `outputs` item, including an old A2 result without the new fields, which must still validate.
  - `ARTIFACT_ID`.
  - The fakes.
- **agent-tools `cards.test.ts`.**
  - A `pythonCard` with two outputs that have `artifactId` gives `artifacts` and the same text line.
  - Legacy outputs give no `artifacts`.
  - A failed run has no artifacts.
  - The `list_artifacts` card.
- **agent-tools `tools.test.ts`.**
  - `list_artifacts` pages and its "current" flag.
  - `inspect_attachment` with `art-` uses `artifacts.inspect`, not `attachments`.
  - The image artifact gate when the model has no vision.
  - An unknown `art-` id is an error.
  - `pythonReport` names the ids.
  - `instructions.test.ts` checks the new line.
- **host `artifacts.test.ts`.** Call names and payloads; `export` and `share` go through `longCall`; results are passed through.
- **host `chat-state.test.ts`.**
  - The live `tool_end` of `execute_python` gives `reply.artifacts` at the turn's end.
  - **Reopen:** `rowsOf` over the logged entries gives the same artifacts.
  - The same path twice in one reply gives one card (the last).
  - Two replies keep separate cards.
  - A legacy log gives no cards and no throw.
  - Edit-and-resend (`cut`) drops the cut replies' cards.
- **host `Chat.test.tsx`.**
  - The card shows the name, "`text/csv · 1.2 KB`" and the CSV preview text.
  - An image preview is an `Image` with a `data:image/jpeg` src.
  - **Save…** calls `export` once; a double tap is ignored while it is busy.
  - "cancelled" shows no note, and "failed" shows the message.
  - **Share** calls `share`.
  - `gone` shows "No longer available" and no buttons.
  - No code path calls anything that opens the file.
- **host `App.test.tsx` and `services`.** The startup prune calls `artifacts.prune` with the Conversation ids.

### 5.2 Kotlin JVM (`./gradlew :app:testDebugUnitTest`)

- **`ArtifactTypesTest`.**
  - Extension to MIME type.
  - A `.png` with HTML bytes becomes octet-stream.
  - `.svg` and `.html` get a text preview kind.
  - `shareMime`: the allowlist, HTML shared as octet-stream, `.apk` and `PK…AndroidManifest` refused.
- **`ArtifactStoreTest`.**
  - `record` links: same inode where the filesystem supports it, with the copy path forced by a stub.
  - Replacing the kept output (as `publishOutputs` does) leaves the artifact's bytes unchanged.
  - The meta is written after the blob; `recover` removes orphans.
  - Bad and traversal ids are refused before any path is built.
  - A symlink planted at `artifacts/<id>` is refused by `fileOf`.
  - `extraBytes` counts only snapshots that were superseded.
  - `deleteConversation` and `prune` remove everything.
- **`ExecutionWorkspaceTest` (additions).**
  - The published map carries `artifactId`, `name`, `mimeType` and `sha256`.
  - An unchanged output gives no new artifact.
  - A failed, cancelled or Draft-conflict run gives no artifacts.
  - Two runs that write different `report.csv` give two artifacts with different sha256s, and the first one's bytes are intact.
  - Superseded snapshots count against the quota, so the run is `denied` at the limit.
  - A `record` failure is reported in the message and the output is still published.
- **`ArtifactCallsTest`** (fake `HostCallRouter`, `FakeRenderer` from `AttachmentInspectorTest`):
  - request validation;
  - `preview` limits for image, PDF page 1, text and CSV, and `none` for binary;
  - `inspect` reuses `FileInspector`, with the same failure codes as attachments;
  - `export` with a fake `DocumentCreator`:
    - cancel → `cancelled`;
    - success → sink bytes equal the blob;
    - an exception while writing → `failed` and `sink.delete()`;
    - a deleted Conversation or unknown id → `failed`, and the creator is never called;
    - a second export while one is open is rejected;
  - `share`: the URI form, the MIME type from `shareMime`, a refused APK.
- **`ArtifactUrisTest`.** `parse` accepts only `/<conv>/<art>/<anything>`, and rejects extra segments, encoded `..`, and bad ids.
- **`ManifestTest` (addition).** Exactly one provider; `exported=false`; `grantUriPermissions=true`; the authority ends with `.artifacts`.
- **`AttachmentInspectorTest`.** Unchanged, and green after the `FileInspector` refactor.

## 6. Device check: `scripts/e2e-artifacts.sh`

Modelled on `scripts/e2e-python.sh`: the same `lib.sh`, `as_app`, `screen`, `tap_id` and `wait_for` helpers, the scripted Agent through `files/store/test/codex-script.json`, arm64 only, and `--no-build`. It runs on emulator-5554, or on ZN4227H5VV when `adb devices` lists it.

1. **Turn 1: outputs and cards.** One `execute_python` call writes four files:
   - `/outputs/report.csv`: a header and 30 rows;
   - `/outputs/notes.md`;
   - `/outputs/chart.png`: a 64×48 PNG built in pure Python. The guest has no zlib, so it uses stored deflate blocks, `binascii.crc32` and a hand-written adler32;
   - `/outputs/blob.bin`.

   Then check:
   - Four `artifact-card-*` nodes.
   - The CSV card shows the header text, the MD card its first line, and the PNG card an `artifact-preview-*` image node.
   - The BIN card shows `application/octet-stream` and no preview.
   - On disk (`run-as`): `workspaces/<conv>/artifacts/` has 4 blobs plus 4 `.json` files, and each blob's sha256 matches its `outputs/` file. The `ls -i` inode is the same (a link).
2. **Turn 2: snapshots.** Rewrite `report.csv`. The new reply has one card. The turn-1 CSV card still shows the old header (scroll up). There are two CSV blobs with different sha256s.
3. **Agent access.** Steps `list_artifacts`, then `inspect_attachment {id: art-…, kind:"csv", rowCount:5}`. The logged tool result has the rows and no `base64,` (`grep -c` = 0).
4. **Reopen.** `am force-stop`, relaunch, open the Conversation from history. All five cards are back and their previews load. Log the preview latency (logcat `perf artifact preview … ms`).
5. **Save.**
   - Tap `artifact-export-<csv>`. DocumentsUI appears (`com.android.documentsui`).
   - Tap Save (the `text` is "Save" or "SAVE"; the script tries both).
   - `artifact-note` says Saved. The saved file is found with `adb shell content query --uri content://media/external/file --where "_display_name='report.csv'"` or `ls /sdcard/Download/report*.csv`, and its sha256 equals the snapshot's.
   - Repeat and press Back: nothing is saved, and there is no note.
6. **Share.**
   - Tap `artifact-share-<png>`. The chooser is shown (`android:id/resolver_list` or `chooser`).
   - `dumpsys activity activities` shows `act=android.intent.action.SEND`, an `EXTRA_STREAM` `content://dev.morph0.artifacts/…` and `flg` including `0x1` (grant read).
   - `adb shell content read --uri content://dev.morph0.artifacts/<conv>/<art>/chart.png` must **fail**, because the provider is not exported.
   - Back out.
7. **Never opened.** Across the run, `logcat -b events` / `ActivityTaskManager` show no `START … act=android.intent.action.VIEW` with an artifact URI, and no Activity other than DocumentsUI and the chooser was started by `dev.morph0`.
8. **Delete.** Delete the Conversation from history:
   - `workspaces/<conv>` is gone.
   - A pre-captured share URI now fails, checked through a debug-only call or simply by the directory being absent.
   - `files/store/conversations` has no log for it.
9. **Health.** No ANR or crash; the UI responds during a 2-page PDF preview (reuse C2's timing pattern).

For screenshots, `morph0-debug://artifacts-fixture` (§3 step 7, §4) launches the seeded card set.

## 7. Order of work

1. Wait for C2 to be committed, then rebase the citations.
2. Contracts and schema: `artifacts.ts`, the extended `OutputFile`, and the host-call schemas and examples.
3. Kotlin: `ArtifactTypes` → `ArtifactStore` → `ExecutionWorkspace` hook and quota → `FileInspector` refactor → `ArtifactCalls`. Write the JVM tests alongside each step.
4. Kotlin Android: the creator, sharer and provider, the manifest, and `MainActivity` wiring.
5. TS: `host/artifacts.ts`, the services and prune, the cards, `list_artifacts` and `inspect_attachment` routing, chat-state, `Chat.tsx`, instructions, and the fixture.
6. Run every check in HANDOFF "Checks", then `scripts/e2e-artifacts.sh`.

## 8. Open questions for the user

1. **Truncate / regenerate.** Snapshots from cut replies stay until the Conversation is deleted, and they count toward its quota. Should `cut()` call `artifacts.pruneUnreferenced(conv, keepIds)`? It is cheap to add, but it is a second delete path.
2. **Share's MIME allowlist and the APK refusal (§1.3).** Is it acceptable to share HTML and SVG only as `application/octet-stream`?
3. **Cards for legacy A2 outputs.** Show a metadata-only card ("saved before artifacts", no buttons), or none as planned?
4. **When cards appear.** Show the card at `tool_end` instead of at the reply's end? Mini App cards wait for `done`; this plan matches them.
