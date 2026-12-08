// Conversation UI: streaming messages, draft previews, and the composer with model and effort controls.
import { effect, Image, List, platform, Scroll, signal, Text, untracked, View } from "nsh";
import { Button, Input, Sheet, TextView } from "nsh/base";
import type { ArtifactCardRef } from "@morph0/agent-tools";
import type { AppSummary, ArtifactPreviewResult, Artifacts, AttachmentMetadata, AttachmentRef, CrashReport, PendingAttachment } from "@morph0/contracts";
import type { Chat, ReplyEnding, ReplyRow, ToolRow, UserRow } from "./chat-state";
import { formatReset } from "./chat-state";
import { EFFORTS, effortLabel, formatTokens, MODELS, modelName } from "./models";
import { Icon } from "./icons";
import { BrandBand, BUTTON_TEXT, Card, Hairline, IconButton, PrimaryButton, QuietButton, SectionLabel, SHEET_BACKDROP, SHEET_GRABBER, SHEET_POPUP, VersionBadge } from "./parts";

/** How many reply text views were made. Only tests read it: a streamed chunk must update a reply's text, not remake it. */
export const chatStats = { replyTexts: 0 };

/** What a Mini App card in chat (#30) does: show the app, open it, Keep its Draft. */
export type MiniAppActions = {
  get(app: string): Promise<AppSummary>;
  preview?(app: string, version: "draft" | "stable"): Promise<string | null>;
  /** Opens the Draft when there is one (what the Agent just made), else Stable. */
  open(app: string): Promise<void>;
  keep(app: string): Promise<void>;
  /** Discards the Draft after the user confirms (#31); a never-kept Mini App goes with it. */
  discard(app: string): Promise<void>;
  /** Changes whenever a Mini App does: cards read their app again. */
  changed: () => number;
};

/**
 * What an artifact card in chat (C3) does: load its preview, Save… (the system's document creation) and Share
 * (the system's chooser). Nothing opens or launches a file.
 */
export type ArtifactActions = Pick<Artifacts, "preview" | "export" | "share">;

type ConversationProps = {
  chat: Chat;
  onClose: () => void;
  onSignInAgain: () => void;
  onHistory: () => void;
  onNewConversation?: (app: string | null) => void;
  miniApps?: MiniAppActions;
  artifacts?: ArtifactActions;
};

/** The conversation presented in a sheet when the caller needs an overlay. */
export function ChatCard(props: ConversationProps & { open: () => boolean }) {
  return (
    <Sheet
      open={props.open()}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      detents={["large"]}
      closeOnSwipe
      grabber
      grabberClass={SHEET_GRABBER}
      grabberAccessibilityLabel="Swipe down to go back"
      accessibilityLabel="Chat"
      popupClass={SHEET_POPUP}
      // The embedded Android modal reports the keyboard inset but keeps its full-height surface.
      popupStyle={platform.os === "android" ? { marginBottom: "env(keyboard-inset-height)" } : undefined}
      backdropClass={SHEET_BACKDROP}
    >
      <Conversation {...props} />
    </Sheet>
  );
}

/** The conversation and composer shared by the Chats tab and the chat sheet. */
export function Conversation(props: ConversationProps & { embedded?: boolean }) {
  const { chat } = props;
  const draft = signal("");
  /** The user message being edited (edit-and-resend): sending replaces it and what came after. */
  const editing = signal<string | null>(null);
  const modelSheet = signal(false);
  const detailsOpen = signal(false);
  /** The text of the last send, put back if its files were refused. */
  let lastSent = "";
  const send = () => {
    const text = draft().trim();
    const edited = editing();
    if (chat.busy()) return;
    if (edited && chat.edit(edited, text)) {
      draft.set("");
      editing.set(null);
      return;
    }
    // A crash card ("Ask Agent to fix") or ready files can go without a word of the user's; not as an edit.
    // The edited message gone meanwhile: the text is still sent, as a new message.
    if ((edited && text === "") || !chat.sendable(text)) return;
    draft.set("");
    editing.set(null);
    lastSent = text;
    chat.send(text);
  };
  // A refused send gives the files back to the composer: its text comes back too.
  effect(() => {
    if (chat.composerError() === null) return;
    untracked(() => {
      if (draft() === "" && lastSent !== "") draft.set(lastSent);
      lastSent = "";
    });
  });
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
    <>
      <View class="flex-1">
        <View class="min-h-14 flex-row items-center px-2">
          <IconButton testID="history" label="Conversation history" icon="history" onPress={props.onHistory} />
          <View class="min-w-0 flex-1 gap-0.5 px-1">
            <Text testID="chat-title" class="truncate font-body text-title font-medium tracking-display text-foreground">{chat.title()}</Text>
            <If when={chat.app() !== null}><AppContext app={chat.app()!} miniApps={props.miniApps} /></If>
          </View>
          <If when={props.embedded}>
            <IconButton testID="new-chat" label="New conversation" icon="compose" onPress={() => props.onNewConversation?.(null)} />
          </If>
          <IconButton label="Session details" icon="more" onPress={() => detailsOpen.set(true)} />
        </View>
        <Hairline />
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
          contentClass="gap-5 px-4 py-4"
        >
          {(row) => (
            <If when={row().kind === "user"} else={<Reply row={() => row() as ReplyRow} last={() => row().id === lastId()} chat={chat} onSignInAgain={props.onSignInAgain} miniApps={props.miniApps} artifacts={props.artifacts} />}>
              <UserBubble row={() => row() as UserRow} editing={() => editing() === row().id} onEdit={edit} />
            </If>
          )}
        </List>
        {/* In the column, not the Sheet's footer: the footer overlays the panel and would hide the list's end. */}
        <View class={`border-t border-border px-3 pt-2 ${props.embedded ? "pb-2" : "pb-[env(safe-area-inset-bottom)]"}`}>
          <If when={chat.nearlyFull()}>
            <View testID="context-banner" class="mb-3 flex-row overflow-hidden rounded-card border border-border bg-card">
              <View class="w-0.5 bg-brand" />
              <View class="flex-1 gap-3 px-4 py-3">
                <Text class="text-sm text-foreground">
                  {`This Conversation uses ${percentOf(chat.usage()?.totalTokens ?? 0, chat.contextWindow())} of the model's context window. Replies get worse as it fills: start a new Conversation${chat.app() ? ` about ${chat.app()}` : ""}.`}
                </Text>
                <QuietButton label="New Conversation" onPress={() => props.onNewConversation?.(chat.app())} />
              </View>
            </View>
          </If>
          <If when={chat.attachment()}>
            {(crash) => (
              <View class="mb-3 flex-row items-start gap-2">
                <View class="flex-1">
                  <CrashCard crash={crash()} testID="crash-attachment" />
                </View>
                <IconButton label="Remove the crash report" icon="close" onPress={() => chat.attach(null)} />
              </View>
            )}
          </If>
          <If when={chat.files().length > 0}>
            <AttachmentManager files={chat.files} onRemove={chat.removeFile} onRetry={(id) => void chat.retryFile(id)} />
            <Text testID="attachment-hint" class="mb-2 pl-1 text-sm text-muted-foreground">
              Files are processed on your phone. Previews and parts the Agent asks to see may be sent to ChatGPT.
            </Text>
          </If>
          <If when={chat.composerError()}>
            {(message) => <Text testID="composer-error" class="mb-2 pl-1 text-sm text-destructive">{message()}</Text>}
          </If>
          <If when={editing()}>
            <View class="mb-2 flex-row items-center gap-2 pl-1">
              <View class="h-2 w-2 bg-brand" />
              <Text class="flex-1 font-body text-label font-medium tracking-button text-foreground">Editing message</Text>
              <IconButton label="Cancel editing" icon="close" onPress={cancelEdit} />
            </View>
          </If>
          <View class={`min-h-12 flex-row items-end rounded-card border bg-card pr-0.5 ${chat.canAttach() ? "pl-0.5" : "pl-3"} ${editing() ? "border-foreground" : "border-border"}`}>
            <If when={chat.canAttach()}>
              <IconButton testID="attach-button" label="Attach files" icon="clip" onPress={() => void chat.pickFiles()} />
            </If>
            <Input
              testID="chat-input"
              value={draft()}
              onChange={({ value }) => draft.set(value)}
              onSubmit={send}
              submitBehavior="submit"
              returnKeyType="send"
              multiline
              placeholder={chat.attachment() || chat.files().some((f) => f.state === "ready") ? "Add a note (optional)…" : "Ask or build…"}
              class="min-h-12 max-h-32 min-w-0 flex-1 py-3 font-body text-body text-foreground placeholder:text-muted-foreground"
            />
            <Button testID="model-button" accessibilityLabel="Model and effort" onPress={() => modelSheet.set(true)} class="group min-h-12 max-w-[38%] justify-center px-1">
              <View class="min-h-8 flex-row items-center gap-1 rounded-control px-1 group-active:bg-soft">
                <Text class="shrink truncate font-body text-caption font-medium text-muted-foreground">{modelName(chat.choice().model)}</Text>
                <Icon name="down" size={14} class="tint-muted-foreground" />
              </View>
            </Button>
            {/* Preserve the button when its action switches between Send and Stop. */}
            <Button
              testID="chat-send"
              accessibilityLabel={chat.busy() ? "Stop" : "Send"}
              onPress={() => (chat.busy() ? chat.stop() : send())}
              disabled={!chat.busy() && !chat.sendable(draft())}
              class="size-12 items-center justify-center active:opacity-85 disabled:opacity-30"
            >
              <View class="size-8 items-center justify-center rounded-control bg-primary">
                <If when={chat.busy()} else={<Icon name="send" size={16} class="tint-primary-foreground" />}>
                  <View class="size-3 rounded-[2px] bg-primary-foreground" />
                </If>
              </View>
            </Button>
          </View>
        </View>
      </View>
      <Sheet open={detailsOpen()} onOpenChange={(e) => { if (!e.open) detailsOpen.set(false); }} closeOnSwipe grabber grabberClass={SHEET_GRABBER} accessibilityLabel="Session details" popupClass={SHEET_POPUP} backdropClass={SHEET_BACKDROP}>
        <View class="gap-4 px-4 pt-4 pb-[env(safe-area-inset-bottom)]">
          <SectionLabel>SESSION DETAILS</SectionLabel>
          <Text testID="token-use" class="font-mono text-technical text-foreground">{chat.usage() ? tokenUse(chat.usage()!.totalTokens, chat.contextWindow()) : "No token usage yet"}</Text>
          <QuietButton label="Close" onPress={() => detailsOpen.set(false)} />
          <If when={!props.embedded}>
            <QuietButton label="Back to home" onPress={() => { detailsOpen.set(false); props.onClose(); }} />
          </If>
        </View>
      </Sheet>
      <ModelSheet chat={chat} open={modelSheet} onClose={() => modelSheet.set(false)} />
    </>
  );
}


/**
 * The files waiting in the composer: one removable chip each, with its name and state: progress while it
 * imports, its size (and dimensions or pages) once ready, why it failed and Retry.
 */
function AttachmentManager(props: { files: () => readonly PendingAttachment[]; onRemove: (id: string) => void; onRetry: (id: string) => void }) {
  return (
    <Scroll horizontal testID="attachments" class="mb-2" contentClass="gap-2">
      <Each of={props.files()}>
        {(file) => (
          <View testID={`attachment-${file().id}`} class={`h-10 max-w-64 flex-row items-center gap-2 rounded-control border bg-card pl-2 ${file().state === "failed" ? "border-destructive" : "border-border"}`}>
            <Icon name="file" size={16} class="tint-muted-foreground" />
            <Text class="shrink truncate font-body text-caption font-medium text-foreground">{file().displayName}</Text>
            <If when={file().state === "importing"}>
              <If when={file().sizeBytes > 0} else={<View testID={`attachment-progress-${file().id}`} class="h-1.5 w-4 animate-pulse bg-brand" />}>
                <Text testID={`attachment-progress-${file().id}`} class="font-mono text-technical text-muted-foreground">{progressOf(file())}</Text>
              </If>
            </If>
            <If when={file().state === "ready"}>
              <Text class="font-mono text-technical text-muted-foreground">{readyLabel(file().sizeBytes, file().metadata)}</Text>
            </If>
            <If when={file().state === "failed"}>
              <Text testID={`attachment-error-${file().id}`} class="shrink truncate text-xs text-destructive">{file().error?.message ?? "Failed"}</Text>
              <Button testID={`retry-${file().id}`} accessibilityLabel={`Retry ${file().displayName}`} onPress={() => props.onRetry(file().id)} class="h-10 justify-center px-1">
                <Text class="font-body text-caption font-medium text-foreground">Retry</Text>
              </Button>
            </If>
            <Button testID={`remove-${file().id}`} accessibilityLabel={`Remove ${file().displayName}`} onPress={() => props.onRemove(file().id)} class="size-10 items-center justify-center">
              <Icon name="close" size={14} class="tint-muted-foreground" />
            </Button>
          </View>
        )}
      </Each>
    </Scroll>
  );
}

/** "40%" of a declared size. */
function progressOf(file: PendingAttachment): string {
  return `${Math.min(99, Math.floor((file.copiedBytes / Math.max(1, file.sizeBytes)) * 100))}%`;
}

/** "2.3 MB · 1200×800", "812 B · 12 pages". */
function readyLabel(size: number, metadata?: AttachmentMetadata): string {
  const extra = metadata?.width && metadata.height ? `${metadata.width}×${metadata.height}` : metadata?.pageCount !== undefined ? `${metadata.pageCount} page${metadata.pageCount === 1 ? "" : "s"}` : null;
  return extra ? `${formatFileSize(size)} · ${extra}` : formatFileSize(size);
}

/** The files a sent message carried: a chip each, name and size. */
function SentAttachments(props: { refs: readonly AttachmentRef[] }) {
  return (
    <View testID="sent-attachments" class="max-w-[85%] flex-row flex-wrap justify-end gap-2">
      <Each of={[...props.refs]}>
        {(ref) => (
          <View testID={`sent-attachment-${ref().id}`} class="h-9 max-w-56 flex-row items-center gap-2 rounded-control border border-border bg-card px-2">
            <Icon name="file" size={14} class="tint-muted-foreground" />
            <Text class="shrink truncate font-body text-caption font-medium text-foreground">{ref().displayName}</Text>
            <Text class="font-mono text-technical text-muted-foreground">{readyLabel(ref().sizeBytes, ref().metadata)}</Text>
          </View>
        )}
      </Each>
    </View>
  );
}

/** "812 B", "3.4 KB", "1.2 MB". */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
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
      grabberClass={SHEET_GRABBER}
      accessibilityLabel="Model and effort"
      popupClass={`max-h-[85%] ${SHEET_POPUP}`}
      backdropClass={SHEET_BACKDROP}
    >
      <View class="gap-3 px-4 pt-4 pb-[env(safe-area-inset-bottom)]">
        <SectionLabel>MODEL</SectionLabel>
        <Scroll class="shrink" contentClass="border-t border-border">
          <Each of={[...MODELS]}>
            {(m) => (
              <Button
                testID={`model-${m().id}`}
                accessibilityLabel={m().name}
                onPress={() => chat.setChoice({ ...chat.choice(), model: m().id })}
                class={`flex-row items-stretch border-b border-border active:bg-soft ${chat.choice().model === m().id ? "bg-card" : ""}`}
              >
                {/* The selection marker: the brand stack as a band down the chosen row's edge. */}
                <View class="w-1">
                  <If when={chat.choice().model === m().id}>
                    <View class="w-0.5 flex-1 bg-brand" />
                  </If>
                </View>
                <View class="min-h-12 flex-1 flex-row items-center gap-2 px-3 py-2">
                  <Text class={`flex-1 font-body text-label text-foreground ${chat.choice().model === m().id ? "font-medium" : ""}`}>{m().name}</Text>
                  <Text class="font-mono text-technical text-muted-foreground">{`${formatTokens(m().contextWindow)} context`}</Text>
                  <View class="h-5 w-5 items-center justify-center">
                    <If when={chat.choice().model === m().id}>
                      <Icon name="check" size={18} />
                    </If>
                  </View>
                </View>
              </Button>
            )}
          </Each>
        </Scroll>
        <SectionLabel class="mt-2">REASONING EFFORT</SectionLabel>
        <View class="flex-row overflow-hidden rounded-md border border-border">
          <Each of={[...EFFORTS]}>
            {(effort, i) => (
              <Button
                testID={`effort-${effort()}`}
                accessibilityLabel={effortLabel(effort())}
                onPress={() => chat.setChoice({ ...chat.choice(), effort: effort() })}
                class={`min-h-12 flex-1 items-center justify-center ${i() > 0 ? "border-l border-border" : ""} ${chat.choice().effort === effort() ? "bg-primary" : "active:bg-soft"}`}
              >
                <Text class={`${BUTTON_TEXT} ${chat.choice().effort === effort() ? "text-primary-foreground" : "text-foreground"}`}>{effortLabel(effort())}</Text>
              </Button>
            )}
          </Each>
        </View>
        <PrimaryButton label="Done" onPress={props.onClose} class="mt-2" />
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
    <View testID={props.testID} class="flex-row overflow-hidden rounded-card border border-border bg-card">
      <View class="w-1 bg-code-error" />
      <View class="flex-1 gap-1.5 px-3 py-2.5">
        <View class="flex-row items-center gap-2">
          <Text class="flex-1 font-body text-label font-medium tracking-display text-foreground">{`${c().app} crashed`}</Text>
          <VersionBadge version={c().version} />
        </View>
        <Text style={{ numberOfLines: 3 }} class="font-mono text-technical text-code-error">{c().error.message}</Text>
        <If when={frame() !== ""}>
          <Text class="font-mono text-technical text-muted-foreground">{frame()}</Text>
        </If>
        <Text class="text-xs text-muted-foreground">
          {`${c().console.length} console line${c().console.length === 1 ? "" : "s"} attached${c().version === "stable" ? " · the fix goes into a Draft" : ""}`}
        </Text>
      </View>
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
      <If when={props.row().attachments.length > 0}>
        <SentAttachments refs={props.row().attachments} />
      </If>
      <If when={props.row().text !== ""}>
        <View
          accessibilityHint="Long press to edit and resend"
          onLongPress={() => props.onEdit(props.row())}
          class="min-h-12 max-w-[85%] justify-center"
        >
          <View class={`rounded-control border bg-surface px-3 py-2 ${props.editing() ? "border-foreground" : "border-border"}`}>
            <Text class="font-body text-message text-foreground">{props.row().text}</Text>
          </View>
        </View>
      </If>
    </View>
  );
}

/**
 * One reply. Its widgets are picked once: the reply's TextView is always there and takes the growing
 * Markdown, so a streamed chunk changes its text and never remakes it. Only the state around it (pending,
 * reasoning, how it ended) comes and goes, once each.
 */
function Reply(props: { row: () => ReplyRow; last: () => boolean; chat: Chat; onSignInAgain: () => void; miniApps?: MiniAppActions; artifacts?: ArtifactActions }) {
  const row = () => props.row();
  return (
    <View class="gap-2">
      <If when={row().phase() === "waiting"}>
        <View testID="reply-pending" class="w-8 animate-pulse py-1.5">
          <BrandBand />
        </View>
      </If>
      <If when={row().thinking() !== "" || row().tools().length > 0 || row().phase() === "reasoning"}>
        <View>
          <Button testID="activity-toggle" accessibilityLabel={row().thinkingOpen() ? "Hide activity" : "Show activity"} onPress={() => row().thinkingOpen.update((open) => !open)} class="min-h-12 flex-row items-center gap-2 self-start rounded-control pr-2 active:bg-soft">
            <Icon name="spark" size={14} class="tint-brand" />
            <Text class="font-body text-label font-medium text-muted-foreground">{row().phase() === "done" ? row().tools().length === 0 ? "Thought" : `${row().tools().length} steps completed` : "Working…"}</Text>
            <Icon name={row().thinkingOpen() ? "down" : "right"} size={14} class="tint-muted-foreground" />
          </Button>
          <If when={row().thinkingOpen()}>
            <View testID="activity-details" class="border-l border-border pl-3">
              <If when={row().thinking() !== ""}>
                <Text class="pb-1 font-body text-caption font-medium text-muted-foreground">THOUGHT</Text>
                <TextView markdown={row().thinking()} options={{ streaming: row().phase() !== "done" }} class="pb-2 font-body text-label text-muted-foreground" />
              </If>
              <Each of={row().tools()}>{(tool, i) => <ToolLine tool={tool()} first={i() === 0} />}</Each>
            </View>
          </If>
        </View>
      </If>
      <ReplyText row={props.row} />
      <If when={props.last() && row().phase() === "done" && !props.chat.busy() && canRegenerate(row().ending())}>
        <ReplyMenu chat={props.chat} />
      </If>
      <If when={props.miniApps && row().phase() === "done"}>
        <Each of={row().apps()}>{(app) => <MiniAppCard app={app()} actions={props.miniApps!} proposed={proposedKeep(row(), app())} />}</Each>
      </If>
      <If when={row().phase() === "done" && row().artifacts().length > 0}>
        <Each of={[...row().artifacts()]}>{(ref) => <ArtifactCard artifact={ref()} conversationId={props.chat.id} actions={props.artifacts} />}</Each>
      </If>
      <If when={row().ending()}>{(ending) => <Ending ending={ending()} last={props.last()} chat={props.chat} onSignInAgain={props.onSignInAgain} />}</If>
    </View>
  );
}

function ReplyMenu(props: { chat: Chat }) {
  const open = signal(false);
  return <View class="self-start">
    <IconButton label="Message options" icon="more" onPress={() => open.update((v) => !v)} />
    <If when={open()}><QuietButton label="Regenerate" onPress={() => { open.set(false); props.chat.regenerate(); }} /></If>
  </View>;
}

function AppContext(props: { app: string; miniApps?: MiniAppActions }) {
  const name = signal(props.app);
  props.miniApps?.get(props.app).then((s) => name.set(s.name), () => {});
  return <Text class="font-body text-caption text-muted-foreground">{name()}</Text>;
}

/** Regenerate is offered on a finished or stopped reply; a failed one has Retry, an interrupted one "Continue?". */
function canRegenerate(ending: ReplyEnding | null): boolean {
  return ending === null || ending.kind === "stopped";
}

/** One tool call as one hairline-divided row: a square that pulses brand while it runs (red for a problem), and its card. */
function ToolLine(props: { tool: ToolRow; first: boolean }) {
  return (
    <View testID="tool-card" class={`min-h-8 flex-row items-center gap-2 px-2 py-1 ${props.first ? "" : "border-t border-border"}`}>
      <View
        class={`h-1.5 w-1.5 ${props.tool.running() ? "animate-pulse bg-brand" : props.tool.card().problem ? "bg-destructive" : "bg-foreground"}`}
      />
      <TextView markdown={props.tool.card().text} class="flex-1 font-body text-caption text-muted-foreground" classes={{ code: "font-mono text-technical rounded-badge" }} />
    </View>
  );
}

/** An empty Conversation opened with "Edit with chat" (#31): which Mini App it is about, and how edits land. */
function EditingHint(props: { app: string; miniApps?: MiniAppActions }) {
  const name = signal(props.app);
  props.miniApps?.get(props.app).then((s) => name.set(s.name), () => {});
  return (
    <Text testID="chat-editing" class="mx-4 mt-3 border-l-2 border-brand pl-3 text-sm text-muted-foreground">
      {`Ask for a change to ${name()}. Edits go into a Draft that runs on a copy of its data; ${name()} stays as it is until you Keep.`}
    </Text>
  );
}

/** The reply's Agent called propose_keep for `app` (#31). */
function proposedKeep(row: ReplyRow, app: string): boolean {
  return row.tools().some((t) => t.card().proposedKeep === true && t.card().app === app);
}

/**
 * A Mini App the reply created or changed: its icon and name, "Draft" while it was never kept, Open, and
 * Keep and Discard while it has a Draft. Only the user keeps. After the Agent's propose_keep it asks
 * "Ready to keep?" (#31).
 */
function MiniAppCard(props: { app: string; actions: MiniAppActions; proposed?: boolean }) {
  const summary = signal<AppSummary | null>(null);
  const gone = signal(false);
  const preview = signal<string | null>(null);
  const busy = signal(false);
  const note = signal("");
  const menuOpen = signal(false);
  let latest = 0;
  effect(() => {
    props.actions.changed();
    const request = ++latest;
    props.actions.get(props.app).then(
      (s) => {
        if (request !== latest) return;
        summary.set(s);
        props.actions.preview?.(props.app, s.hasDraft ? "draft" : "stable").then((image) => { if (request === latest) preview.set(image); }, () => { if (request === latest) preview.set(null); });
      },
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
    <Card testID={`miniapp-card-${props.app}`} class="gap-2">
      <If when={!gone()} else={<Text class="text-sm text-muted-foreground">{`${props.app} was removed`}</Text>}>
        <If when={props.proposed === true && summary()?.hasDraft === true}>
          <Text testID={`ready-to-keep-${props.app}`} class="font-body text-caption font-medium text-muted-foreground">
            Ready to keep?
          </Text>
        </If>
        <View class="flex-row items-center gap-2">
          <View class="flex-1 gap-1">
            <Text class="font-body text-card-title font-medium text-foreground">{summary()?.name ?? props.app}</Text>
            <Text class="font-body text-caption text-muted-foreground">{statusOf(summary())}</Text>
          </View>
          <If when={summary()?.hasDraft === true}>
            <IconButton label="Draft options" icon="more" onPress={() => menuOpen.update((v) => !v)} />
          </If>
        </View>
        <If when={preview()}>{(src) => <Image testID={`preview-${props.app}`} accessibilityLabel={`Preview of ${summary()?.name ?? props.app}`} src={src()} style={{ width: "100%", height: 240, objectFit: "cover" }} class="rounded-control bg-surface" />}</If>
        <PrimaryButton testID={`open-${props.app}`} label={summary()?.hasDraft ? "Preview draft" : "Open app"} onPress={() => run("open it", () => props.actions.open(props.app))} disabled={summary() === null} />
        <If when={summary()?.hasDraft === true}>
          <QuietButton testID={`keep-${props.app}`} label="Keep changes" onPress={() => run("keep it", () => props.actions.keep(props.app))} />
          <If when={menuOpen()}><QuietButton testID={`discard-${props.app}`} label="Discard draft" destructive onPress={() => { menuOpen.set(false); run("discard it", () => props.actions.discard(props.app)); }} /></If>
        </If>
        <If when={note() !== ""}>
          <Text class="text-sm text-destructive">{note()}</Text>
        </If>
      </If>
    </Card>
  );
}

/**
 * A file the reply's Python published (C3): its name, type and size, a preview loaded once (a thumbnail, a few
 * lines or CSV rows, always shown as plain text), Save… and Share. One published before artifacts existed shows
 * its metadata only; one whose Conversation or snapshot is gone says so. Never opens the file.
 */
function ArtifactCard(props: { artifact: ArtifactCardRef; conversationId: () => string | null; actions?: ArtifactActions }) {
  const a = props.artifact;
  const key = a.id ?? `legacy-${a.name}`;
  const preview = signal<ArtifactPreviewResult | null>(null);
  const busy = signal(false);
  const note = signal<{ text: string; problem: boolean } | null>(null);
  let latest = 0;
  effect(() => {
    const conversation = props.conversationId();
    const actions = props.actions;
    if (a.id === null || conversation === null || !actions) return;
    const request = ++latest;
    actions.preview(conversation, a.id).then(
      (p) => request === latest && preview.set(p),
      () => request === latest && preview.set({ kind: "none" }),
    );
  });
  const gone = () => preview()?.kind === "gone";
  const usable = () => a.id !== null && props.actions !== undefined && props.conversationId() !== null && !gone();
  const act = async (what: "save" | "share") => {
    const conversation = props.conversationId();
    if (busy() || a.id === null || conversation === null || !props.actions) return;
    busy.set(true);
    note.set(null);
    try {
      if (what === "save") {
        const result = await props.actions.export(conversation, a.id);
        if (result.status === "saved") note.set({ text: "Saved", problem: false });
        else if (result.status === "failed") note.set({ text: `Couldn't save: ${result.message ?? "something went wrong."}`, problem: true });
      } else {
        const result = await props.actions.share(conversation, a.id);
        if (result.status !== "shared") note.set({ text: result.message ?? "Couldn't share it.", problem: true });
      }
    } catch (e) {
      note.set({ text: `Couldn't ${what} it: ${e instanceof Error ? e.message : String(e)}`, problem: true });
    }
    busy.set(false);
  };
  const meta = () => {
    if (a.id === null) return `${formatFileSize(a.sizeBytes)} · saved before artifacts`;
    if (gone()) return "No longer available";
    return `${a.mimeType ?? "application/octet-stream"} · ${formatFileSize(a.sizeBytes)}`;
  };
  return (
    <Card testID={`artifact-card-${key}`} accessibilityLabel={`Generated file ${a.name}`} class="gap-2">
      <View class="flex-row items-center gap-2">
        <Icon name="file" size={16} class="tint-muted-foreground" />
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="truncate font-body text-card-title font-medium text-foreground">{a.name}</Text>
          <Text testID={`artifact-meta-${key}`} class="font-mono text-technical text-muted-foreground">{meta()}</Text>
        </View>
        <If when={usable()}>
          <IconButton testID={`artifact-share-${key}`} label={`Share ${a.name}`} icon="share" onPress={() => void act("share")} />
        </If>
      </View>
      <If when={preview()}>{(p) => <ArtifactPreviewView id={key} name={a.name} preview={p()} />}</If>
      <If when={usable()}>
        <QuietButton testID={`artifact-export-${key}`} accessibilityLabel={`Save ${a.name}`} label="Save…" disabled={busy()} onPress={() => void act("save")} class="self-start" />
      </If>
      <If when={note()}>
        {(n) => <Text testID={`artifact-note-${key}`} class={`text-sm ${n().problem ? "text-destructive" : "text-muted-foreground"}`}>{n().text}</Text>}
      </If>
    </Card>
  );
}

/** A card's preview, as plain views: an image, or text in mono (CSV rows joined with ·). Markup is never rendered. */
function ArtifactPreviewView(props: { id: string; name: string; preview: ArtifactPreviewResult }) {
  const p = props.preview;
  switch (p.kind) {
    case "image":
      return (
        <Image
          testID={`artifact-preview-${props.id}`}
          accessibilityLabel={`Preview of ${props.name}`}
          src={`data:image/jpeg;base64,${p.image.data}`}
          style={{ width: "100%", height: 160, objectFit: "contain" }}
          class="rounded-control bg-surface"
        />
      );
    case "text":
    case "csv": {
      const lines = p.kind === "text" ? p.lines : [p.columns.join(" · "), ...p.rows.map((r) => r.join(" · "))];
      const more = p.kind === "text" ? p.cut : p.more;
      return (
        <View testID={`artifact-preview-${props.id}`} accessibilityLabel={`Preview of ${props.name}`} class="gap-0.5 rounded-control bg-surface px-2 py-1.5">
          <Each of={lines}>{(line, i) => <Text style={{ numberOfLines: 1 }} class={`font-mono text-technical ${p.kind === "csv" && i() === 0 ? "font-medium text-foreground" : "text-muted-foreground"}`}>{line() === "" ? " " : line()}</Text>}</Each>
          <If when={more}>
            <Text class="font-mono text-technical text-muted-foreground">…</Text>
          </If>
        </View>
      );
    }
    default:
      return <View />;
  }
}

function statusOf(app: AppSummary | null): string {
  if (!app) return "";
  if (!app.hasStable) return "Draft: not kept yet";
  return app.hasDraft ? "Draft pending" : "Kept";
}

/** The reply's Markdown, as it streams in. */
function ReplyText(props: { row: () => ReplyRow }) {
  chatStats.replyTexts++;
  return <TextView markdown={props.row().text()} options={{ streaming: props.row().phase() !== "done" }} selectable class="font-body text-body text-foreground" classes={{ code: "font-mono rounded-badge", codeBlockCode: "font-mono", codeBlock: "rounded-card" }} />;
}

function Ending(props: { ending: ReplyEnding; last: boolean; chat: Chat; onSignInAgain: () => void }) {
  // Read inside the binding: a recycled list cell hands this view another reply's ending.
  return (
    <View>
      {(() => {
        const e = props.ending;
        switch (e.kind) {
          case "stopped":
            return <Text class="font-body text-label font-medium tracking-button text-muted-foreground">Stopped</Text>;
          case "interrupted":
            return (
              <View class="gap-3 rounded-card border border-border bg-card px-4 py-3">
                <Text class="text-sm text-foreground">Morph0 was closed before this reply finished.</Text>
                <If when={props.last}>
                  <QuietButton label="Continue?" onPress={() => props.chat.retry()} class="self-start" />
                </If>
              </View>
            );
          case "sign_in_again":
            return (
              <View class="gap-3 rounded-card border border-destructive bg-card px-4 py-3">
                <Text class="font-body text-card-title font-medium tracking-display text-destructive">You were signed out</Text>
                <Text class="text-sm text-foreground">
                  ChatGPT signed you out, so this reply stopped. Sign in again, then ask again. Your Conversations and Mini Apps are kept.
                </Text>
                <PrimaryButton label="Sign in again" onPress={props.onSignInAgain} />
              </View>
            );
          case "usage_limit": {
            const reset = formatReset(e.resetsAt);
            return (
              <View class="gap-1 rounded-card border border-border bg-card px-4 py-3">
                <Text class="font-body text-card-title font-medium tracking-display text-foreground">You've reached your ChatGPT usage limit</Text>
                <Text class="text-sm text-muted-foreground">{reset ? `Your limit ${reset}.` : "Try again once your limit resets."}</Text>
              </View>
            );
          }
          case "failed":
            return (
              <View class="flex-row overflow-hidden rounded-card border border-border bg-card">
                <View class="w-1 bg-destructive" />
                <View class="flex-1 gap-3 px-4 py-3">
                  <Text class="text-sm text-foreground">{e.message}</Text>
                  <If when={e.retryable && props.last}>
                    <QuietButton label="Retry" onPress={() => props.chat.retry()} class="self-start" />
                  </If>
                </View>
              </View>
            );
        }
      })()}
    </View>
  );
}
