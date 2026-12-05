// The sensors and location demo Mini App (#34): what the launcher's "Install sensors demo" writes and
// keeps. It declares "sensors" and "location" and imports them from "morph0" in two files (the entry and
// lib/format.ts), so on a device it shows the consent dialogs, readings from simulated sensors
// (`adb emu sensor set …`), the step counter's permission, a location fix from `adb emu geo fix`, and
// that watches pause while it's hidden. Its text is what the emulator check looks for.
import type { NewApp } from "@morph0/contracts";

export const SENSORS_DEMO_APP: NewApp = {
  name: "Sensors Demo",
  description: "Watches sensors and location behind their Capabilities.",
  icon: { emoji: "🧭", color: "#e51300" },
  capabilities: ["storage", "sensors", "location"],
};

export const SENSORS_DEMO_FILES: Record<string, string> = {
  "lib/format.ts": `import { CapabilityError } from "morph0";

export function describe(e: unknown): string {
  if (e instanceof CapabilityError) return \`CapabilityError \${e.code} \${e.capability}: \${e.message}\`;
  return e instanceof Error ? \`\${e.name}: \${e.message}\` : String(e);
}

export const round = (n: number) => Math.round(n * 1000) / 1000;
`,
  "App.tsx": `import { mount, signal, Text, View } from "nsh";
import { location, sensors } from "morph0";
import { describe, round } from "./lib/format";

const accel = signal("accel: off");
const light = signal("light: off");
const fixes = signal("watch: off");
const result = signal("Ready");
let stopAccel: (() => void) | null = null;
let stopLight: (() => void) | null = null;
let stopFixes: (() => void) | null = null;
let accelCount = 0;
let fixCount = 0;

function toggleAccel() {
  if (stopAccel) {
    stopAccel();
    stopAccel = null;
    accel.set(\`accel: off after \${accelCount}\`);
    return;
  }
  accelCount = 0;
  accel.set("accel: waiting");
  stopAccel = sensors.watch("accelerometer", { hz: 5 }, (r) => {
    accelCount++;
    accel.set(\`accel #\${accelCount} x=\${round(r.x)} y=\${round(r.y)} z=\${round(r.z)}\`);
  });
}

function toggleLight() {
  if (stopLight) {
    stopLight();
    stopLight = null;
    light.set("light: off");
    return;
  }
  light.set("light: waiting");
  stopLight = sensors.watch("light", {}, (r) => light.set(\`light \${round(r.lux)} lux\`));
}

function toggleFixes() {
  if (stopFixes) {
    stopFixes();
    stopFixes = null;
    fixes.set(\`watch: off after \${fixCount}\`);
    return;
  }
  fixCount = 0;
  fixes.set("watch: waiting");
  stopFixes = location.watch((f) => {
    fixCount++;
    fixes.set(\`watch #\${fixCount} \${round(f.latitude)},\${round(f.longitude)} precise=\${f.precise}\`);
  });
}

async function run(label: string, work: () => Promise<string>) {
  result.set(\`\${label}…\`);
  try {
    result.set(\`\${label}: \${await work()}\`);
  } catch (e) {
    result.set(\`\${label}: \${describe(e)}\`);
  }
}

const steps = () => run("steps", async () => String(await sensors.steps()));
const here = () => run("location", async () => {
  const f = await location.current();
  return \`\${round(f.latitude)},\${round(f.longitude)} ±\${Math.round(f.accuracy)}m precise=\${f.precise}\`;
});

// Mistral's palette, light and dark, as classes: a Mini App's view has no Host theme.
const canvas = "bg-[#fbfbf8] dark:bg-[#101013]";
const ink = "text-[#18181b] dark:text-[#fafaf4]";
const muted = "text-[#71717b] dark:text-[#a1a1aa]";
const hairline = "border-[#e4e3de] dark:border-[#27272b]";
const card = "rounded-lg border border-[#e4e3de] bg-[#f5f4ef] dark:border-[#27272b] dark:bg-[#1a1a1e]";
const primary = "bg-[#09090b] dark:bg-[#fafaf4]";
const onPrimary = "text-[#fafafa] dark:text-[#09090b]";
const secondary = "border border-[#e4e3de] bg-[#f5f4ef] dark:border-[#27272b] dark:bg-[#1a1a1e]";

function Bands() {
  return (
    <View class="h-1.5 flex-row">
      <View class="flex-1 bg-[#ff5229]" />
      <View class="flex-1 bg-[#ff8204]" />
      <View class="flex-1 bg-[#e51300]" />
      <View class="flex-1 bg-[#c4001d]" />
    </View>
  );
}

function Button(props: { label: string; id: string; primary?: boolean; onPress: () => void }) {
  return (
    <View testID={props.id} onPress={props.onPress} activeStyle={{ opacity: 0.6 }} class={"h-11 items-center justify-center rounded-md px-4 " + (props.primary ? primary : secondary)}>
      <Text class={"text-[14px] font-medium tracking-[0.28px] " + (props.primary ? onPrimary : ink)}>{props.label}</Text>
    </View>
  );
}

function Reading(props: { id: string; value: string }) {
  return <Text testID={props.id} class={"px-1 font-mono text-[13px] leading-[18px] " + muted}>{props.value}</Text>;
}

function App() {
  return (
    <View class={"flex-1 " + canvas} style={{ paddingTop: "env(safe-area-inset-top)" }}>
      <Bands />
      <View class="gap-2.5 p-5">
        <Text class={"pb-1 text-[28px] leading-[36px] font-medium tracking-[-0.28px] " + ink}>Sensors Demo</Text>
        <Button id="demo-accel" label="Watch accelerometer" primary onPress={toggleAccel} />
        <Reading id="accel-result" value={accel()} />
        <Button id="demo-light" label="Watch light" onPress={toggleLight} />
        <Reading id="light-result" value={light()} />
        <View class={"my-1 border-t " + hairline} />
        <Button id="demo-location" label="Current location" onPress={here} />
        <Button id="demo-watch" label="Watch location" onPress={toggleFixes} />
        <Reading id="watch-result" value={fixes()} />
        <Button id="demo-steps" label="Steps" onPress={steps} />
        <View class={"mt-1 p-4 " + card}>
          <Text testID="demo-result" class={"font-mono text-[14px] leading-[20px] " + ink}>{result()}</Text>
        </View>
      </View>
    </View>
  );
}

mount(App);
`,
};
