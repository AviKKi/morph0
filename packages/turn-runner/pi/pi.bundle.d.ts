// Types of pi.bundle.js: the part of Pi 1.7.0's API the turn runner uses, written out here. Pi's own
// declarations pull Node and DOM globals into the type check, which clash with NSH's.

export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PiUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };

export type PiMessage =
  | { role: "user" | "system"; [key: string]: unknown }
  | { role: "assistant"; stopReason: string; errorMessage?: string; usage?: PiUsage; [key: string]: unknown }
  | { role: "toolResult"; [key: string]: unknown };

export type PiAssistantMessageEvent =
  | { type: "thinking_start" | "text_start" | "toolcall_start" | "start" }
  | { type: "thinking_delta" | "text_delta" | "toolcall_delta"; delta: string }
  | { type: "thinking_end" | "text_end" | "toolcall_end" | "done" | "error" };

export type PiAgentEvent =
  | { type: "agent_start" | "turn_start" }
  | { type: "agent_end"; messages: PiMessage[] }
  | { type: "turn_end"; message: PiMessage }
  | { type: "message_start" | "message_end"; message: PiMessage }
  | { type: "message_update"; message: PiMessage; assistantMessageEvent: PiAssistantMessageEvent }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: unknown; partialResult: unknown }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError: boolean };

/** A model from Pi's catalog (opaque here). */
export type PiModel = { id: string; provider: string; api: string; [key: string]: unknown };

/**
 * pi-ai's stream options; the turn runner adds `fetch`, `maxRetries`, `transport` and `onPayload` (called with
 * the request body before it is sent; openai-codex-responses.js `onPayload`; a throw fails the request unsent).
 */
export type PiStreamOptions = Record<string, unknown>;
export type PiStreamFn = (model: PiModel, context: unknown, options?: PiStreamOptions) => unknown;

export declare class Agent {
  constructor(options: {
    initialState?: { systemPrompt?: string; model?: PiModel; thinkingLevel?: PiThinkingLevel; tools?: unknown[]; messages?: unknown[] };
    streamFn: PiStreamFn;
    getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
    transport?: "sse" | "websocket" | "auto";
    toolExecution?: "sequential" | "parallel";
    sessionId?: string;
    /** Runs before each LLM call on the Agent's messages (pi-agent-core agent-loop.js `streamAssistantResponse`). */
    transformContext?: (messages: unknown[], signal?: AbortSignal) => unknown[] | Promise<unknown[]>;
  });
  subscribe(listener: (event: PiAgentEvent, signal: AbortSignal) => Promise<void> | void): () => void;
  prompt(message: unknown): Promise<void>;
  abort(): void;
  waitForIdle(): Promise<void>;
}

export declare const codexStreamSimple: PiStreamFn;

export declare const OPENAI_CODEX_MODELS: Readonly<Record<string, PiModel>>;
