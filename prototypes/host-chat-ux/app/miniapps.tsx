// PROTOTYPE (issue #9): shared LEAF content: the fake Mini Apps, crash panel, Capability prompt/settings bodies,
// device-code login and account body. In the real Host a Mini App runs in its own NshView; here it is inlined.
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Collapsible, Switch } from "nsh/base";
import { Bar, Grid, Plot, PlotAxis } from "nsh/base/plot";
import { APPS, BY_CATEGORY, CAP_INFO, type CapName, CRASH_LOG, DEVICE_CODE, EXPENSES, type Grant } from "./data";
import { account, grants, requestCap, setGrant } from "./store";
import { AppGlyph, Badge, Btn, C, Icon, Row } from "./ui";

export const appById = (id: string) => APPS.find((a) => a.id === id)!;

const inr = (n: number) => "₹" + n.toLocaleString("en-IN");

/** The demo Mini App. `version` draft adds the monthly-by-category chart (the Agent's edit_app change). */
export function BudgetTracker(props: { version: "stable" | "draft"; top?: number }) {
  const imported = signal(false);
  const total = EXPENSES.reduce((s, e) => s + e.amt, 0);
  return (
    <Scroll style={{ flex: 1, backgroundColor: "#f7faf8" }}>
      <View style={{ padding: 16, paddingTop: props.top ?? 16, gap: 14 }}>
        <View style={{ backgroundColor: "#14532d", borderRadius: 20, padding: 18, gap: 4 }}>
          <Text style={{ color: "#bbf7d0", fontSize: 13 }}>November 2026</Text>
          <Text style={{ color: "#fff", fontSize: 32, fontWeight: "700" }}>{inr(total)}</Text>
          <Text style={{ color: "#bbf7d0", fontSize: 13 }}>{EXPENSES.length} expenses · budget ₹25,000</Text>
        </View>
        <If when={props.version === "draft"}>
          <View style={{ backgroundColor: "#fff", borderRadius: 20, padding: 14, gap: 8, borderWidth: 1, borderColor: "#e5efe8" }}>
            <Text style={{ fontSize: 15, fontWeight: "600", color: C.fg }}>By category</Text>
            <Plot data={BY_CATEGORY} xScale={{ type: "band", paddingInner: 0.35, paddingOuter: 0.2 }} yScale={{ type: "linear", domain: [0, 12000] }} interactive={false} style={{ height: 170, marginBottom: 22 }}>
              <Grid y={[4000, 8000, 12000]} style={{ stroke: "#e5e7eb", strokeWidth: 1 }} />
              <Bar value="amt" cornerRadii={6} label={(d: any) => (d.amt >= 1000 ? (d.amt / 1000).toFixed(1) + "k" : String(d.amt))} labelStyle={{ fontSize: 11, color: C.muted, paddingBottom: 3 }} style={{ fill: "#16a34a" }} />
              <PlotAxis format={(_, i) => BY_CATEGORY[i]?.cat ?? ""} labelStyle={{ fontSize: 11, color: C.muted, paddingTop: 6 }} />
            </Plot>
          </View>
        </If>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Btn label="Add expense" icon="plus" small grow />
          <Btn label={imported() ? "SMS imported" : "Import from SMS"} kind="secondary" small grow onPress={() => requestCap("budget", "sms.read", () => imported.set(true))} />
        </View>
        <View style={{ backgroundColor: "#fff", borderRadius: 20, borderWidth: 1, borderColor: "#e5efe8" }}>
          <Each of={EXPENSES}>
            {(e, i) => (
              <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 11, borderTopWidth: i() === 0 ? 0 : 1, borderColor: "#eef2ef", gap: 10 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 15, color: C.fg }}>{e().what}</Text>
                  <Text style={{ fontSize: 12, color: C.muted }}>
                    {e().day} · {e().cat}
                  </Text>
                </View>
                <Text style={{ fontSize: 15, fontWeight: "600", color: C.fg }}>{inr(e().amt)}</Text>
              </View>
            )}
          </Each>
        </View>
      </View>
    </Scroll>
  );
}

function OtherApp(props: { id: string; top?: number }) {
  const a = () => appById(props.id);
  return (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24, paddingTop: props.top ?? 24, backgroundColor: "#f8fafc" }}>
      <AppGlyph glyph={a().glyph} color={a().color} size={72} />
      <Text style={{ fontSize: 22, fontWeight: "700", color: C.fg }}>{a().name}</Text>
      <Text style={{ fontSize: 34, fontWeight: "700", color: a().color }}>{a().stat}</Text>
      <Text style={{ color: C.muted }}>(placeholder Mini App)</Text>
    </View>
  );
}

/** What a Mini App's view renders: the app, or its crash. */
export function MiniAppBody(props: { id: string; version: "stable" | "draft"; top?: number }) {
  return props.id === "budget" ? <BudgetTracker version={props.version} top={props.top} /> : <OtherApp id={props.id} top={props.top} />;
}

/** Runtime crash of a Draft (or Stable): the log is what the Agent gets. Actions are the variant's. */
export function CrashPanel(props: { onAsk: () => void; onSecondary?: () => void; secondaryLabel?: string; compact?: boolean }) {
  const open = signal(!props.compact);
  return (
    <Scroll style={{ flex: 1, backgroundColor: "#fff" }}>
      <View style={{ padding: 20, gap: 14, paddingTop: props.compact ? 16 : 40 }}>
        <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: C.badBg, alignItems: "center", justifyContent: "center" }}>
          <Icon name="alert" size={28} tint={C.bad} />
        </View>
        <Text style={{ fontSize: 22, fontWeight: "700", color: C.fg }}>Budget Tracker stopped</Text>
        <Text style={{ fontSize: 15, color: C.muted, lineHeight: 21 }}>The Draft hit an error while starting. Your data is safe and your Stable app is untouched.</Text>
        <Collapsible
          open={open()}
          content={
            <View style={{ backgroundColor: "#0f172a", borderRadius: 12, padding: 12, marginTop: 6 }}>
              <Text style={{ fontFamily: "monospace", fontSize: 11, color: "#fecaca", lineHeight: 16 }}>{CRASH_LOG}</Text>
            </View>
          }
        >
          <View role="button" onPress={() => open.update((o) => !o)} style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <Icon name={open() ? "down" : "right"} size={16} tint={C.muted} />
            <Text style={{ color: C.muted, fontSize: 13, fontWeight: "600" }}>Error log (sent to the Agent)</Text>
          </View>
        </Collapsible>
        <Btn label="Ask Agent to fix" icon="spark" onPress={props.onAsk} />
        <If when={props.onSecondary}>
          <Btn label={props.secondaryLabel ?? "Open Stable instead"} kind="secondary" onPress={props.onSecondary} />
        </If>
      </View>
    </Scroll>
  );
}

const capIcon = (c: CapName) => ({ storage: "file", network: "open", "sms.read": "chat", sensors: "spark" })[c] as any;
const grantLabel = (g: Grant | undefined) => (g === "allowed" ? "Allowed" : g === "denied" ? "Not allowed" : "Ask on first use");

/** First-use Capability prompt content. */
export function CapPromptBody(props: { app: string; cap: CapName; onAnswer: (g: Grant) => void }) {
  const a = () => appById(props.app);
  return (
    <View style={{ gap: 14, alignItems: "stretch" }}>
      <View style={{ flexDirection: "row", gap: 12, alignItems: "center" }}>
        <AppGlyph glyph={a().glyph} color={a().color} size={44} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 17, fontWeight: "700", color: C.fg }}>
            Allow {a().name} to {CAP_INFO[props.cap].ask}?
          </Text>
          <Text style={{ fontSize: 12, color: C.muted, fontFamily: "monospace" }}>{props.cap}</Text>
        </View>
      </View>
      <Text style={{ fontSize: 14, color: C.fg, lineHeight: 20 }}>
        {CAP_INFO[props.cap].why}. Only this Mini App gets it; you can change this any time in its settings.
      </Text>
      <If when={props.cap === "sms.read"}>
        <View style={{ flexDirection: "row", gap: 8, backgroundColor: C.draftBg, borderRadius: 12, padding: 10 }}>
          <Icon name="shield" size={16} tint={C.draft} />
          <Text style={{ flex: 1, fontSize: 12, color: C.fg }}>Android may also ask Morph0 for SMS access the first time (sideloaded apps: allow "restricted settings" in App info).</Text>
        </View>
      </If>
      <Btn label="Allow" onPress={() => props.onAnswer("allowed")} />
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Btn label="Don't allow" kind="secondary" grow onPress={() => props.onAnswer("denied")} />
        <Btn label="Not now" kind="ghost" grow onPress={() => props.onAnswer("ask")} />
      </View>
    </View>
  );
}

/** Per-Mini-App Capability settings content (toggles). */
export function CapSettingsBody(props: { app: string; extra?: JSX.Element }) {
  const a = () => appById(props.app);
  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", gap: 12, alignItems: "center", paddingHorizontal: 16, paddingVertical: 12 }}>
        <AppGlyph glyph={a().glyph} color={a().color} size={52} />
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ fontSize: 18, fontWeight: "700", color: C.fg }}>{a().name}</Text>
          <Text style={{ fontSize: 13, color: C.muted }}>{a().blurb}</Text>
        </View>
      </View>
      <Text style={{ fontSize: 12, fontWeight: "600", color: C.muted, paddingHorizontal: 16, paddingTop: 8 }}>CAPABILITIES</Text>
      <Each of={a().caps}>
        {(c) => (
          <Row>
            <View style={{ width: 36, height: 36, borderRadius: 10, backgroundColor: C.soft, alignItems: "center", justifyContent: "center" }}>
              <Icon name={capIcon(c())} size={18} tint={C.fg} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 15, color: C.fg, fontWeight: "500" }}>{CAP_INFO[c()].label}</Text>
              <Text style={{ fontSize: 12, color: C.muted }}>
                {CAP_INFO[c()].why} · {grantLabel(grants()[props.app]?.[c()])}
              </Text>
            </View>
            <Switch
              checked={grants()[props.app]?.[c()] === "allowed"}
              onChange={({ checked }) => setGrant(props.app, c(), checked ? "allowed" : "denied")}
              accessibilityLabel={CAP_INFO[c()].label}
              trackClass="w-12 h-7 rounded-full bg-slate-300 checked:bg-slate-900 p-0.5 transition-colors"
              thumbClass="w-6 h-6 rounded-full bg-white shadow checked:translate-x-5 transition-transform"
            />
          </Row>
        )}
      </Each>
      <Text style={{ fontSize: 12, color: C.muted, paddingHorizontal: 16, paddingTop: 6, lineHeight: 17 }}>
        Turning a Capability off only affects this Mini App. Morph0 keeps the Android permission.
      </Text>
      {props.extra}
    </View>
  );
}

/** First-run device-code sign-in (decided in #13). */
export function DeviceLogin(props: { onDone: () => void; reason?: string }) {
  const waiting = signal(0);
  const t = setInterval(() => waiting.update((w) => (w + 1) % 4), 600);
  return (
    <View style={{ flex: 1, padding: 24, gap: 18, justifyContent: "center", backgroundColor: C.bg }}>
      <View style={{ width: 56, height: 56, borderRadius: 16, backgroundColor: C.accent, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: "#fff", fontSize: 26, fontWeight: "800" }}>M0</Text>
      </View>
      <Text style={{ fontSize: 28, fontWeight: "700", color: C.fg }}>{props.reason ? "Sign in again" : "Sign in with ChatGPT"}</Text>
      <Text style={{ fontSize: 15, color: C.muted, lineHeight: 22 }}>
        {props.reason ?? "Morph0 uses your ChatGPT account to chat and build Mini Apps. Nothing leaves this phone except your requests to ChatGPT."}
      </Text>
      <View style={{ gap: 6 }}>
        <Text style={{ fontSize: 13, color: C.muted }}>1. Open this page on any device</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: C.soft, borderRadius: 14, padding: 14 }}>
          <Text style={{ flex: 1, fontSize: 15, color: C.blue, fontWeight: "600" }}>auth.openai.com/codex/device</Text>
          <Icon name="open" size={18} tint={C.blue} />
        </View>
        <Text style={{ fontSize: 13, color: C.muted, marginTop: 8 }}>2. Enter this code</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 2, borderColor: C.fg, borderRadius: 14, padding: 14, justifyContent: "space-between" }}>
          <Text style={{ fontSize: 30, fontWeight: "800", letterSpacing: 4, fontFamily: "monospace", color: C.fg }}>{DEVICE_CODE}</Text>
          <Icon name="copy" size={20} tint={C.fg} />
        </View>
      </View>
      <Btn label="Open auth.openai.com/codex/device" icon="open" onPress={() => { clearInterval(t); props.onDone(); }} />
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center", justifyContent: "center" }}>
        <View class="animate-pulse" style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: C.ok }} />
        <Text style={{ fontSize: 13, color: C.muted }}>Waiting for you to approve{".".repeat(waiting())}  (code expires in 14:32)</Text>
      </View>
      <Text style={{ fontSize: 11, color: C.faint, textAlign: "center" }}>Prototype: tap the button to "approve".</Text>
    </View>
  );
}

/** Account + sign-out content. */
export function AccountBody(props: { onSignOut: () => void }) {
  return (
    <View style={{ gap: 4 }}>
      <Row>
        <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: C.accent, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: "#fff", fontWeight: "700" }}>A</Text>
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 15, fontWeight: "600", color: C.fg }}>{account.email}</Text>
          <Text style={{ fontSize: 12, color: C.muted }}>{account.plan} · signed in with device code</Text>
        </View>
        <Badge label="SIGNED IN" tone="stable" />
      </Row>
      <Row onPress={props.onSignOut}>
        <Icon name="x" size={18} tint={C.bad} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 15, color: C.bad, fontWeight: "500" }}>Sign out</Text>
          <Text style={{ fontSize: 12, color: C.muted }}>Your Conversations and Mini Apps stay on this phone</Text>
        </View>
      </Row>
    </View>
  );
}
