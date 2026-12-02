// HostFiles over the android-shell's files.* host.calls (schemas/host-calls.json). Kotlin rejects a
// failed call with only "<name> failed", so the error codes the contract promises are decided here:
// paths are checked before anything is sent, and copy/move ask whether the source exists first.
import { HOST_PATH, HostFilesError } from "@morph0/contracts";
import type { HostCall, HostFiles } from "@morph0/contracts";

export function createHostFiles(call: HostCall): HostFiles {
  async function send<T>(name: string, data: Record<string, string>): Promise<T> {
    try {
      return (await call(name, data)) as T;
    } catch (e) {
      throw new HostFilesError("io", `${name} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function transfer(name: "files.copy" | "files.move", from: string, to: string) {
    check(from);
    check(to);
    if (!(await send<boolean>("files.exists", { path: from }))) throw new HostFilesError("not_found", `${from} does not exist`);
    await send(name, { from, to });
  }

  return {
    async read(path) {
      check(path);
      return send<string | null>("files.read", { path });
    },
    async write(path, content) {
      check(path);
      await send("files.write", { path, content });
    },
    async append(path, content) {
      check(path);
      await send("files.append", { path, content });
    },
    async list(path) {
      check(path);
      return send<string[]>("files.list", { path });
    },
    async exists(path) {
      check(path);
      return send<boolean>("files.exists", { path });
    },
    async remove(path) {
      check(path);
      await send("files.remove", { path });
    },
    copy: (from, to) => transfer("files.copy", from, to),
    move: (from, to) => transfer("files.move", from, to),
  };
}

function check(path: string) {
  if (typeof path !== "string" || !HOST_PATH.test(path)) throw new HostFilesError("invalid_path", `invalid path ${JSON.stringify(path)}`);
}
