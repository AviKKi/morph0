// The Host shell's first screen, played headless against a fake Kotlin side
// (`host.handlers` stands in for the android-shell's host.call router).
import { expect, open, test } from "nsh/test";

test("shows Morph0 and the shell's reply to host.ping", async () => {
  const app = await open("./App.tsx", {
    host: { handlers: { "host.ping": () => ({ pong: true, shell: "test-shell" }) } },
  });
  await app.waitUntil(() => app.texts().some((t) => t.includes("test-shell")));
  expect(app.texts()).toContain("Morph0");
  expect(app.host.calls().map((c) => c.name)).toEqual(["host.ping"]);
});

test("says so when the shell doesn't answer host.ping", async () => {
  const app = await open("./App.tsx", {
    host: { handlers: { "host.ping": () => { throw new Error("no shell"); } } },
  });
  await app.waitUntil(() => app.texts().some((t) => t.includes("Shell unreachable")));
  expect(app.texts()).toContain("Morph0");
});
