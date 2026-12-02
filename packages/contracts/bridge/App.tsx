// A Mini App written against the Bridge, type checked (`nsh check bridge`) against morph0.d.ts: every
// call the spec names compiles with the spec's shape, and the wrong shapes below don't. Never run.
import { mount, signal, Text, View } from "nsh";
import { CapabilityError, location, sensors, sms } from "morph0";
import type { CapabilityErrorCode, LightReading, LocationFix, MotionReading, SmsMessage } from "morph0";

const status = signal("");

// storage: web localStorage, synchronous strings.
localStorage.setItem("entries", JSON.stringify([]));
const entries: string | null = localStorage.getItem("entries");
const count: number = localStorage.length;
localStorage.removeItem("entries");
try {
  localStorage.setItem("big", "x".repeat(6 * 1024 * 1024));
} catch (e) {
  if (e instanceof QuotaExceededError) status.set(e.name);
}
// @ts-expect-error values are strings
localStorage.setItem("n", 1);

// network: web fetch.
async function rates() {
  const response = await fetch("https://api.example.com/rates");
  return (await response.json()) as unknown;
}

// sms.read
async function expenses(): Promise<SmsMessage[]> {
  const all = await sms.query();
  const recent = await sms.query({ from: "HDFCBK", since: Date.now() - 86_400_000, until: new Date(), contains: "debited", limit: 20 });
  // @ts-expect-error no sending
  sms.send("+1", "hi");
  return [...all, ...recent];
}

// sensors
const stopMotion: () => void = sensors.watch("accelerometer", { hz: 50 }, (r: MotionReading) => status.set(`${r.x},${r.y},${r.z}`));
const stopGyro = sensors.watch("gyroscope", {}, (r) => r.z + r.timestamp);
const stopLight = sensors.watch("light", { hz: 1 }, (r: LightReading) => r.lux);
// @ts-expect-error light readings have no x
sensors.watch("light", {}, (r) => r.x);
// @ts-expect-error unknown sensor
sensors.watch("magnetometer", {}, () => {});
const steps: Promise<number> = sensors.steps();

// location
async function where(): Promise<LocationFix> {
  const coarse = await location.current({ precise: false });
  return coarse.precise ? coarse : location.current();
}
const stopLocation: () => void = location.watch((fix) => status.set(`${fix.latitude},${fix.longitude} ±${fix.accuracy}m`));

// Errors: exactly four codes, and the Capability they're about.
function explain(e: unknown): string {
  if (!(e instanceof CapabilityError)) return String(e);
  const code: CapabilityErrorCode = e.code;
  switch (code) {
    case "undeclared":
      return `declare ${e.capability} in app.json`;
    case "denied":
    case "revoked":
    case "os_denied":
      return `${e.capability}: ${code}`;
    default: {
      const never: never = code;
      return never;
    }
  }
}
// @ts-expect-error not a code
const wrong: CapabilityErrorCode = "forbidden";

void [entries, count, rates, expenses, stopMotion, stopGyro, stopLight, steps, where, stopLocation, explain, wrong];

mount(() => (
  <View class="flex-1">
    <Text>{status()}</Text>
  </View>
));
