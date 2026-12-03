// The amber Draft strip (#31), drawn by the Host over the top of the screen while a Mini App is shown.
// Kotlin starts the Mini App's view DRAFT_STRIP_HEIGHT below the status bar when its chrome.json asks for
// the strip, so this sits in that gap, over the Host's own page (which the view otherwise covers):
// - on a Draft: "Draft", Keep, Discard and "Reset data" (reset Draft data);
// - on a Stable with a Draft pending: "Draft pending" and "Try Draft".
// Only the user keeps. Discard and reset ask first.
import { effect, signal, Text, View } from "nsh";
import { AlertDialog, Button } from "nsh/base";
import type { AppSummary } from "@morph0/contracts";
import type { Services } from "../services";

/** The strip's height under the status bar, in dp: Kotlin's DRAFT_STRIP_DP (NshMiniAppScreen.kt) is the same. */
export const DRAFT_STRIP_HEIGHT = 48;

const AMBER = { background: "#fde68a", text: "#78350f", button: "#fffbeb", border: "#f59e0b" };

/** Asks before a Discard; true to go ahead. A never-kept Mini App is deleted with its Draft. */
export async function confirmDiscard(app: AppSummary): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: `Discard the Draft of ${app.name}?`,
    description: app.hasStable
      ? `Its changes and Draft data are thrown away. ${app.name} stays as it was, with your data.`
      : `${app.name} was never kept, so it is deleted.`,
    actions: [
      { label: "Cancel", role: "cancel", id: "cancel" },
      { label: "Discard", role: "destructive", id: "discard" },
    ],
  });
  return action === "discard";
}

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
      const { action } = await AlertDialog.show({
        title: "Reset Draft data?",
        description: `The Draft's data becomes a fresh copy of ${app.name}'s real data, and the Draft starts again on it.`,
        actions: [
          { label: "Cancel", role: "cancel", id: "cancel" },
          { label: "Reset", id: "reset" },
        ],
      });
      if (action === "reset") await view.resetDraftData(app.id);
    });
  const tryDraft = () => run("open the Draft", (app) => view.tryDraft(app.id));

  return (
    <If when={kind() !== null}>
      <View
        testID="draft-strip"
        class="pt-[env(safe-area-inset-top)]"
        style={{ position: "absolute", top: 0, left: 0, right: 0, backgroundColor: AMBER.background, borderBottomWidth: 1, borderColor: AMBER.border }}
      >
        <View style={{ height: DRAFT_STRIP_HEIGHT, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12 }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: AMBER.text }}>{kind() === "draft" ? "Draft" : "Draft pending"}</Text>
          <Text class="flex-1 truncate" style={{ fontSize: 13, color: AMBER.text }}>
            {note() !== "" ? note() : (summary()?.name ?? "")}
          </Text>
          <If
            when={kind() === "draft"}
            else={<StripButton testID="strip-try-draft" label="Try Draft" onPress={tryDraft} primary />}
          >
            <StripButton testID="strip-reset" label="Reset data" onPress={reset} />
            <StripButton testID="strip-discard" label="Discard" onPress={discard} />
            <StripButton testID="strip-keep" label="Keep" onPress={keep} primary />
          </If>
        </View>
      </View>
    </If>
  );
}

function StripButton(props: { testID: string; label: string; onPress: () => void; primary?: boolean }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      class="active:opacity-70"
      style={{
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: props.primary ? AMBER.text : AMBER.button,
      }}
    >
      <Text style={{ fontSize: 13, fontWeight: "600", color: props.primary ? AMBER.button : AMBER.text }}>{props.label}</Text>
    </Button>
  );
}
