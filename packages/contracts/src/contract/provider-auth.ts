// The ProviderAuth contract: the sign-in and refresh rules the turn runner and Host UI rely on (#12).
import { describe, expect, test } from "nsh/test";
import { AuthError } from "../auth";
import type { AuthState, DeviceCode, ProviderAuth, TokenStore } from "../auth";

/**
 * One provider and its scripted backend. The real auth's harness plays the device-code and token
 * endpoints; the fake's plays itself.
 */
export type ProviderAuthWorld = {
  auth: ProviderAuth;
  store: TokenStore;
  /** The user approves the code on screen. */
  approve(): void;
  /** The code on screen expires before the user approves it (`403 deviceauth_user_code_expired`). */
  expireCode(): void;
  /** The next refresh request fails, permanently (`invalid_grant`) or transiently (HTTP 503). */
  failNextRefresh(kind: "permanent" | "transient"): void;
  /** Refresh requests wait until the returned release is called. */
  holdRefreshes(): () => void;
  /** Refresh requests that reached the backend so far. */
  refreshRequests(): number;
  /** The access token now has less than REFRESH_MARGIN_MS left. */
  expireSoon(): void | Promise<void>;
  /** A new ProviderAuth over the same store, as after a restart. */
  reopen(): ProviderAuth;
};

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function signedIn(world: ProviderAuthWorld) {
  const signing = world.auth.signIn(() => world.approve());
  await signing;
}

export function providerAuthContract(name: string, makeWorld: () => ProviderAuthWorld | Promise<ProviderAuthWorld>) {
  describe(`ProviderAuth contract: ${name}`, () => {
    test("starts signed out, and getApiKey says sign in (permanent)", async () => {
      const { auth } = await makeWorld();
      expect(await auth.state()).toBe("signedOut");
      await expect(auth.getApiKey()).rejects.toMatchObject({ name: "AuthError", permanent: true });
    });

    test("signs in with a device code the user approves, and stays signed in after a restart", async () => {
      const world = await makeWorld();
      const heard: AuthState[] = [];
      world.auth.subscribe((s) => heard.push(s));
      const codes: DeviceCode[] = [];
      await world.auth.signIn((code) => {
        codes.push(code);
        world.approve();
      });
      expect(codes.length).toBe(1);
      expect(codes[0].userCode.length > 0 && codes[0].verificationUri.startsWith("https://")).toBe(true);
      expect(codes[0].expiresAt > Date.now()).toBe(true);
      expect(await world.auth.state()).toBe("signedIn");
      expect(heard).toEqual(["signedIn"]);
      const key = await world.auth.getApiKey();
      expect(key.length > 0).toBe(true);
      const restarted = world.reopen();
      expect(await restarted.state()).toBe("signedIn");
      expect(await restarted.getApiKey()).toBe(key);
    });

    test("an aborted sign-in rejects and leaves it signed out", async () => {
      const world = await makeWorld();
      const controller = new AbortController();
      const signing = world.auth.signIn(() => controller.abort(), controller.signal);
      await expect(signing).rejects.toThrow();
      expect(await world.auth.state()).toBe("signedOut");
    });

    test("an expired device code ends sign-in with code_expired, and it stays signed out", async () => {
      const world = await makeWorld();
      await expect(world.auth.signIn(() => world.expireCode())).rejects.toMatchObject({ name: "AuthError", code: "code_expired", permanent: false });
      expect(await world.auth.state()).toBe("signedOut");
    });

    test("getApiKey refreshes first when the token is about to expire, and the new token is saved", async () => {
      const world = await makeWorld();
      await signedIn(world);
      const before = await world.auth.getApiKey();
      expect(world.refreshRequests()).toBe(0);
      await world.expireSoon();
      const after = await world.auth.getApiKey();
      expect(world.refreshRequests()).toBe(1);
      expect(after === before).toBe(false);
      expect(await world.reopen().getApiKey()).toBe(after);
    });

    test("refresh is single-flight: concurrent callers share one request", async () => {
      const world = await makeWorld();
      await signedIn(world);
      await world.expireSoon();
      await Promise.all([world.auth.refresh(), world.auth.refresh(), world.auth.getApiKey()]);
      expect(world.refreshRequests()).toBe(1);
    });

    test("a permanent refresh failure signs out and clears the tokens", async () => {
      const world = await makeWorld();
      await signedIn(world);
      const heard: AuthState[] = [];
      world.auth.subscribe((s) => heard.push(s));
      world.failNextRefresh("permanent");
      await expect(world.auth.refresh()).rejects.toMatchObject({ name: "AuthError", permanent: true });
      expect(await world.auth.state()).toBe("signedOut");
      expect(await world.store.load()).toBe(null);
      expect(heard).toEqual(["signedOut"]);
    });

    test("a transient refresh failure keeps the session", async () => {
      const world = await makeWorld();
      await signedIn(world);
      const key = await world.auth.getApiKey();
      world.failNextRefresh("transient");
      const error = await world.auth.refresh().then(() => null, (e) => e);
      expect(error instanceof AuthError && error.permanent === false).toBe(true);
      expect(await world.auth.state()).toBe("signedIn");
      expect(await world.auth.getApiKey()).toBe(key);
    });

    test("sign-out waits for an in-flight refresh, then clears the tokens", async () => {
      const world = await makeWorld();
      await signedIn(world);
      const release = world.holdRefreshes();
      const refreshing = world.auth.refresh();
      let signedOut = false;
      const signingOut = world.auth.signOut().then(() => (signedOut = true));
      await tick();
      await tick();
      expect(signedOut).toBe(false);
      release();
      await refreshing;
      await signingOut;
      expect(await world.auth.state()).toBe("signedOut");
      expect(await world.store.load()).toBe(null);
      await expect(world.auth.getApiKey()).rejects.toMatchObject({ permanent: true });
    });
  });
}
