// The Host UI headless, with its real auth (@morph0/auth) over a stubbed auth.openai.com and a fake
// Kotlin side (`host.handlers` plays the android-shell's router and the token store).
import { describe, expect, open, test } from "nsh/test";
import { codexReplies } from "@morph0/contracts/fakes";
import type { ScriptedReply } from "@morph0/contracts/fakes";

const AUTH = "https://auth.openai.com";
const VERIFICATION_URI = `${AUTH}/codex/device`;
const DAY_S = 24 * 60 * 60;

function jwt(n: number) {
  const b64 = (v: unknown) => btoa(JSON.stringify(v)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" }, n })}.sig`;
}

/** auth.openai.com: the device code is pending until `approve()`, or answers expired after `expire()`. */
function openai() {
  let codes = 0;
  let state: "pending" | "approved" | "expired" = "pending";
  return {
    approve: () => void (state = "approved"),
    expire: () => void (state = "expired"),
    network: {
      [`POST ${AUTH}/api/accounts/deviceauth/usercode`]: () => {
        state = "pending";
        codes++;
        return { body: { device_auth_id: `dev-${codes}`, user_code: `CODE-000${codes}`, interval: "5" } };
      },
      [`POST ${AUTH}/api/accounts/deviceauth/token`]: () =>
        state === "approved"
          ? { body: { authorization_code: "auth-code", code_verifier: "verifier" } }
          : { status: 403, body: { error: { code: state === "expired" ? "deviceauth_user_code_expired" : "deviceauth_authorization_pending" } } },
      [`POST ${AUTH}/oauth/token`]: { body: { access_token: jwt(1), refresh_token: "refresh-1", expires_in: 10 * DAY_S } },
    },
  };
}

/** Kotlin's side: the shell and the token store (its saved string outlives one `open`, as a restart). */
function kotlin(saved: { value: string | null } = { value: null }) {
  return {
    saved,
    handlers: {
      "host.ping": { pong: true, shell: "android-shell test" },
      "shell.openCustomTab": null,
      "auth.tokens.load": () => saved.value,
      "auth.tokens.save": (value: string) => void (saved.value = value),
      "auth.tokens.clear": () => void (saved.value = null),
    },
  };
}

function signedInTokens() {
  return { value: JSON.stringify({ access: jwt(7), refresh: "refresh-7", expires: Date.now() + 10 * DAY_S * 1000, accountId: "acct-1" }) };
}

const SIGN_IN = "Sign in with ChatGPT";

describe("first run", () => {
  test("shows the device-code sign-in screen, and chat is out of reach", async () => {
    const app = await open("./App.tsx", { host: kotlin(), network: openai().network, clock: {} });
    await app.waitFor(`text:${SIGN_IN}`);
    expect(app.shows("id:chat-input")).toBe(false);
  });

  test("signs in with a device code approved in a Custom Tab, and lands on home signed in", async () => {
    const backend = openai();
    const side = kotlin();
    const app = await open("./App.tsx", { host: side, network: backend.network, clock: {} });
    await app.press(`text:${SIGN_IN}`);
    await app.waitFor("text:CODE-0001");
    await app.press("text:Copy code and open ChatGPT");
    await app.waitUntil(() => app.clipboard() === "CODE-0001" && app.host.calls().some((c) => c.name === "shell.openCustomTab"));
    expect(app.host.calls().filter((c) => c.name === "shell.openCustomTab")).toEqual([{ name: "shell.openCustomTab", data: { url: VERIFICATION_URI } }]);
    await app.waitFor("text:Waiting for you to approve…");
    backend.approve();
    await app.waitFor("id:nav-apps", { timeout: 30_000 });
    expect(app.shows("text:CODE-0001")).toBe(false);
    expect(Object.keys(JSON.parse(side.saved.value!)).sort()).toEqual(["access", "accountId", "expires", "refresh"]);
  });

  test("an expired code says 'Code expired, try again', and trying again shows a new code", async () => {
    const backend = openai();
    const app = await open("./App.tsx", { host: kotlin(), network: backend.network, clock: {} });
    await app.press(`text:${SIGN_IN}`);
    await app.waitFor("text:CODE-0001");
    backend.expire();
    await app.waitFor("text:Code expired, try again", { timeout: 30_000 });
    expect(app.shows("text:CODE-0001")).toBe(false);
    await app.press("text:Try again");
    await app.waitFor("text:CODE-0002");
  });

  test("cancelling a sign-in goes back to the start", async () => {
    const app = await open("./App.tsx", { host: kotlin(), network: openai().network, clock: {} });
    await app.press(`text:${SIGN_IN}`);
    await app.waitFor("text:CODE-0001");
    await app.press("text:Cancel");
    await app.waitFor(`text:${SIGN_IN}`);
    expect(app.shows("text:CODE-0001")).toBe(false);
  });

  test("'Not now' opens home signed out: Mini Apps reachable, chat replaced by a sign-in button", async () => {
    const app = await open("./App.tsx", { host: kotlin(), network: openai().network, clock: {} });
    await app.press("text:Not now");
    await app.waitFor("text:Your apps");
    expect(app.shows("id:chat-input")).toBe(false);
    await app.press("id:nav-chats");
    await app.press("text:Sign in to chat");
    await app.waitFor(`text:${SIGN_IN}`);
  });
});

describe("signed in", () => {
  test("a restart with saved tokens opens home signed in, without the sign-in screen", async () => {
    const app = await open("./App.tsx", { host: kotlin(signedInTokens()), network: openai().network, clock: {} });
    await app.waitFor("id:nav-apps");
    expect(app.shows(`text:${SIGN_IN}`)).toBe(false);
  });

  test("sign out in settings deletes the tokens, keeps everything else, and shows the sign-in screen", async () => {
    const side = kotlin(signedInTokens());
    const app = await open("./App.tsx", { host: side, network: openai().network, clock: {} });
    await app.waitFor("id:nav-apps");
    await app.press("id:settings");
    await app.waitFor("text:Signed in with ChatGPT");
    expect(app.shows("text:Shell: android-shell test")).toBe(true);
    app.onDialog((dialog) => {
      expect(dialog.message).toBe("Your Conversations and Mini Apps stay on this phone.");
      return "Sign out";
    });
    await app.press("text:Sign out");
    await app.waitFor(`text:${SIGN_IN}`);
    expect(side.saved.value).toBe(null);
    // Only the token store was touched: no Conversation or Mini App files were removed.
    expect([...new Set(app.host.calls().map((c) => c.name))].sort()).toEqual(["auth.tokens.clear", "auth.tokens.load", "host.ping"]);
  });

  test("cancelling the sign-out confirmation keeps the session", async () => {
    const side = kotlin(signedInTokens());
    const app = await open("./App.tsx", { host: side, network: openai().network, clock: {} });
    await app.waitFor("id:nav-apps");
    await app.press("id:settings");
    app.onDialog(() => "Cancel");
    await app.press("text:Sign out");
    expect(app.shows("text:Signed in with ChatGPT")).toBe(true);
    expect(side.saved.value).not.toBe(null);
  });
});

/** chatgpt.com's Codex endpoint, answering with a scripted reply's SSE (all at once: stubs don't stream). */
function codex(reply: ScriptedReply) {
  if (reply.kind !== "stream") throw new Error("stream replies only");
  const body = reply.events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return { "POST https://chatgpt.com/backend-api/codex/responses": { headers: { "content-type": "text/event-stream" }, body } };
}

describe("chat", () => {
  test("Create opens Chats, where a message goes to ChatGPT with the session's token", async () => {
    const side = kotlin(signedInTokens());
    const app = await open("./App.tsx", { host: side, network: { ...openai().network, ...codex(codexReplies.text("Hello from Codex.")) }, clock: {} });
    await app.waitFor("id:nav-apps");
    await app.press("id:create-app");
    await app.type("id:chat-input", "Hi");
    await app.press("id:chat-send");
    await app.waitFor("text:Hello from Codex.", { timeout: 10_000 });
    const [sent] = app.requests().filter((r) => r.url.startsWith("https://chatgpt.com/"));
    expect(sent.headers.authorization).toBe(`Bearer ${jwt(7)}`);
    expect(sent.headers["chatgpt-account-id"]).toBe("acct-1");
    expect(JSON.parse(sent.body!)).toMatchObject({ store: false, stream: true });
  });
});
