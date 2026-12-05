// The launcher opens kept apps and puts drafts in a separate review section.
import { effect, signal, Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import type { AppSummary } from "@morph0/contracts";
import { DEMO_APP, DEMO_FILES } from "./demo-app";
import { NET_DEMO_APP, NET_DEMO_FILES } from "./net-demo";
import { SENSORS_DEMO_APP, SENSORS_DEMO_FILES } from "./sensors-demo";
import { SMS_DEMO_APP, SMS_DEMO_FILES } from "./sms-demo";
import type { Services } from "../services";
import { Icon } from "./icons";
import { AppIconTile, Hairline, Title } from "./parts";

export function Launcher(props: { services: Services; discover: boolean; onCreate: () => void }) {
  const { apps, runtime } = props.services;
  const list = signal<AppSummary[]>([]);
  const status = signal("");
  const drafts = () => list().filter((app) => app.hasDraft);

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

  const open = async (app: AppSummary, draft = false) => {
    status.set(`Opening ${app.name}…`);
    const started = Date.now();
    try {
      await runtime.open(app.id, draft || !app.hasStable ? "draft" : "stable");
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
    <View class="gap-6 self-stretch">
      <If when={!props.discover}>
        <View class="flex-row flex-wrap gap-y-1">
          {list().filter((app) => app.hasStable).map((app) => (
            <AppCard app={app} onOpen={() => open(app)} onLongPress={() => longPress(app)} />
          ))}
          <View testID="create-app" accessibilityLabel="Create an app" onPress={props.onCreate} class="w-1/4 items-center gap-1.5 rounded-control px-1 py-2 active:bg-soft">
            <View class="size-14 items-center justify-center rounded-app bg-primary">
              <Icon name="plus" size={20} class="tint-primary-foreground" />
            </View>
            <Text class="w-full text-center font-body text-label text-foreground">Create</Text>
          </View>
        </View>
        <If when={drafts().length > 0}>
          <View class="gap-2">
            <Title small>Pending drafts</Title>
            <View class="border-y border-border bg-surface">
              {drafts().map((app, i) => (
                <View
                  testID={`draft-${app.id}`}
                  accessibilityLabel={`Preview draft of ${app.name}`}
                  onPress={() => open(app, true)}
                  onLongPress={() => longPress(app)}
                  class={`min-h-12 flex-row items-center gap-2 px-3 py-1.5 active:bg-soft ${i > 0 ? "border-t border-border" : ""}`}
                >
                  <AppIconTile emoji={app.icon.emoji} color={app.icon.color} size="sm" />
                  <View class="flex-1">
                    <Text class="font-body text-label text-foreground">{app.name}</Text>
                    <Text class="font-body text-caption text-muted-foreground">{app.hasStable ? "Unkept changes" : "New app"}</Text>
                  </View>
                  <Icon name="right" size={16} class="tint-muted-foreground" />
                </View>
              ))}
            </View>
          </View>
        </If>
      </If>
      <If when={props.discover}>
        <View class="gap-2">
          <Text class="pb-2 text-body text-muted-foreground">Install a sample app to try it on your device.</Text>
          <View class="border-y border-border bg-surface">
            <DemoRow testID="install-demo" label="Install demo Mini App" onPress={installDemo} />
            <Hairline />
            <DemoRow testID="install-net-demo" label="Install network demo" onPress={installNetDemo} />
            <Hairline />
            <DemoRow testID="install-sensors-demo" label="Install sensors demo" onPress={installSensorsDemo} />
            <Hairline />
            <DemoRow testID="install-sms-demo" label="Install SMS demo" onPress={installSmsDemo} />
          </View>
        </View>
      </If>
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
      <Text class="font-body text-label text-foreground">{props.label}</Text>
      <Icon name="plus" size={16} class="tint-muted-foreground" />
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
      class="w-1/4 items-center gap-1.5 rounded-control px-1 py-2 active:bg-soft"
    >
      <AppIconTile emoji={app.icon.emoji} color={app.icon.color} size="md" />
      <Text class="w-full truncate text-center font-body text-label text-foreground">{app.name}</Text>
    </View>
  );
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
