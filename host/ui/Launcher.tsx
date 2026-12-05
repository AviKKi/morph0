// The launcher (#27): the Mini Apps as cards (emoji on its colour, name, "Draft" for one never kept,
// "Draft pending" for one with an unkept edit, #31: it opens its Stable, whose Draft strip offers Try Draft).
// Tapping a card builds it if needed and opens it full screen (a crash or a failed build shows the crash
// screen, #29); a long press offers Delete, after a confirmation, and Keep for a Mini App never kept
// (#30). "Install demo Mini App" writes the checked-in ten-file demo and keeps it. The list follows every
// change to a Mini App (the Agent's too).
import { effect, signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import type { AppSummary } from "@morph0/contracts";
import { DEMO_APP, DEMO_FILES } from "./demo-app";
import { NET_DEMO_APP, NET_DEMO_FILES } from "./net-demo";
import { SENSORS_DEMO_APP, SENSORS_DEMO_FILES } from "./sensors-demo";
import { SMS_DEMO_APP, SMS_DEMO_FILES } from "./sms-demo";
import type { Services } from "../services";
import { Icon } from "./icons";
import { AppIconTile, DraftBadge, Hairline, SectionLabel } from "./parts";

export function Launcher(props: { services: Services }) {
  const { apps, runtime } = props.services;
  const list = signal<AppSummary[]>([]);
  const status = signal("");

  /** Lists the Mini Apps; a reply older than the latest request is dropped. */
  let latest = 0;
  const refresh = async () => {
    const request = ++latest;
    try {
      const all = await apps.list();
      if (request === latest) list.set(all);
    } catch (e) {
      status.set(`Couldn't read Mini Apps: ${messageOf(e)}`);
    }
  };

  const open = async (app: AppSummary) => {
    status.set(`Opening ${app.name}…`);
    const started = Date.now();
    try {
      await runtime.open(app.id, app.hasStable ? "stable" : "draft");
      console.log(`perf open ${app.id} ${Date.now() - started} ms`);
      if (status() === `Opening ${app.name}…`) status.set("");
    } catch (e) {
      status.set(`Couldn't open ${app.name}: ${messageOf(e)}`);
    }
  };

  /** A long press: Keep or Delete for a Mini App never kept (only a Draft), else straight to Delete's confirmation. */
  const longPress = async (app: AppSummary) => {
    if (app.hasStable || !app.hasDraft) return confirmDelete(app);
    const { action } = await AlertDialog.show({
      title: app.name,
      description: "A Draft: it hasn't been kept yet. Keep makes it the app you run.",
      actions: [
        { label: "Cancel", role: "cancel", id: "cancel" },
        { label: "Keep", id: "keep" },
        { label: "Delete", role: "destructive", id: "delete" },
      ],
    });
    if (action === "delete") return confirmDelete(app);
    if (action !== "keep") return;
    try {
      await apps.keep(app.id);
      status.set(`Kept ${app.name}`);
    } catch (e) {
      status.set(`Couldn't keep ${app.name}: ${messageOf(e)}`);
    }
    await refresh();
  };

  const confirmDelete = async (app: AppSummary) => {
    const { action } = await AlertDialog.show({
      title: `Delete ${app.name}?`,
      description: "Its code, its Draft and its data are removed. This can't be undone.",
      actions: [
        { label: "Cancel", role: "cancel", id: "cancel" },
        { label: "Delete", role: "destructive", id: "delete" },
      ],
    });
    if (action !== "delete") return;
    try {
      await runtime.close(app.id).catch(() => {});
      await apps.deleteApp(app.id);
      // Its Capability consent goes with it (#33): a new app with the same id asks again.
      await props.services.consent.forget(app.id).catch(() => {});
      status.set(`Deleted ${app.name}`);
    } catch (e) {
      status.set(`Couldn't delete ${app.name}: ${messageOf(e)}`);
    }
    await refresh();
  };

  const installDemo = async () => {
    status.set("Installing the demo…");
    try {
      const { id } = await apps.create(DEMO_APP);
      for (const [path, source] of Object.entries(DEMO_FILES)) await apps.writeFile(id, path, source);
      await apps.keep(id);
      status.set("");
    } catch (e) {
      status.set(`Couldn't install the demo: ${messageOf(e)}`);
    }
    await refresh();
  };

  // The network demo (#33): fetch behind the network Capability's consent.
  const installNetDemo = async () => {
    status.set("Installing the network demo…");
    try {
      const { id } = await apps.create(NET_DEMO_APP);
      for (const [path, source] of Object.entries(NET_DEMO_FILES)) await apps.writeFile(id, path, source);
      await apps.keep(id);
      status.set("");
    } catch (e) {
      status.set(`Couldn't install the network demo: ${messageOf(e)}`);
    }
    await refresh();
  };

  // The sensors and location demo (#34): watches behind their Capabilities' consent.
  const installSensorsDemo = async () => {
    status.set("Installing the sensors demo…");
    try {
      const { id } = await apps.create(SENSORS_DEMO_APP);
      for (const [path, source] of Object.entries(SENSORS_DEMO_FILES)) await apps.writeFile(id, path, source);
      await apps.keep(id);
      status.set("");
    } catch (e) {
      status.set(`Couldn't install the sensors demo: ${messageOf(e)}`);
    }
    await refresh();
  };

  // The SMS demo (#35): sms.query behind the sms.read Capability's consent and Android's READ_SMS.
  const installSmsDemo = async () => {
    status.set("Installing the SMS demo…");
    try {
      const { id } = await apps.create(SMS_DEMO_APP);
      for (const [path, source] of Object.entries(SMS_DEMO_FILES)) await apps.writeFile(id, path, source);
      await apps.keep(id);
      status.set("");
    } catch (e) {
      status.set(`Couldn't install the SMS demo: ${messageOf(e)}`);
    }
    await refresh();
  };

  // Again whenever a Mini App changes.
  effect(() => {
    props.services.appsChanged();
    void refresh();
  });

  return (
    <View class="gap-5 self-stretch">
      <If
        when={list().length === 0}
        else={
          <View class="flex-row flex-wrap gap-x-3 gap-y-2">
            {list().map((app) => (
              <AppCard app={app} onOpen={() => open(app)} onLongPress={() => longPress(app)} />
            ))}
          </View>
        }
      >
        <View class="items-center justify-center rounded-lg border border-border px-4 py-8">
          <Text class="text-body text-muted-foreground">No Mini Apps yet.</Text>
        </View>
      </If>
      <View class="gap-2">
        <SectionLabel>Demos</SectionLabel>
        <View class="overflow-hidden rounded-lg border border-border bg-card">
          <DemoRow testID="install-demo" label="Install demo Mini App" onPress={installDemo} />
          <Hairline />
          <DemoRow testID="install-net-demo" label="Install network demo" onPress={installNetDemo} />
          <Hairline />
          <DemoRow testID="install-sensors-demo" label="Install sensors demo" onPress={installSensorsDemo} />
          <Hairline />
          <DemoRow testID="install-sms-demo" label="Install SMS demo" onPress={installSmsDemo} />
        </View>
      </View>
      <If when={status() !== ""}>
        <View class="flex-row items-center gap-2">
          <View class="size-2 bg-brand" />
          <Text testID="launcher-status" class="flex-1 text-sm text-muted-foreground">{status()}</Text>
        </View>
      </If>
    </View>
  );
}

/** One install button in the demos list: a full-width row with a plus, pressed to a soft tint. */
function DemoRow(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <View testID={props.testID} onPress={props.onPress} class="h-12 flex-row items-center justify-between px-4 active:bg-soft">
      <Text class="text-[15px] text-foreground">{props.label}</Text>
      <Icon name="plus" size={18} class="tint-muted-foreground" />
    </View>
  );
}

function AppCard(props: { app: AppSummary; onOpen: () => void; onLongPress: () => void }) {
  const { app } = props;
  return (
    <View
      testID={`app-${app.id}`}
      accessibilityLabel={app.name}
      onPress={props.onOpen}
      onLongPress={props.onLongPress}
      class="w-[84px] items-center gap-1.5 rounded-lg py-2 active:bg-soft"
    >
      <AppIconTile emoji={app.icon.emoji} color={app.icon.color} size="md" />
      <Text class="w-full truncate text-center text-sm text-foreground">{app.name}</Text>
      <If when={app.hasDraft}>
        <DraftBadge pending={app.hasStable} class="self-center" />
      </If>
    </View>
  );
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
