// PROTOTYPE (issue #9) Variant B: "Bottom tabs" (Chats / Apps / Settings).
// Chats tab is the Conversation list (Edit mode for rename/delete); chat is a pushed screen. Apps tab is a launcher
// grid. A Mini App is a pushed screen with a Stable|Draft switch; "Edit with chat" opens the chat as a bottom sheet
// over the running app, so the user sees the app while asking for changes.
import { safeArea, Scroll, signal, Text, View } from "nsh";
import { Input, Sheet } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { Composer, type ChatActions, editing, ModelPickerBody, modelLabel, Thread } from "./chat";
import { APPS, CRASH_LOG, MODELS } from "./data";
import { AccountBody, appById, CapPromptBody, CapSettingsBody, CrashPanel, DeviceLogin, MiniAppBody } from "./miniapps";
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
  effort,
  keepDraft,
  model,
  msgsOf,
  newConversation,
  renameConversation,
  setCrashed,
  signedIn,
} from "./store";
import { AppGlyph, Badge, Btn, C, Icon, IconBtn, Row, SectionLabel } from "./ui";

type Tab = "chats" | "apps" | "settings";
type Route = { name: "chat"; conv: string } | { name: "app"; appId: string } | { name: "caps"; appId: string };
const tab = signal<Tab>("chats");
const stack = signal<Route[]>([]);
const top = () => stack()[stack().length - 1];
const push = (r: Route) => stack.update((s) => [...s, r]);
const pop = () => stack.update((s) => s.slice(0, -1));
const editMode = signal(false);
const renamingId = signal<string | null>(null);
const renameText = signal("");
const modelOpen = signal(false);
const appMenu = signal<string | null>(null);
const version = signal<"stable" | "draft">("stable");
const chatSheet = signal<string | null>(null); // conv id shown in the sheet over a Mini App
const reauth = signal(false);

const actions: ChatActions = {
  openApp: (appId, v) => {
    chatSheet.set(null);
    version.set(v);
    push({ name: "app", appId });
  },
  signInAgain: () => {
    reauth.set(true);
    signedIn.set(false);
  },
};

function BigTitle(props: { title: string; right?: any }) {
  return (
    <View style={{ paddingTop: safeArea().top + 8, paddingHorizontal: 20, paddingBottom: 8, flexDirection: "row", alignItems: "flex-end" }}>
      <Text style={{ flex: 1, fontSize: 32, fontWeight: "800", color: C.fg }}>{props.title}</Text>
      {props.right}
    </View>
  );
}

function ChatsTab() {
  return (
    <View style={{ flex: 1 }}>
      <BigTitle
        title="Chats"
        right={
          <Text role="button" onPress={() => { editMode.update((e) => !e); renamingId.set(null); }} style={{ fontSize: 16, fontWeight: "600", color: C.blue, paddingBottom: 6 }}>
            {editMode() ? "Done" : "Edit"}
          </Text>
        }
      />
      <Scroll style={{ flex: 1 }}>
        <View style={{ paddingHorizontal: 8, paddingBottom: 90 }}>
          <Each of={conversations()} key={(c) => c.id}>
            {(c) => (
              <View style={{ flexDirection: "row", alignItems: "center", borderBottomWidth: 1, borderColor: C.soft }}>
                <View
                  role="button"
                  onPress={() => !editMode() && (currentConv.set(c().id), push({ name: "chat", conv: c().id }))}
                  style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 12 }}
                >
                  <If when={c().appId} else={<View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: C.soft, alignItems: "center", justifyContent: "center" }}><Icon name="chat" size={18} tint={C.muted} /></View>}>
                    {(id) => <AppGlyph glyph={appById(id()).glyph} color={appById(id()).color} size={40} radius={20} />}
                  </If>
                  <View style={{ flex: 1, gap: 2 }}>
                    <If when={renamingId() === c().id} else={<Text style={{ fontSize: 16, fontWeight: "600", color: C.fg, numberOfLines: 1 }}>{c().title}</Text>}>
                      <Input value={renameText()} onChange={({ value }) => renameText.set(value)} onSubmit={() => { renameConversation(c().id, renameText()); renamingId.set(null); }} style={{ fontSize: 16, borderBottomWidth: 2, borderColor: C.blue, paddingVertical: 2, color: C.fg }} />
                    </If>
                    <Text style={{ fontSize: 13, color: C.muted, numberOfLines: 1 }}>{c().appId ? appById(c().appId!).name + " · " : ""}{c().when}</Text>
                  </View>
                </View>
                <If when={editMode()}>
                  <View style={{ flexDirection: "row" }}>
                    <IconBtn name={renamingId() === c().id ? "check" : "edit"} label="Rename" onPress={() => { if (renamingId() === c().id) { renameConversation(c().id, renameText()); renamingId.set(null); } else { renameText.set(c().title); renamingId.set(c().id); } }} />
                    <IconBtn name="trash" label="Delete" tint={C.bad} onPress={() => deleteConversation(c().id)} />
                  </View>
                </If>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
      <View style={{ position: "absolute", right: 20, bottom: 16 }}>
        <View role="button" onPress={() => { const id = newConversation(); push({ name: "chat", conv: id }); }} style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 52, paddingHorizontal: 20, borderRadius: 16, backgroundColor: C.accent, boxShadow: "0 6px 18px rgba(0,0,0,0.25)" }}>
          <Icon name="plus" size={20} tint="#fff" />
          <Text style={{ color: "#fff", fontWeight: "700", fontSize: 15 }}>New chat</Text>
        </View>
      </View>
    </View>
  );
}

function AppsTab() {
  return (
    <View style={{ flex: 1 }}>
      <BigTitle title="Apps" />
      <Scroll style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", paddingHorizontal: 12, paddingTop: 8 }}>
          <Each of={APPS}>
            {(a) => (
              <View role="button" onPress={() => { version.set("stable"); push({ name: "app", appId: a().id }); }} onLongPress={() => appMenu.set(a().id)} style={{ width: "33.33%", alignItems: "center", gap: 8, paddingVertical: 14 }}>
                <View>
                  <AppGlyph glyph={a().glyph} color={a().color} size={68} />
                  <If when={appState()[a().id]?.hasDraft}>
                    <View style={{ position: "absolute", top: -4, right: -4, width: 18, height: 18, borderRadius: 9, backgroundColor: C.draft, borderWidth: 2, borderColor: "#fff" }} />
                  </If>
                </View>
                <Text style={{ fontSize: 13, color: C.fg, textAlign: "center" }}>{a().name}</Text>
              </View>
            )}
          </Each>
          <View role="button" onPress={() => { const id = newConversation(); push({ name: "chat", conv: id }); }} style={{ width: "33.33%", alignItems: "center", gap: 8, paddingVertical: 14 }}>
            <View style={{ width: 68, height: 68, borderRadius: 19, borderWidth: 2, borderStyle: "dashed", borderColor: C.faint, alignItems: "center", justifyContent: "center" }}>
              <Icon name="plus" size={28} tint={C.muted} />
            </View>
            <Text style={{ fontSize: 13, color: C.muted }}>New Mini App</Text>
          </View>
        </View>
        <Text style={{ fontSize: 12, color: C.faint, padding: 20 }}>Orange dot = a Draft is waiting. Long-press an app for options.</Text>
      </Scroll>
    </View>
  );
}

function SettingsTab() {
  return (
    <View style={{ flex: 1 }}>
      <BigTitle title="Settings" />
      <Scroll style={{ flex: 1 }}>
        <View style={{ paddingHorizontal: 8, gap: 2 }}>
          <SectionLabel text="ACCOUNT" />
          <AccountBody onSignOut={() => { reauth.set(false); signedIn.set(false); }} />
          <SectionLabel text="DEFAULT MODEL" />
          <Row onPress={() => modelOpen.set(true)}>
            <Icon name="spark" size={20} />
            <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>Model and effort</Text>
            <Text style={{ fontSize: 14, color: C.muted }}>{modelLabel()}</Text>
          </Row>
          <SectionLabel text="MINI APP CAPABILITIES" />
          <Each of={APPS}>
            {(a) => (
              <Row onPress={() => push({ name: "caps", appId: a().id })}>
                <AppGlyph glyph={a().glyph} color={a().color} size={32} radius={9} />
                <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>{a().name}</Text>
                <Text style={{ fontSize: 12, color: C.muted }}>{a().caps.join(", ")}</Text>
                <Icon name="right" size={16} tint={C.faint} />
              </Row>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}

function TabBar() {
  const item = (t: Tab, icon: any, label: string) => (
    <View role="button" onPress={() => tab.set(t)} style={{ flex: 1, alignItems: "center", gap: 3, paddingVertical: 8 }}>
      <View style={{ paddingHorizontal: 18, paddingVertical: 4, borderRadius: 14, backgroundColor: tab() === t ? "#e0e7ff" : "transparent" }}>
        <Icon name={icon} size={22} tint={tab() === t ? C.fg : C.muted} />
      </View>
      <Text style={{ fontSize: 12, fontWeight: tab() === t ? "700" : "500", color: tab() === t ? C.fg : C.muted }}>{label}</Text>
    </View>
  );
  return (
    <View style={{ flexDirection: "row", borderTopWidth: 1, borderColor: C.line, backgroundColor: "#fafafa" }}>
      {item("chats", "chat", "Chats")}
      {item("apps", "grid", "Apps")}
      {item("settings", "gear", "Settings")}
    </View>
  );
}

function ModelChip() {
  return (
    <View role="button" onPress={() => modelOpen.set(true)} style={{ flexDirection: "row", alignItems: "center", gap: 2, height: 32, marginBottom: 4, paddingHorizontal: 10, borderRadius: 16, backgroundColor: C.soft }}>
      <Text style={{ fontSize: 12, fontWeight: "600", color: C.fg }}>{(MODELS.find((m) => m.id === model())?.label ?? "").replace("GPT-", "")} · {effort()}</Text>
      <Icon name="down" size={12} tint={C.muted} />
    </View>
  );
}

function ChatPage(props: { conv: string }) {
  const linked = () => conversations().find((c) => c.id === props.conv)?.appId;
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <View style={{ paddingTop: safeArea().top, borderBottomWidth: 1, borderColor: C.line }}>
        <View style={{ height: 56, flexDirection: "row", alignItems: "center", paddingHorizontal: 4, gap: 4 }}>
          <IconBtn name="back" label="Back" onPress={pop} />
          <Text style={{ flex: 1, fontSize: 17, fontWeight: "600", color: C.fg, numberOfLines: 1 }}>{convTitle(props.conv)}</Text>
          <If when={linked()}>
            {(id) => (
              <View role="button" onPress={() => actions.openApp(id(), appState()[id()]?.hasDraft ? "draft" : "stable")} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 14, backgroundColor: C.soft, marginRight: 8 }}>
                <AppGlyph glyph={appById(id()).glyph} color={appById(id()).color} size={22} radius={6} />
                <Text style={{ fontSize: 12, fontWeight: "600", color: C.fg }}>Open</Text>
              </View>
            )}
          </If>
        </View>
      </View>
      <Thread conv={props.conv} actions={actions} empty={<View style={{ padding: 40, alignItems: "center" }}><Text style={{ color: C.muted }}>Ask anything, or describe a Mini App to build.</Text></View>} />
      <View style={{ paddingHorizontal: 10, paddingBottom: 8 }}>
        <Composer conv={props.conv} leading={<ModelChip />} flat />
      </View>
    </View>
  );
}

function AppPage(props: { appId: string }) {
  const a = () => appById(props.appId);
  const hasDraft = () => appState()[props.appId]?.hasDraft;
  const crashed = () => appState()[props.appId]?.crashed;
  const v = () => (hasDraft() ? version() : "stable");
  const openChat = () => {
    const c = conversations().find((x) => x.appId === props.appId)?.id ?? newConversation(props.appId);
    currentConv.set(c);
    chatSheet.set(c);
  };
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <View style={{ paddingTop: safeArea().top, borderBottomWidth: 1, borderColor: C.line }}>
        <View style={{ height: 56, flexDirection: "row", alignItems: "center", paddingHorizontal: 4, gap: 4 }}>
          <IconBtn name="back" label="Back" onPress={pop} />
          <Text style={{ flex: 1, fontSize: 17, fontWeight: "600", color: C.fg }}>{a().name}</Text>
          <IconBtn name="shield" label="Capabilities" onPress={() => push({ name: "caps", appId: props.appId })} />
          <View role="button" onPress={openChat} style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 36, paddingHorizontal: 12, borderRadius: 18, backgroundColor: C.accent, marginRight: 8 }}>
            <Icon name="chat" size={16} tint="#fff" />
            <Text style={{ color: "#fff", fontSize: 13, fontWeight: "700" }}>Edit with chat</Text>
          </View>
        </View>
        <If when={hasDraft()}>
          <View style={{ flexDirection: "row", marginHorizontal: 16, marginBottom: 10, backgroundColor: C.soft, borderRadius: 12, padding: 3 }}>
            <View role="button" onPress={() => version.set("stable")} style={{ flex: 1, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: v() === "stable" ? C.bg : "transparent" }}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: v() === "stable" ? C.ok : C.muted }}>Stable</Text>
            </View>
            <View role="button" onPress={() => version.set("draft")} style={{ flex: 1, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: v() === "draft" ? C.draft : "transparent" }}>
              <Text style={{ fontSize: 13, fontWeight: "600", color: v() === "draft" ? "#fff" : C.muted }}>Draft (from chat)</Text>
            </View>
          </View>
        </If>
      </View>
      <View style={{ flex: 1 }}>
        <If when={crashed() && v() === "draft"} else={<MiniAppBody id={props.appId} version={v()} />}>
          <CrashPanel onAsk={() => { const c = askAgentToFix(props.appId, CRASH_LOG); chatSheet.set(c); }} onSecondary={() => { setCrashed(props.appId, false); version.set("stable"); }} secondaryLabel="Switch to Stable" />
        </If>
      </View>
      <If when={hasDraft() && v() === "draft" && !crashed()}>
        <View style={{ flexDirection: "row", gap: 8, padding: 12, borderTopWidth: 1, borderColor: C.line, backgroundColor: C.draftBg }}>
          <Btn label="Discard Draft" kind="danger" grow onPress={() => { discardDraft(props.appId); version.set("stable"); }} />
          <Btn label="Keep as Stable" icon="check" grow onPress={() => { keepDraft(props.appId); version.set("stable"); }} />
        </View>
      </If>
      <Sheet open={!!chatSheet()} onOpenChange={(e) => !e.open && chatSheet.set(null)} footer={chatSheet() ? <Composer conv={chatSheet()!} placeholder={`Change ${a().name}…`} leading={<ModelChip />} flat /> : undefined} footerStyle={{ paddingHorizontal: 10, paddingTop: 6, paddingBottom: 10 + safeArea().bottom, backgroundColor: C.bg }} detents={[{ fraction: 0.6 }, "large"]} grabber grabberStyle={{ width: 40, height: 5, borderRadius: 3, backgroundColor: C.faint, alignSelf: "center", marginVertical: 8 }} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, boxShadow: "0 -6px 24px rgba(0,0,0,0.18)" }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.15)" }}>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingBottom: 6 }}>
            <AppGlyph glyph={a().glyph} color={a().color} size={22} radius={6} />
            <Text style={{ flex: 1, fontSize: 14, fontWeight: "600", color: C.fg }}>Chat about {a().name}</Text>
            <IconBtn name="x" label="Close" size={18} onPress={() => chatSheet.set(null)} />
          </View>
          {chatSheet() ? <Thread conv={chatSheet()!} actions={actions} empty={<View style={{ padding: 24 }}><Text style={{ color: C.muted }}>Describe the change. The app stays visible above; a Draft appears when the Agent compiles it.</Text></View>} /> : null}
        </View>
      </Sheet>
    </View>
  );
}

function CapsPage(props: { appId: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <View style={{ paddingTop: safeArea().top, borderBottomWidth: 1, borderColor: C.line }}>
        <View style={{ height: 56, flexDirection: "row", alignItems: "center", paddingHorizontal: 4, gap: 4 }}>
          <IconBtn name="back" label="Back" onPress={pop} />
          <Text style={{ flex: 1, fontSize: 17, fontWeight: "600", color: C.fg }}>Capabilities</Text>
        </View>
      </View>
      <Scroll style={{ flex: 1 }}>
        <CapSettingsBody app={props.appId} extra={<View style={{ padding: 16 }}><Btn label="Delete Mini App and its data" kind="danger" /></View>} />
      </Scroll>
    </View>
  );
}

function VariantBView() {
  BackHandler.on("press", () => {
    if (stack().length > 0) {
      pop();
      return true;
    }
    return false;
  });
  return (
    <If when={signedIn()} else={<DeviceLogin reason={reauth() ? "ChatGPT signed you out mid-reply. Sign in again to continue; the reply resumes where it stopped." : undefined} onDone={() => { signedIn.set(true); reauth.set(false); }} />}>
      <View style={{ flex: 1, backgroundColor: C.bg }}>
        {top() === undefined ? (
          <View style={{ flex: 1 }}>
            <View style={{ flex: 1 }}>{tab() === "chats" ? <ChatsTab /> : tab() === "apps" ? <AppsTab /> : <SettingsTab />}</View>
            <TabBar />
          </View>
        ) : top()!.name === "chat" ? (
          <ChatPage conv={(top() as any).conv} />
        ) : top()!.name === "app" ? (
          <AppPage appId={(top() as any).appId} />
        ) : (
          <CapsPage appId={(top() as any).appId} />
        )}
        <Sheet open={modelOpen()} onOpenChange={(e) => modelOpen.set(e.open)} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20, paddingBottom: 20 + safeArea().bottom }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }}>
          <ModelPickerBody onDone={() => modelOpen.set(false)} />
        </Sheet>
        <Sheet open={!!appMenu()} onOpenChange={(e) => !e.open && appMenu.set(null)} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 12, paddingBottom: 20 + safeArea().bottom }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }}>
          <If when={appMenu()}>
            {(id) => (
              <View>
                <Row>
                  <AppGlyph glyph={appById(id()).glyph} color={appById(id()).color} size={40} />
                  <Text style={{ fontSize: 17, fontWeight: "700", color: C.fg }}>{appById(id()).name}</Text>
                </Row>
                <Row onPress={() => { appMenu.set(null); version.set("stable"); push({ name: "app", appId: id() }); }}><Icon name="play" size={20} /><Text style={{ fontSize: 16, color: C.fg }}>Open</Text></Row>
                <Row onPress={() => { appMenu.set(null); const c = newConversation(id()); push({ name: "chat", conv: c }); }}><Icon name="chat" size={20} /><Text style={{ fontSize: 16, color: C.fg }}>Edit with chat</Text></Row>
                <Row onPress={() => { appMenu.set(null); push({ name: "caps", appId: id() }); }}><Icon name="shield" size={20} /><Text style={{ fontSize: 16, color: C.fg }}>Capabilities</Text></Row>
                <Row><Icon name="trash" size={20} tint={C.bad} /><Text style={{ fontSize: 16, color: C.bad }}>Delete</Text></Row>
              </View>
            )}
          </If>
        </Sheet>
        <Sheet open={!!capPrompt()} onOpenChange={(e) => !e.open && answerCap("ask")} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: 22, paddingBottom: 22 + safeArea().bottom }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.45)" }}>
          <If when={capPrompt()}>{(p) => <CapPromptBody app={p().app} cap={p().cap} onAnswer={answerCap} />}</If>
        </Sheet>
      </View>
    </If>
  );
}

function go(s: ScreenId) {
  stack.set([]);
  tab.set("chats");
  editMode.set(false);
  renamingId.set(null);
  modelOpen.set(false);
  appMenu.set(null);
  chatSheet.set(null);
  editing.set(null);
  reauth.set(false);
  version.set("stable");
  currentConv.set("c1");
  const chat = () => push({ name: "chat", conv: "c1" });
  switch (s) {
    case "login":
      signedIn.set(false);
      break;
    case "home":
    case "conversations":
      break;
    case "conv-actions":
      editMode.set(true);
      renameText.set("Kotlin coroutines vs promises");
      renamingId.set("c3");
      break;
    case "chat-streaming":
      demoStreaming("c1");
      chat();
      break;
    case "chat-done":
      demoDone("c1", false);
      chat();
      break;
    case "tool-diff":
      demoDone("c1", true);
      chat();
      break;
    case "model-picker":
      demoDone("c1", false);
      chat();
      modelOpen.set(true);
      break;
    case "edit-resend": {
      demoDone("c1", false);
      const u = msgsOf("c1").find((m) => m.role === "user")!;
      editing.set({ conv: "c1", msgId: u.id, text: u.text });
      chat();
      break;
    }
    case "signin-again":
      demoSignout("c1");
      chat();
      break;
    case "launcher":
      tab.set("apps");
      break;
    case "miniapp":
      push({ name: "app", appId: "budget" });
      break;
    case "edit-with-chat":
      push({ name: "app", appId: "budget" });
      setTimeout(() => { demoDone("c1", false); chatSheet.set("c1"); }, 200);
      break;
    case "draft":
      version.set("draft");
      push({ name: "app", appId: "budget" });
      break;
    case "crash":
      setCrashed("budget", true);
      version.set("draft");
      push({ name: "app", appId: "budget" });
      break;
    case "capability-prompt":
      push({ name: "app", appId: "budget" });
      setTimeout(() => capPrompt.set({ app: "budget", cap: "sms.read" }), 300);
      break;
    case "capability-settings":
      push({ name: "caps", appId: "budget" });
      break;
    case "settings":
      tab.set("settings");
      break;
  }
}

export const VariantB: Variant = { key: "B", name: "Bottom tabs", View: VariantBView, go };
