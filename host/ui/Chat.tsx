// The chat (#23): "Ask or build…" on home, and the chat card that slides over the launcher with the reply
// streaming in (Markdown, code, tables and formulas through TextView). Swipe the card down or press Back to
// return to the launcher. Its controls (#25): the model name at the top opens the model + effort sheet; the
// last reply can be regenerated; a long press on a message edits and resends it; the thinking summary
// collapses once a reply ends; token use shows under the title, with a banner once the Conversation is
// nearly full.
import { effect, Image, List, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Sheet, TextView } from "nsh/base";
import type { AppSummary, CrashReport } from "@morph0/contracts";
import type { Chat, ReplyEnding, ReplyRow, ToolRow, UserRow } from "./chat-state";
import { formatReset } from "./chat-state";
import { EFFORTS, effortLabel, formatTokens, MODELS, modelName } from "./models";
import { PrimaryButton, QuietButton } from "./parts";

/** How many reply text views were made. Only tests read it: a streamed chunk must update a reply's text, not remake it. */
export const chatStats = { replyTexts: 0 };

const ICONS = {
  send: "M12 19V5M6 11l6-6 6 6",
  down: "M6 9l6 6 6-6",
  spark: "M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z",
  history: "M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5M12 7v5l3 2",
  right: "M9 6l6 6-6 6",
  retry: "M20 12a8 8 0 1 1-2.3-5.6L20 8M20 3v5h-5",
  check: "M5 12l5 5 9-10",
  close: "M6 6l12 12M18 6L6 18",
} as const;

export function Icon(props: { name: keyof typeof ICONS; size?: number; class?: string }) {
  const src = `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="${ICONS[props.name]}" fill="none" stroke="#000" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  )}`;
  return <Image src={src} class={props.class ?? "tint-foreground"} style={{ width: props.size ?? 20, height: props.size ?? 20, pointerEvents: "none" }} />;
}

/** Home's composer: typing a message and sending it opens the chat card with the reply. */
export function AskBar(props: { onAsk: (text: string) => void; busy: () => boolean; hasChat: () => boolean; onOpenChat: () => void }) {
  const draft = signal("");
  const ask = () => {
    const text = draft().trim();
    if (text === "" || props.busy()) return;
    draft.set("");
    props.onAsk(text);
  };
  return (
    <View class="gap-2">
      <If when={props.hasChat()}>
        <QuietButton label="Back to chat" onPress={props.onOpenChat} />
      </If>
      <View class="flex-row items-center gap-2 rounded-2xl border border-border bg-muted pl-4 pr-1.5">
        <Input
          testID="composer"
          value={draft()}
          onChange={({ value }) => draft.set(value)}
          onSubmit={ask}
          returnKeyType="send"
          placeholder="Ask or build…"
          class="flex-1 py-3 text-base text-foreground"
        />
        <SendButton testID="ask-send" onPress={ask} enabled={draft().trim() !== "" && !props.busy()} />
      </View>
    </View>
  );
}

function SendButton(props: { testID: string; onPress: () => void; enabled: boolean }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel="Send"
      onPress={props.onPress}
      disabled={!props.enabled}
      class="h-10 w-10 items-center justify-center rounded-full bg-foreground active:opacity-80 disabled:opacity-30"
    >
      <Icon name="send" class="tint-background" />
    </Button>
  );
}

/** What a Mini App card in chat (#30) does: show the app, open it, Keep its Draft. */
export type MiniAppActions = {
  get(app: string): Promise<AppSummary>;
  /** Opens the Draft when there is one (what the Agent just made), else Stable. */
  open(app: string): Promise<void>;
  keep(app: string): Promise<void>;
  /** Discards the Draft after the user confirms (#31); a never-kept Mini App goes with it. */
  discard?(app: string): Promise<void>;
  /** Changes whenever a Mini App does: cards read their app again. */
  changed: () => number;
};

/** The chat as a card over the launcher. `onNewConversation` starts an empty one linked to `app` (the nearly-full banner). */
export function ChatCard(props: {
  chat: Chat;
  open: () => boolean;
  onClose: () => void;
  onSignInAgain: () => void;
  onNewConversation?: (app: string | null) => void;
  miniApps?: MiniAppActions;
}) {
  const { chat } = props;
  const draft = signal("");
  /** The user message being edited (edit-and-resend): sending replaces it and what came after. */
  const editing = signal<string | null>(null);
  const modelSheet = signal(false);
  const send = () => {
    const text = draft().trim();
    // A crash card ("Ask Agent to fix") can go without a word of the user's.
    if ((text === "" && !(chat.attachment() && !editing())) || chat.busy()) return;
    draft.set("");
    const edited = editing();
    editing.set(null);
    // The edited message gone meanwhile: the text is still sent, as a new message.
    if (!edited || !chat.edit(edited, text)) chat.send(text);
  };
  const edit = (row: UserRow) => {
    if (chat.busy()) return;
    editing.set(row.id);
    draft.set(row.text);
  };
  const cancelEdit = () => {
    editing.set(null);
    draft.set("");
  };
  const lastId = () => {
    const rows = chat.rows();
    return rows.length > 0 ? rows[rows.length - 1].id : "";
  };

  return (
    <Sheet
      open={props.open()}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      detents={["large"]}
      closeOnSwipe
      grabber
      grabberClass="mt-2 h-1.5 w-10 self-center rounded-full bg-border"
      grabberAccessibilityLabel="Swipe down to go back"
      accessibilityLabel="Chat"
      popupClass="rounded-t-3xl bg-background"
      backdropClass="bg-black/30"
    >
      <View class="flex-1">
        <View class="flex-row items-center px-2 py-1">
          <Button accessibilityLabel="Back to home" onPress={props.onClose} class="h-11 w-11 items-center justify-center rounded-full active:bg-muted">
            <Icon name="down" />
          </Button>
          <View class="flex-1 items-center gap-0.5">
            <Text testID="chat-title" class="truncate text-center text-base font-semibold text-foreground">
              {chat.title()}
            </Text>
            <View class="flex-row items-center gap-2">
              <Button
                testID="model-button"
                accessibilityLabel="Model and effort"
                onPress={() => modelSheet.set(true)}
                class="flex-row items-center gap-0.5 rounded-full bg-muted px-2.5 py-1 active:opacity-70"
              >
                <Text class="text-xs font-semibold text-foreground">{`${modelName(chat.choice().model)} · ${effortLabel(chat.choice().effort)}`}</Text>
                <Icon name="down" size={12} class="tint-muted-foreground" />
              </Button>
              <If when={chat.usage()}>
                {(usage) => (
                  <Text testID="token-use" class={`text-xs ${chat.nearlyFull() ? "text-destructive" : "text-muted-foreground"}`}>
                    {tokenUse(usage().totalTokens, chat.contextWindow())}
                  </Text>
                )}
              </If>
            </View>
          </View>
          <View class="w-11" />
        </View>
        <If when={chat.app() !== null && chat.rows().length === 0}>
          <EditingHint app={chat.app()!} miniApps={props.miniApps} />
        </If>
        <List
          testID="chat-list"
          each={chat.rows()}
          keyExtractor={(row) => row.id}
          alignment="bottom"
          maintainVisibleContentPosition={{ autoscrollToBottomThreshold: 48 }}
          estimatedItemSize={80}
          keyboardDismissMode="interactive"
          style={{ flex: 1 }}
          contentClass="gap-5 px-4 pt-2 pb-4"
        >
          {(row) => (
            <If when={row().kind === "user"} else={<Reply row={() => row() as ReplyRow} last={() => row().id === lastId()} chat={chat} onSignInAgain={props.onSignInAgain} miniApps={props.miniApps} />}>
              <UserBubble row={() => row() as UserRow} editing={() => editing() === row().id} onEdit={edit} />
            </If>
          )}
        </List>
        {/* In the column, not the Sheet's footer: the footer overlays the panel and would hide the list's end. */}
        <View class="px-3 pt-2 pb-[env(safe-area-inset-bottom)]">
          <If when={chat.nearlyFull()}>
            <View testID="context-banner" class="mb-2 gap-2 rounded-2xl border border-border bg-muted px-4 py-3">
              <Text class="text-sm text-foreground">
                {`This Conversation uses ${percentOf(chat.usage()?.totalTokens ?? 0, chat.contextWindow())} of the model's context window. Replies get worse as it fills: start a new Conversation${chat.app() ? ` about ${chat.app()}` : ""}.`}
              </Text>
              <QuietButton label="New Conversation" onPress={() => props.onNewConversation?.(chat.app())} />
            </View>
          </If>
          <If when={chat.attachment()}>
            {(crash) => (
              <View class="mb-2 flex-row items-start gap-2">
                <View class="flex-1">
                  <CrashCard crash={crash()} testID="crash-attachment" />
                </View>
                <Button accessibilityLabel="Remove the crash report" onPress={() => chat.attach(null)} class="h-9 w-9 items-center justify-center rounded-full active:bg-muted">
                  <Icon name="close" size={16} class="tint-muted-foreground" />
                </Button>
              </View>
            )}
          </If>
          <If when={editing()}>
            <View class="mb-2 flex-row items-center gap-2 pl-4">
              <Text class="flex-1 text-sm font-medium text-muted-foreground">Editing message</Text>
              <Button accessibilityLabel="Cancel editing" onPress={cancelEdit} class="h-9 w-9 items-center justify-center rounded-full active:bg-muted">
                <Icon name="close" size={16} class="tint-muted-foreground" />
              </Button>
            </View>
          </If>
          <View class="flex-row items-end gap-2 rounded-3xl border border-border bg-muted pl-4 pr-1.5 py-1.5">
            <Input
              testID="chat-input"
              value={draft()}
              onChange={({ value }) => draft.set(value)}
              onSubmit={send}
              submitBehavior="submit"
              returnKeyType="send"
              multiline
              placeholder={chat.attachment() ? "Add a note (optional)…" : "Ask or build…"}
              class="max-h-32 flex-1 py-2 text-base text-foreground"
            />
            {/* One button that is Send or Stop: swapping two buttons would leave the hidden one's state stale. */}
            <Button
              testID="chat-send"
              accessibilityLabel={chat.busy() ? "Stop" : "Send"}
              onPress={() => (chat.busy() ? chat.stop() : send())}
              disabled={!chat.busy() && draft().trim() === "" && !chat.attachment()}
              class="h-10 w-10 items-center justify-center rounded-full bg-foreground active:opacity-80 disabled:opacity-30"
            >
              <If when={chat.busy()} else={<Icon name="send" class="tint-background" />}>
                <View class="h-3.5 w-3.5 rounded-sm bg-background" />
              </If>
            </Button>
          </View>
        </View>
      </View>
      <ModelSheet chat={chat} open={modelSheet} onClose={() => modelSheet.set(false)} />
    </Sheet>
  );
}

/** "12.1k / 500k tokens", or just the count when the model's window is unknown. */
function tokenUse(total: number, window: number | null): string {
  return window === null ? `${formatTokens(total)} tokens` : `${formatTokens(total)} / ${formatTokens(window)} tokens`;
}

function percentOf(total: number, window: number | null): string {
  return `${Math.round((total / (window ?? total)) * 100)}%`;
}

/** The model + reasoning-effort sheet: a choice applies at once and is the Conversation's. */
function ModelSheet(props: { chat: Chat; open: () => boolean; onClose: () => void }) {
  const { chat } = props;
  return (
    <Sheet
      open={props.open()}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      closeOnSwipe
      grabber
      grabberClass="mt-2 h-1.5 w-10 self-center rounded-full bg-border"
      accessibilityLabel="Model and effort"
      popupClass="max-h-[85%] rounded-t-3xl bg-background"
      backdropClass="bg-black/30"
    >
      <View class="gap-3 px-4 pt-3 pb-[env(safe-area-inset-bottom)]">
        <Text class="text-xs font-semibold tracking-wide text-muted-foreground">MODEL</Text>
        <Scroll class="shrink" contentClass="gap-0.5">
          <Each of={[...MODELS]}>
            {(m) => (
              <Button
                testID={`model-${m().id}`}
                accessibilityLabel={m().name}
                onPress={() => chat.setChoice({ ...chat.choice(), model: m().id })}
                class={`flex-row items-center gap-3 rounded-xl px-3 py-2.5 active:bg-muted ${chat.choice().model === m().id ? "bg-muted" : ""}`}
              >
                <Text class="flex-1 text-base font-medium text-foreground">{m().name}</Text>
                <Text class="text-xs text-muted-foreground">{`${formatTokens(m().contextWindow)} context`}</Text>
                <View class="h-5 w-5 items-center justify-center">
                  <If when={chat.choice().model === m().id}>
                    <Icon name="check" size={18} />
                  </If>
                </View>
              </Button>
            )}
          </Each>
        </Scroll>
        <Text class="text-xs font-semibold tracking-wide text-muted-foreground">REASONING EFFORT</Text>
        <View class="flex-row rounded-xl bg-muted p-1">
          <Each of={[...EFFORTS]}>
            {(effort) => (
              <Button
                testID={`effort-${effort()}`}
                accessibilityLabel={effortLabel(effort())}
                onPress={() => chat.setChoice({ ...chat.choice(), effort: effort() })}
                class={`h-9 flex-1 items-center justify-center rounded-lg ${chat.choice().effort === effort() ? "bg-background" : ""}`}
              >
                <Text class={`text-sm text-foreground ${chat.choice().effort === effort() ? "font-semibold" : ""}`}>{effortLabel(effort())}</Text>
              </Button>
            )}
          </Each>
        </View>
        <PrimaryButton label="Done" onPress={props.onClose} />
      </View>
    </Sheet>
  );
}

/**
 * A crash report as a card (#32): which Mini App, Stable or Draft, the error and where it was thrown, and how
 * many console lines go with it. In the composer before it is sent, then on the message it went with.
 */
export function CrashCard(props: { crash: CrashReport; testID: string }) {
  const c = () => props.crash;
  const frame = () => c().error.stack.split("\n").map((l) => l.trim()).find((l) => l.startsWith("at ")) ?? "";
  return (
    <View testID={props.testID} class="gap-1 rounded-2xl border border-destructive bg-background px-3 py-2.5">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-sm font-semibold text-foreground">{`${c().app} crashed`}</Text>
        <Text style={{ fontSize: 12, fontWeight: "600", color: c().version === "draft" ? "#b45309" : "#475569" }}>{c().version === "draft" ? "Draft" : "Stable"}</Text>
      </View>
      <Text style={{ fontFamily: "monospace", fontSize: 12, color: "#b91c1c", numberOfLines: 3 }}>{c().error.message}</Text>
      <If when={frame() !== ""}>
        <Text style={{ fontFamily: "monospace", fontSize: 12 }} class="text-muted-foreground">{frame()}</Text>
      </If>
      <Text class="text-xs text-muted-foreground">
        {`${c().console.length} console line${c().console.length === 1 ? "" : "s"} attached${c().version === "stable" ? " · the fix goes into a Draft" : ""}`}
      </Text>
    </View>
  );
}

function UserBubble(props: { row: () => UserRow; editing: () => boolean; onEdit: (row: UserRow) => void }) {
  return (
    <View class="items-end gap-2">
      <If when={props.row().crash}>
        {(crash) => (
          <View class="w-[85%]">
            <CrashCard crash={crash()} testID="crash-card" />
          </View>
        )}
      </If>
      <View
        accessibilityHint="Long press to edit and resend"
        onLongPress={() => props.onEdit(props.row())}
        class={`max-w-[85%] rounded-3xl px-4 py-2.5 ${props.editing() ? "border border-foreground bg-muted" : "bg-muted"}`}
      >
        <Text class="text-base text-foreground">
          {props.row().text}
        </Text>
      </View>
    </View>
  );
}

/**
 * One reply. Its widgets are picked once: the reply's TextView is always there and takes the growing
 * Markdown, so a streamed chunk changes its text and never remakes it. Only the state around it (pending,
 * reasoning, how it ended) comes and goes, once each.
 */
function Reply(props: { row: () => ReplyRow; last: () => boolean; chat: Chat; onSignInAgain: () => void; miniApps?: MiniAppActions }) {
  const row = () => props.row();
  return (
    <View class="gap-2">
      <If when={row().phase() === "waiting"}>
        <View testID="reply-pending" class="h-3 w-3 animate-pulse rounded-full bg-foreground" />
      </If>
      <If when={row().phase() === "reasoning" && row().thinking() === ""}>
        <View class="flex-row items-center gap-1.5">
          <Icon name="spark" size={14} class="tint-muted-foreground" />
          <Text class="animate-pulse text-sm font-medium text-muted-foreground">Reasoning…</Text>
        </View>
      </If>
      <If when={row().thinking() !== ""}>
        <Button
          accessibilityLabel={row().thinkingOpen() ? "Hide thinking" : "Show thinking"}
          onPress={() => row().thinkingOpen.update((open) => !open)}
          class="flex-row items-center gap-1.5 self-start py-1"
        >
          <Icon name="spark" size={14} class="tint-muted-foreground" />
          <Text class={`text-sm font-medium text-muted-foreground ${row().phase() === "reasoning" ? "animate-pulse" : ""}`}>
            {row().phase() === "reasoning" ? "Reasoning…" : row().phase() === "done" ? "Thought" : "Thinking"}
          </Text>
          <Icon name={row().thinkingOpen() ? "down" : "right"} size={14} class="tint-muted-foreground" />
        </Button>
      </If>
      {/* Always there, like the reply's text: it streams the summary while open, and empties when collapsed. */}
      <TextView
        markdown={row().thinkingOpen() ? row().thinking() : ""}
        options={{ streaming: row().phase() !== "done" }}
        class={row().thinkingOpen() && row().thinking() !== "" ? "border-l-2 border-border pl-3 text-sm text-muted-foreground" : ""}
      />
      <Each of={row().tools()}>{(tool) => <ToolLine tool={tool()} />}</Each>
      <ReplyText row={props.row} />
      <If when={props.last() && row().phase() === "done" && !props.chat.busy() && canRegenerate(row().ending())}>
        <Button
          accessibilityLabel="Regenerate"
          onPress={() => props.chat.regenerate()}
          class="h-9 w-9 items-center justify-center self-start rounded-full active:bg-muted"
        >
          <Icon name="retry" size={16} class="tint-muted-foreground" />
        </Button>
      </If>
      <If when={props.miniApps && row().phase() === "done"}>
        <Each of={row().apps()}>{(app) => <MiniAppCard app={app()} actions={props.miniApps!} proposed={proposedKeep(row(), app())} />}</Each>
      </If>
      <If when={row().ending()}>{(ending) => <Ending ending={ending()} last={props.last()} chat={props.chat} onSignInAgain={props.onSignInAgain} />}</If>
    </View>
  );
}

/** Regenerate is offered on a finished or stopped reply; a failed one has Retry, an interrupted one "Continue?". */
function canRegenerate(ending: ReplyEnding | null): boolean {
  return ending === null || ending.kind === "stopped";
}

/** One tool call as one line: a dot that pulses while it runs (red for a problem), and its card. */
function ToolLine(props: { tool: ToolRow }) {
  return (
    <View testID="tool-card" class="flex-row items-center gap-2 rounded-xl bg-muted px-3 py-2">
      <View
        class={`h-2 w-2 rounded-full ${props.tool.running() ? "animate-pulse bg-muted-foreground" : props.tool.card().problem ? "bg-destructive" : "bg-foreground"}`}
      />
      <TextView markdown={props.tool.card().text} class="flex-1 text-sm text-foreground" />
    </View>
  );
}

/** An empty Conversation opened with "Edit with chat" (#31): which Mini App it is about, and how edits land. */
function EditingHint(props: { app: string; miniApps?: MiniAppActions }) {
  const name = signal(props.app);
  props.miniApps?.get(props.app).then((s) => name.set(s.name), () => {});
  return (
    <Text testID="chat-editing" class="px-5 py-2 text-sm text-muted-foreground">
      {`Ask for a change to ${name()}. Edits go into a Draft that runs on a copy of its data; ${name()} stays as it is until you Keep.`}
    </Text>
  );
}

/** The reply's Agent called propose_keep for `app` (#31). */
function proposedKeep(row: ReplyRow, app: string): boolean {
  return row.tools().some((t) => t.card().keep === true && t.card().app === app);
}

/**
 * A Mini App the reply created or changed: its icon and name, "Draft" while it was never kept, Open, and
 * Keep and Discard while it has a Draft. Only the user keeps. After the Agent's propose_keep it asks
 * "Ready to keep?" (#31).
 */
function MiniAppCard(props: { app: string; actions: MiniAppActions; proposed?: boolean }) {
  const summary = signal<AppSummary | null>(null);
  const gone = signal(false);
  const busy = signal(false);
  const note = signal("");
  let latest = 0;
  effect(() => {
    props.actions.changed();
    const request = ++latest;
    props.actions.get(props.app).then(
      (s) => request === latest && summary.set(s),
      () => request === latest && gone.set(true),
    );
  });
  const run = async (what: string, action: () => Promise<void>) => {
    if (busy()) return;
    busy.set(true);
    note.set("");
    try {
      await action();
    } catch (e) {
      note.set(`Couldn't ${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
    busy.set(false);
  };
  return (
    <View testID={`miniapp-card-${props.app}`} class="gap-3 rounded-2xl border border-border bg-background px-4 py-3">
      <If when={!gone()} else={<Text class="text-sm text-muted-foreground">{`${props.app} was removed`}</Text>}>
        <If when={props.proposed === true && summary()?.hasDraft === true}>
          <Text testID={`ready-to-keep-${props.app}`} class="text-base font-semibold text-foreground">
            Ready to keep?
          </Text>
        </If>
        <View class="flex-row items-center gap-3">
          <View style={{ width: 44, height: 44, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: summary()?.icon.color ?? "#e5e7eb" }}>
            <Text style={{ fontSize: 22 }}>{summary()?.icon.emoji ?? ""}</Text>
          </View>
          <View class="flex-1 gap-0.5">
            <Text class="text-base font-semibold text-foreground">{summary()?.name ?? props.app}</Text>
            <Text class="text-sm text-muted-foreground">{statusOf(summary())}</Text>
          </View>
        </View>
        <View class="flex-row gap-2">
          <Button
            testID={`open-${props.app}`}
            onPress={() => run("open it", () => props.actions.open(props.app))}
            disabled={summary() === null}
            class="flex-1 rounded-xl bg-foreground px-4 py-2.5 active:opacity-80 disabled:opacity-40"
          >
            <Text class="text-center text-sm font-semibold text-background">Open</Text>
          </Button>
          <If when={summary()?.hasDraft === true}>
            <Button
              testID={`keep-${props.app}`}
              onPress={() => run("keep it", () => props.actions.keep(props.app))}
              class="flex-1 rounded-xl border border-border px-4 py-2.5 active:bg-muted"
            >
              <Text class="text-center text-sm font-semibold text-foreground">Keep</Text>
            </Button>
          </If>
          <If when={summary()?.hasDraft === true && props.actions.discard !== undefined}>
            <Button
              testID={`discard-${props.app}`}
              onPress={() => run("discard it", () => props.actions.discard!(props.app))}
              class="flex-1 rounded-xl border border-border px-4 py-2.5 active:bg-muted"
            >
              <Text class="text-center text-sm font-semibold text-destructive">Discard</Text>
            </Button>
          </If>
        </View>
        <If when={note() !== ""}>
          <Text class="text-sm text-destructive">{note()}</Text>
        </If>
      </If>
    </View>
  );
}

function statusOf(app: AppSummary | null): string {
  if (!app) return "";
  if (!app.hasStable) return "Draft: not kept yet";
  return app.hasDraft ? "Draft pending" : "Kept";
}

/** The reply's Markdown, as it streams in. */
function ReplyText(props: { row: () => ReplyRow }) {
  chatStats.replyTexts++;
  return <TextView markdown={props.row().text()} options={{ streaming: props.row().phase() !== "done" }} selectable class="text-base text-foreground" />;
}

function Ending(props: { ending: ReplyEnding; last: boolean; chat: Chat; onSignInAgain: () => void }) {
  // Read inside the binding: a recycled list cell hands this view another reply's ending.
  return (
    <View>
      {(() => {
        const e = props.ending;
        switch (e.kind) {
          case "stopped":
            return <Text class="text-sm text-muted-foreground">Stopped</Text>;
          case "interrupted":
            return (
              <View class="gap-2 rounded-2xl bg-muted px-4 py-3">
                <Text class="text-sm text-foreground">Morph0 was closed before this reply finished.</Text>
                <If when={props.last}>
                  <QuietButton label="Continue?" onPress={() => props.chat.retry()} />
                </If>
              </View>
            );
          case "sign_in_again":
            return (
              <View class="gap-3 rounded-2xl border border-destructive px-4 py-3">
                <Text class="text-base font-semibold text-destructive">You were signed out</Text>
                <Text class="text-sm text-foreground">
                  ChatGPT signed you out, so this reply stopped. Sign in again, then ask again. Your Conversations and Mini Apps are kept.
                </Text>
                <PrimaryButton label="Sign in again" onPress={props.onSignInAgain} />
              </View>
            );
          case "usage_limit": {
            const reset = formatReset(e.resetsAt);
            return (
              <View class="gap-1 rounded-2xl bg-muted px-4 py-3">
                <Text class="text-base font-semibold text-foreground">You've reached your ChatGPT usage limit</Text>
                <Text class="text-sm text-muted-foreground">{reset ? `Your limit ${reset}.` : "Try again once your limit resets."}</Text>
              </View>
            );
          }
          case "failed":
            return (
              <View class="gap-2 rounded-2xl bg-muted px-4 py-3">
                <Text class="text-sm text-foreground">{e.message}</Text>
                <If when={e.retryable && props.last}>
                  <QuietButton label="Retry" onPress={() => props.chat.retry()} />
                </If>
              </View>
            );
        }
      })()}
    </View>
  );
}
