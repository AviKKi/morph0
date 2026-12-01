// PROTOTYPE (issue #9): shared chat LEAF widgets (message rows, parts, composer, model picker body).
// Variants decide where these go; nothing here decides navigation or layout of a screen.
import { type InputRef, type JSX, List, signal, Text, View } from "nsh";
import { DiffView, Input, TextView } from "nsh/base";
import { APPS, EFFORTS, MODELS } from "./data";
import {
  appState,
  busy,
  editAndResend,
  effort,
  model,
  type Msg,
  msgsOf,
  openParts,
  type Part,
  regenerate,
  send,
  stop,
  toggleOpen,
} from "./store";
import { AppGlyph, Badge, Btn, C, Icon, IconBtn } from "./ui";

export type ChatActions = {
  openApp: (appId: string, version: "stable" | "draft") => void;
  signInAgain: () => void;
};

/** The message being edited (edit-and-resend), shared by Thread and Composer. */
export const editing = signal<{ conv: string; msgId: string; text: string } | null>(null);

const MD_CLASSES = { paragraph: "text-[15px] leading-6" } as const;

function Thinking(props: { part: Extract<Part, { kind: "thinking" }> }) {
  const open = () => !!openParts()[props.part.id] || !props.part.done;
  return (
    <View style={{ gap: 4 }}>
      <View role="button" onPress={() => toggleOpen(props.part.id)} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4 }}>
        <Icon name="spark" size={14} tint={C.muted} />
        <Text style={{ fontSize: 13, color: C.muted, fontWeight: "500" }}>{props.part.done ? `Thought for ${Math.max(1, props.part.secs)}s` : "Thinking…"}</Text>
        <Icon name={open() ? "down" : "right"} size={14} tint={C.muted} />
      </View>
      <If when={open()}>
        <View style={{ borderLeftWidth: 2, borderColor: C.line, paddingLeft: 10 }}>
          <TextView markdown={props.part.text} options={{ streaming: !props.part.done }} class="text-sm text-slate-500" />
        </View>
      </If>
    </View>
  );
}

function ToolCard(props: { part: Extract<Part, { kind: "tool" }> }) {
  const open = () => !!openParts()[props.part.id];
  const p = () => props.part;
  return (
    <View style={{ borderWidth: 1, borderColor: C.line, borderRadius: 14, overflow: "hidden", backgroundColor: "#fafafa" }}>
      <View
        role="button"
        onPress={() => p().diff && toggleOpen(p().id)}
        style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 10 }}
      >
        <View style={{ width: 28, height: 28, borderRadius: 8, backgroundColor: C.soft, alignItems: "center", justifyContent: "center" }}>
          <Icon name={p().tool === "edit_app" ? "edit" : "file"} size={16} tint={C.fg} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: C.fg }}>
            {p().tool === "edit_app" ? "Edited" : p().tool === "read_app" ? "Read" : p().tool} <Text style={{ fontFamily: "monospace", fontWeight: "400" }}>{p().target}</Text>
          </Text>
          <Text style={{ fontSize: 12, color: p().status === "error" ? C.bad : C.muted }}>
            {p().status === "running" ? "running…" : p().note}
            {p().diff && p().status !== "running" ? `  ·  +${p().diff!.added} −${p().diff!.removed}` : ""}
          </Text>
        </View>
        <If when={p().status === "running"} else={<Icon name={p().status === "done" ? "check" : "x"} size={16} tint={p().status === "done" ? C.ok : C.bad} />}>
          <View class="animate-pulse" style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: C.blue }} />
        </If>
        <If when={p().diff}>
          <Icon name={open() ? "down" : "right"} size={16} tint={C.muted} />
        </If>
      </View>
      <If when={open() && p().diff}>
        <View style={{ height: 300, borderTopWidth: 1, borderColor: C.line }}>
          <DiffView oldValue={p().diff!.old} newValue={p().diff!.new} language="tsx" layout="unified" contextLines={1} fontSize={11} lineHeight={16} softWrap style={{ flex: 1 }} />
        </View>
      </If>
    </View>
  );
}

function AppCard(props: { part: Extract<Part, { kind: "app" }>; actions: ChatActions }) {
  const app = () => APPS.find((a) => a.id === props.part.appId)!;
  const live = () => props.part.state === "draft" && appState()[props.part.appId]?.hasDraft;
  return (
    <View style={{ borderWidth: 1, borderColor: live() ? C.draft : C.line, borderRadius: 16, padding: 12, gap: 10, backgroundColor: C.bg }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <AppGlyph glyph={app().glyph} color={app().color} size={44} />
        <View style={{ flex: 1, gap: 3 }}>
          <Text style={{ fontSize: 15, fontWeight: "600", color: C.fg }}>{app().name}</Text>
          <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <Badge label={live() ? "DRAFT READY" : "STABLE"} tone={live() ? "draft" : "stable"} />
            <Text style={{ fontSize: 12, color: C.muted }}>{live() ? "compiled · not yet kept" : "Mini App"}</Text>
          </View>
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <If when={live()} else={<Btn label="Open app" icon="play" small grow onPress={() => props.actions.openApp(app().id, "stable")} />}>
          <Btn label="Preview Draft" icon="play" kind="draft" small grow onPress={() => props.actions.openApp(app().id, "draft")} />
          <Btn label="Open Stable" kind="secondary" small grow onPress={() => props.actions.openApp(app().id, "stable")} />
        </If>
      </View>
    </View>
  );
}

function SignInCard(props: { actions: ChatActions }) {
  return (
    <View style={{ borderWidth: 1, borderColor: C.bad, backgroundColor: C.badBg, borderRadius: 16, padding: 14, gap: 10 }}>
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <Icon name="user" size={18} tint={C.bad} />
        <Text style={{ fontWeight: "700", color: C.bad, fontSize: 14 }}>You were signed out</Text>
      </View>
      <Text style={{ color: C.fg, fontSize: 14 }}>ChatGPT ended your session while this reply was running. Sign in again to continue; your Conversations and Mini Apps are kept.</Text>
      <Btn label="Sign in again" onPress={props.actions.signInAgain} small />
    </View>
  );
}

function PartView(props: { part: Part; streaming: boolean; actions: ChatActions }) {
  // a keyed part never changes kind, so pick the widget once (a ternary would rebuild it on every streamed chunk)
  const kind = props.part.kind;
  if (kind === "thinking") return <Thinking part={props.part as any} />;
  if (kind === "md") return <TextView markdown={(props.part as any).text} options={{ streaming: props.streaming }} classes={MD_CLASSES} />;
  if (kind === "tool") return <ToolCard part={props.part as any} />;
  if (kind === "app") return <AppCard part={props.part as any} actions={props.actions} />;
  return <SignInCard actions={props.actions} />;
}

function UserBubble(props: { msg: Msg; conv: string }) {
  const isEditing = () => editing()?.msgId === props.msg.id;
  return (
    <View style={{ alignItems: "flex-end", gap: 4 }}>
      <View
        onLongPress={() => editing.set({ conv: props.conv, msgId: props.msg.id, text: props.msg.text })}
        style={{ maxWidth: "85%", backgroundColor: isEditing() ? C.draftBg : C.soft, borderRadius: 20, paddingHorizontal: 14, paddingVertical: 9, borderWidth: isEditing() ? 1 : 0, borderColor: C.draft }}
      >
        <Text style={{ fontSize: 15, color: C.fg, lineHeight: 21 }}>{props.msg.text}</Text>
      </View>
      <View role="button" onPress={() => editing.set({ conv: props.conv, msgId: props.msg.id, text: props.msg.text })} style={{ flexDirection: "row", gap: 4, alignItems: "center", paddingRight: 6 }}>
        <Icon name="edit" size={12} tint={C.faint} />
        <Text style={{ fontSize: 11, color: C.faint }}>{isEditing() ? "editing…" : "Edit"}</Text>
      </View>
    </View>
  );
}

function AssistantMsg(props: { msg: Msg; conv: string; last: boolean; actions: ChatActions }) {
  return (
    <View style={{ gap: 10 }}>
      <Each of={props.msg.parts} key={(p) => p.id}>
        {(p) => <PartView part={p()} streaming={props.msg.streaming} actions={props.actions} />}
      </Each>
      <If when={props.msg.streaming && props.msg.parts.length === 0}>
        <View class="animate-pulse" style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: C.fg }} />
      </If>
      <If when={!props.msg.streaming}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, marginLeft: -8 }}>
          <IconBtn name="copy" size={16} tint={C.muted} label="Copy" />
          <If when={props.last}>
            <IconBtn name="retry" size={16} tint={C.muted} label="Regenerate" onPress={() => regenerate(props.conv)} />
          </If>
          <If when={props.msg.stopped}>
            <Text style={{ fontSize: 12, color: C.muted, marginLeft: 6 }}>Stopped</Text>
          </If>
        </View>
      </If>
    </View>
  );
}

/** The Conversation thread: a bottom-anchored virtualized List. */
export function Thread(props: { conv: string; actions: ChatActions; top?: number; bottom?: number; empty?: JSX.Element }) {
  const list = () => msgsOf(props.conv);
  const lastId = () => {
    const l = list();
    return l.length ? l[l.length - 1].id : "";
  };
  return (
    <List
      each={list()}
      keyExtractor={(m) => m.id}
      alignment="bottom"
      initialScrollAtEnd
      estimatedItemSize={120}
      style={{ flex: 1 }}
      contentStyle={{ paddingTop: props.top ?? 12, paddingBottom: props.bottom ?? 12, paddingHorizontal: 16, gap: 18 }}
      empty={props.empty}
    >
      {(m) => (
        <If when={m().role === "user"} else={<AssistantMsg msg={m()} conv={props.conv} last={m().id === lastId()} actions={props.actions} />}>
          <UserBubble msg={m()} conv={props.conv} />
        </If>
      )}
    </List>
  );
}

/** Composer: text field + send/stop, with an "editing" banner for edit-and-resend. `leading` is the variant's slot (model chip, +, …). */
export function Composer(props: { conv: string; placeholder?: string; leading?: JSX.Element; trailing?: JSX.Element; onSent?: () => void; flat?: boolean }) {
  const draft = signal("");
  let input: InputRef | undefined;
  const ed = () => (editing()?.conv === props.conv ? editing() : null);
  // entering edit mode fills the field
  let lastEdit = "";
  const doSend = () => {
    const e = ed();
    const text = (draft() || (e ? e.text : "")).trim();
    if (!text) return;
    if (e) {
      editAndResend(props.conv, e.msgId, text);
      editing.set(null);
    } else send(props.conv, text);
    draft.set("");
    input?.blur();
    props.onSent?.();
  };
  return (
    <View style={{ gap: 6 }}>
      <If when={ed()}>
        {(e) => {
          if (lastEdit !== e().msgId) {
            lastEdit = e().msgId;
            draft.set(e().text);
            setTimeout(() => input?.focus(), 50);
          }
          return (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 14, paddingVertical: 6, backgroundColor: C.draftBg, borderRadius: 12 }}>
              <Icon name="edit" size={14} tint={C.draft} />
              <Text style={{ flex: 1, fontSize: 12, color: C.fg }}>Editing your message: sending replaces it and everything after it</Text>
              <Text role="button" onPress={() => { editing.set(null); draft.set(""); lastEdit = ""; }} style={{ fontSize: 12, fontWeight: "700", color: C.draft }}>Cancel</Text>
            </View>
          );
        }}
      </If>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-end",
          gap: 6,
          minHeight: 52,
          paddingLeft: 6,
          paddingRight: 6,
          paddingVertical: 6,
          borderRadius: 26,
          backgroundColor: props.flat ? C.soft : C.bg,
          borderWidth: props.flat ? 0 : 1,
          borderColor: C.line,
          boxShadow: props.flat ? undefined : "0 2px 12px rgba(0,0,0,0.06)",
        }}
      >
        {props.leading}
        <Input
          ref={input}
          value={draft()}
          onChange={({ value }) => draft.set(value)}
          multiline
          placeholder={props.placeholder ?? "Message"}
          style={{ flex: 1, fontSize: 16, minHeight: 40, maxHeight: 120, paddingVertical: 9, paddingHorizontal: 8, color: C.fg }}
        />
        {props.trailing}
        <If
          when={busy()}
          else={
            <View role="button" accessibilityLabel="Send" onPress={doSend} style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: draft().trim() || ed() ? C.accent : C.line, alignItems: "center", justifyContent: "center" }}>
              <Icon name="send" size={20} tint="#fff" weight={2.4} />
            </View>
          }
        >
          <View role="button" accessibilityLabel="Stop" onPress={() => stop()} style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: C.accent, alignItems: "center", justifyContent: "center" }}>
            <View style={{ width: 13, height: 13, borderRadius: 3, backgroundColor: "#fff" }} />
          </View>
        </If>
      </View>
    </View>
  );
}

export const modelLabel = () => `${MODELS.find((m) => m.id === model())?.label ?? model()} · ${effort()}`;

/** Model + reasoning-effort picker content (the variant chooses the container). */
export function ModelPickerBody(props: { onDone?: () => void; compact?: boolean }) {
  return (
    <View style={{ gap: props.compact ? 8 : 14 }}>
      <Text style={{ fontSize: 12, fontWeight: "600", color: C.muted, letterSpacing: 0.3 }}>MODEL</Text>
      <View style={{ gap: 4 }}>
        <Each of={MODELS}>
          {(m) => (
            <View
              role="button"
              onPress={() => model.set(m().id)}
              style={{ flexDirection: "row", alignItems: "center", gap: 10, padding: props.compact ? 8 : 12, borderRadius: 12, backgroundColor: model() === m().id ? C.soft : "transparent" }}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 15, fontWeight: "600", color: C.fg }}>{m().label}</Text>
                <If when={!props.compact}>
                  <Text style={{ fontSize: 12, color: C.muted }}>{m().note}</Text>
                </If>
              </View>
              <If when={model() === m().id}>
                <Icon name="check" size={18} tint={C.fg} />
              </If>
            </View>
          )}
        </Each>
      </View>
      <Text style={{ fontSize: 12, fontWeight: "600", color: C.muted, letterSpacing: 0.3 }}>REASONING EFFORT</Text>
      <View style={{ flexDirection: "row", backgroundColor: C.soft, borderRadius: 12, padding: 3 }}>
        <Each of={[...EFFORTS]}>
          {(e) => (
            <View role="button" onPress={() => effort.set(e())} style={{ flex: 1, height: 36, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: effort() === e() ? C.bg : "transparent", boxShadow: effort() === e() ? "0 1px 3px rgba(0,0,0,0.12)" : undefined }}>
              <Text style={{ fontSize: 14, fontWeight: effort() === e() ? "600" : "400", color: C.fg }}>{e()}</Text>
            </View>
          )}
        </Each>
      </View>
      <If when={props.onDone}>
        <Btn label="Done" onPress={props.onDone} />
      </If>
    </View>
  );
}
