// Kotlin for the whole Host (App.tsx), headless: files over memory (a backing that outlives a "restart",
// i.e. opening App.tsx again), the compiler from FakeBuilder, and the runtime's views recorded, with
// `runtime.runHidden` answered by the test. Every call and reply is checked against the host.call schemas.
import { createFakeHost, FakeBuilder, FakeHostFiles } from "@morph0/contracts/fakes";
import { appPaths, dataKeyFile } from "@morph0/app-store";
import type { ConsoleLine, Json, MiniAppDataUpdate, RuntimeError } from "@morph0/contracts";

export type HiddenRun = { app: string; version: string; bundleDir: string; dataDir: string; capabilities: string[]; durationMs: number };
export type HiddenResult = { runtimeError: RuntimeError | null; console: ConsoleLine[] };

export function fakeDevice(options: { backing?: ReturnType<typeof FakeHostFiles.backing>; runHidden?: (run: HiddenRun) => HiddenResult | Promise<HiddenResult> } = {}) {
  const files = new FakeHostFiles(options.backing ?? FakeHostFiles.backing());
  const builder = new FakeBuilder();
  const hidden: HiddenRun[] = [];
  const opened: { app: string; version: string; dataDir: string }[] = [];
  const clean: HiddenResult = { runtimeError: null, console: [] };
  const fake = createFakeHost({
    "files.read": ({ path }) => files.read(path),
    "files.write": ({ path, content }) => files.write(path, content),
    "files.append": ({ path, content }) => files.append(path, content),
    "files.list": ({ path }) => files.list(path),
    "files.exists": ({ path }) => files.exists(path),
    "files.remove": ({ path }) => files.remove(path),
    "files.copy": ({ from, to }) => files.copy(from, to),
    "files.move": ({ from, to }) => files.move(from, to),
    "compiler.compile": async ({ path, source }) => {
      const result = await builder.compileFile(path, source);
      return result.ok ? { ok: true, code: source, map: JSON.stringify({ version: 3, sources: [path], sourcesContent: [source], mappings: "" }) } : result;
    },
    "compiler.link": async ({ modules }: { modules: { path: string; map: string }[] }) => {
      const sources = Object.fromEntries(modules.map((m) => [m.path, JSON.parse(m.map).sourcesContent[0] as string]));
      const result = await builder.link(sources);
      return result.ok ? { ok: true, bundle: result.bundle, map: result.sourceMap, warnings: [] } : result;
    },
    "runtime.runHidden": (request: HiddenRun) => {
      hidden.push(request);
      return options.runHidden ? options.runHidden(request) : clean;
    },
    "runtime.writeData": async ({ app, version, key, expected, value }: MiniAppDataUpdate) => {
      const path = `${appPaths(app).data(version)}/${dataKeyFile(key)}`;
      const current = await files.read(path);
      if (current === value) return { ok: true };
      if (current !== expected) return { ok: false, message: "The stored value changed. Read it again before updating." };
      if (value === null) await files.remove(path);
      else await files.write(path, value);
      return { ok: true };
    },
    "runtime.open": (request: { app: string; version: string; dataDir: string }) => void opened.push(request),
    "runtime.close": () => null,
  });
  const names = ["files.read", "files.write", "files.append", "files.list", "files.exists", "files.remove", "files.copy", "files.move", "compiler.compile", "compiler.link", "runtime.runHidden", "runtime.writeData", "runtime.open", "runtime.close"];
  const handlers: Record<string, unknown> = {
    "host.ping": { pong: true, shell: "test-shell", debug: true },
    // The real tokens: none saved. The scripted Agent never reads them.
    "auth.tokens.load": () => null,
    "shell.turnService": () => null,
    "shell.openCustomTab": () => null,
    // No attachments on this device: the startup prune and a Conversation's delete find nothing.
    "attachments.prune": () => ({ removed: 0 }),
    "attachments.deleteConversation": () => null,
  };
  for (const name of names) handlers[name] = (data: Json) => fake.call(name, data);
  return { handlers: handlers as never, files, hidden, opened };
}
