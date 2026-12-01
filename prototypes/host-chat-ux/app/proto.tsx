// PROTOTYPE (issue #9): the contract each variant implements, and the screens every variant must reach.
import type { JSX } from "nsh";

export const SCREENS = [
  { id: "login", label: "Login (device code)" },
  { id: "home", label: "Home (first screen after sign-in)" },
  { id: "conversations", label: "Conversation list" },
  { id: "conv-actions", label: "Conversation rename / delete" },
  { id: "chat-streaming", label: "Chat: reply streaming (Stop)" },
  { id: "chat-done", label: "Chat: done (table, code, LaTeX, Mini App card)" },
  { id: "tool-diff", label: "Chat: tool card with expanded edit_app diff" },
  { id: "model-picker", label: "Model + reasoning-effort picker" },
  { id: "edit-resend", label: "Edit and resend a message" },
  { id: "signin-again", label: "Mid-turn sign-out: Sign in again card" },
  { id: "launcher", label: "Mini App launcher" },
  { id: "miniapp", label: "Mini App view + Edit with chat" },
  { id: "edit-with-chat", label: "Edit with chat (from a Mini App)" },
  { id: "draft", label: "Draft preview: Keep / Discard" },
  { id: "crash", label: "Crash: Ask Agent to fix" },
  { id: "capability-prompt", label: "Capability first-use prompt (sms.read)" },
  { id: "capability-settings", label: "Capability settings (per Mini App)" },
  { id: "settings", label: "Settings / account / sign out" },
] as const;
export type ScreenId = (typeof SCREENS)[number]["id"];

export type Variant = { key: string; name: string; View: () => JSX.Element; go: (s: ScreenId) => void };
