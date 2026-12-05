// Per-Mini-App Capability toggles in settings (#33): one switch per Capability a Mini App declares
// (storage is always on). On is granted; off is denied, which ends the app's in-flight calls of it at
// once while the Mini App keeps running. Android's own permissions are never touched.
import { signal, Text, View } from "nsh";
import { Switch } from "nsh/base";
import type { AppSummary } from "@morph0/contracts";
import type { GrantState, PromptingCapability, Services } from "../services";
import { PROMPTING } from "../services";
import { CAPABILITY_TEXT } from "./ConsentScreen";
import { AppIconTile, Hairline, SectionLabel } from "./parts";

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
      <SectionLabel>Mini App Capabilities</SectionLabel>
      <If when={rows().length === 0}>
        <View class="rounded-card border border-border bg-card px-4 py-4">
          <Text class="text-sm text-muted-foreground">No Mini App uses the internet, SMS, sensors or location.</Text>
        </View>
      </If>
      <Each of={rows()}>
        {(row) => (
          <View class="overflow-hidden rounded-card border border-border bg-background">
            <AppHeader app={row().app} />
            <Each of={row().capabilities}>
              {(capability) => (
                <View>
                  <Hairline />
                  <Switch
                    testID={`grant-${row().app.id}-${capability()}`}
                    checked={row().grants[capability()] === "granted"}
                    onChange={({ checked }) => void toggle(row(), capability(), checked)}
                    class="min-h-12 flex-row-reverse items-center justify-between gap-3 px-4 py-2 active:bg-soft"
                    trackClass="w-11 rounded-control border border-border bg-muted p-0.5 transition-colors checked:border-primary checked:bg-primary"
                    thumbClass="size-5 rounded-sm bg-muted-foreground shadow-sm transition-transform checked:translate-x-[18px] checked:bg-primary-foreground"
                  >
                    <Text class="flex-1 text-[15px] text-foreground">{`Use ${CAPABILITY_TEXT[capability()].title}`}</Text>
                  </Switch>
                </View>
              )}
            </Each>
          </View>
        )}
      </Each>
      <If when={problem() !== ""}>
        <View class="flex-row items-center gap-2">
          <View class="size-2 bg-destructive" />
          <Text class="flex-1 text-sm text-destructive">{problem()}</Text>
        </View>
      </If>
    </View>
  );
}

/**
 * A group's header: the Mini App's icon tile, then its name. The name's text stays "💱 Rates" (what tests
 * and screen readers read): the emoji is a hidden 1pt span in it, the tile shows it.
 */
function AppHeader(props: { app: AppSummary }) {
  return (
    <View class="flex-row items-center gap-3 bg-surface px-4 py-3">
      <AppIconTile emoji={props.app.icon.emoji} color={props.app.icon.color} size="sm" />
      <Text class="flex-1 truncate font-body text-card-title font-medium tracking-display text-foreground">
        <Text class="text-[1px] text-transparent">{`${props.app.icon.emoji} `}</Text>
        {props.app.name}
      </Text>
    </View>
  );
}
