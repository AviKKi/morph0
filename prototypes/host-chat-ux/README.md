# PROTOTYPE: Host and chat UX (issue #9)

Throwaway UI prototype for [#9 Host and chat UX](https://github.com/AviKKi/morph0/issues/9). Lives only on branch
`prototype/host-chat-ux`; never merged. **All data is fake and in memory**: no Agent, no network, no persistence.
Streaming is a timer replaying a scripted reply.

Question: how should the Host look and behave? Three structurally different navigation + chat layouts, one NSH TSX
app, switchable with the floating yellow pill at the bottom (‹ label ›). Tap the label for the screens menu.

| Key | Variant | Shape |
|---|---|---|
| A | Chat + drawer | Chat is home. Left drawer: Mini Apps, then Conversations (long-press: rename/delete), account. Model picker drops from the title. Mini App opens full screen with a floating *Edit with chat*; Draft = amber header + Discard / Back to chat / Keep bar; capability prompt = dialog. |
| B | Bottom tabs | Chats / Apps / Settings. Chats tab is the list (Edit mode: rename/delete inline); chat is a pushed page with a model chip in the composer. Apps is a launcher grid (long-press: actions). Mini App page has *Edit with chat* opening the chat as a sheet over the running app, and a Stable \| Draft switch with Keep / Discard; capability prompt = bottom sheet. |
| C | Launcher + omnibox | Home is Mini App cards + an "Ask or build…" composer; chat is a card sliding over home; Conversations behind a history button (⋯ per row). Mini App runs full screen with a dock; *Edit with chat* splits app / chat (swappable). Draft = inline amber strip with Discard / Keep; capability prompt = inline banner, not modal. |

Screens every variant reaches: see [`screens/index.md`](screens/index.md).

## Run

```sh
ANDROID_SERIAL=emulator-5556 prototypes/host-chat-ux/run.sh          # build TSX on the Mac, build APK, install, launch (variant A)
prototypes/host-chat-ux/run.sh C miniapp                              # launch straight into a variant/screen
prototypes/host-chat-ux/shoot.sh                                      # re-take every screenshot into screens/
prototypes/host-chat-ux/run-macos.sh                                  # same TSX in NSH's macOS dev host (phone-sized window, hot reload)
```

`run.sh` downloads the NSH v0.7.2 CLI (`.tools/`, gitignored) and `nsh.aar` v0.7.2 if missing. The TSX is bundled on
the Mac with `nsh build` and loaded by a stock `NshView.loadBundleFile`, so the APK needs **no on-device compiler**.
Jump from adb: `adb shell am start -n dev.morph0.proto.hostchat/.MainActivity --es variant B --es screen draft`.

## Layout

```
app/            the NSH TSX app (nsh.json, App.tsx = switcher + screens menu)
  VariantA.tsx  VariantB.tsx  VariantC.tsx   one file per variant: navigation + screen layouts (not shared)
  chat.tsx      shared leaf widgets: Thread (bottom-anchored List), parts (thinking, markdown, tool card + DiffView,
                Mini App card, sign-in-again card), Composer (send/stop, edit-and-resend), ModelPickerBody
  miniapps.tsx  shared leaf content: fake Budget Tracker (list + Plot chart in the Draft), crash panel, Capability
                prompt/settings bodies, device-code login, account
  store.ts      fake state + the scripted streaming engine; data.ts the fake data; ui.tsx icons/buttons
android/        a copy of spikes/nsh-android's Gradle shell: one full-screen NshView, intent -> `proto.go` for jumps
```

## Simplifications (on purpose)

- The Mini App renders **inside the Host's own JS VM** here. In the real Host it is a separate `NshView` (spike #6),
  which matters for B and C: see the comment on #9.
- No real compile, no real Draft; "crash" is a canned log.
