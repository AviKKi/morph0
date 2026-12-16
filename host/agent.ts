// The Agent's tools and instructions for one turn of a Conversation (#30), over the Host's Mini Apps. The
// tools hold the edit locks they take until the turn ends (`done`). A Conversation opened from a Mini App
// ("Edit with chat", #31) has the app's id, app.json and file list after the prompt, as they are now.
import { createAgentTools, editingContext, systemPrompt } from "@morph0/agent-tools";
import type { AgentTool, ModelCapabilities } from "@morph0/contracts";
import { modelCapabilities } from "@morph0/turn-runner";
import { host } from "nsh";
import { AlertDialog } from "nsh/base";
import type { Services } from "./services";
import type { TurnTools } from "./ui/chat-state";

const PROMPT = systemPrompt();

export async function agentTurn(services: Services, conversationId: string, app: string | null = null, model?: string, capabilities?: ModelCapabilities): Promise<TurnTools> {
  const prompt = app === null ? PROMPT : `${PROMPT}\n\n${await editingContext(services.apps, app)}`;
  const agent = createAgentTools({
    // Discarding goes through the view: a shown Draft closes, a deleted app's consent goes (#31).
    apps: { ...services.apps, discard: async (id) => void (await services.view.discard(id)) },
    builder: services.builder,
    runtime: services.runtime,
    writeData: async (update) => {
      const result = await host.call("runtime.writeData", update) as { ok: true } | { ok: false; message: string };
      if (!result.ok) throw new Error(result.message);
    },
    conversationId,
    // execute_python commits Drafts in Kotlin: the launcher and Mini App cards hear of it here.
    execution: services.execution,
    onDraftChanged: () => services.touchApps?.(),
    // list_attachments and inspect_attachment: the Conversation's files, images only for a model verified for them.
    attachments: services.attachments,
    // list_artifacts, and inspect_attachment of a generated file (art-…).
    artifacts: services.artifacts,
    // app_files and app_sql: a Mini App's own files and databases.
    appData: services.appData,
    ...(capabilities ? { capabilities } : model !== undefined ? { capabilities: modelCapabilities(model) } : {}),
    confirmDiscard: async (id) => {
      const name = (await services.apps.get(id)).name;
      const { action } = await AlertDialog.show({
        title: `Discard the Draft of ${name}?`,
        description: "The Agent wants to throw this Draft away. A Mini App that was never kept is deleted with it.",
        actions: [
          { label: "Keep the Draft", role: "cancel", id: "cancel" },
          { label: "Discard", role: "destructive", id: "discard" },
        ],
      });
      return action === "discard";
    },
  });
  return {
    tools: Object.values(agent.tools) as AgentTool[],
    systemPrompt: prompt,
    done: () => agent.releaseLocks(),
    // The turn-end auto-run of files changed and never run (#32).
    unrun: () => agent.unrun(),
    autoRun: (signal) => agent.autoRun(signal),
  };
}
