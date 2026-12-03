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
import { PrimaryButton, QuietButton, SafeArea } from "./parts";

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
      <View testID="crash-screen" class="flex-1 gap-3 px-4 pt-4">
        <View class="flex-row items-center gap-2">
          <Text class="text-2xl font-semibold text-foreground">{`${name()} stopped`}</Text>
          <Text testID="crash-version" style={{ fontSize: 12, fontWeight: "600", color: report.version === "draft" ? "#b45309" : "#475569" }}>
            {report.version === "draft" ? "Draft" : "Stable"}
          </Text>
        </View>
        <Text class="text-sm text-muted-foreground">{built ? "It hit an error while running." : "It couldn't be built."}</Text>
        <Scroll class="flex-1 rounded-xl bg-muted">
          <View selectable class="gap-2 p-3">
            <Text testID="crash-message" style={{ fontFamily: "monospace", fontSize: 13, color: "#b91c1c" }}>
              {report.error.message}
            </Text>
            <If when={built}>
              <Text testID="crash-stack" style={{ fontFamily: "monospace", fontSize: 12 }} class="text-foreground">
                {stackFrames(report.error)}
              </Text>
            </If>
            <If when={console.length > 0}>
              <Text class="text-xs font-semibold text-muted-foreground">{`Console (last ${console.length} of ${report.console.length} lines)`}</Text>
              <Text testID="crash-console" style={{ fontFamily: "monospace", fontSize: 12 }} class="text-muted-foreground">
                {console.map((l) => `[${l.level}] ${l.text}`).join("\n")}
              </Text>
            </If>
          </View>
        </Scroll>
        <If when={note !== ""}>
          <Text testID="crash-note" class="text-sm text-muted-foreground">{note}</Text>
        </If>
      </View>
      <View class="gap-2 px-4 pb-3 pt-2">
        <PrimaryButton label="Restart app" onPress={restart} />
        <QuietButton label="Ask Agent to fix" onPress={props.onAskAgent} />
      </View>
    </SafeArea>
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
