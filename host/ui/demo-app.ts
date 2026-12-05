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
  icon: { emoji: "🧩", color: "#ff5229" },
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
    <View class={"flex-1 " + theme.canvas} style={{ paddingTop: "env(safe-area-inset-top)", paddingBottom: "env(safe-area-inset-bottom)" }}>
      <View class="h-1.5 flex-row">
        {theme.bands.map((band) => (
          <View class={"flex-1 " + band} />
        ))}
      </View>
      <View class="flex-1 gap-4 p-5">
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
    <View class="gap-1 pb-1">
      <Text class={"text-[28px] leading-[36px] font-medium tracking-[-0.28px] " + theme.text}>{props.title}</Text>
      <Text class={"text-[15px] leading-[22px] " + theme.muted}>{props.subtitle}</Text>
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
    <View class={"flex-row items-center gap-3 p-4 " + theme.card}>
      <View onPress={tap} class={"h-10 justify-center rounded-md px-4 active:opacity-80 " + theme.primary}>
        <Text class={"text-[14px] font-medium tracking-[0.28px] " + theme.onPrimary}>Tap me</Text>
      </View>
      <Text class={"flex-1 text-[16px] " + theme.text}>{"Tapped " + plural(count(), "time")}</Text>
      <View onPress={() => crash(count())} class={"h-10 justify-center rounded-md border px-3 active:opacity-70 " + theme.hairline + " " + theme.canvas}>
        <Text class={"text-[14px] font-medium tracking-[0.28px] " + theme.danger}>Crash</Text>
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
    <View class={"flex-1 gap-1 p-3 " + theme.card}>
      <Text class={"text-[13px] " + theme.muted}>{props.label}</Text>
      <Text class={"text-[22px] font-medium tracking-[-0.22px] " + theme.text}>{props.value}</Text>
    </View>
  );
}

export function StatRow(props: { values: number[] }) {
  return (
    <View class="flex-row gap-3">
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
    <View class={"border-t " + theme.hairline}>
      {TIPS.map((tip, i) => (
        <View class={"border-b py-3 " + theme.hairline}>
          <Text class={"text-[15px] leading-[22px] " + theme.text}>{(i + 1) + ". " + tip}</Text>
        </View>
      ))}
    </View>
  );
}
`,
  "lib/theme.ts": `// Class strings in Mistral's palette, light and dark: a Mini App's view has no Host theme.
export const theme = {
  canvas: "bg-[#fbfbf8] dark:bg-[#101013]",
  card: "rounded-lg border border-[#e4e3de] bg-[#f5f4ef] dark:border-[#27272b] dark:bg-[#1a1a1e]",
  hairline: "border-[#e4e3de] dark:border-[#27272b]",
  text: "text-[#18181b] dark:text-[#fafaf4]",
  muted: "text-[#71717b] dark:text-[#a1a1aa]",
  primary: "bg-[#09090b] dark:bg-[#fafaf4]",
  onPrimary: "text-[#fafafa] dark:text-[#09090b]",
  danger: "text-[#c4001d] dark:text-[#ff5229]",
  bands: ["bg-[#ff5229]", "bg-[#ff8204]", "bg-[#e51300]", "bg-[#c4001d]"],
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
