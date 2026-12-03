// The Agent's tools and instructions for one turn of a Conversation (#30), over the Host's Mini Apps. The
// tools hold the edit locks they take until the turn ends (`done`).
import { createAgentTools, systemPrompt } from "@morph0/agent-tools";
import type { AgentTool } from "@morph0/contracts";
import { AlertDialog } from "nsh/base";
import type { Services } from "./services";
import type { TurnTools } from "./ui/chat-state";

const PROMPT = systemPrompt();

export function agentTurn(services: Services, conversationId: string): TurnTools {
  const agent = createAgentTools({
    apps: services.apps,
    builder: services.builder,
    runtime: services.runtime,
    conversationId,
    confirmDiscard: async (app) => {
      const name = (await services.apps.get(app)).name;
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
    systemPrompt: PROMPT,
    done: () => agent.releaseLocks(),
    // The turn-end auto-run of files changed and never run (#32).
    unrun: () => agent.unrun(),
    autoRun: (signal) => agent.autoRun(signal),
  };
}
