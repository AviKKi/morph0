// PROTOTYPE (issue #9): the shared fake Host state. Variants own their navigation; this is only data.
import { batch, signal } from "nsh";
import {
  APPS,
  type CapName,
  CONVERSATIONS,
  type Conversation,
  type Effort,
  GENERIC_REPLY,
  type Grant,
  NEW_SRC,
  OLD_SRC,
  REPLY_BODY,
  REPLY_INTRO,
  THINKING,
} from "./data";

export type Part =
  | { kind: "thinking"; id: string; text: string; secs: number; done: boolean }
  | { kind: "md"; id: string; text: string }
  | { kind: "tool"; id: string; tool: string; target: string; status: "running" | "done" | "error"; note: string; diff?: { old: string; new: string; added: number; removed: number } }
  | { kind: "app"; id: string; appId: string; state: "draft" | "stable" }
  | { kind: "signin"; id: string };

export type Msg = {
  id: string;
  role: "user" | "assistant";
  text: string; // user text
  parts: Part[]; // assistant parts
  streaming: boolean;
  stopped: boolean;
};

let seq = 100;
const nid = (p: string) => `${p}${seq++}`;

// ---------- account ----------
export const signedIn = signal(true);
export const account = { email: "avi@example.com", plan: "ChatGPT Plus" };

// ---------- model ----------
export const model = signal("gpt-5.5");
export const effort = signal<Effort>("Medium");

// ---------- conversations ----------
export const conversations = signal<Conversation[]>(CONVERSATIONS);
export const currentConv = signal<string>("c1");
const user = (text: string): Msg => ({ id: nid("u"), role: "user", text, parts: [], streaming: false, stopped: false });

const finishedBudgetReply = (): Msg => ({
  id: nid("a"),
  role: "assistant",
  text: "",
  streaming: false,
  stopped: false,
  parts: [
    { kind: "thinking", id: nid("p"), text: THINKING, secs: 6, done: true },
    { kind: "md", id: nid("p"), text: REPLY_INTRO },
    { kind: "tool", id: nid("p"), tool: "read_app", target: "budget/App.tsx", status: "done", note: "16 lines" },
    { kind: "tool", id: nid("p"), tool: "edit_app", target: "budget/App.tsx", status: "done", note: "Draft compiled in 2 ms", diff: { old: OLD_SRC, new: NEW_SRC, added: 10, removed: 0 } },
    { kind: "md", id: nid("p"), text: REPLY_BODY },
    { kind: "app", id: nid("p"), appId: "budget", state: "draft" },
  ],
});

const seedMessages = (): Record<string, Msg[]> => ({
  c1: [user("Add a monthly chart by category to my budget tracker"), finishedBudgetReply()],
  c2: [
    user("Build me a budget tracker"),
    { id: nid("a"), role: "assistant", text: "", streaming: false, stopped: false, parts: [{ kind: "md", id: nid("p"), text: "Built **Budget Tracker**: add expenses, see the month's total, import bank SMS. It's saved as your Stable app." }, { kind: "app", id: nid("p"), appId: "budget", state: "stable" }] },
  ],
  c3: [user("Explain Kotlin coroutines vs JS promises"), { id: nid("a"), role: "assistant", text: "", streaming: false, stopped: false, parts: [{ kind: "md", id: nid("p"), text: GENERIC_REPLY }] }],
});
export const messages = signal<Record<string, Msg[]>>(seedMessages());
export const msgsOf = (conv: string) => messages()[conv] ?? [];

/** Which collapsible parts are open (thinking, tool diffs), keyed by part id. */
export const openParts = signal<Record<string, boolean>>({});
export const toggleOpen = (id: string) => openParts.update((o) => ({ ...o, [id]: !o[id] }));

export function newConversation(appId?: string): string {
  const id = nid("c");
  const app = APPS.find((a) => a.id === appId);
  conversations.update((l) => [{ id, title: app ? `Edit ${app.name}` : "New chat", when: "Today", appId }, ...l]);
  messages.update((m) => ({ ...m, [id]: [] }));
  currentConv.set(id);
  return id;
}
export function renameConversation(id: string, title: string) {
  conversations.update((l) => l.map((c) => (c.id === id ? { ...c, title } : c)));
}
export function deleteConversation(id: string) {
  conversations.update((l) => l.filter((c) => c.id !== id));
}
export const convTitle = (id: string) => conversations().find((c) => c.id === id)?.title ?? "New chat";

// ---------- streaming simulation ----------
type Step =
  | { t: "think"; text: string }
  | { t: "md"; text: string }
  | { t: "tool"; tool: string; target: string; note: string; ticks: number; diff?: { old: string; new: string; added: number; removed: number } }
  | { t: "app"; appId: string }
  | { t: "signin" };

const BUDGET_SCRIPT: Step[] = [
  { t: "think", text: THINKING },
  { t: "md", text: REPLY_INTRO },
  { t: "tool", tool: "read_app", target: "budget/App.tsx", note: "16 lines", ticks: 12 },
  { t: "tool", tool: "edit_app", target: "budget/App.tsx", note: "Draft compiled in 2 ms", ticks: 30, diff: { old: OLD_SRC, new: NEW_SRC, added: 10, removed: 0 } },
  { t: "md", text: REPLY_BODY },
  { t: "app", appId: "budget" },
];
const GENERIC_SCRIPT: Step[] = [{ t: "think", text: "Short factual answer; no Mini App involved." }, { t: "md", text: GENERIC_REPLY }];
const SIGNOUT_SCRIPT: Step[] = [{ t: "think", text: THINKING }, { t: "md", text: REPLY_INTRO }, { t: "tool", tool: "read_app", target: "budget/App.tsx", note: "16 lines", ticks: 6 }, { t: "signin" }];

const CHARS = 7;
const TICK = 28;
let timer: ReturnType<typeof setInterval> | undefined;
let run: { conv: string; msgId: string; steps: Step[]; i: number; pos: number; ticks: number } | undefined;
export const busy = signal(false);

function patchMsg(conv: string, id: string, f: (m: Msg) => Msg) {
  messages.update((all) => ({ ...all, [conv]: (all[conv] ?? []).map((m) => (m.id === id ? f(m) : m)) }));
}
function setLastPart(m: Msg, f: (p: Part) => Part): Msg {
  const parts = m.parts.slice();
  parts[parts.length - 1] = f(parts[parts.length - 1]);
  return { ...m, parts };
}

/** One tick of the scripted stream: grows the current text part or advances the step. Returns false when done. */
function tick(): boolean {
  if (!run) return false;
  const r = run;
  const step = r.steps[r.i];
  if (!step) {
    patchMsg(r.conv, r.msgId, (m) => ({ ...m, streaming: false }));
    return false;
  }
  if (step.t === "think" || step.t === "md") {
    if (r.pos === 0) {
      patchMsg(r.conv, r.msgId, (m) => {
        // close the thinking part when the answer starts
        const parts = m.parts.map((p) => (p.kind === "thinking" ? { ...p, done: true } : p));
        const np: Part = step.t === "think" ? { kind: "thinking", id: nid("p"), text: "", secs: 0, done: false } : { kind: "md", id: nid("p"), text: "" };
        return { ...m, parts: [...parts, np] };
      });
    }
    r.pos = Math.min(step.text.length, r.pos + CHARS);
    const text = step.text.slice(0, r.pos);
    patchMsg(r.conv, r.msgId, (m) => setLastPart(m, (p) => (p.kind === "thinking" ? { ...p, text, secs: Math.round(r.pos / 40) } : p.kind === "md" ? { ...p, text } : p)));
    if (r.pos >= step.text.length) {
      r.i++;
      r.pos = 0;
    }
    return true;
  }
  if (step.t === "tool") {
    if (r.ticks === 0)
      patchMsg(r.conv, r.msgId, (m) => ({
        ...m,
        parts: [...m.parts.map((p) => (p.kind === "thinking" ? { ...p, done: true } : p)), { kind: "tool", id: nid("p"), tool: step.tool, target: step.target, status: "running", note: "", diff: step.diff }],
      }));
    r.ticks++;
    if (r.ticks >= step.ticks) {
      patchMsg(r.conv, r.msgId, (m) => setLastPart(m, (p) => (p.kind === "tool" ? { ...p, status: "done", note: step.note } : p)));
      r.i++;
      r.ticks = 0;
    }
    return true;
  }
  if (step.t === "app") {
    patchMsg(r.conv, r.msgId, (m) => ({ ...m, parts: [...m.parts, { kind: "app", id: nid("p"), appId: step.appId, state: "draft" }] }));
    appState.update((s) => ({ ...s, [step.appId]: { ...s[step.appId], hasDraft: true } }));
    r.i++;
    return true;
  }
  // signin: the token expired mid-turn
  patchMsg(r.conv, r.msgId, (m) => ({ ...m, parts: [...m.parts, { kind: "signin", id: nid("p") }] }));
  r.i = r.steps.length;
  return true;
}

function startScript(conv: string, steps: Step[], preTicks = 0, live = true) {
  stop(false);
  const a: Msg = { id: nid("a"), role: "assistant", text: "", parts: [], streaming: true, stopped: false };
  messages.update((all) => ({ ...all, [conv]: [...(all[conv] ?? []), a] }));
  run = { conv, msgId: a.id, steps, i: 0, pos: 0, ticks: 0 };
  busy.set(true);
  batch(() => {
    for (let k = 0; k < preTicks; k++) tick();
  });
  if (!live) return;
  timer = setInterval(() => {
    if (!tick()) {
      clearInterval(timer);
      timer = undefined;
      run = undefined;
      busy.set(false);
    }
  }, TICK);
}

const scriptFor = (text: string) => (/chart|budget|categor/i.test(text) ? BUDGET_SCRIPT : GENERIC_SCRIPT);

export function send(conv: string, text: string) {
  if (!text.trim()) return;
  messages.update((all) => ({ ...all, [conv]: [...(all[conv] ?? []), user(text.trim())] }));
  const c = conversations().find((x) => x.id === conv);
  if (c && c.title === "New chat") renameConversation(conv, text.trim().slice(0, 40));
  startScript(conv, scriptFor(text));
}

/** Stop the running reply; the partial reply stays, marked stopped. */
export function stop(mark = true) {
  if (timer) clearInterval(timer);
  timer = undefined;
  if (run && mark) {
    const r = run;
    patchMsg(r.conv, r.msgId, (m) => ({ ...m, streaming: false, stopped: true, parts: m.parts.map((p) => (p.kind === "thinking" ? { ...p, done: true } : p.kind === "tool" && p.status === "running" ? { ...p, status: "error", note: "stopped" } : p)) }));
  }
  run = undefined;
  busy.set(false);
}

/** Drop the last reply and play it again. */
export function regenerate(conv: string) {
  const list = msgsOf(conv);
  const lastUser = [...list].reverse().find((m) => m.role === "user");
  if (!lastUser) return;
  const idx = list.findIndex((m) => m.id === lastUser.id);
  messages.update((all) => ({ ...all, [conv]: list.slice(0, idx + 1) }));
  startScript(conv, scriptFor(lastUser.text));
}

/** Edit-and-resend: replace a user message, drop everything after it, reply again. */
export function editAndResend(conv: string, msgId: string, text: string) {
  stop(false);
  const list = msgsOf(conv);
  const idx = list.findIndex((m) => m.id === msgId);
  if (idx < 0) return send(conv, text);
  messages.update((all) => ({ ...all, [conv]: [...list.slice(0, idx), { ...list[idx], text }] }));
  startScript(conv, scriptFor(text));
}

/** Screens menu helpers: put a Conversation in a known state. */
export function demoStreaming(conv: string) {
  messages.update((m) => ({ ...m, [conv]: [user("Add a monthly chart by category to my budget tracker")] }));
  // fast-forward to: thinking done, read done, edit_app running, then keep streaming live after a pause
  startScript(conv, BUDGET_SCRIPT, 70, false);
  setTimeout(() => {
    if (run && run.conv === conv && !timer)
      timer = setInterval(() => {
        if (!tick()) {
          clearInterval(timer);
          timer = undefined;
          run = undefined;
          busy.set(false);
        }
      }, TICK);
  }, 6000);
}
export function demoDone(conv: string, expandDiff: boolean) {
  stop(false);
  const full = finishedBudgetReply();
  // for the diff screenshot, drop the long closing text so the expanded diff is in view
  const reply = expandDiff ? { ...full, parts: full.parts.filter((p) => !(p.kind === "md" && p.text.startsWith("Done."))) } : full;
  messages.update((m) => ({ ...m, [conv]: [user("Add a monthly chart by category to my budget tracker"), reply] }));
  const tool = reply.parts.find((p) => p.kind === "tool" && p.diff);
  const think = reply.parts.find((p) => p.kind === "thinking");
  openParts.set(expandDiff && tool ? { [tool.id]: true, ...(think ? { [think.id]: false } : {}) } : {});
}
export function demoSignout(conv: string) {
  messages.update((m) => ({ ...m, [conv]: [user("Add a monthly chart by category to my budget tracker")] }));
  startScript(conv, SIGNOUT_SCRIPT, 200, false);
  stop(false);
  patchMsg(conv, msgsOf(conv)[msgsOf(conv).length - 1].id, (m) => ({ ...m, streaming: false }));
}
export function resetConversations() {
  stop(false);
  messages.set(seedMessages());
  conversations.set(CONVERSATIONS);
  openParts.set({});
  currentConv.set("c1");
}

// ---------- Mini Apps ----------
export type AppState = { hasDraft: boolean; crashed: boolean };
export const appState = signal<Record<string, AppState>>(Object.fromEntries(APPS.map((a) => [a.id, { hasDraft: a.id === "budget", crashed: false }])));
export const keepDraft = (id: string) => appState.update((s) => ({ ...s, [id]: { hasDraft: false, crashed: false } }));
export const discardDraft = (id: string) => appState.update((s) => ({ ...s, [id]: { hasDraft: false, crashed: false } }));
export const setCrashed = (id: string, crashed: boolean) => appState.update((s) => ({ ...s, [id]: { ...s[id], crashed } }));

/** Capability grants per Mini App. `storage` is granted at install; the rest are "ask" until first use. */
export const grants = signal<Record<string, Partial<Record<CapName, Grant>>>>(
  Object.fromEntries(APPS.map((a) => [a.id, Object.fromEntries(a.caps.map((c) => [c, c === "storage" ? "allowed" : c === "network" && a.id === "fx" ? "allowed" : "ask"]))])),
);
export const setGrant = (app: string, cap: CapName, g: Grant) => grants.update((all) => ({ ...all, [app]: { ...all[app], [cap]: g } }));

/** The pending first-use prompt, if any. */
export const capPrompt = signal<{ app: string; cap: CapName } | null>(null);
/** A Mini App asks for a Capability through the Bridge. */
export function requestCap(app: string, cap: CapName, then: () => void) {
  const g = grants()[app]?.[cap];
  if (g === "allowed") return then();
  if (g === "denied") return;
  capPrompt.set({ app, cap });
  pendingThen = then;
}
let pendingThen: (() => void) | undefined;
export function answerCap(g: Grant) {
  const p = capPrompt();
  if (!p) return;
  if (g !== "ask") setGrant(p.app, p.cap, g);
  capPrompt.set(null);
  if (g === "allowed") pendingThen?.();
  pendingThen = undefined;
}

/** "Ask Agent to fix": opens a Conversation about the app, seeded with the crash log, and plays a fix. */
export function askAgentToFix(appId: string, log: string): string {
  const conv = newConversation(appId);
  renameConversation(conv, "Fix Budget Tracker crash");
  setCrashed(appId, false);
  send(conv, "Budget Tracker crashed. Please fix it.\n\n```\n" + log + "\n```");
  return conv;
}

export function resetAll() {
  resetConversations();
  signedIn.set(true);
  appState.set(Object.fromEntries(APPS.map((a) => [a.id, { hasDraft: a.id === "budget", crashed: false }])));
  capPrompt.set(null);
}
