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
  const editListeners = new Set<(app: string) => void>();
  const isShown = (app: string) => shown()?.app === app;

  const runtime: Runtime = {
    async open(app, version) {
      await inner.open(app, version);
      shown.set({ app, version });
    },
    async close(app) {
      if (isShown(app)) shown.set(null);
      await inner.close(app);
    },
    restart: (app) => inner.restart(app),
    runDraft: (app, options) => inner.runDraft(app, options),
    onCrash: (listener) => inner.onCrash(listener),
  };

  deps.on("runtime.action", (data) => {
    const { app, action } = data as { app: string; action: string };
    if (action === "back" && isShown(app)) shown.set(null);
    if (action === "edit_with_chat") {
      void runtime.close(app).catch(() => {}).then(() => editListeners.forEach((listener) => listener(app)));
    }
  });

  return {
    runtime,
    shown,
    onEditWithChat(listener) {
      editListeners.add(listener);
      return () => void editListeners.delete(listener);
    },
    async keep(app) {
      await apps.keep(app);
      if (isShown(app)) await runtime.open(app, "stable");
    },
    async discard(app) {
      const { hasStable } = await apps.get(app);
      const wasShown = isShown(app);
      // A never-kept Mini App goes entirely: its view first, so nothing runs on deleted files.
      if (!hasStable && wasShown) await runtime.close(app);
      await apps.discard(app);
      if (!hasStable) {
        await deps.forget(app).catch(() => {});
        return "deleted";
      }
      if (wasShown) await runtime.open(app, "stable");
      return "discarded";
    },
    async resetDraftData(app) {
      // The view keeps its localStorage in memory and writes it back: it stops before the copy.
      const reopen = shown()?.app === app && shown()?.version === "draft";
      if (reopen) await runtime.close(app);
      await apps.resetDraftData(app);
      if (reopen) await runtime.open(app, "draft");
    },
    tryDraft: (app) => runtime.open(app, "draft"),
  };
}
