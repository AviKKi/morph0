// The context projection (plan C2): pure routing, budgets and model-message building. Nothing here imports Pi.
export { BYTES_PER_TOKEN, DEFAULT_BUDGET, estimateImageTokens, estimateTextTokens, utf8Bytes } from "./budget";
export type { ContextBudget } from "./budget";
export { classOf, onDemandOf, planRoutes, previewRequests, REASONS } from "./router";
export type { AttachmentClass, Route } from "./router";
export {
  buildModelMessages, describeAttachment, formatBytes, historyReference, imageReference, OVER_BUDGET, persistableMessage, projectToolImages, promptMessage, userMessage,
} from "./project";
export type { AttachmentDiagnostic, Projection, ProjectionDiagnostics, ProjectionInput } from "./project";
