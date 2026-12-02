// The Host's file storage seam. NSH's `fs/promises` is unavailable on Android, so app-store and
// conversations reach the Host's private storage through Kotlin (`files.*` host.calls).

/**
 * Files under the Host's private storage root. Paths are relative and `/`-separated (`apps/budget/
 * app.json`); `..`, `.` and empty segments, and leading `/`, are rejected with `invalid_path`.
 * Directories are created as needed and disappear with `remove`.
 */
export interface HostFiles {
  /** The file's text, or null when it doesn't exist. */
  read(path: string): Promise<string | null>;
  /** Creates or replaces the file atomically. */
  write(path: string, content: string): Promise<void>;
  /** Appends, creating the file if needed. */
  append(path: string, content: string): Promise<void>;
  /** The names directly in a directory, sorted; directories end with `/`. `[]` when it doesn't exist. */
  list(path: string): Promise<string[]>;
  exists(path: string): Promise<boolean>;
  /** Removes a file or a whole directory. Removing nothing is fine. */
  remove(path: string): Promise<void>;
  /** Copies a file or directory to `to`, replacing what was there. Throws `not_found` if `from` doesn't exist. */
  copy(from: string, to: string): Promise<void>;
  /** Moves a file or directory to `to`, replacing what was there. Throws `not_found` if `from` doesn't exist. */
  move(from: string, to: string): Promise<void>;
}

export class HostFilesError extends Error {
  readonly code: "invalid_path" | "not_found" | "io";
  constructor(code: HostFilesError["code"], message: string) {
    super(message);
    this.name = "HostFilesError";
    this.code = code;
  }
}

const SEGMENT = "[A-Za-z0-9_@+=,-][A-Za-z0-9_@+=,.-]*";
/** A valid HostFiles path: relative, no `.`/`..`/empty segments. */
export const HOST_PATH = new RegExp(`^${SEGMENT}(?:/${SEGMENT})*$`);
