// PROTOTYPE (issue #9) Variant A: "Chat-first + drawer" (ChatGPT-style).
// Chat is home. A left drawer holds Mini Apps (top) and Conversations. A Mini App opens full screen with a
// floating "Edit with chat" button; a Draft shows a banner and a Keep/Discard bar.
import { safeArea, Scroll, signal, Text, View } from "nsh";
import { Dialog, Input, Sheet } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import { Composer, type ChatActions, editing, ModelPickerBody, modelLabel, Thread } from "./chat";
import { APPS } from "./data";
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
  keepDraft,
  msgsOf,
  newConversation,
  renameConversation,
  setCrashed,
  signedIn,
} from "./store";
import { AppGlyph, Badge, Btn, C, Icon, IconBtn, Row, SectionLabel } from "./ui";
import { CRASH_LOG } from "./data";

type Route = { name: "chat" } | { name: "app"; appId: string; version: "stable" | "draft" } | { name: "caps"; appId: string } | { name: "settings" } | { name: "apps" };
const stack = signal<Route[]>([{ name: "chat" }]);
const top = () => stack()[stack().length - 1];
const push = (r: Route) => stack.update((s) => [...s, r]);
const pop = () => stack.update((s) => (s.length > 1 ? s.slice(0, -1) : s));
const drawer = signal(false);
const modelOpen = signal(false);
const convMenu = signal<string | null>(null);
const renaming = signal<string | null>(null);
const renameText = signal("");
const appContext = signal<string | null>(null);
const reauth = signal(false);

const actions: ChatActions = {
  openApp: (appId, version) => push({ name: "app", appId, version }),
  signInAgain: () => {
    reauth.set(true);
    signedIn.set(false);
  },
};

function Header(props: { title: string; onBack?: () => void; right?: any }) {
  return (
    <View style={{ paddingTop: safeArea().top, backgroundColor: C.bg, borderBottomWidth: 1, borderColor: C.line }}>
      <View style={{ height: 56, flexDirection: "row", alignItems: "center", paddingHorizontal: 6, gap: 4 }}>
        <IconBtn name="back" label="Back" onPress={props.onBack ?? pop} />
        <Text style={{ flex: 1, fontSize: 18, fontWeight: "600", color: C.fg }}>{props.title}</Text>
        {props.right}
      </View>
    </View>
  );
}

function ChatScreen() {
  const conv = () => currentConv();
  const empty = (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14, padding: 24, minHeight: 420 }}>
      <Text style={{ fontSize: 24, fontWeight: "700", color: C.fg }}>What should we build?</Text>
      <View style={{ gap: 8, alignSelf: "stretch" }}>
        <Each of={["Build me a budget tracker", "A step counter that resets at midnight", "Explain this error message"]}>
          {(s) => (
            <View style={{ borderWidth: 1, borderColor: C.line, borderRadius: 14, padding: 12 }}>
              <Text style={{ color: C.fg, fontSize: 14 }}>{s()}</Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <View style={{ paddingTop: safeArea().top }}>
        <View style={{ height: 56, flexDirection: "row", alignItems: "center", paddingHorizontal: 6 }}>
          <IconBtn name="menu" label="Conversations and Mini Apps" onPress={() => drawer.set(true)} />
          <View role="button" onPress={() => modelOpen.set(true)} style={{ flex: 1, alignItems: "center" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16 }}>
              <Text style={{ fontSize: 16, fontWeight: "600", color: C.fg }}>{modelLabel()}</Text>
              <Icon name="down" size={16} tint={C.muted} />
            </View>
            <Text style={{ fontSize: 11, color: C.muted, numberOfLines: 1 }}>
              {convTitle(conv())}
            </Text>
          </View>
          <IconBtn name="edit" label="New chat" onPress={() => { appContext.set(null); newConversation(); }} />
        </View>
      </View>
      {conv() ? <Thread conv={conv()} actions={actions} empty={empty} /> : null}
      <View style={{ paddingHorizontal: 10, paddingBottom: 8, paddingTop: 4, gap: 6 }}>
        <If when={appContext()}>
          {(id) => (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start", backgroundColor: C.soft, borderRadius: 14, paddingLeft: 4, paddingRight: 10, paddingVertical: 4 }}>
              <AppGlyph glyph={appById(id()).glyph} color={appById(id()).color} size={22} />
              <Text style={{ fontSize: 12, color: C.fg }}>Editing {appById(id()).name}</Text>
              <Icon name="x" size={12} tint={C.muted} />
            </View>
          )}
        </If>
        {conv() ? <Composer conv={conv()} placeholder={appContext() ? "Describe the change…" : "Message"} leading={<IconBtn name="plus" label="Attach" />} /> : null}
      </View>
    </View>
  );
}

function Drawer() {
  const groups = () => {
    const g: Record<string, typeof conversations extends () => infer T ? T : never> = {} as any;
    for (const c of conversations()) (g[c.when] ??= [] as any).push(c);
    return Object.entries(g);
  };
  return (
    <Sheet open={drawer()} side="left" onOpenChange={(e) => drawer.set(e.open)} popupStyle={{ width: 312, backgroundColor: C.bg, paddingTop: safeArea().top }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }}>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16, height: 56, gap: 8 }}>
          <Text style={{ flex: 1, fontSize: 20, fontWeight: "800", color: C.fg }}>Morph0</Text>
          <IconBtn name="search" label="Search" />
        </View>
        <Scroll style={{ flex: 1 }}>
          <View style={{ paddingHorizontal: 8, paddingBottom: 12 }}>
            <Row onPress={() => { drawer.set(false); appContext.set(null); newConversation(); }}>
              <Icon name="edit" size={20} />
              <Text style={{ fontSize: 15, fontWeight: "600", color: C.fg }}>New chat</Text>
            </Row>
            <SectionLabel text="MINI APPS" />
            <Each of={APPS.slice(0, 3)}>
              {(a) => (
                <Row onPress={() => { drawer.set(false); push({ name: "app", appId: a().id, version: "stable" }); }}>
                  <AppGlyph glyph={a().glyph} color={a().color} size={28} radius={8} />
                  <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>{a().name}</Text>
                  <If when={appState()[a().id]?.hasDraft}>
                    <Badge label="DRAFT" tone="draft" />
                  </If>
                </Row>
              )}
            </Each>
            <Row onPress={() => { drawer.set(false); push({ name: "apps" }); }}>
              <Icon name="grid" size={20} tint={C.muted} />
              <Text style={{ fontSize: 15, color: C.muted }}>All Mini Apps ({APPS.length})</Text>
            </Row>
            <Each of={groups()} key={(g) => g[0]}>
              {(g) => (
                <View>
                  <SectionLabel text={g()[0].toUpperCase()} />
                  <Each of={g()[1]} key={(c) => c.id}>
                    {(c) => (
                      <Row selected={currentConv() === c().id} onPress={() => { drawer.set(false); appContext.set(null); currentConv.set(c().id); stack.set([{ name: "chat" }]); }} onLongPress={() => convMenu.set(c().id)}>
                        <Text style={{ flex: 1, fontSize: 15, color: C.fg, numberOfLines: 1 }}>
                          {c().title}
                        </Text>
                        <If when={c().appId}>
                          {(id) => <AppGlyph glyph={appById(id()).glyph} color={appById(id()).color} size={18} radius={5} />}
                        </If>
                      </Row>
                    )}
                  </Each>
                </View>
              )}
            </Each>
            <Text style={{ fontSize: 11, color: C.faint, padding: 16 }}>Long-press a Conversation to rename or delete it.</Text>
          </View>
        </Scroll>
        <View style={{ borderTopWidth: 1, borderColor: C.line, padding: 8 }}>
          <Row onPress={() => { drawer.set(false); push({ name: "settings" }); }}>
            <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: C.accent, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: "#fff", fontWeight: "700" }}>A</Text>
            </View>
            <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>avi@example.com</Text>
            <Icon name="gear" size={20} tint={C.muted} />
          </Row>
        </View>
      </View>
    </Sheet>
  );
}

function ConvActions() {
  return (
    <>
      <Sheet open={!!convMenu()} onOpenChange={(e) => !e.open && convMenu.set(null)} popupStyle={{ backgroundColor: C.bg, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 12, paddingBottom: 24 + safeArea().bottom }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }}>
        <Text style={{ fontSize: 14, color: C.muted, padding: 12, numberOfLines: 1 }}>
          {convMenu() ? convTitle(convMenu()!) : ""}
        </Text>
        <Row onPress={() => { const id = convMenu()!; renameText.set(convTitle(id)); convMenu.set(null); renaming.set(id); }}>
          <Icon name="edit" size={20} />
          <Text style={{ fontSize: 16, color: C.fg }}>Rename</Text>
        </Row>
        <Row onPress={() => { deleteConversation(convMenu()!); convMenu.set(null); }}>
          <Icon name="trash" size={20} tint={C.bad} />
          <Text style={{ fontSize: 16, color: C.bad }}>Delete</Text>
        </Row>
      </Sheet>
      <Dialog open={!!renaming()} onOpenChange={(e) => !e.open && renaming.set(null)} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }} style={{ margin: "auto", width: 320, backgroundColor: C.bg, borderRadius: 20, padding: 20, gap: 14 }}>
        <Text style={{ fontSize: 18, fontWeight: "700", color: C.fg }}>Rename Conversation</Text>
        <Input value={renameText()} onChange={({ value }) => renameText.set(value)} style={{ borderWidth: 1, borderColor: C.line, borderRadius: 12, padding: 12, fontSize: 16, color: C.fg }} />
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Btn label="Cancel" kind="ghost" small onPress={() => renaming.set(null)} />
          <Btn label="Save" small onPress={() => { renameConversation(renaming()!, renameText()); renaming.set(null); }} />
        </View>
      </Dialog>
    </>
  );
}

function AppScreen(props: { appId: string; version: "stable" | "draft" }) {
  const isDraft = () => props.version === "draft" && appState()[props.appId]?.hasDraft;
  const crashed = () => appState()[props.appId]?.crashed;
  const app = () => appById(props.appId);
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <View style={{ paddingTop: safeArea().top, backgroundColor: isDraft() ? C.draftBg : C.bg, borderBottomWidth: 1, borderColor: isDraft() ? C.draft : C.line }}>
        <View style={{ height: 52, flexDirection: "row", alignItems: "center", paddingHorizontal: 6, gap: 6 }}>
          <IconBtn name="back" label="Back" onPress={pop} />
          <AppGlyph glyph={app().glyph} color={app().color} size={26} radius={7} />
          <Text style={{ flex: 1, fontSize: 17, fontWeight: "600", color: C.fg }}>{app().name}</Text>
          <Badge label={isDraft() ? "DRAFT" : "STABLE"} tone={isDraft() ? "draft" : "stable"} />
          <IconBtn name="gear" label="App settings" onPress={() => push({ name: "caps", appId: props.appId })} />
        </View>
        <If when={isDraft()}>
          <Text style={{ fontSize: 12, color: C.fg, paddingHorizontal: 16, paddingBottom: 8 }}>Previewing the Agent's Draft. Your Stable app and data are unchanged until you Keep it.</Text>
        </If>
      </View>
      <View style={{ flex: 1 }}>
        <If when={crashed()} else={<MiniAppBody id={props.appId} version={isDraft() ? "draft" : "stable"} />}>
          <CrashPanel onAsk={() => { const c = askAgentToFix(props.appId, CRASH_LOG); currentConv.set(c); appContext.set(props.appId); stack.set([{ name: "chat" }]); }} onSecondary={() => { setCrashed(props.appId, false); stack.update((s) => [...s.slice(0, -1), { name: "app", appId: props.appId, version: "stable" }]); }} />
        </If>
        <If when={!isDraft() && !crashed()}>
          <View style={{ position: "absolute", right: 16, bottom: 16 }}>
            <View role="button" onPress={() => { appContext.set(props.appId); newConversation(props.appId); stack.set([{ name: "chat" }]); }} style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 48, paddingHorizontal: 18, borderRadius: 24, backgroundColor: C.accent, boxShadow: "0 6px 18px rgba(0,0,0,0.25)" }}>
              <Icon name="spark" size={18} tint="#fff" />
              <Text style={{ color: "#fff", fontWeight: "700", fontSize: 15 }}>Edit with chat</Text>
            </View>
          </View>
        </If>
      </View>
      <If when={isDraft() && !crashed()}>
        <View style={{ flexDirection: "row", gap: 8, padding: 12, borderTopWidth: 1, borderColor: C.line, backgroundColor: C.bg }}>
          <Btn label="Discard" kind="danger" grow onPress={() => { discardDraft(props.appId); pop(); }} />
          <Btn label="Back to chat" kind="secondary" grow onPress={() => stack.set([{ name: "chat" }])} />
          <Btn label="Keep" icon="check" grow onPress={() => { keepDraft(props.appId); stack.update((s) => [...s.slice(0, -1), { name: "app", appId: props.appId, version: "stable" }]); }} />
        </View>
      </If>
    </View>
  );
}

function AppsPage() {
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <Header title="Mini Apps" />
      <Scroll style={{ flex: 1 }}>
        <View style={{ padding: 8 }}>
          <Each of={APPS}>
            {(a) => (
              <Row onPress={() => push({ name: "app", appId: a().id, version: "stable" })} onLongPress={() => push({ name: "caps", appId: a().id })}>
                <AppGlyph glyph={a().glyph} color={a().color} size={44} />
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 16, fontWeight: "600", color: C.fg }}>{a().name}</Text>
                  <Text style={{ fontSize: 13, color: C.muted }}>{a().blurb}</Text>
                </View>
                <If when={appState()[a().id]?.hasDraft}>
                  <Badge label="DRAFT" tone="draft" />
                </If>
                <Icon name="right" size={18} tint={C.faint} />
              </Row>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}

function CapsPage(props: { appId: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <Header title="Mini App settings" />
      <Scroll style={{ flex: 1 }}>
        <CapSettingsBody
          app={props.appId}
          extra={
            <View style={{ paddingTop: 16, gap: 2 }}>
              <SectionLabel text="VERSION" />
              <Row>
                <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>Stable · edited today 10:42</Text>
                <If when={appState()[props.appId]?.hasDraft}>
                  <Badge label="DRAFT PENDING" tone="draft" />
                </If>
              </Row>
              <Row>
                <Icon name="trash" size={18} tint={C.bad} />
                <Text style={{ fontSize: 15, color: C.bad }}>Clear data</Text>
              </Row>
              <Row>
                <Icon name="trash" size={18} tint={C.bad} />
                <Text style={{ fontSize: 15, color: C.bad }}>Delete Mini App</Text>
              </Row>
            </View>
          }
        />
      </Scroll>
    </View>
  );
}

function SettingsPage() {
  return (
    <View style={{ flex: 1, backgroundColor: C.bg }}>
      <Header title="Settings" />
      <Scroll style={{ flex: 1 }}>
        <View style={{ padding: 8, gap: 4 }}>
          <SectionLabel text="ACCOUNT" />
          <AccountBody onSignOut={() => { reauth.set(false); signedIn.set(false); }} />
          <SectionLabel text="CHAT" />
          <Row onPress={() => modelOpen.set(true)}>
            <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>Default model</Text>
            <Text style={{ fontSize: 14, color: C.muted }}>{modelLabel()}</Text>
          </Row>
          <SectionLabel text="MINI APPS" />
          <Each of={APPS}>
            {(a) => (
              <Row onPress={() => push({ name: "caps", appId: a().id })}>
                <AppGlyph glyph={a().glyph} color={a().color} size={28} radius={8} />
                <Text style={{ flex: 1, fontSize: 15, color: C.fg }}>{a().name}</Text>
                <Text style={{ fontSize: 13, color: C.muted }}>Capabilities</Text>
                <Icon name="right" size={16} tint={C.faint} />
              </Row>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}

function VariantAView() {
  BackHandler.on("press", () => {
    if (stack().length > 1) {
      pop();
      return true;
    }
    return false;
  });
  return (
    <If
      when={signedIn()}
      else={<DeviceLogin reason={reauth() ? "ChatGPT signed you out mid-reply. Sign in again to continue; the reply resumes where it stopped." : undefined} onDone={() => { signedIn.set(true); reauth.set(false); }} />}
    >
      <View style={{ flex: 1 }}>
        {top().name === "chat" ? <ChatScreen /> : null}
        {top().name === "app" ? <AppScreen appId={(top() as any).appId} version={(top() as any).version} /> : null}
        {top().name === "caps" ? <CapsPage appId={(top() as any).appId} /> : null}
        {top().name === "settings" ? <SettingsPage /> : null}
        {top().name === "apps" ? <AppsPage /> : null}
        <Drawer />
        <ConvActions />
        <Sheet open={modelOpen()} side="top" onOpenChange={(e) => modelOpen.set(e.open)} popupStyle={{ backgroundColor: C.bg, borderBottomLeftRadius: 24, borderBottomRightRadius: 24, padding: 16, paddingTop: safeArea().top + 12 }} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.35)" }}>
          <ModelPickerBody onDone={() => modelOpen.set(false)} />
        </Sheet>
        <Dialog open={!!capPrompt()} onOpenChange={(e) => !e.open && answerCap("ask")} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.45)" }} style={{ margin: "auto", width: 340, backgroundColor: C.bg, borderRadius: 24, padding: 20 }}>
          <If when={capPrompt()}>{(p) => <CapPromptBody app={p().app} cap={p().cap} onAnswer={answerCap} />}</If>
        </Dialog>
      </View>
    </If>
  );
}

function go(s: ScreenId) {
  drawer.set(false);
  modelOpen.set(false);
  convMenu.set(null);
  renaming.set(null);
  editing.set(null);
  appContext.set(null);
  reauth.set(false);
  stack.set([{ name: "chat" }]);
  currentConv.set("c1");
  switch (s) {
    case "login":
      signedIn.set(false);
      break;
    case "home":
      newConversation();
      break;
    case "conversations":
      drawer.set(true);
      break;
    case "conv-actions":
      drawer.set(true);
      setTimeout(() => convMenu.set("c3"), 400);
      break;
    case "chat-streaming":
      demoStreaming("c1");
      break;
    case "chat-done":
      demoDone("c1", false);
      break;
    case "tool-diff":
      demoDone("c1", true);
      break;
    case "model-picker":
      demoDone("c1", false);
      modelOpen.set(true);
      break;
    case "edit-resend": {
      demoDone("c1", false);
      const u = msgsOf("c1").find((m) => m.role === "user")!;
      editing.set({ conv: "c1", msgId: u.id, text: u.text });
      break;
    }
    case "signin-again":
      demoSignout("c1");
      break;
    case "launcher":
      push({ name: "apps" });
      break;
    case "miniapp":
      push({ name: "app", appId: "budget", version: "stable" });
      break;
    case "edit-with-chat":
      appContext.set("budget");
      newConversation("budget");
      break;
    case "draft":
      push({ name: "app", appId: "budget", version: "draft" });
      break;
    case "crash":
      setCrashed("budget", true);
      push({ name: "app", appId: "budget", version: "draft" });
      break;
    case "capability-prompt":
      push({ name: "app", appId: "budget", version: "stable" });
      setTimeout(() => capPrompt.set({ app: "budget", cap: "sms.read" }), 300);
      break;
    case "capability-settings":
      push({ name: "caps", appId: "budget" });
      break;
    case "settings":
      push({ name: "settings" });
      break;
  }
}

export const VariantA: Variant = { key: "A", name: "Chat + drawer", View: VariantAView, go };
