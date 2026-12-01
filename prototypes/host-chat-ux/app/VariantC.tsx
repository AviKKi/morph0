// PROTOTYPE (issue #9) Variant C: "Launcher home + omnibox".
// Home is a grid of Mini App cards with a persistent "Ask or build…" composer. Chat is a card that slides up over
// home; Conversations live behind the history button. A Mini App runs full screen with a dock; the chat button
// splits the screen (app above, chat below, swappable). Capability prompts are inline banners, not modals.
import { safeArea, Scroll, signal, Text, View } from "nsh";
import { Input, Sheet } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { Composer, type ChatActions, editing, ModelPickerBody, modelLabel, Thread } from "./chat";
import { APPS, CAP_INFO, CRASH_LOG } from "./data";
import { AccountBody, appById, CapSettingsBody, CrashPanel, DeviceLogin, MiniAppBody } from "./miniapps";
import type { ScreenId, Variant } from "./proto";
import {
  answerCap,
  appState,
  askAgentToFix,
  capPrompt,
  conversations,
  convTitle,
  currentConv,
  deleteConversation,
  demoDone,
  demoSignout,
  demoStreaming,
  discardDraft,
  keepDraft,
  msgsOf,
  newConversation,
  renameConversation,
  send,
  setCrashed,
  signedIn,
} from "./store";
import { AppGlyph, Badge, Btn, C, Icon, IconBtn, Row, SectionLabel } from "./ui";

const chatOpen = signal(false);
const historyOpen = signal(false);
const accountOpen = signal(false);
const infoApp = signal<string | null>(null);
const pickerOpen = signal(false);
const openApp = signal<{ id: string; version: "stable" | "draft" } | null>(null);
const split = signal(false);
const swapped = signal(false);
const splitConv = signal<string | null>(null);
const rowMenu = signal<string | null>(null);
const renaming = signal<string | null>(null);
const renameText = signal("");
const reauth = signal(false);

const actions: ChatActions = {
  openApp: (id, version) => {
    chatOpen.set(false);
    openApp.set({ id, version });
  },
  signInAgain: () => {
    reauth.set(true);
    signedIn.set(false);
  },
};

function ModelRow() {
  return (
    <View style={{ gap: 6 }}>
      <If when={pickerOpen()}>
        <View style={{ backgroundColor: C.bg, borderRadius: 20, borderWidth: 1, borderColor: C.line, padding: 12 }}>
          <ModelPickerBody compact />
        </View>
      </If>
      <View role="button" onPress={() => pickerOpen.update((o) => !o)} style={{ flexDirection: "row", alignSelf: "flex-start", alignItems: "center", gap: 4, paddingHorizontal: 10, height: 28, borderRadius: 14, backgroundColor: pickerOpen() ? C.accent : C.soft }}>
        <Icon name="spark" size={12} tint={pickerOpen() ? "#fff" : C.fg} />
        <Text style={{ fontSize: 12, fontWeight: "600", color: pickerOpen() ? "#fff" : C.fg }}>{modelLabel()}</Text>
        <Icon name={pickerOpen() ? "down" : "right"} size={12} tint={pickerOpen() ? "#fff" : C.muted} />
      </View>
    </View>
  );
}

function Home() {
  const draft = signal("");
  const go = () => {
    if (!draft().trim()) return;
    const id = newConversation();
    send(id, draft());
    draft.set("");
    chatOpen.set(true);
  };
  return (
    <View style={{ flex: 1, backgroundColor: "#f5f5f4" }}>
      <View style={{ paddingTop: safeArea().top + 4, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", height: 60 + safeArea().top }}>
        <View role="button" onPress={() => accountOpen.set(true)} style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: C.accent, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: "#fff", fontWeight: "700" }}>A</Text>
        </View>
        <View style={{ flex: 1 }} />
        <IconBtn name="history" label="Conversations" onPress={() => historyOpen.set(true)} bg={C.bg} />
      </View>
      <Scroll style={{ flex: 1 }}>
        <View style={{ paddingHorizontal: 16, paddingBottom: 16, gap: 14 }}>
          <Text style={{ fontSize: 28, fontWeight: "800", color: C.fg }}>Good evening, Avi</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
            <Each of={APPS}>
              {(a) => (
                <View
                  role="button"
                  onPress={() => openApp.set({ id: a().id, version: "stable" })}
                  onLongPress={() => infoApp.set(a().id)}
                  style={{ width: "47.5%", height: 150, borderRadius: 24, padding: 14, backgroundColor: a().color, justifyContent: "space-between" }}
                >
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start" }}>
                    <View style={{ width: 40, height: 40, borderRadius: 12, backgroundColor: "rgba(255,255,255,0.25)", alignItems: "center", justifyContent: "center" }}>
                      <Text style={{ color: "#fff", fontSize: 20, fontWeight: "800" }}>{a().glyph}</Text>
                    </View>
                    <If when={appState()[a().id]?.hasDraft}>
                      <View style={{ backgroundColor: "#fff", borderRadius: 10, paddingHorizontal: 8, height: 20, justifyContent: "center" }}>
                        <Text style={{ fontSize: 10, fontWeight: "800", color: C.draft }}>DRAFT</Text>
                      </View>
                    </If>
                  </View>
                  <View>
                    <Text style={{ color: "#fff", fontSize: 16, fontWeight: "700" }}>{a().name}</Text>
                    <Text style={{ color: "rgba(255,255,255,0.85)", fontSize: 13 }}>{a().stat}</Text>
                  </View>
                </View>
              )}
            </Each>
          </View>
          <Text style={{ fontSize: 13, fontWeight: "700", color: C.muted, marginTop: 4 }}>CONTINUE</Text>
          <Each of={conversations().slice(0, 2)} key={(c) => c.id}>
            {(c) => (
              <View role="button" onPress={() => { currentConv.set(c().id); chatOpen.set(true); }} style={{ flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: C.bg, borderRadius: 16, padding: 12 }}>
                <Icon name="chat" size={18} tint={C.muted} />
                <Text style={{ flex: 1, fontSize: 14, color: C.fg, numberOfLines: 1 }}>{c().title}</Text>
                <Text style={{ fontSize: 12, color: C.faint }}>{c().when}</Text>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
      <View style={{ paddingHorizontal: 12, paddingBottom: 8, paddingTop: 8, gap: 8, backgroundColor: "#f5f5f4" }}>
        <ModelRow />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 56, paddingLeft: 16, paddingRight: 6, borderRadius: 28, backgroundColor: C.bg, boxShadow: "0 4px 16px rgba(0,0,0,0.10)" }}>
          <Icon name="spark" size={20} tint={C.muted} />
          <Input value={draft()} onChange={({ value }) => draft.set(value)} onSubmit={go} placeholder="Ask or build…" style={{ flex: 1, fontSize: 16, color: C.fg }} />
          <View role="button" onPress={go} style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: draft().trim() ? C.accent : C.line, alignItems: "center", justifyContent: "center" }}>
            <Icon name="send" size={20} tint="#fff" weight={2.4} />
          </View>
        </View>
      </View>
    </View>
  );
}

/** Chat as a card over home. */
function ChatCard() {
  return (
    <Sheet open={chatOpen()} onOpenChange={(e) => chatOpen.set(e.open)} detents={["large"]} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 28, borderTopRightRadius: 28, marginTop: safeArea().top + 8 }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.3)" }}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8, height: 52, gap: 4 }}>
          <IconBtn name="down" label="Back to home" onPress={() => chatOpen.set(false)} />
          <Text style={{ flex: 1, fontSize: 16, fontWeight: "600", color: C.fg, numberOfLines: 1, textAlign: "center" }}>{convTitle(currentConv())}</Text>
          <IconBtn name="history" label="Conversations" onPress={() => historyOpen.set(true)} />
        </View>
        {chatOpen() ? <Thread conv={currentConv()} actions={actions} /> : null}
        <View style={{ paddingHorizontal: 10, paddingBottom: 10 + safeArea().bottom, gap: 6 }}>
          <ModelRow />
          {chatOpen() ? <Composer conv={currentConv()} placeholder="Ask or build…" /> : null}
        </View>
      </View>
    </Sheet>
  );
}

function History() {
  return (
    <Sheet open={historyOpen()} side="right" onOpenChange={(e) => historyOpen.set(e.open)} popupStyle={{ width: 360, backgroundColor: C.bg, paddingTop: safeArea().top }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.3)" }}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", height: 56, paddingHorizontal: 8 }}>
          <IconBtn name="back" label="Close" onPress={() => historyOpen.set(false)} />
          <Text style={{ flex: 1, fontSize: 18, fontWeight: "700", color: C.fg }}>Conversations</Text>
          <IconBtn name="edit" label="New" onPress={() => { newConversation(); historyOpen.set(false); chatOpen.set(true); }} />
        </View>
        <Scroll style={{ flex: 1 }}>
          <View style={{ paddingHorizontal: 8 }}>
            <Each of={conversations()} key={(c) => c.id}>
              {(c) => (
                <View style={{ borderRadius: 14, backgroundColor: rowMenu() === c().id ? C.soft : "transparent", marginBottom: 2 }}>
                  <Row onPress={() => { currentConv.set(c().id); historyOpen.set(false); chatOpen.set(true); }}>
                    <View style={{ flex: 1 }}>
                      <If when={renaming() === c().id} else={<Text style={{ fontSize: 15, color: C.fg, numberOfLines: 1 }}>{c().title}</Text>}>
                        <Input value={renameText()} onChange={({ value }) => renameText.set(value)} onSubmit={() => { renameConversation(c().id, renameText()); renaming.set(null); rowMenu.set(null); }} style={{ fontSize: 15, color: C.fg, borderBottomWidth: 2, borderColor: C.blue, paddingVertical: 2 }} />
                      </If>
                      <Text style={{ fontSize: 12, color: C.muted }}>{c().when}{c().appId ? " · " + appById(c().appId!).name : ""}</Text>
                    </View>
                    <IconBtn name="more" label="More" onPress={() => rowMenu.set(rowMenu() === c().id ? null : c().id)} />
                  </Row>
                  <If when={rowMenu() === c().id}>
                    <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 12, paddingBottom: 10 }}>
                      <Btn label="Rename" icon="edit" kind="secondary" small grow onPress={() => { renameText.set(c().title); renaming.set(c().id); }} />
                      <Btn label="Delete" icon="trash" kind="danger" small grow onPress={() => { deleteConversation(c().id); rowMenu.set(null); }} />
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </View>
    </Sheet>
  );
}

function CapBanner() {
  return (
    <If when={capPrompt()}>
      {(p) => (
        <View style={{ margin: 10, padding: 14, borderRadius: 18, backgroundColor: "#0f172a", gap: 10 }}>
          <View style={{ flexDirection: "row", gap: 10, alignItems: "center" }}>
            <Icon name="shield" size={20} tint="#facc15" />
            <Text style={{ flex: 1, color: "#fff", fontSize: 14, fontWeight: "600" }}>
              {appById(p().app).name} wants to {CAP_INFO[p().cap].ask} <Text style={{ color: "#94a3b8", fontFamily: "monospace", fontWeight: "400" }}>({p().cap})</Text>
            </Text>
          </View>
          <Text style={{ color: "#cbd5e1", fontSize: 13 }}>{CAP_INFO[p().cap].why}. Only this Mini App; change it any time from its info.</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <View role="button" onPress={() => answerCap("denied")} style={{ flex: 1, height: 38, borderRadius: 19, borderWidth: 1, borderColor: "#475569", alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: "#fff", fontWeight: "600" }}>Don't allow</Text>
            </View>
            <View role="button" onPress={() => answerCap("allowed")} style={{ flex: 1, height: 38, borderRadius: 19, backgroundColor: "#facc15", alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: "#000", fontWeight: "700" }}>Allow</Text>
            </View>
          </View>
        </View>
      )}
    </If>
  );
}

function AppRun() {
  const o = () => openApp()!;
  const a = () => appById(o().id);
  const isDraft = () => o().version === "draft" && appState()[o().id]?.hasDraft;
  const crashed = () => appState()[o().id]?.crashed;
  const ensureConv = () => {
    if (!splitConv()) splitConv.set(conversations().find((c) => c.appId === o().id)?.id ?? newConversation(o().id));
  };
  const appPane = () => (
    <View style={{ flex: 1, overflow: "hidden" }}>
      <If when={isDraft() && !crashed()}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: C.draft }}>
          <Text style={{ flex: 1, color: "#fff", fontSize: 13, fontWeight: "700" }}>DRAFT preview · not saved</Text>
          <View role="button" onPress={() => { discardDraft(o().id); openApp.set({ id: o().id, version: "stable" }); }} style={{ paddingHorizontal: 12, height: 30, borderRadius: 15, backgroundColor: "rgba(255,255,255,0.25)", justifyContent: "center" }}>
            <Text style={{ color: "#fff", fontWeight: "700", fontSize: 13 }}>Discard</Text>
          </View>
          <View role="button" onPress={() => { keepDraft(o().id); openApp.set({ id: o().id, version: "stable" }); }} style={{ paddingHorizontal: 14, height: 30, borderRadius: 15, backgroundColor: "#fff", justifyContent: "center" }}>
            <Text style={{ color: C.draft, fontWeight: "800", fontSize: 13 }}>Keep</Text>
          </View>
        </View>
      </If>
      <CapBanner />
      <If when={crashed()} else={<MiniAppBody id={o().id} version={isDraft() ? "draft" : "stable"} />}>
        <CrashPanel compact onAsk={() => { const c = askAgentToFix(o().id, CRASH_LOG); splitConv.set(c); split.set(true); }} onSecondary={() => { setCrashed(o().id, false); openApp.set({ id: o().id, version: "stable" }); }} />
      </If>
    </View>
  );
  const chatPane = () => (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      {splitConv() ? <Thread conv={splitConv()!} actions={actions} top={8} /> : null}
      <View style={{ paddingHorizontal: 8, paddingBottom: 6 }}>{splitConv() ? <Composer conv={splitConv()!} placeholder={`Change ${a().name}…`} /> : null}</View>
    </View>
  );
  const divider = () => (
    <View style={{ height: 34, flexDirection: "row", alignItems: "center", paddingHorizontal: 10, backgroundColor: "#e7e5e4", gap: 8 }}>
      <View style={{ width: 36, height: 4, borderRadius: 2, backgroundColor: C.faint }} />
      <Text style={{ flex: 1, fontSize: 12, fontWeight: "600", color: C.muted }}>Chat · {convTitle(splitConv() ?? "")}</Text>
      <View role="button" onPress={() => swapped.update((s) => !s)} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Icon name="swap" size={16} tint={C.fg} />
        <Text style={{ fontSize: 12, fontWeight: "600", color: C.fg }}>Swap</Text>
      </View>
      <IconBtn name="x" size={16} label="Close chat" onPress={() => split.set(false)} />
    </View>
  );
  return (
    <View style={{ flex: 1, backgroundColor: C.bg, paddingTop: safeArea().top }}>
      {split() ? (
        swapped() ? (
          <View style={{ flex: 1 }}>
            <View style={{ flex: 55 }}>{chatPane()}</View>
            {divider()}
            <View style={{ flex: 45 }}>{appPane()}</View>
          </View>
        ) : (
          <View style={{ flex: 1 }}>
            <View style={{ flex: 50 }}>{appPane()}</View>
            {divider()}
            <View style={{ flex: 50 }}>{chatPane()}</View>
          </View>
        )
      ) : (
        appPane()
      )}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 60, paddingHorizontal: 10, borderTopWidth: 1, borderColor: C.line, backgroundColor: "#fafaf9" }}>
        <IconBtn name="grid" label="Home" onPress={() => { openApp.set(null); split.set(false); }} />
        <View role="button" onPress={() => infoApp.set(o().id)} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
          <AppGlyph glyph={a().glyph} color={a().color} size={30} radius={9} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 14, fontWeight: "700", color: C.fg, numberOfLines: 1 }}>{a().name}</Text>
            <Text style={{ fontSize: 11, color: isDraft() ? C.draft : C.ok, fontWeight: "700", numberOfLines: 1 }}>{isDraft() ? "DRAFT" : "STABLE"} · info</Text>
          </View>
        </View>
        <If when={appState()[o().id]?.hasDraft}>
          <View role="button" onPress={() => openApp.set({ id: o().id, version: isDraft() ? "stable" : "draft" })} style={{ height: 36, paddingHorizontal: 10, borderRadius: 18, borderWidth: 1, borderColor: C.draft, justifyContent: "center" }}>
            <Text style={{ fontSize: 12, fontWeight: "700", color: C.draft }}>{isDraft() ? "Stable" : "Draft"}</Text>
          </View>
        </If>
        <View role="button" onPress={() => { ensureConv(); split.update((s) => !s); }} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 40, paddingHorizontal: 14, borderRadius: 20, backgroundColor: split() ? C.soft : C.accent }}>
          <Icon name={split() ? "x" : "split"} size={16} tint={split() ? C.fg : "#fff"} />
          <Text style={{ fontSize: 13, fontWeight: "700", color: split() ? C.fg : "#fff" }}>{split() ? "Close" : "Edit with chat"}</Text>
        </View>
      </View>
    </View>
  );
}

function VariantCView() {
  BackHandler.on("press", () => {
    if (split()) return split.set(false), true;
    if (openApp()) return openApp.set(null), true;
    return false;
  });
  return (
    <If when={signedIn()} else={<DeviceLogin reason={reauth() ? "ChatGPT signed you out mid-reply. Sign in again to continue; the reply resumes where it stopped." : undefined} onDone={() => { signedIn.set(true); reauth.set(false); }} />}>
      <View style={{ flex: 1 }}>
        {openApp() ? <AppRun /> : <Home />}
        <ChatCard />
        <History />
        <Sheet open={accountOpen()} onOpenChange={(e) => accountOpen.set(e.open)} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 12, paddingBottom: 20 + safeArea().bottom }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }}>
          <SectionLabel text="ACCOUNT" />
          <AccountBody onSignOut={() => { accountOpen.set(false); reauth.set(false); signedIn.set(false); }} />
          <SectionLabel text="MINI APPS · CAPABILITIES" />
          <Each of={APPS}>
            {(a) => (
              <Row onPress={() => { accountOpen.set(false); infoApp.set(a().id); }}>
                <AppGlyph glyph={a().glyph} color={a().color} size={28} radius={8} />
                <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>{a().name}</Text>
                <Icon name="right" size={16} tint={C.faint} />
              </Row>
            )}
          </Each>
          <Text style={{ fontSize: 12, color: C.muted, padding: 16 }}>Default model: {modelLabel()} (change it from the chip above any composer)</Text>
        </Sheet>
        <Sheet open={!!infoApp()} onOpenChange={(e) => !e.open && infoApp.set(null)} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingTop: 8, paddingBottom: 20 + safeArea().bottom }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }}>
          <If when={infoApp()}>
            {(id) => (
              <CapSettingsBody
                app={id()}
                extra={
                  <View style={{ flexDirection: "row", gap: 8, padding: 16 }}>
                    <Btn label="Edit with chat" icon="chat" small grow onPress={() => { infoApp.set(null); openApp.set({ id: id(), version: "stable" }); splitConv.set(null); setTimeout(() => { splitConv.set(newConversation(id())); split.set(true); }, 50); }} />
                    <Btn label="Delete" icon="trash" kind="danger" small grow />
                  </View>
                }
              />
            )}
          </If>
        </Sheet>
      </View>
    </If>
  );
}

function go(s: ScreenId) {
  chatOpen.set(false);
  historyOpen.set(false);
  accountOpen.set(false);
  infoApp.set(null);
  pickerOpen.set(false);
  openApp.set(null);
  split.set(false);
  swapped.set(false);
  splitConv.set(null);
  rowMenu.set(null);
  renaming.set(null);
  editing.set(null);
  reauth.set(false);
  currentConv.set("c1");
  switch (s) {
    case "login":
      signedIn.set(false);
      break;
    case "home":
    case "launcher":
      break;
    case "conversations":
      historyOpen.set(true);
      break;
    case "conv-actions":
      historyOpen.set(true);
      rowMenu.set("c3");
      renameText.set("Kotlin coroutines vs promises");
      renaming.set("c3");
      break;
    case "chat-streaming":
      demoStreaming("c1");
      chatOpen.set(true);
      break;
    case "chat-done":
      demoDone("c1", false);
      chatOpen.set(true);
      break;
    case "tool-diff":
      demoDone("c1", true);
      chatOpen.set(true);
      break;
    case "model-picker":
      demoDone("c1", false);
      chatOpen.set(true);
      pickerOpen.set(true);
      break;
    case "edit-resend": {
      demoDone("c1", false);
      const u = msgsOf("c1").find((m) => m.role === "user")!;
      editing.set({ conv: "c1", msgId: u.id, text: u.text });
      chatOpen.set(true);
      break;
    }
    case "signin-again":
      demoSignout("c1");
      chatOpen.set(true);
      break;
    case "miniapp":
      openApp.set({ id: "budget", version: "stable" });
      break;
    case "edit-with-chat":
      demoDone("c1", false);
      openApp.set({ id: "budget", version: "draft" });
      splitConv.set("c1");
      split.set(true);
      break;
    case "draft":
      openApp.set({ id: "budget", version: "draft" });
      break;
    case "crash":
      setCrashed("budget", true);
      openApp.set({ id: "budget", version: "draft" });
      break;
    case "capability-prompt":
      openApp.set({ id: "budget", version: "stable" });
      setTimeout(() => capPrompt.set({ app: "budget", cap: "sms.read" }), 300);
      break;
    case "capability-settings":
      infoApp.set("budget");
      break;
    case "settings":
      accountOpen.set(true);
      break;
  }
}

export const VariantC: Variant = { key: "C", name: "Launcher + omnibox", View: VariantCView, go };
