// A Mini App written against the Bridge, type checked (`nsh check bridge`) against morph0.d.ts: every
// call the spec names compiles with the spec's shape, and the wrong shapes below don't. Never run.
import { mount, signal, Text, View } from "nsh";
import { CapabilityError, files, location, sensors, sms, sqlite, StorageError } from "morph0";
import type { BatchResult, CapabilityErrorCode, Database, FileInfo, LightReading, LocationFix, MotionReading, Row, RunResult, SmsMessage, SqlValue, StorageErrorCode } from "morph0";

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

// storage: the Mini App's own files, every call a Promise.
async function notes(): Promise<string> {
  await files.writeText("notes/today.txt", "hello");
  await files.writeText("logs/run.log", "run\n", { append: true });
  await files.writeBytes("blob.bin", new Uint8Array([0, 1, 2, 255]));
  await files.writeBytes("buffer.bin", new ArrayBuffer(4), { append: true });
  const text: string = await files.readText("notes/today.txt");
  const bytes: Uint8Array = await files.readBytes("blob.bin");
  const part: Uint8Array = await files.readBytes("blob.bin", { offset: 1, length: 2 });
  const root: FileInfo[] = await files.list();
  const all: FileInfo[] = await files.list("notes", { recursive: true });
  const info: FileInfo | null = await files.stat("notes/today.txt");
  const there: boolean = await files.exists("notes");
  await files.mkdir("photos/2026");
  await files.move("notes/today.txt", "notes/yesterday.txt");
  const deleted: boolean = await files.delete("photos", { recursive: true });
  // @ts-expect-error bytes, not text
  files.writeBytes("a", "text");
  // @ts-expect-error paths are strings
  files.readText(1);
  return `${text}${bytes.length}${part.length}${root.length}${all.map((f) => `${f.name} ${f.path} ${f.type} ${f.size} ${f.modified}`)}${info?.size}${there}${deleted}`;
}

// storage: SQLite databases among those files.
async function budget(): Promise<number> {
  const db: Database = await sqlite.open("budget");
  const name: string = db.name;
  await db.exec("CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, label TEXT NOT NULL, cents INTEGER NOT NULL, at INTEGER NOT NULL)");
  const inserted: RunResult = await db.run("INSERT INTO entries (label, cents, at) VALUES (?, ?, ?)", ["Coffee", 450, Date.now()]);
  const id: number | bigint = inserted.lastInsertRowid;
  await db.run("UPDATE entries SET cents = ? WHERE id = ?", [BigInt(500), id]);
  await db.run("INSERT INTO blobs VALUES (?, ?, ?)", [new Uint8Array([1]), true, null]);
  const rows = await db.query<{ label: string; cents: number }>("SELECT label, cents FROM entries ORDER BY at DESC LIMIT ?", [50]);
  const any: Row[] = await db.query("SELECT * FROM entries");
  const cell: SqlValue = any[0].label;
  const first: Row | undefined = await db.get("SELECT count(*) AS n FROM entries");
  const results: BatchResult[] = await db.batch(["DELETE FROM entries", { sql: "INSERT INTO entries (label, cents, at) VALUES (?, ?, ?)", params: ["Tea", 300, 0] }]);
  await db.close();
  // @ts-expect-error positional parameters only
  db.run("INSERT INTO entries (label) VALUES (:name)", { name: 1 });
  // @ts-expect-error no Dates
  db.run("INSERT INTO entries (at) VALUES (?)", [new Date()]);
  return rows.length + results[0].changes + results[1].rows.length + inserted.changes + name.length + String(cell).length + (first ? 1 : 0);
}

function storageProblem(e: unknown): string {
  if (!(e instanceof StorageError)) return String(e);
  const code: StorageErrorCode = e.code;
  return `${code}: ${e.message} (${e.path ?? ""})`;
}
// @ts-expect-error not a storage code
const wrongStorage: StorageErrorCode = "denied";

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

void [entries, count, rates, expenses, stopMotion, stopGyro, stopLight, steps, where, stopLocation, explain, wrong, notes, budget, storageProblem, wrongStorage];

mount(() => (
  <View class="flex-1">
    <Text>{status()}</Text>
  </View>
));
