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
    <View style={{ alignSelf: "stretch", gap: 16 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        {list().map((app) => (
          <AppCard app={app} onOpen={() => open(app)} onLongPress={() => longPress(app)} />
        ))}
      </View>
      <If when={list().length === 0}>
        <Text class="text-base text-muted-foreground">No Mini Apps yet.</Text>
      </If>
      <View testID="install-demo" onPress={installDemo} style={{ alignSelf: "flex-start", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: "#ede9fe" }} activeStyle={{ opacity: 0.6 }}>
        <Text style={{ fontSize: 15, color: "#4c1d95", fontWeight: "600" }}>Install demo Mini App</Text>
      </View>
      <View testID="install-net-demo" onPress={installNetDemo} style={{ alignSelf: "flex-start", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: "#cffafe" }} activeStyle={{ opacity: 0.6 }}>
        <Text style={{ fontSize: 15, color: "#164e63", fontWeight: "600" }}>Install network demo</Text>
      </View>
      <View testID="install-sensors-demo" onPress={installSensorsDemo} style={{ alignSelf: "flex-start", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: "#dcfce7" }} activeStyle={{ opacity: 0.6 }}>
        <Text style={{ fontSize: 15, color: "#14532d", fontWeight: "600" }}>Install sensors demo</Text>
      </View>
      <View testID="install-sms-demo" onPress={installSmsDemo} style={{ alignSelf: "flex-start", paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: "#ede9fe" }} activeStyle={{ opacity: 0.6 }}>
        <Text style={{ fontSize: 15, color: "#4c1d95", fontWeight: "600" }}>Install SMS demo</Text>
      </View>
      <If when={status() !== ""}>
        <Text testID="launcher-status" class="text-sm text-muted-foreground">{status()}</Text>
      </If>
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
      activeStyle={{ opacity: 0.6 }}
      style={{ width: 96, alignItems: "center", gap: 6, paddingVertical: 8 }}
    >
      <View style={{ width: 64, height: 64, borderRadius: 18, backgroundColor: app.icon.color, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ fontSize: 32 }}>{app.icon.emoji}</Text>
      </View>
      <Text class="truncate text-sm text-foreground">
        {app.name}
      </Text>
      <If when={app.hasDraft}>
        <Text style={{ fontSize: 11, color: "#b45309", fontWeight: "600" }}>{app.hasStable ? "Draft pending" : "Draft"}</Text>
      </If>
    </View>
  );
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
