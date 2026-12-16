// @morph0/contracts: every seam between Morph0's components (#21). Components import only this package
// and test against its fakes ("@morph0/contracts/fakes") and contract suites ("@morph0/contracts/contract").
// Contract changes go through their own PR.
//
// Not here, but part of the contract: the host.call schemas (schemas/host-calls.json, also validated by
// android/contracts in Kotlin) and the Bridge API Mini Apps see (bridge/morph0.d.ts).

export type { Json, JsonObject } from "./src/json";

export { AuthError, REFRESH_MARGIN_MS } from "./src/auth";
export type { AuthState, DeviceCode, ProviderAuth, TokenStore } from "./src/auth";

export { DEFAULT_EFFORT } from "./src/turn";
export type { ModelCapabilities, ModelChoice, ReasoningEffort, TurnError, TurnEvent, TurnOutcome, TurnRequest, TurnRunner, TurnStatus, Usage, UserInput } from "./src/turn";

export {
  APP_ID, AppStoreError, CAPABILITIES, ENTRY_FILE, ICON_COLOR, MAX_APP_ID_LENGTH, MAX_FILES, MAX_SOURCE_BYTES, SOURCE_PATH, STARTER_APP_TSX, STORAGE_QUOTA_BYTES,
} from "./src/apps";
export type { AppIcon, AppInfo, AppInfoPatch, AppStore, AppStoreErrorCode, AppSummary, Capability, NewApp, ReleaseLock, Version } from "./src/apps";

export {
  FILES_QUOTA_BYTES, MAX_AGENT_LIST, MAX_AGENT_READ_BASE64_BYTES, MAX_AGENT_READ_BYTES, MAX_AGENT_SQL_ROWS, MAX_AGENT_SQL_TEXT, MAX_AGENT_WRITE_CHARS, MAX_APP_PATH_BYTES, MAX_FILE_CALL_BYTES,
  MAX_FILE_ENTRIES, MAX_OPEN_DATABASES, MAX_SQL_BATCH, MAX_SQL_LENGTH, MAX_SQL_PARAMS, MAX_SQL_RESULT_BYTES, MAX_SQL_ROWS, STORAGE_ERROR_CODES,
} from "./src/app-data";
export type { AgentSqlCell, AppData, AppDataEntry, AppDataList, AppDataRead, AppSqlParam, AppSqlResult, StorageErrorCode } from "./src/app-data";

export { formatDiagnostic } from "./src/builder";
export type { Builder, CompileResult, Diagnostic, LinkResult, SourceFiles } from "./src/builder";

export { CRASH_CONSOLE_LINES, RUN_DRAFT_MS } from "./src/runtime";
export type { ConsoleLevel, ConsoleLine, CrashReport, RunResult, Runtime, RuntimeError } from "./src/runtime";

export { MAX_TITLE_LENGTH, UNTITLED, upgradeEntry } from "./src/conversations";
export type { ConversationEntry, ConversationHistory, ConversationMeta, ConversationStore } from "./src/conversations";

export {
  ATTACHMENT_ID, MAX_ATTACHMENT_BYTES, MAX_CONVERSATION_ATTACHMENT_BYTES, MAX_INSPECT_CSV_ROWS, MAX_INSPECT_TEXT_BYTES, MAX_INSPECT_TEXT_LINES, MAX_PDF_PAGES_PER_CALL, MAX_PENDING_ATTACHMENTS,
  MAX_PREVIEW_IMAGE_BYTES, ORIGINAL_IMAGE_MAX_SIDE, PREVIEW_IMAGE_MAX_SIDE, representationsOf,
} from "./src/attachments";
export type {
  AttachmentErrorCode, AttachmentMetadata, AttachmentMime, AttachmentRef, AttachmentRepresentation, Attachments, AttachmentState, CommitResult, EncodedImage, InspectErrorCode, InspectResult,
  PendingAttachment, RepresentationKind,
} from "./src/attachments";

export {
  ARTIFACT_ID, ARTIFACT_PREVIEW_LINES, artifactRepresentationsOf, ARTIFACT_PREVIEW_ROWS, ARTIFACT_THUMBNAIL_SIDE, MAX_ARTIFACT_PREVIEW_BYTES, MAX_ARTIFACT_THUMBNAIL_BYTES,
} from "./src/artifacts";
export type { ArtifactPreview, ArtifactPreviewResult, ArtifactRef, Artifacts, ExportResult, ShareResult } from "./src/artifacts";

export { DEFAULT_PYTHON_TIMEOUT_MS, MAX_PYTHON_ARGS, MAX_PYTHON_CODE, MAX_PYTHON_TIMEOUT_MS, PYTHON_RUN_ID } from "./src/execution";
export type { DraftCommit, DraftCommitStatus, DraftFileChange, ExecutePythonRequest, Execution, ExecutionResult, ExecutionStatus, OutputFile } from "./src/execution";

export {
  COMMAND_FIELDS, COMMAND_NAMES, COMMAND_RUN_ID, commandBranchSchema, commandPaths, DEFAULT_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS, MAX_GREP_PATTERNS, MAX_PATTERN_LENGTH,
  MIN_COMMAND_TIMEOUT_MS, validateCommandRequest,
} from "./src/command";
export type { CommandBackend, CommandName, CommandRequest, CommandResult, FieldRange, RunCommandRequest } from "./src/command";

export { HOST_PATH, HostFilesError } from "./src/files";
export type { HostFiles } from "./src/files";

export { AGENT_TOOL_NAMES, AGENT_TOOLS } from "./src/tools";
export type { AgentTool, AgentToolName, AgentToolParams, AgentToolSet, FileEdit, MiniAppDataUpdate, ToolContent, ToolResult } from "./src/tools";

export { CAPABILITY_ERROR_CODES, CapabilityError, unwrapBridgeReply } from "./src/bridge";
export type { BridgeReply, CapabilityErrorCode } from "./src/bridge";

export { assertHostMessage, HOST_MESSAGES, hostMessage, validateHostMessage } from "./src/host-calls";
export type { HostCall, HostMessage, HostMessagePart, HostMessageSide } from "./src/host-calls";

export { validate as validateSchema } from "./src/schema";
export type { Schema } from "./src/schema";
