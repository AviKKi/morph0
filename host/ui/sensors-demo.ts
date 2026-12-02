// The sensors and location demo Mini App (#34): what the launcher's "Install sensors demo" writes and
// keeps. It declares "sensors" and "location" and imports them from "morph0" in two files (the entry and
// lib/format.ts), so on a device it shows the consent dialogs, readings from simulated sensors
// (`adb emu sensor set …`), the step counter's permission, a location fix from `adb emu geo fix`, and
// that watches pause while it's hidden. Its text is what the emulator check looks for.
import type { NewApp } from "@morph0/contracts";

export const SENSORS_DEMO_APP: NewApp = {
  name: "Sensors Demo",
  description: "Watches sensors and location behind their Capabilities.",
  icon: { emoji: "🧭", color: "#15803d" },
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

function Button(props: { label: string; id: string; onPress: () => void }) {
  return (
    <View testID={props.id} onPress={props.onPress} activeStyle={{ opacity: 0.6 }} style={{ padding: 12, borderRadius: 10, backgroundColor: "#dcfce7" }}>
      <Text style={{ fontSize: 16, color: "#14532d" }}>{props.label}</Text>
    </View>
  );
}

function App() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff", padding: 20, gap: 10, paddingTop: "env(safe-area-inset-top)" }}>
      <Text style={{ fontSize: 22, fontWeight: "600" }}>Sensors Demo</Text>
      <Button id="demo-accel" label="Watch accelerometer" onPress={toggleAccel} />
      <Text testID="accel-result" style={{ fontSize: 15 }}>{accel()}</Text>
      <Button id="demo-light" label="Watch light" onPress={toggleLight} />
      <Text testID="light-result" style={{ fontSize: 15 }}>{light()}</Text>
      <Button id="demo-location" label="Current location" onPress={here} />
      <Button id="demo-watch" label="Watch location" onPress={toggleFixes} />
      <Text testID="watch-result" style={{ fontSize: 15 }}>{fixes()}</Text>
      <Button id="demo-steps" label="Steps" onPress={steps} />
      <Text testID="demo-result" style={{ fontSize: 15 }}>{result()}</Text>
    </View>
  );
}

mount(App);
`,
};
