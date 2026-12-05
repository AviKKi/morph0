// The crash screen (#29): a Mini App threw, or its build failed on open. It shows what the Agent will be
// given (the error, its stack mapped to source files, the last console lines, Stable or Draft) and
// offers "Restart app" and "Ask Agent to fix", which hands the report to a new Conversation (#32).
//
// Kotlin keeps a crashed view hidden under this screen. Restart reloads it (or builds and opens again
// after a failed build); leaving any other way (Back) closes it.
import { cleanup, Scroll, signal, Text, View } from "nsh";
import { ENTRY_FILE } from "@morph0/contracts";
import type { AppStore, CrashReport } from "@morph0/contracts";
import type { Services } from "../services";
import { Hairline, Headline, PrimaryButton, QuietButton, SafeArea, SectionLabel, VersionBadge } from "./parts";

/** Console lines the screen shows; the crash record keeps up to CRASH_CONSOLE_LINES. */
const SHOWN_CONSOLE_LINES = 20;

export function CrashScreen(props: {
  services: Services;
  report: CrashReport;
  /** Why the screen is still up, when Restart app failed. */
  problem?: string;
  onRestart: () => void;
  /** "Ask Agent to fix": a new Conversation with this report attached (the Host leaves this screen). */
  onAskAgent: () => void;
  /** The screen went any way but Restart (Back): the Host closes the crashed view. */
  onLeave: () => void;
}) {
  const { services, report } = props;
  const name = signal(report.app);
  const note = props.problem ?? "";
  let restarting = false;

  services.apps.get(report.app).then((app) => name.set(app.name), () => {});
  cleanup(() => {
    if (!restarting) props.onLeave();
  });

  const restart = () => {
    restarting = true;
    props.onRestart();
  };
  const console = report.console.slice(-SHOWN_CONSOLE_LINES);
  // A failed build is reported with its diagnostics as the message and no stack (packages/runtime).
  const built = report.error.stack !== "";

  return (
    <SafeArea>
      <FailureBand />
      <View testID="crash-screen" class="flex-1 gap-4 pt-6">
        <View class="gap-2 px-5">
          <View class="flex-row items-start gap-3">
            <Headline class="flex-1">{`${name()} stopped`}</Headline>
            <VersionBadge version={report.version} testID="crash-version" class="mt-3" />
          </View>
          <Text class="text-body text-muted-foreground">{built ? "It hit an error while running." : "It couldn't be built."}</Text>
        </View>
        <Scroll class="flex-1">
          <View selectable class="gap-4 px-5 pb-4">
            <View class="flex-row overflow-hidden rounded-lg border border-border bg-card">
              <View class="w-1 bg-code-error" />
              <Text testID="crash-message" class="flex-1 px-3 py-3 font-mono text-[13px] leading-5 text-code-error">
                {report.error.message}
              </Text>
            </View>
            <If when={built}>
              <View class="rounded-lg border border-border bg-surface p-3">
                <Text testID="crash-stack" class="font-mono text-xs leading-5 text-foreground">
                  {stackFrames(report.error)}
                </Text>
              </View>
            </If>
            <If when={console.length > 0}>
              <View class="gap-2">
                <SectionLabel>{`Console (last ${console.length} of ${report.console.length} lines)`}</SectionLabel>
                <View class="rounded-lg border border-border bg-surface p-3">
                  <Text testID="crash-console" class="font-mono text-xs leading-5 text-muted-foreground">
                    {console.map((l) => `[${l.level}] ${l.text}`).join("\n")}
                  </Text>
                </View>
              </View>
            </If>
          </View>
        </Scroll>
        <If when={note !== ""}>
          <Text testID="crash-note" class="px-5 text-sm text-code-error">{note}</Text>
        </If>
      </View>
      <Hairline />
      <View class="gap-2 px-5 pb-3 pt-3">
        <PrimaryButton label="Restart app" onPress={restart} />
        <QuietButton label="Ask Agent to fix" onPress={props.onAskAgent} />
      </View>
    </SafeArea>
  );
}

/** The failure mark across the top: the red end of the brand stack, as adjoining stripes (decorative). */
function FailureBand() {
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" class="flex-row" style={{ height: 6 }}>
      <View class="flex-1 bg-brand-orange" />
      <View class="bg-brand-red" style={{ flex: 2 }} />
      <View class="bg-brand-crimson" style={{ flex: 3 }} />
    </View>
  );
}

/**
 * "Ask Agent to fix" on a Stable crash starts a Draft (#32), so the fix is tried before it replaces the
 * user's app: the first write to a Mini App with no Draft makes one as a copy of Stable (and its Draft data
 * as a copy of the data that crashed), and writing App.tsx back as it is changes nothing else. A Mini App
 * that has a Draft already keeps it.
 */
export async function startDraftForFix(apps: AppStore, app: string): Promise<void> {
  const summary = await apps.get(app);
  if (summary.hasDraft || !summary.hasStable) return;
  await apps.writeFile(app, ENTRY_FILE, await apps.readFile(app, "stable", ENTRY_FILE));
}

/** The stack without its first line when that line only repeats the message. */
function stackFrames(error: { message: string; stack: string }): string {
  const lines = error.stack.split("\n");
  if (lines[0]?.trim() === error.message.trim()) lines.shift();
  return lines.map((l) => l.trim()).filter((l) => l !== "").join("\n") || error.stack;
}
