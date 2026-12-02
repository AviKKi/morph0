import { HOST_PATH, HostFilesError } from "../files";
import type { HostFiles } from "../files";

/**
 * In-memory HostFiles: files by path, directories implied by the files under them. Instances over one
 * `backing` share it, as restarts over the same storage do.
 */
export class FakeHostFiles implements HostFiles {
  static backing(): Map<string, string> {
    return new Map();
  }

  constructor(readonly storage: Map<string, string> = FakeHostFiles.backing()) {}

  async read(path: string) {
    check(path);
    return this.storage.get(path) ?? null;
  }

  async write(path: string, content: string) {
    check(path);
    this.storage.set(path, content);
  }

  async append(path: string, content: string) {
    check(path);
    this.storage.set(path, (this.storage.get(path) ?? "") + content);
  }

  async list(path: string) {
    check(path);
    const names = new Set<string>();
    for (const file of this.storage.keys()) {
      if (!file.startsWith(path + "/")) continue;
      const rest = file.slice(path.length + 1);
      const slash = rest.indexOf("/");
      names.add(slash === -1 ? rest : rest.slice(0, slash + 1));
    }
    return [...names].sort();
  }

  async exists(path: string) {
    check(path);
    return this.under(path).length > 0;
  }

  async remove(path: string) {
    check(path);
    for (const file of this.under(path)) this.storage.delete(file);
  }

  async copy(from: string, to: string) {
    this.transfer(from, to, false);
  }

  async move(from: string, to: string) {
    this.transfer(from, to, true);
  }

  private transfer(from: string, to: string, move: boolean) {
    check(from);
    check(to);
    const files = this.under(from);
    if (files.length === 0) throw new HostFilesError("not_found", `${from} does not exist`);
    const copies = files.map((file) => [to + file.slice(from.length), this.storage.get(file)!] as const);
    for (const file of this.under(to)) this.storage.delete(file);
    if (move) for (const file of files) this.storage.delete(file);
    for (const [file, content] of copies) this.storage.set(file, content);
  }

  /** The file at `path`, or every file in the directory `path`. */
  private under(path: string): string[] {
    return [...this.storage.keys()].filter((file) => file === path || file.startsWith(path + "/"));
  }
}

function check(path: string) {
  if (!HOST_PATH.test(path)) throw new HostFilesError("invalid_path", `invalid path ${JSON.stringify(path)}`);
}
