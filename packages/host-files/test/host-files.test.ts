// The Host's file storage as app-store and conversations see it: HostFiles over files.* host.calls,
// with Kotlin's side played by a validating fake host over in-memory files.
import { expect, test } from "nsh/test";
import { hostFilesContract } from "@morph0/contracts/contract";
import { createFakeHost, FakeHostFiles } from "@morph0/contracts/fakes";
import { createHostFiles } from "../index";

/** Kotlin's files.* handlers, played over in-memory storage. */
function fakeShell(backing: Map<string, string>) {
  const files = new FakeHostFiles(backing);
  return createFakeHost({
    "files.read": ({ path }) => files.read(path),
    "files.write": ({ path, content }) => files.write(path, content),
    "files.append": ({ path, content }) => files.append(path, content),
    "files.list": ({ path }) => files.list(path),
    "files.exists": ({ path }) => files.exists(path),
    "files.remove": ({ path }) => files.remove(path),
    "files.copy": ({ from, to }) => files.copy(from, to),
    "files.move": ({ from, to }) => files.move(from, to),
  });
}

hostFilesContract("createHostFiles over files.* host.calls", () => {
  const backing = FakeHostFiles.backing();
  return () => createHostFiles(fakeShell(backing).call);
});

test("a bad path never reaches Kotlin", async () => {
  const shell = fakeShell(FakeHostFiles.backing());
  const files = createHostFiles(shell.call);
  await expect(files.write("../escape", "x")).rejects.toMatchObject({ code: "invalid_path" });
  expect(shell.calls()).toEqual([]);
});

test("a call Kotlin rejects is an io error", async () => {
  const files = createHostFiles(createFakeHost({}).call);
  await expect(files.read("apps/a/app.json")).rejects.toMatchObject({ name: "HostFilesError", code: "io" });
});
