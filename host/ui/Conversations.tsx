// Conversation history and its actions. Rows use the index and the current Mini App catalog.
import { effect, List, platform, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input, Sheet } from "nsh/base";
import type { AppSummary, ConversationMeta, ConversationStore } from "@morph0/contracts";
import type { LiveConversationHistory } from "./chat-state";
import { Icon } from "./icons";
import { AppIconTile, bottomInset, BUTTON_TEXT, DRAWER_POPUP, Hairline, Headline, SectionLabel, SHEET_BACKDROP } from "./parts";

type DrawerProps = {
  conversations: Pick<ConversationStore, "list" | "rename" | "delete">;
  listApps: () => Promise<AppSummary[]>;
  appsChanged: () => number;
  history: (id: string) => LiveConversationHistory | undefined;
  open: () => boolean;
  onClose: () => void;
  current: () => string | null;
  onOpen: (id: string) => void;
  onNew: () => void;
  onSettings: () => void;
  onRenamed: (id: string, title: string) => void;
  /** Called before a Conversation is deleted, so whatever shows it can let go. */
  onDelete: (id: string) => void;
};

export function ConversationDrawer(props: DrawerProps) {
  return (
    <Sheet
      open={props.open()}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      side="left"
      accessibilityLabel="Conversations"
      popupClass={DRAWER_POPUP}
      backdropClass={SHEET_BACKDROP}
    >
      <DrawerContent {...props} />
    </Sheet>
  );
}

function DrawerContent(props: DrawerProps) {
  const { conversations } = props;
  const list = signal<ConversationMeta[] | null>(null);
  const apps = signal(new Map<string, AppSummary>());
  const status = signal("");
  const query = signal("");
  let request = 0;

  const refresh = async () => {
    const seq = ++request;
    try {
      const saved = await conversations.list();
      if (seq === request) list.set(saved);
    } catch (e) {
      if (seq !== request) return;
      list.set([]);
      status.set(`Couldn't read Conversations: ${messageOf(e)}`);
    }
  };

  effect(() => {
    if (!props.open()) return;
    query.set("");
    status.set("");
    void refresh();
  });
  effect(() => {
    if (!props.open()) return;
    props.appsChanged();
    let current = true;
    void props.listApps().then(
      (list) => { if (current) apps.set(new Map(list.map((app) => [app.id, app]))); },
      () => {},
    );
    return () => { current = false; };
  });

  const rename = async (c: ConversationMeta) => {
    const { action, value } = await AlertDialog.show({
      title: "Rename Conversation",
      input: { defaultValue: c.title, selectTextOnFocus: true, required: true, placeholder: "Title" },
      actions: [
        { label: "Cancel", role: "cancel", id: "cancel" },
        { label: "Rename", role: "default", id: "rename" },
      ],
    });
    const title = (value ?? "").replace(/\s+/g, " ").trim();
    if (action !== "rename" || title === "") return;
    try {
      await conversations.rename(c.id, title);
      props.onRenamed(c.id, title);
    } catch (e) {
      status.set(`Couldn't rename: ${messageOf(e)}`);
    }
    await refresh();
  };

  const remove = async (c: ConversationMeta) => {
    const { action } = await AlertDialog.show({
      title: `Delete “${c.title}”?`,
      description: "Its messages are removed from this phone. Mini Apps it made are kept.",
      actions: [
        { label: "Cancel", role: "cancel", id: "cancel" },
        { label: "Delete", role: "destructive", id: "delete" },
      ],
    });
    if (action !== "delete") return;
    props.onDelete(c.id);
    try {
      await conversations.delete(c.id);
    } catch (e) {
      status.set(`Couldn't delete: ${messageOf(e)}`);
    }
    await refresh();
  };

  const actions = async (c: ConversationMeta) => {
    const { action } = await AlertDialog.show({
      title: c.title,
      presentation: "actionSheet",
      actions: [
        { label: "Rename", id: "rename" },
        { label: "Delete", role: "destructive", id: "delete" },
        { label: "Cancel", role: "cancel", id: "cancel" },
      ],
    });
    if (action === "rename") await rename(c);
    else if (action === "delete") await remove(c);
  };


  const appOf = (c: ConversationMeta) => {
    const id = c.app ?? props.history(c.id)?.app ?? c.history?.app;
    return id ? apps().get(id) : undefined;
  };
  const rows = () => {
    const search = query().trim().toLocaleLowerCase();
    const matches = (list() ?? []).filter((c) => !search ||
      c.title.toLocaleLowerCase().includes(search) || appOf(c)?.name.toLocaleLowerCase().includes(search));
    return groupByDay(matches);
  };

  return (
    <View class={`flex-1 pt-[env(safe-area-inset-top)] pl-[env(safe-area-inset-left)] ${bottomInset(platform.os === "android")}`}>
      <View class="min-h-14 flex-row items-center justify-between gap-2 px-4">
        <Headline class="flex-1">Conversations</Headline>
        <Button testID="close-history" accessibilityLabel="Close conversation history" onPress={props.onClose} class="size-12 items-center justify-center rounded-md active:bg-soft">
          <Icon name="close" />
        </Button>
      </View>
      <Hairline />
      <View class="gap-3 px-4 pt-4 pb-2">
        <Button testID="history-new-chat" onPress={props.onNew} class="min-h-12 flex-row items-center justify-center gap-2 rounded-md bg-primary px-3 active:opacity-85">
          <Icon name="compose" size={18} class="tint-primary-foreground" />
          <Text class={`${BUTTON_TEXT} text-primary-foreground`}>New conversation</Text>
        </Button>
        <View class="min-h-12 flex-row items-center gap-2 rounded-md border border-border bg-surface px-3">
          <Icon name="search" size={18} class="tint-muted-foreground" />
          <Input testID="conversation-search" accessibilityLabel="Search conversations" value={query()} onChange={({ value }) => query.set(value)} placeholder="Search conversations" returnKeyType="search" class="min-h-12 flex-1 text-sm text-foreground placeholder:text-muted-foreground" />
        </View>
        <If when={status()}>
          <Text testID="drawer-status" class="text-sm text-destructive">{status()}</Text>
        </If>
      </View>
      <If when={list() !== null && rows().length === 0 && !status()}>
        <Text class="px-4 pt-4 text-body text-muted-foreground">{list()?.length === 0 ? "No conversations yet." : "No matching conversations."}</Text>
      </If>
      <List
        testID="conversation-list"
        each={rows()}
        keyExtractor={(row) => row.key}
        estimatedItemSize={60}
        keyboardDismissMode="on-drag"
        style={{ flex: 1 }}
        contentClass="px-4 pb-4"
      >
        {(row) => {
          const c = () => row().conversation;
          return (
            <If when={c()} else={<View class="pt-4 pb-2"><SectionLabel>{row().label}</SectionLabel></View>}>
              {(conversation) => (
                <HistoryRow
                  conversation={conversation()}
                  app={appOf(conversation())}
                  history={props.history(conversation().id)}
                  selected={conversation().id === props.current()}
                  onOpen={() => props.onOpen(conversation().id)}
                  onActions={() => void actions(conversation())}
                />
              )}
            </If>
          );
        }}
      </List>
      <Hairline />
      <Button testID="history-settings" onPress={props.onSettings} class="mx-4 min-h-12 flex-row items-center gap-3 rounded-md px-2 active:bg-soft">
        <Icon name="settings" size={19} />
        <Text class="font-display text-button font-medium tracking-button text-foreground">Settings</Text>
      </Button>
    </View>
  );
}

function HistoryRow(props: {
  conversation: ConversationMeta;
  app?: AppSummary;
  history?: LiveConversationHistory;
  selected: boolean;
  onOpen: () => void;
  onActions: () => void;
}) {
  const status = () => {
    if (props.history?.running) return "Running";
    if (props.history?.interrupted ?? props.conversation.turnInFlight) return "Interrupted";
    if (props.history?.failed ?? props.conversation.history?.failed) return "Error";
    if (props.app?.hasDraft) return "Draft pending";
    return "";
  };
  const detail = () => [props.app?.name, status()].filter(Boolean).join(" · ");
  return (
    <View
      testID={`conversation-${props.conversation.id}`}
      accessibilityLabel={props.conversation.title}
      accessibilityHint={detail() || undefined}
      accessibilityState={{ selected: props.selected, busy: status() === "Running" }}
      onPress={props.onOpen}
      onLongPress={props.onActions}
      class={`min-h-14 flex-row items-center gap-3 border-b border-border px-2 py-2 active:bg-soft ${props.selected ? "bg-surface" : ""}`}
    >
      <If when={props.selected}><View class="absolute bottom-0 left-0 top-0 w-0.5 bg-brand" /></If>
      <If when={props.app} else={
        <View class="size-8 items-center justify-center rounded-md bg-soft"><Icon name="chat" size={17} class="tint-muted-foreground" /></View>
      }>
        {(app) => <AppIconTile emoji={app().icon.emoji} color={app().icon.color} size="xs" />}
      </If>
      <View class="flex-1 gap-0.5">
        <Text class={`truncate text-base text-foreground ${props.selected ? "font-medium" : ""}`}>{props.conversation.title}</Text>
        <If when={detail()}><Text class="truncate text-xs text-muted-foreground">{detail()}</Text></If>
      </View>
      <If when={status() === "Running"}>
        <View class="animate-pulse motion-reduce:animate-none"><Icon name="activity" size={15} class="tint-brand" /></View>
      </If>
      <If when={status() === "Error" || status() === "Interrupted"}>
        <Icon name="alert" size={15} class="tint-destructive" />
      </If>
      <If when={status() === "Draft pending"}><View class="size-1.5 bg-brand-orange" /></If>
    </View>
  );
}

type HistoryItem = { key: string; label?: string; conversation?: ConversationMeta };

/** The store lists conversations newest first. Insert a heading at each local calendar boundary. */
function groupByDay(conversations: ConversationMeta[], now = new Date()): HistoryItem[] {
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const items: HistoryItem[] = [];
  let previous = "";
  for (const conversation of conversations) {
    const at = new Date(conversation.updatedAt);
    const day = at.toDateString();
    if (day !== previous) {
      const label = day === now.toDateString() ? "Today" : day === yesterday.toDateString() ? "Yesterday" :
        at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: at.getFullYear() === now.getFullYear() ? undefined : "numeric" });
      items.push({ key: `day-${day}`, label });
      previous = day;
    }
    items.push({ key: conversation.id, conversation });
  }
  return items;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
