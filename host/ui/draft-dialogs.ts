// What the user confirms before a Draft decision (#31): Discard (the Draft strip and the chat's Mini App
// card) and reset Draft data. Keep needs no confirmation: it is the user's own tap.
import { AlertDialog } from "nsh/base";
import type { AppSummary } from "@morph0/contracts";

/** Asks before a Discard; true to go ahead. A never-kept Mini App is deleted with its Draft. */
export async function confirmDiscard(app: AppSummary): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: `Discard the Draft of ${app.name}?`,
    description: app.hasStable
      ? `Its changes and Draft data are thrown away. ${app.name} stays as it was, with your data.`
      : `${app.name} was never kept, so it is deleted.`,
    actions: [
      { label: "Cancel", role: "cancel", id: "cancel" },
      { label: "Discard", role: "destructive", id: "discard" },
    ],
  });
  return action === "discard";
}

/** Asks before resetting Draft data; true to go ahead. */
export async function confirmResetDraftData(app: AppSummary): Promise<boolean> {
  const { action } = await AlertDialog.show({
    title: "Reset Draft data?",
    description: `The Draft's data becomes a fresh copy of ${app.name}'s real data, and the Draft starts again on it.`,
    actions: [
      { label: "Cancel", role: "cancel", id: "cancel" },
      { label: "Reset", id: "reset" },
    ],
  });
  return action === "reset";
}
