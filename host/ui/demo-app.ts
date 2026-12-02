// The demo Mini App (#27): ten files, checked in, that the launcher's "Install demo Mini App" action
// writes as a new Mini App and keeps as its Stable. It exercises the linker on device: a default export,
// named exports, a barrel (`export *`, `export { } from`), shared modules, and NSH imports in several
// files. Its counter is kept in `localStorage` (#28), so it survives restarts, and two installs of the
// demo (`demo`, `demo-2`) show that each Mini App has its own data. Its text is what the emulator e2e
// looks for. Its Crash button throws from lib/format.ts after Tap me logs to the console (#29).
import type { NewApp } from "@morph0/contracts";

export const DEMO_APP: NewApp = {
  name: "Demo",
  description: "A ten-file Mini App, linked on this device.",
  icon: { emoji: "🧩", color: "#6d28d9" },
  capabilities: ["storage"],
};

export const DEMO_FILES: Record<string, string> = {
  "App.tsx": `import { mount, View } from "nsh";
import Header from "./components/Header";
import { Counter } from "./components/Counter";
import { StatRow } from "./components/StatRow";
import { TipList } from "./components/TipList";
import { theme } from "./lib";

function App() {
  return (
    <View style={{ flex: 1, backgroundColor: theme.background, paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
      <View style={{ flex: 1, padding: 20, gap: 16 }}>
        <Header title="Demo Mini App" subtitle="10 files, linked on device" />
        <Counter start={0} />
        <StatRow values={[3, 5, 8]} />
        <TipList />
      </View>
    </View>
  );
}

mount(App);
`,
  "components/Header.tsx": `import { Text, View } from "nsh";
import { theme } from "../lib/theme";

export default function Header(props: { title: string; subtitle: string }) {
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ fontSize: 28, fontWeight: "700", color: theme.text }}>{props.title}</Text>
      <Text style={{ fontSize: 15, color: theme.muted }}>{props.subtitle}</Text>
    </View>
  );
}
`,
  "components/Counter.tsx": `import { signal, Text, View } from "nsh";
import { crash, plural, theme } from "../lib";

// The count is kept in localStorage: it is still there after a restart.
export function Counter(props: { start: number }) {
  const saved = Number(localStorage.getItem("taps") ?? props.start);
  const count = signal(Number.isFinite(saved) ? saved : props.start);
  const tap = () => {
    count.set(count() + 1);
    localStorage.setItem("taps", String(count()));
    console.log("tapped", count());
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, padding: 16, borderRadius: 16, backgroundColor: theme.card }}>
      <View onPress={tap} style={{ paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12, backgroundColor: theme.accent }}>
        <Text style={{ color: "#ffffff", fontWeight: "600" }}>Tap me</Text>
      </View>
      <Text style={{ fontSize: 17, color: theme.text }}>{"Tapped " + plural(count(), "time")}</Text>
      <View onPress={() => crash(count())} style={{ paddingHorizontal: 12, paddingVertical: 10, borderRadius: 12, backgroundColor: "#fee2e2" }}>
        <Text style={{ color: "#b91c1c", fontWeight: "600" }}>Crash</Text>
      </View>
    </View>
  );
}
`,
  "components/StatRow.tsx": `import { Text, View } from "nsh";
import { average, sum } from "../lib/math";
import { fixed, theme } from "../lib";

function Stat(props: { label: string; value: string }) {
  return (
    <View style={{ flex: 1, padding: 12, borderRadius: 12, backgroundColor: theme.card, gap: 2 }}>
      <Text style={{ fontSize: 13, color: theme.muted }}>{props.label}</Text>
      <Text style={{ fontSize: 20, fontWeight: "600", color: theme.text }}>{props.value}</Text>
    </View>
  );
}

export function StatRow(props: { values: number[] }) {
  return (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <Stat label="Sum" value={String(sum(props.values))} />
      <Stat label="Average" value={fixed(average(props.values), 2)} />
    </View>
  );
}
`,
  "components/TipList.tsx": `import { Text, View } from "nsh";
import { TIPS } from "../data/tips";
import { theme } from "../lib";

export function TipList() {
  return (
    <View style={{ gap: 8 }}>
      {TIPS.map((tip, i) => (
        <Text style={{ fontSize: 15, color: theme.text }}>{(i + 1) + ". " + tip}</Text>
      ))}
    </View>
  );
}
`,
  "lib/theme.ts": `export const theme = {
  background: "#f5f3ff",
  card: "#ede9fe",
  accent: "#6d28d9",
  text: "#1e1b4b",
  muted: "#6b7280",
};
`,
  "lib/format.ts": `export function plural(n: number, word: string): string {
  return n + " " + (n === 1 ? word : word + "s");
}

export const fixed = (n: number, digits: number) => n.toFixed(digits);

/** The demo's Crash button: an error from a file of its own, for the crash screen (#29). */
export function crash(taps: number): never {
  throw new Error("Demo crash after " + plural(taps, "tap"));
}
`,
  "lib/math.ts": `export function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

export function average(values: number[]): number {
  return values.length === 0 ? 0 : sum(values) / values.length;
}
`,
  "lib/index.ts": `// A barrel: re-exports, the way generated apps often share helpers.
export * from "./format";
export { theme } from "./theme";
`,
  "data/tips.ts": `export const TIPS: string[] = [
  "Each file is compiled on its own.",
  "The Host links them into one bundle.",
  "Errors point at path:line:col.",
];
`,
};
