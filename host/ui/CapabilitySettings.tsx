// Per-Mini-App Capability toggles in settings (#33): one switch per Capability a Mini App declares
// (storage is always on). On is granted; off is denied, which ends the app's in-flight calls of it at
// once while the Mini App keeps running. Android's own permissions are never touched.
import { signal, Text, View } from "nsh";
import { Switch } from "nsh/base";
import type { AppSummary } from "@morph0/contracts";
import type { GrantState, PromptingCapability, Services } from "../services";
import { PROMPTING } from "../services";
import { CAPABILITY_TEXT } from "./ConsentScreen";

type Row = { app: AppSummary; capabilities: PromptingCapability[]; grants: Partial<Record<PromptingCapability, GrantState>> };

export function CapabilitySettings(props: { services: Services }) {
  const { apps, consent } = props.services;
  const rows = signal<Row[]>([]);
  const problem = signal("");

  const load = async () => {
    try {
      const out: Row[] = [];
      for (const app of await apps.list()) {
        const capabilities = PROMPTING.filter((c) => app.capabilities.includes(c));
        if (capabilities.length > 0) out.push({ app, capabilities, grants: await consent.grants(app.id) });
      }
      rows.set(out);
    } catch (e) {
      problem.set(`Couldn't read Mini Apps' Capabilities: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  void load();

  const toggle = async (row: Row, capability: PromptingCapability, on: boolean) => {
    const state: GrantState = on ? "granted" : "denied";
    rows.set(rows().map((r) => (r === row ? { ...r, grants: { ...r.grants, [capability]: state } } : r)));
    try {
      await consent.set(row.app.id, capability, state);
    } catch (e) {
      problem.set(`Couldn't change ${row.app.name}: ${e instanceof Error ? e.message : String(e)}`);
      await load();
    }
  };

  return (
    <View testID="capability-settings" class="gap-2">
      <Text class="text-sm font-semibold text-muted-foreground">Mini App Capabilities</Text>
      <If when={rows().length === 0}>
        <Text class="text-sm text-muted-foreground">No Mini App uses the internet, SMS, sensors or location.</Text>
      </If>
      <Each of={rows()}>
        {(row) => (
          <View class="gap-1">
            <Text class="text-base font-medium text-foreground">{`${row().app.icon.emoji} ${row().app.name}`}</Text>
            <Each of={row().capabilities}>
              {(capability) => (
                <Switch
                  testID={`grant-${row().app.id}-${capability()}`}
                  checked={row().grants[capability()] === "granted"}
                  onChange={({ checked }) => void toggle(row(), capability(), checked)}
                  class="flex-row-reverse items-center justify-between py-1.5"
                  trackClass="w-11 rounded-full bg-muted p-0.5 transition-colors checked:bg-foreground"
                  thumbClass="size-5 rounded-full bg-background shadow-sm transition-transform checked:translate-x-5"
                >
                  <Text class="flex-1 text-sm text-foreground">{`Use ${CAPABILITY_TEXT[capability()].title}`}</Text>
                </Switch>
              )}
            </Each>
          </View>
        )}
      </Each>
      <If when={problem() !== ""}>
        <Text class="text-sm text-destructive">{problem()}</Text>
      </If>
    </View>
  );
}
