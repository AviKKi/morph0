// The Conversations drawer (#24): a left drawer from home's history button, listing every Conversation,
// newest first. Tapping one opens it in the chat card; a long press offers Rename and Delete.
import { List, signal, Text, View } from "nsh";
import { AlertDialog, Button, Sheet } from "nsh/base";
import type { ConversationMeta, ConversationStore } from "@morph0/contracts";
import { Icon } from "./icons";
import { BrandBand, DRAWER_POPUP, Hairline, Headline, SHEET_BACKDROP } from "./parts";

export function HistoryButton(props: { onPress: () => void }) {
  return (
    <Button testID="history" accessibilityLabel="Conversations" onPress={props.onPress} class="h-11 w-11 items-center justify-center rounded-md active:bg-soft">
      <Icon name="history" />
    </Button>
  );
}

export function ConversationDrawer(props: {
  conversations: ConversationStore;
  open: () => boolean;
  onClose: () => void;
  /** The Conversation in the chat card, marked in the list. */
  current: () => string | null;
  onOpen: (id: string) => void;
  onRenamed: (id: string, title: string) => void;
  /** Called before a Conversation is deleted, so whatever shows it can let go. */
  onDelete: (id: string) => void;
}) {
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

/** Made on each opening, so the list is read fresh every time. */
function DrawerContent(props: Parameters<typeof ConversationDrawer>[0]) {
  const { conversations } = props;
  const list = signal<ConversationMeta[] | null>(null);
  const status = signal("");

  const refresh = async () => {
    try {
      list.set(await conversations.list());
    } catch (e) {
      list.set([]);
      status.set(`Couldn't read Conversations: ${messageOf(e)}`);
    }
  };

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

  void refresh();

  return (
    <View class="flex-1 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]">
      <BrandBand height={4} />
      <Headline class="px-5 pt-5 pb-4">Conversations</Headline>
      <Hairline />
      <If when={status() !== ""}>
        <View class="mx-5 mt-4 flex-row overflow-hidden rounded-md border border-border bg-card">
          <View class="w-1 bg-destructive" />
          <Text testID="drawer-status" class="flex-1 px-3 py-2 text-sm text-destructive">{status()}</Text>
        </View>
      </If>
      <If when={list()?.length === 0}>
        <View class="gap-3 px-5 pt-6">
          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" class="flex-row">
            <View class="size-2 bg-brand-orange" />
            <View class="size-2 bg-brand" />
            <View class="size-2 bg-brand-red" />
          </View>
          <Text class="text-body text-muted-foreground">No Conversations yet. Ask something on home to start one.</Text>
        </View>
      </If>
      <List
        testID="conversation-list"
        each={list() ?? []}
        keyExtractor={(c) => c.id}
        estimatedItemSize={65}
        style={{ flex: 1 }}
        contentClass="pb-4"
      >
        {(c) => (
          <View
            testID={`conversation-${c().id}`}
            accessibilityLabel={c().title}
            onPress={() => props.onOpen(c().id)}
            onLongPress={() => void actions(c())}
            class={`flex-row border-b border-border active:bg-soft ${c().id === props.current() ? "bg-surface" : ""}`}
          >
            <View class={`w-1 ${c().id === props.current() ? "bg-brand" : ""}`} />
            <View class="flex-1 gap-1 py-3 pr-5 pl-4">
              <Text class={`truncate text-base text-foreground ${c().id === props.current() ? "font-medium" : ""}`}>{c().title}</Text>
              <Text class="truncate text-xs text-muted-foreground">{subtitle(c())}</Text>
            </View>
          </View>
        )}
      </List>
    </View>
  );
}

/** "9:41 AM" today, "Mon, Dec 1" before; with the linked Mini App when there is one. */
export function subtitle(c: ConversationMeta, now: number = Date.now()): string {
  const at = new Date(c.updatedAt);
  const when =
    new Date(now).toDateString() === at.toDateString()
      ? at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return c.app ? `${when} · ${c.app}` : when;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
