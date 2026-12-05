// The Draft strip (#31): a full-width brand-orange band with near-black text, drawn by the Host over the top
// of the screen while a Mini App is shown.
// Kotlin starts the Mini App's view DRAFT_STRIP_HEIGHT below the status bar when its chrome.json asks for
// the strip, so this sits in that gap, over the Host's own page (which the view otherwise covers):
// - on a Draft: "Draft", Keep, Discard and "Reset Draft data";
// - on a Stable with a Draft pending: "Draft pending" and "Try Draft".
// Only the user keeps. Discard and reset ask first.
import { effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { AppSummary } from "@morph0/contracts";
import type { Services } from "../services";
import { confirmDiscard, confirmResetDraftData } from "./draft-dialogs";

/** The strip's height under the status bar, in dp: Kotlin's DRAFT_STRIP_DP (NshMiniAppScreen.kt) is the same. */
export const DRAFT_STRIP_HEIGHT = 48;

export function DraftStrip(props: { services: Services }) {
  const { apps, view } = props.services;
  const summary = signal<AppSummary | null>(null);
  const busy = signal(false);
  const note = signal("");

  /** The shown app's summary, again whenever it or any Mini App changes; a stale reply is dropped. */
  let latest = 0;
  effect(() => {
    props.services.appsChanged();
    const shown = view.shown();
    const request = ++latest;
    if (shown === null) return summary.set(null);
    apps.get(shown.app).then(
      (s) => request === latest && summary.set(s),
      () => request === latest && summary.set(null),
    );
  });

  const kind = (): "draft" | "pending" | null => {
    const shown = view.shown();
    const app = summary();
    if (shown === null || app === null || app.id !== shown.app || !app.hasDraft) return null;
    return shown.version === "draft" ? "draft" : "pending";
  };

  const run = async (what: string, action: (app: AppSummary) => Promise<void>) => {
    const app = summary();
    if (busy() || app === null) return;
    busy.set(true);
    note.set("");
    try {
      await action(app);
    } catch (e) {
      note.set(`Couldn't ${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
    busy.set(false);
  };

  const keep = () => run("keep", (app) => view.keep(app.id));
  const discard = () =>
    run("discard", async (app) => {
      if (await confirmDiscard(app)) await view.discard(app.id);
    });
  const reset = () =>
    run("reset Draft data", async (app) => {
      if (await confirmResetDraftData(app)) await view.resetDraftData(app.id);
    });
  const tryDraft = () => run("open the Draft", (app) => view.tryDraft(app.id));

  return (
    <If when={kind() !== null}>
      <View testID="draft-strip" class="bg-background pt-[env(safe-area-inset-top)]" style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
        <View class="bg-brand-orange" style={{ height: DRAFT_STRIP_HEIGHT }}>
          <View class="flex-1 flex-row items-center gap-1.5 pl-4 pr-2">
            <Text class="font-display text-[15px] font-semibold tracking-display text-brand-foreground">{kind() === "draft" ? "Draft" : "Draft pending"}</Text>
            <Text class="flex-1 truncate text-[13px] text-brand-foreground/70">{note() !== "" ? note() : (summary()?.name ?? "")}</Text>
            <If
              when={kind() === "draft"}
              else={<StripButton testID="strip-try-draft" label="Try Draft" onPress={tryDraft} primary />}
            >
              <StripButton testID="strip-reset" label="Reset Draft data" onPress={reset} />
              <StripButton testID="strip-discard" label="Discard" onPress={discard} />
              <StripButton testID="strip-keep" label="Keep" onPress={keep} primary />
            </If>
          </View>
          <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" class="flex-row" style={{ height: EDGE }}>
            <View class="flex-1 bg-brand" />
            <View class="flex-1 bg-brand-red" />
            <View class="flex-1 bg-brand-crimson" />
          </View>
        </View>
      </View>
    </If>
  );
}

/** The adjoining red stripes along the strip's bottom edge, inside its 48dp (BrandBand minus the orange it sits on). */
const EDGE = 3;

/** A compact 6pt-corner button on the orange: near-black fill for the main action, a near-black tint otherwise. */
function StripButton(props: { testID: string; label: string; onPress: () => void; primary?: boolean }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class={`h-8 items-center justify-center rounded-md px-2.5 ${props.primary ? "bg-brand-foreground active:opacity-80" : "bg-brand-foreground/10 active:bg-brand-foreground/20"}`}
    >
      <Text class={`font-display text-[13px] font-medium tracking-button ${props.primary ? "text-panel-foreground" : "text-brand-foreground"}`}>{props.label}</Text>
    </Button>
  );
}
