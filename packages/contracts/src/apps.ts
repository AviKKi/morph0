// The app-store seam: Mini App folders, app.json, Stable and Draft code, Draft data, logs and the
// per-app edit lock (#7). Shapes from the spec's "Mini App package and app-store".

/** What a Mini App can declare, and the Bridge gates. `storage` is always granted without a prompt. */
export type Capability = "storage" | "network" | "sms.read" | "sensors" | "location";
export const CAPABILITIES: readonly Capability[] = ["storage", "network", "sms.read", "sensors", "location"];

/** Which copy of a Mini App: the one the user runs, or the in-progress edit. */
export type Version = "stable" | "draft";

/** An icon colour: `#rrggbb`. */
export const ICON_COLOR = /^#[0-9a-fA-F]{6}$/;

/** The launcher icon: an emoji on a colour (`#rrggbb`). */
export type AppIcon = { emoji: string; color: string };

/** `app.json`. The id is set once at creation and never changes; the Agent may edit everything else. */
export type AppInfo = {
  id: string;
  name: string;
  /** One line. */
  description: string;
  icon: AppIcon;
  capabilities: Capability[];
};

/** What `create` takes: everything but the id, which the store derives from the name. */
export type NewApp = Omit<AppInfo, "id">;
export type AppInfoPatch = Partial<NewApp>;

/** One launcher entry. A new Mini App has only a Draft until its first Keep. */
export type AppSummary = AppInfo & { hasStable: boolean; hasDraft: boolean };

/** The fixed entry file of every Mini App. */
export const ENTRY_FILE = "App.tsx";
/** Caps on a Mini App's source (#7): files, and total UTF-8 bytes. */
export const MAX_FILES = 50;
export const MAX_SOURCE_BYTES = 500 * 1024;
/** The Bridge's `localStorage` quota per Mini App (#8). */
export const STORAGE_QUOTA_BYTES = 5 * 1024 * 1024;
/** Source paths: relative, `/`-separated, `.ts`/`.tsx`; no segment starts with `.` (so no `..`). */
export const SOURCE_PATH = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.tsx?$/;
/** Mini App ids: short, lowercase, readable (`budget-tracker`, `budget-tracker-2`). */
export const APP_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_APP_ID_LENGTH = 40;

/** The `App.tsx` a new Mini App starts with, before the Agent's first write. */
export const STARTER_APP_TSX = `import { mount, Text, View } from "nsh";

function App() {
  return (
    <View class="flex-1 items-center justify-center bg-background">
      <Text class="text-lg text-foreground">New Mini App</Text>
    </View>
  );
}

mount(App);
`;

export type AppStoreErrorCode =
  | "not_found" // no Mini App with that id
  | "no_draft" // the operation needs a Draft and there is none
  | "no_stable" // reading Stable of a never-kept Mini App
  | "file_not_found"
  | "invalid_path" // not a SOURCE_PATH
  | "invalid_info" // app.json fields out of shape (empty name, bad colour, unknown Capability…)
  | "entry_required" // deleting App.tsx
  | "too_many_files"
  | "too_large"
  | "locked"; // another Conversation is editing this Mini App

/** Every app-store failure. `message` is written for the Agent: tools pass it on as is. */
export class AppStoreError extends Error {
  readonly code: AppStoreErrorCode;
  constructor(code: AppStoreErrorCode, message: string) {
    super(message);
    this.name = "AppStoreError";
    this.code = code;
  }
}

/** Releases an edit lock. Releasing twice is harmless. */
export type ReleaseLock = () => void;

/**
 * Mini Apps on disk. Source files are the truth; bundles are a rebuildable cache owned elsewhere.
 *
 * Draft rules:
 * - The first write to a Mini App with no Draft creates one: a copy of Stable's files, and Draft data
 *   as a copy of Stable's data at that moment.
 * - One Draft per Mini App, shared by every Conversation.
 * - `keep` makes the Draft the new Stable; Stable's real data stays and Draft data is thrown away.
 * - `discard` throws the Draft and its Draft data away; a Mini App with no Stable is deleted with it.
 */
export interface AppStore {
  /** Every Mini App, sorted by id. */
  list(): Promise<AppSummary[]>;
  /** Throws `not_found`. */
  get(id: string): Promise<AppSummary>;
  /**
   * Creates a Mini App that exists only as a Draft holding `STARTER_APP_TSX`. Its id is the name made
   * into an `APP_ID` (`"Budget Tracker!"` → `budget-tracker`), with `-2`, `-3`, … when taken.
   */
  create(app: NewApp): Promise<AppSummary>;
  /** Changes app.json; the id never changes. Throws `invalid_info`, `not_found`. */
  updateInfo(id: string, patch: AppInfoPatch): Promise<AppInfo>;

  /** Source paths of a version, sorted. Throws `no_draft` / `no_stable`. */
  listFiles(id: string, version: Version): Promise<string[]>;
  /** Throws `file_not_found`, `no_draft` / `no_stable`. */
  readFile(id: string, version: Version, path: string): Promise<string>;
  /** Writes into the Draft, creating it first if needed. Throws `invalid_path`, `too_many_files`, `too_large`. */
  writeFile(id: string, path: string, content: string): Promise<void>;
  /** Deletes from the Draft, creating it first if needed. Throws `entry_required`, `file_not_found`. */
  deleteFile(id: string, path: string): Promise<void>;

  /** Draft → Stable. Only the user calls this. Throws `no_draft`. */
  keep(id: string): Promise<void>;
  /** Throws the Draft away (and the Mini App, if it was never kept). Throws `no_draft`. */
  discard(id: string): Promise<void>;
  /** Draft data becomes a fresh copy of Stable's data. Throws `no_draft`. */
  resetDraftData(id: string): Promise<void>;
  /** Removes the Mini App: code, Draft and data. The user's action from the launcher; never the Agent's. */
  deleteApp(id: string): Promise<void>;

  /**
   * The Mini App's `localStorage`, read-only: every key, or one key (`{}` when it's absent). Draft
   * reads Draft data. The Bridge is the only writer.
   */
  readData(id: string, version: Version, key?: string): Promise<Record<string, string>>;
  /** The last `lines` (default 200) console lines of a version, oldest first. */
  readLogs(id: string, version: Version, lines?: number): Promise<string[]>;
  appendLogs(id: string, version: Version, lines: readonly string[]): Promise<void>;

  /**
   * Takes the Mini App's edit lock for one Conversation's turn. The same owner may take it again.
   * Another owner gets `locked` with "<name> is being edited in another Conversation".
   */
  lockForEdit(id: string, owner: string): Promise<ReleaseLock>;
}
