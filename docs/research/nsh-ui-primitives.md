# NSH UI primitives for ChatGPT-grade chat and charts

Research for issue #3. Question: do NSH's UI primitives on Android cover a ChatGPT-grade chat and basic charts, and where are the gaps?

## Sources and pins

- **NSH** source and docs: [`longbridge/nsh@e7f83a9`](https://github.com/longbridge/nsh/tree/e7f83a901887636e0f6c17b1b2dbec3666a8ad97) (`main`, 2026-12-01, workspace version `0.7.2`). The pages on [nsh.dev/docs](https://nsh.dev/docs/) are built from `website/` in that repo, so every doc link below points at the pinned commit.
- **GPUI**: [`zed-industries/zed@e09d1f0`](https://github.com/zed-industries/zed/tree/e09d1f018fca98faff8e8eb3c8beddf9d29e2231/crates/gpui) (`main`, 2026-12-01).
- **GPUI Kit** (formerly `longbridge/gpui-component`, GitHub repo id 814684486): [`longbridge/gpui-kit@ae40691`](https://github.com/longbridge/gpui-kit/tree/ae40691abc68c01e8ccab83c1fc09fc98d1fdcb4).


**Verified** means I read it in the docs or source at the pinned commit. **Inference** means I reasoned from what I read but did not run it.

## Answer

Yes, with one real gap and one unproven area. NSH is no longer a primitives-only kit. Its `nsh/base` library ships components built for an AI chat, and they all compile into the Android runtime: a streaming-Markdown `TextView`, a bottom-anchored virtualized `List`, a keyboard-inset padding, selectable views that span messages, `Collapsible`/`Accordion`, and a full `Plot` chart kit drawn on a Canvas 2D API.

- **Gap:** none of the chat needs is missing outright. The weak spot is **performance on Android**. NSH publishes streaming and Markdown numbers for macOS and Linux only. The only Android number is for list scrolling on an emulator.
- **Charts:** fully covered, and richer than GPUI core offers.

## The Android backend's view set (verified)

The Android mounter makes one Android view per NSH element kind: [`Mounter.create`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/java/com/longbridge/nsh/Mounter.java#L881-L927).

| Kind | Android class | Backs |
|---|---|---|
| 1 | `TextBox` (`StaticLayout`) | `Text` |
| 2 | `ImageBox` | `Image` |
| 3 | `ScrollBox` (a `ScrollView`) | `Scroll`, `List` |
| 4 | `InputBox` (an `EditText` in a `FrameLayout`, [L27-L50](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/java/com/longbridge/nsh/InputBox.java#L27-L50)) | `Input` |
| 5, 6 | `StackBox`, `ScreenBox` | navigation stacks and screens |
| 7 | `ModalHost` | dialogs and sheets |
| 8 | `Box` (header item) | navigation header items |
| 12 | `WebBox` | `WebView` |
| 13 | `VideoBox` | `Video` |
| 14 | `CanvasBox` + `CanvasPainter` (`android.graphics.Canvas`) | `Canvas` and every `Plot` mark |
| 15 | `ComponentBox` | native components the host registers |
| other | `Box` | `View` |

Selection (`SelectableView.java`, `selectable_view.rs`), keyboard animation (`KeyboardAnimation.java`) and shaders (`shader.rs`) sit beside these. Everything else in `nsh/base` (`TextView`, `Plot`, `Collapsible`, `Accordion`, `Table`, `Editor`, ...) is Rust in `nsh-base`, composed from those kinds. It reaches Android because `nsh-platform-android`'s default features turn on `highlight`, `math`, `plot` and `editor`: [`Cargo.toml` L20](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/Cargo.toml#L20).

List virtualization does not run in Java. Row sizes, the render window, recycling and following the end are computed in Rust by [`nsh-core/src/core/list.rs`](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-core/src/core/list.rs), which applies its results to the Android `ScrollBox`.

## Chat needs vs NSH

| Need | NSH on Android | Status | Source |
|---|---|---|---|
| Multiline input that grows | `Input multiline` + `onContentSizeChange` fed back into the height, capped | Covered (about 5 lines of app code) | [forms-and-keyboard.md L644-L674](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/forms-and-keyboard.md#L644-L674) |
| IME / CJK composition | Native `EditText`; `onCompositionChange`; a controlled input never drops keystrokes (edit counts) | Covered | [forms-and-keyboard.md L125-L161](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/forms-and-keyboard.md#L125-L161) |
| Keyboard insets (composer rides the keyboard) | `paddingBottom: "env(keyboard-inset-height)"` animates with the keyboard; `keyboardFrame()` is reactive; scroll views get a keyboard inset on their own. The host activity needs `adjustResize` or no `windowSoftInputMode`, not `adjustPan` | Covered | [forms-and-keyboard.md L676-L813](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/forms-and-keyboard.md#L676-L813), [android.md L576-L577](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/android.md#L576-L577) |
| Long virtualized list | `List`: recycling, rows computed natively; "a list of a million items costs about as much as a list of thirty" | Covered | [lists.md L11](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/lists.md#L11) |
| Stick to bottom while streaming | `alignment="bottom"` stays at the end as a reply streams and lets go when the user scrolls up; or `maintainVisibleContentPosition={{autoscrollToBottomThreshold}}`; or `inverted`. `onLoadMoreAtStart` keeps position when older pages prepend | Covered, the docs call this out for chat | [lists.md L171-L173, L319-L520, L663-L725](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/lists.md#L319-L520) |
| Markdown rendering | `TextView` from `nsh/base`: headings, lists, task lists, quotes, alerts, tables, images, footnotes, disclosures; HTML input too | Covered | [text-view.md L8-L15](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/text-view.md#L8-L15) |
| Streaming Markdown | `options={{streaming: true}}` renders open syntax as if it were closed (no stray `**`). Finished blocks keep their views; each update re-parses only the block being written. Table rows append without remounting. `streamingCaret` | Covered | [text-view.md L288-L345](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/text-view.md#L288-L345) |
| Code blocks with highlighting | Built in (syntect, 50+ languages), highlighted on a background thread; copy action built in; `codeBlockActions` / `renderCodeBlock` let the app swap its own | Covered | [text-view.md L472-L522, L798-L832](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/text-view.md#L798-L832) |
| LaTeX | `$…$`, `$$…$$`, `\(…\)`, `\[…\]` typeset natively by RaTeX with the KaTeX fonts (about 230 kB), enabled in the Android default build; unreadable TeX shows as source; `renderMath` overrides | Covered | [text-view.md L566](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/text-view.md#L566), [nsh-base Cargo.toml L33-L36](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-base/Cargo.toml#L33-L36), [android Cargo.toml L20, L43](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/Cargo.toml#L20) |
| Tables | Markdown tables in `TextView`; `Table` / `DataTable` for app-built ones | Covered | [text-view.md L299-L300](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/text-view.md#L299-L300) |
| Selectable / copyable text | `userSelect: "text"` selects within one text; `<View selectable>` selects across texts, messages and `TextView`s and knows which `List` items the ends are in. Long press and the platform's handles on Android. `Clipboard` for a Copy button | Covered | [text.md L326-L340](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/text.md#L326-L340), [text-selection.md L8-L16, L124-L141, L233-L236](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/text-selection.md#L8-L16) |
| Collapsible sections | `Collapsible` and `Accordion` (springing height with `reveal`); `<details>` inside `TextView` | Covered | [collapsible.md](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/collapsible.md), [accordion.md](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/accordion.md), [text-view.md L279](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/text-view.md#L279) |
| Smooth incremental updates | Fine-grained signals; streamed chunk cost measured at **0.16–0.29 ms (macOS), 0.18–0.94 ms (Linux)**; the only Android number is list row rebind at 0.3–0.4 ms on an arm64 emulator | Covered on desktop; **unmeasured on Android** | [performance-report.md L22, L86-L89](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/performance-report.md#L86-L89) |

## Chart needs vs NSH

| Need | NSH on Android | Status | Source |
|---|---|---|---|
| Drawing primitive | `Canvas`: a subset of the HTML Canvas 2D API (paths, arcs, Béziers, `roundRect`, fill/stroke/clip, gradients, dashes, shadows, transforms, `fillText`/`measureText`, images, `Path2D` from SVG path data, `isPointInPath` hit tests). Recorded in Rust, replayed by `android.graphics.Canvas`. Any numeric argument can be an animated value that redraws per frame without re-recording. No pixel access (`getImageData`) and no `filter` | Covered | [canvas.md](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/canvas.md), [CanvasPainter.java](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/crates/nsh-platform-android/java/com/longbridge/nsh/CanvasPainter.java) |
| Bar / line / pie | `Plot` from `nsh/base/plot` with marks `Line`, `Area`, `Bar` (stacked, ranges), `Rule`, `Dot`, `Cell` (heatmap), `Grid`, `Pie`/`Arc` (donut), `RadialLine`, `Sankey`, `Treemap`; `PlotAxis`, `PlotLabel`; scales, tooltips, hover, keyboard, appear/update motion on the platform animator | Covered | [plot.md L8-L40, L1540+](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/plot.md#L1540) |
| Tooltip / touch | Hover and pointer hit tests run in Rust; the app supplies the tooltip content | Covered | [plot.md L131-L133](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/elements/plot.md#L131-L133) |

### Comparison with GPUI (verified)

GPUI core gives a `canvas(prepaint, paint)` element that only exposes the low-level window paint API ([`canvas.rs`](https://github.com/zed-industries/zed/blob/e09d1f018fca98faff8e8eb3c8beddf9d29e2231/crates/gpui/src/elements/canvas.rs#L8-L27)). That API offers `paint_quad`, `paint_path`, shadows, glyphs, SVGs and images ([`window.rs` L5249-L5935](https://github.com/zed-industries/zed/blob/e09d1f018fca98faff8e8eb3c8beddf9d29e2231/crates/gpui/src/window.rs#L5249)). Paths come from a lyon-based `PathBuilder` with fill/stroke, dashes, arcs and Béziers ([`path_builder.rs`](https://github.com/zed-industries/zed/blob/e09d1f018fca98faff8e8eb3c8beddf9d29e2231/crates/gpui/src/path_builder.rs)). GPUI core provides no chart, scale or axis types; text on a canvas means shaping a line with the text system and painting it. The chart kit lives one layer up, in GPUI Kit:

- `crates/base/src/plot`: scales (band, linear, ordinal, point), shapes (arc, area, bar, line, pie, radial line, sankey, stack), axis, grid, hover, label.
- `crates/component/src/chart`: area, bar, candlestick, line, pie, radar and sankey charts ([tree @ae40691](https://github.com/longbridge/gpui-kit/tree/ae40691abc68c01e8ccab83c1fc09fc98d1fdcb4/crates/base/src/plot)).

So a minimal chart kit is: **a path primitive with fill/stroke, text measurement and placement, scales (linear and band at least), axes and grid, a hover hit test, and a tooltip.** NSH's `Canvas` covers the primitive layer, and its `Plot` covers the whole kit. NSH's `Plot` has the same mark names and module shape as GPUI Kit's `plot` (both Longbridge). It is effectively that kit ported onto NSH's engine. That last point is inference from the matching structure; I did not diff the code.

## Gaps and workarounds

| Gap | Workaround inside NSH | Rough cost |
|---|---|---|
| Android performance of streaming `TextView` inside a `List` is unpublished | Prototype: a `List alignment="bottom"` of `TextView` rows, streaming a long reply with code, a table and math, on a mid-range physical device, with `nsh test --trace` | 1–2 days (a prototype ticket) |
| A custom code highlighter or math renderer (only if the built-ins disappoint) | `renderCodeBlock` / `renderMath`, or `CodeHighlighter` from a Rust nshm crate | Hours (TSX) to about a day (Rust crate) |
| Anything a Mini App needs that `nsh/base` lacks (e.g. a map) | A native component: register an Android `View` through `NshView.registerComponent` / `NshComponent`, or from the app's Rust crate | About a day per component, plus a Host release. Only the **Host** can ship it, so the **Agent** cannot add one |
| Canvas has no pixel read-back or `filter` | Precompute in Rust or the app, or use `Shader` | Rarely needed for charts |

Source for native components: [native-components.md L335-L403](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/native-components.md#L335-L403).

## Risks worth carrying (inference)

- NSH is pre-1.0 (`0.7.2`) and `main` moves daily; the chat components above are recent. Pin an NSH version in the **Host**, and read the backward-compatibility promise ([compatibility.md](https://github.com/longbridge/nsh/blob/e7f83a901887636e0f6c17b1b2dbec3666a8ad97/website/docs/compatibility.md)) before upgrading.
- Everything chat-shaped lives in `nsh/base`, which is behavior plus a default look. The ChatGPT feel (spacing, bubble styling, motion) is app styling work, not a framework gap.
