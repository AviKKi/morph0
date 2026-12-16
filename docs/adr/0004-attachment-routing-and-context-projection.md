# Attachments reach the model through a deterministic projection, never through the log

Attachments are kept as immutable originals in per-Conversation storage, and the Conversation log holds only their `AttachmentRef` ids, never their bytes. Each request's context is a projection recomputed every turn by a pure router with fixed budgets (spec §6.2): a manifest of every attachment, small text and CSV samples fenced as `untrusted="true"`, the current turn's images inline and references to them afterwards, and tool-result images in the request only, stored in the log as references. The model reads further through `inspect_attachment` and the file tools. We chose this so the same log always gives the same context, replay stays cheap, and nothing an attachment contains is silently lost or summarised away. Images are sent only where the endpoint is verified (`CODEX_IMAGE_SUPPORT` in `packages/turn-runner/src/models.ts`), not on the provider catalog's word; where they're not, the model is told truthfully that it can't view images. **Vision is on** since 2026-12-16: the opt-in live smoke (`pnpm verify:provider`, on emulator-5560, for `gpt-6-luna` and `gpt-6.2-sol` via `MORPH0_LIVE_MODEL`) recorded `LIVE_RESULT {"ok":true,"userImages":true,"toolResultNative":true,"toolResultUserMessage":true}`, so user images are sent and tool-result images go natively in `function_call_output`.

## Considered Options

- **Model-written summaries of attachments**: not deterministic, and they drop content silently.
- **Base64 in the log**: bloats the log and resends every image on every turn.
- **Trusting the provider catalog's claim of image input**: unverified for the Codex endpoint.

## Consequences

- When the history alone overflows the request budget, the turn fails with a `context_limit` error instead of dropping attachments.
