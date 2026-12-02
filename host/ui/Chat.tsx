// The chat (#23): "Ask or build…" on home, and the chat card that slides over the launcher with the reply
// streaming in (Markdown, code, tables and formulas through TextView). Swipe the card down or press Back to
// return to the launcher.
import { Image, List, signal, Text, View } from "nsh";
import { Button, Input, Sheet, TextView } from "nsh/base";
import type { Chat, ReplyEnding, ReplyRow, UserRow } from "./chat-state";
import { formatReset } from "./chat-state";
import { PrimaryButton, QuietButton } from "./parts";

/** How many reply text views were made. Only tests read it: a streamed chunk must update a reply's text, not remake it. */
export const chatStats = { replyTexts: 0 };

const ICONS = {
  send: "M12 19V5M6 11l6-6 6 6",
  down: "M6 9l6 6 6-6",
  spark: "M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z",
  history: "M3 12a9 9 0 1 0 2.6-6.4L3 8M3 3v5h5M12 7v5l3 2",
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

/** The chat as a card over the launcher. */
export function ChatCard(props: { chat: Chat; open: () => boolean; onClose: () => void; onSignInAgain: () => void }) {
  const { chat } = props;
  const draft = signal("");
  const send = () => {
    const text = draft().trim();
    if (text === "" || chat.busy()) return;
    draft.set("");
    chat.send(text);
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
          <Text testID="chat-title" class="flex-1 truncate text-center text-base font-semibold text-foreground">
            {chat.title()}
          </Text>
          <View class="w-11" />
        </View>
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
            <If when={row().kind === "user"} else={<Reply row={() => row() as ReplyRow} last={() => row().id === lastId()} chat={chat} onSignInAgain={props.onSignInAgain} />}>
              <UserBubble row={() => row() as UserRow} />
            </If>
          )}
        </List>
        {/* In the column, not the Sheet's footer: the footer overlays the panel and would hide the list's end. */}
        <View class="px-3 pt-2 pb-[env(safe-area-inset-bottom)]">
          <View class="flex-row items-end gap-2 rounded-3xl border border-border bg-muted pl-4 pr-1.5 py-1.5">
            <Input
              testID="chat-input"
              value={draft()}
              onChange={({ value }) => draft.set(value)}
              onSubmit={send}
              submitBehavior="submit"
              returnKeyType="send"
              multiline
              placeholder="Ask or build…"
              class="max-h-32 flex-1 py-2 text-base text-foreground"
            />
            {/* One button that is Send or Stop: swapping two buttons would leave the hidden one's state stale. */}
            <Button
              testID="chat-send"
              accessibilityLabel={chat.busy() ? "Stop" : "Send"}
              onPress={() => (chat.busy() ? chat.stop() : send())}
              disabled={!chat.busy() && draft().trim() === ""}
              class="h-10 w-10 items-center justify-center rounded-full bg-foreground active:opacity-80 disabled:opacity-30"
            >
              <If when={chat.busy()} else={<Icon name="send" class="tint-background" />}>
                <View class="h-3.5 w-3.5 rounded-sm bg-background" />
              </If>
            </Button>
          </View>
        </View>
      </View>
    </Sheet>
  );
}

function UserBubble(props: { row: () => UserRow }) {
  return (
    <View class="items-end">
      <View class="max-w-[85%] rounded-3xl bg-muted px-4 py-2.5">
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
function Reply(props: { row: () => ReplyRow; last: () => boolean; chat: Chat; onSignInAgain: () => void }) {
  const row = () => props.row();
  return (
    <View class="gap-2">
      <If when={row().phase() === "waiting"}>
        <View testID="reply-pending" class="h-3 w-3 animate-pulse rounded-full bg-foreground" />
      </If>
      <If when={row().phase() === "reasoning"}>
        <View class="flex-row items-center gap-1.5">
          <Icon name="spark" size={14} class="tint-muted-foreground" />
          <Text class="animate-pulse text-sm font-medium text-muted-foreground">Reasoning…</Text>
        </View>
      </If>
      {/* Always there, like the reply's text: it streams the summary while reasoning, and empties after. */}
      <TextView
        markdown={row().phase() === "reasoning" ? row().thinking() : ""}
        options={{ streaming: true }}
        class={row().phase() === "reasoning" ? "border-l-2 border-border pl-3 text-sm text-muted-foreground" : ""}
      />
      <ReplyText row={props.row} />
      <If when={row().ending()}>{(ending) => <Ending ending={ending()} last={props.last()} chat={props.chat} onSignInAgain={props.onSignInAgain} />}</If>
    </View>
  );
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
