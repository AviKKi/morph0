// The real ProviderAuth (Codex device-code sign-in and refresh) against a scripted auth.openai.com.
import { describe, expect, test } from "nsh/test";
import { providerAuthContract } from "@morph0/contracts/contract";
import type { DeviceCode } from "@morph0/contracts";
import { accessToken, ACCOUNT_ID, codexAuthWorld, DEVICE_TOKEN_URL, TOKEN_LIFETIME_S, TOKEN_URL } from "./scripted-openai";

const PENDING = { status: 403, body: { error: { code: "deviceauth_authorization_pending" } } };

/** Lets the auth run (its sleeps are macrotasks on the fake clock) until `done`. */
async function waitFor(done: () => boolean) {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
  if (!done()) throw new Error("waitFor: never happened");
}

providerAuthContract("createCodexAuth over scripted auth.openai.com", () => codexAuthWorld());

describe("device-code sign-in", () => {
  test("polls at the server's interval, and each slow_down adds 5 s to it", async () => {
    const world = codexAuthWorld();
    const { backend } = world;
    backend.interval = 2;
    backend.pollReplies.push(PENDING, { status: 400, body: { error: "slow_down" } }, PENDING, { status: 400, body: { error: { code: "slow_down" } } });
    let shownAt = 0;
    const signing = world.auth.signIn(() => (shownAt = world.clock.now()));
    await waitFor(() => backend.requests(DEVICE_TOKEN_URL).length === 5);
    backend.approved = true;
    await signing;
    const gaps = backend.requests(DEVICE_TOKEN_URL).map((r, i, all) => r.at - (i === 0 ? shownAt : all[i - 1].at));
    expect(gaps).toEqual([2000, 2000, 7000, 7000, 12000, 12000]);
  });

  test("the code's expiry is the usercode response's expires_at, and polling stops there with code_expired", async () => {
    for (const shape of ["iso", "seconds"] as const) {
      const world = codexAuthWorld();
      const { backend, clock } = world;
      clock.t = Math.ceil(clock.t / 1000) * 1000; // whole seconds, so epoch seconds say it exactly
      const expiresAt = clock.now() + 60_000;
      backend.expiresAt = shape === "iso" ? new Date(expiresAt).toISOString() : Math.floor(expiresAt / 1000);
      const codes: DeviceCode[] = [];
      const error = await world.auth.signIn((c) => codes.push(c)).then(() => null, (e) => e);
      expect(error).toMatchObject({ name: "AuthError", code: "code_expired", permanent: false });
      expect(codes[0].expiresAt).toBe(expiresAt);
      const polls = backend.requests(DEVICE_TOKEN_URL);
      expect(polls.length).toBe(12); // every 5 s for a minute
      expect(polls.every((p) => p.at <= expiresAt)).toBe(true);
    }
  });

  test("gives up on a code after 15 minutes even when the server's expiry is later", async () => {
    const world = codexAuthWorld();
    const { backend, clock } = world;
    const start = clock.now();
    backend.expiresAt = new Date(start + 60 * 60_000).toISOString();
    const codes: DeviceCode[] = [];
    await expect(world.auth.signIn((c) => codes.push(c))).rejects.toMatchObject({ code: "code_expired" });
    expect(codes[0].expiresAt).toBe(start + 15 * 60_000);
    expect(backend.requests(DEVICE_TOKEN_URL).length).toBe(180);
    expect(clock.now() <= start + 15 * 60_000).toBe(true);
    expect(await world.auth.state()).toBe("signedOut");
  });

  test("403 deviceauth_user_code_expired is terminal: no more polls, code_expired", async () => {
    const world = codexAuthWorld();
    const { backend } = world;
    backend.pollReplies.push(PENDING, PENDING, { status: 403, body: { error: { code: "deviceauth_user_code_expired" } } });
    await expect(world.auth.signIn(() => {})).rejects.toMatchObject({ name: "AuthError", code: "code_expired" });
    expect(backend.requests(DEVICE_TOKEN_URL).length).toBe(3);
    expect(backend.requests(TOKEN_URL).length).toBe(0);
  });

  test("keeps polling through network blips and 5xx answers", async () => {
    const world = codexAuthWorld();
    const { backend } = world;
    backend.pollReplies.push({ error: "offline" }, { status: 502, body: "bad gateway" }, PENDING);
    const signing = world.auth.signIn(() => {});
    await waitFor(() => backend.requests(DEVICE_TOKEN_URL).length === 3);
    backend.approved = true;
    await signing;
    expect(await world.auth.state()).toBe("signedIn");
  });

  test("exchanges the approved code with its verifier, and saves {access, refresh, expires, accountId}", async () => {
    const world = codexAuthWorld();
    const { backend, clock } = world;
    await world.auth.signIn(() => world.approve());
    const [exchange] = backend.requests(TOKEN_URL);
    expect(exchange.body).toEqual({
      grant_type: "authorization_code",
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      code: "auth-code-1",
      code_verifier: "verifier-1",
      redirect_uri: "https://auth.openai.com/deviceauth/callback",
    });
    const saved = JSON.parse((await world.store.load())!);
    expect(saved).toEqual({ access: accessToken(1), refresh: "refresh-1", expires: clock.now() + TOKEN_LIFETIME_S * 1000, accountId: ACCOUNT_ID });
  });
});


describe("refresh", () => {
  async function signedIn() {
    const world = codexAuthWorld();
    await world.auth.signIn(() => world.approve());
    return world;
  }

  test("getApiKey uses the saved token while more than 5 minutes remain", async () => {
    const world = await signedIn();
    world.clock.advance(TOKEN_LIFETIME_S * 1000 - 6 * 60_000);
    expect(await world.auth.getApiKey()).toBe(accessToken(1));
    expect(world.refreshRequests()).toBe(0);
    world.clock.advance(2 * 60_000);
    expect(await world.auth.getApiKey()).toBe(accessToken(2));
    expect(world.refreshRequests()).toBe(1);
  });

  test("persists each rotated refresh token and uses it for the next refresh", async () => {
    const world = await signedIn();
    await world.auth.refresh();
    expect(JSON.parse((await world.store.load())!).refresh).toBe("refresh-2");
    await world.auth.refresh();
    expect(world.backend.refreshRequests().map((r) => r.body.refresh_token)).toEqual(["refresh-1", "refresh-2"]);
    const saved = JSON.parse((await world.store.load())!);
    expect(saved).toMatchObject({ access: accessToken(3), refresh: "refresh-3", accountId: ACCOUNT_ID });
    expect(await world.reopen().getApiKey()).toBe(accessToken(3));
  });

  test("keeps the refresh token when the server doesn't rotate it", async () => {
    const world = await signedIn();
    world.backend.refreshReplies.push({ status: 200, body: { access_token: accessToken(9), expires_in: 3600 } });
    await world.auth.refresh();
    expect(JSON.parse((await world.store.load())!)).toMatchObject({ access: accessToken(9), refresh: "refresh-1", accountId: ACCOUNT_ID });
  });

  test("concurrent callers share one request, which carries no abort signal", async () => {
    const world = await signedIn();
    const release = world.holdRefreshes();
    const all = Promise.all([world.auth.refresh(), world.auth.refresh(), world.auth.refresh()]);
    await waitFor(() => world.refreshRequests() === 1);
    release();
    await all;
    expect(world.refreshRequests()).toBe(1);
    expect(world.backend.refreshRequests()[0].hasSignal).toBe(false);
  });

  const permanent: [string, { status: number; body: unknown }][] = [
    ["401", { status: 401, body: { error: { message: "Unauthorized" } } }],
    ["invalid_grant", { status: 400, body: { error: "invalid_grant" } }],
    ["refresh_token_expired", { status: 400, body: { error: { code: "refresh_token_expired" } } }],
    ["refresh_token_reused", { status: 400, body: { error: { code: "refresh_token_reused" } } }],
    ["refresh_token_invalidated", { status: 400, body: { error: { code: "refresh_token_invalidated" } } }],
  ];
  for (const [name, reply] of permanent) {
    test(`${name} is permanent: AuthError.permanent, signed out, tokens deleted`, async () => {
      const world = await signedIn();
      world.backend.refreshReplies.push(reply);
      await expect(world.auth.refresh()).rejects.toMatchObject({ name: "AuthError", permanent: true });
      expect(await world.auth.state()).toBe("signedOut");
      expect(await world.store.load()).toBe(null);
    });
  }

  const transient: [string, { status: number; body: unknown } | { error: string }][] = [
    ["HTTP 500", { status: 500, body: "oops" }],
    ["HTTP 429", { status: 429, body: { error: { code: "rate_limited" } } }],
    ["HTTP 400 with another code", { status: 400, body: { error: "invalid_request" } }],
    ["a network error", { error: "offline" }],
  ];
  for (const [name, reply] of transient) {
    test(`${name} is transient: the session stays`, async () => {
      const world = await signedIn();
      world.backend.refreshReplies.push(reply);
      await expect(world.auth.refresh()).rejects.toMatchObject({ name: "AuthError", permanent: false });
      expect(await world.auth.state()).toBe("signedIn");
      expect(JSON.parse((await world.store.load())!).refresh).toBe("refresh-1");
    });
  }

  test("a transient failure while the token still works hands out the current token", async () => {
    const world = await signedIn();
    world.clock.advance(TOKEN_LIFETIME_S * 1000 - 2 * 60_000);
    world.failNextRefresh("transient");
    expect(await world.auth.getApiKey()).toBe(accessToken(1));
  });

  test("a transient failure after the token expired throws (transient)", async () => {
    const world = await signedIn();
    world.clock.advance(TOKEN_LIFETIME_S * 1000 + 1);
    world.failNextRefresh("transient");
    await expect(world.auth.getApiKey()).rejects.toMatchObject({ name: "AuthError", permanent: false });
  });
});

describe("sign-out", () => {
  test("deletes the tokens, says signedOut, and signing out again is fine", async () => {
    const world = codexAuthWorld();
    const heard: string[] = [];
    world.auth.subscribe((s) => heard.push(s));
    await world.auth.signIn(() => world.approve());
    await world.auth.signOut();
    await world.auth.signOut();
    expect(heard).toEqual(["signedIn", "signedOut"]);
    expect(await world.store.load()).toBe(null);
    expect(await world.reopen().state()).toBe("signedOut");
  });
});
