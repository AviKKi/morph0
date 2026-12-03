// The Mini App on screen, as the Host sees it (#31): which app and version Kotlin shows (for the Draft
// strip), its floating "Edit with chat", and the user's Draft decisions (Keep, Discard, reset Draft data,
// Try Draft) with what each does to the view. The strip, the chat's Mini App cards and the launcher all
// go through here, so the view always runs the version the store says it should.
import type { AppStore, Runtime, Version } from "@morph0/contracts";
import { signal } from "nsh";

export type ShownApp = { app: string; version: Version };

export type MiniAppView = {
  /** The runtime, with every open and close followed: the Host opens Mini Apps only through this. */
  runtime: Runtime;
  /** The Mini App Kotlin shows, if any. */
  shown: () => ShownApp | null;
  /** "Edit with chat" was pressed over a Mini App: its view is closed, then the listener gets its id. */
  onEditWithChat(listener: (app: string) => void): () => void;
  /** Keep (the user's only): the Draft becomes Stable, on the real data. A shown Draft reopens as the new Stable. */
  keep(app: string): Promise<void>;
  /**
   * Throws the Draft and its Draft data away. A shown Draft goes back to Stable; a Mini App never kept is
   * deleted ("deleted"): its view closes and its Capability consent is forgotten.
   */
  discard(app: string): Promise<"discarded" | "deleted">;
  /** Draft data becomes a fresh copy of the real data; a shown Draft starts again on it. */
  resetDraftData(app: string): Promise<void>;
  /** Opens the pending Draft (a Stable with "Draft pending"). */
  tryDraft(app: string): Promise<void>;
};

export type MiniAppViewDeps = {
  apps: AppStore;
  runtime: Runtime;
  /** Kotlin's events (NSH's `host.on`); this hears `runtime.action`. */
  on(event: string, listener: (data: unknown) => void): () => void;
  /** Forgets a deleted Mini App's Capability consent (#33). */
  forget(app: string): Promise<void>;
};

export function createMiniAppView(deps: MiniAppViewDeps): MiniAppView {
  const { apps, runtime: inner } = deps;
  const shown = signal<ShownApp | null>(null);
  /** The app a crash hid (Kotlin keeps its view for Restart app), and the version it ran. */
  let crashed: ShownApp | null = null;
  /** Opens in order: only the latest open request says what is shown. */
  let opens = 0;
  const editListeners = new Set<(app: string) => void>();
  const isShown = (app: string) => shown()?.app === app;

  const runtime: Runtime = {
    async open(app, version) {
      const request = ++opens;
      crashed = null;
      await inner.open(app, version);
      // A build that failed on open reported a crash instead of showing anything.
      if (request === opens && crashed === null) shown.set({ app, version });
    },
    async close(app) {
      opens++;
      if (isShown(app)) shown.set(null);
      if (crashed?.app === app) crashed = null;
      await inner.close(app);
    },
    async restart(app) {
      await inner.restart(app);
      if (crashed?.app === app) {
        shown.set(crashed);
        crashed = null;
      }
    },
    runDraft: (app, options) => inner.runDraft(app, options),
    onCrash: (listener) => inner.onCrash(listener),
  };

  // A crash hides the view under the crash screen: no strip over it.
  inner.onCrash((report) => {
    crashed = { app: report.app, version: report.version };
    if (isShown(report.app)) shown.set(null);
  });
  deps.on("runtime.action", (data) => {
    const { app, action } = data as { app: string; action: string };
    if (action === "back" && isShown(app)) shown.set(null);
    if (action === "edit_with_chat") {
      void runtime.close(app).catch(() => {}).then(() => editListeners.forEach((listener) => listener(app)));
    }
  });

  /**
   * Runs a change to the app's Draft with its view stopped first when it shows the Draft: the view keeps
   * localStorage in memory and writes it back, and logs as it runs, so it must not outlive its Draft data.
   * Returns whether it stopped one.
   */
  async function withDraftStopped(app: string, change: () => Promise<void>): Promise<boolean> {
    const stop = shown()?.app === app && shown()?.version === "draft";
    if (stop) await runtime.close(app);
    await change();
    return stop;
  }

  return {
    runtime,
    shown,
    onEditWithChat(listener) {
      editListeners.add(listener);
      return () => void editListeners.delete(listener);
    },
    async keep(app) {
      const wasShown = isShown(app);
      await withDraftStopped(app, () => apps.keep(app));
      if (wasShown) await runtime.open(app, "stable");
    },
    async discard(app) {
      const { hasStable } = await apps.get(app);
      const wasShown = isShown(app);
      // A never-kept Mini App goes entirely: its view first, so nothing runs on deleted files.
      if (!hasStable && wasShown) await runtime.close(app);
      await withDraftStopped(app, () => apps.discard(app));
      if (!hasStable) {
        await deps.forget(app).catch(() => {});
        return "deleted";
      }
      if (wasShown) await runtime.open(app, "stable");
      return "discarded";
    },
    async resetDraftData(app) {
      if (await withDraftStopped(app, () => apps.resetDraftData(app))) await runtime.open(app, "draft");
    },
    tryDraft: (app) => runtime.open(app, "draft"),
  };
}
