// The HostFiles contract: what app-store and conversations rely on from the Host's file storage.
import { describe, expect, test } from "nsh/test";
import type { HostFiles } from "../files";

const BAD_PATHS = ["", "../x", "a/../b", "a/./b", "./a", "/abs", "a//b", "a/", "..", "."];

/** `world()` makes fresh, empty storage and returns an opener (each `open()` is a restart over it). */
export function hostFilesContract(name: string, world: () => () => HostFiles | Promise<HostFiles>) {
  describe(`HostFiles contract: ${name}`, () => {
    test("reads what was written; a missing file reads as null", async () => {
      const files = await world()();
      expect(await files.read("apps/a/app.json")).toBe(null);
      await files.write("apps/a/app.json", '{"id":"a"}');
      expect(await files.read("apps/a/app.json")).toBe('{"id":"a"}');
      await files.write("apps/a/app.json", "ünïcødé ✓\n");
      expect(await files.read("apps/a/app.json")).toBe("ünïcødé ✓\n");
    });

    test("append creates the file, then adds to it", async () => {
      const files = await world()();
      await files.append("conversations/c1.jsonl", "one\n");
      await files.append("conversations/c1.jsonl", "two\n");
      expect(await files.read("conversations/c1.jsonl")).toBe("one\ntwo\n");
    });

    test("list names a directory's entries, sorted, directories with a trailing slash", async () => {
      const files = await world()();
      await files.write("apps/b/app.json", "{}");
      await files.write("apps/a/app.json", "{}");
      await files.write("apps/index.json", "[]");
      expect(await files.list("apps")).toEqual(["a/", "b/", "index.json"]);
      expect(await files.list("nothing/here")).toEqual([]);
    });

    test("exists sees files and directories", async () => {
      const files = await world()();
      await files.write("apps/a/stable/App.tsx", "x");
      expect(await files.exists("apps/a/stable/App.tsx")).toBe(true);
      expect(await files.exists("apps/a")).toBe(true);
      expect(await files.exists("apps/b")).toBe(false);
    });

    test("remove takes a file or a whole tree; removing nothing is fine", async () => {
      const files = await world()();
      await files.write("apps/a/stable/App.tsx", "x");
      await files.write("apps/a/stable/lib/util.ts", "y");
      await files.write("apps/a/app.json", "{}");
      await files.remove("apps/a/app.json");
      expect(await files.read("apps/a/app.json")).toBe(null);
      await files.remove("apps/a");
      expect(await files.exists("apps/a")).toBe(false);
      expect(await files.read("apps/a/stable/lib/util.ts")).toBe(null);
      await files.remove("apps/a");
    });

    test("copy duplicates a tree and replaces what was at the target", async () => {
      const files = await world()();
      await files.write("apps/a/stable/App.tsx", "app");
      await files.write("apps/a/stable/lib/util.ts", "util");
      await files.write("apps/a/draft/old.ts", "stale");
      await files.copy("apps/a/stable", "apps/a/draft");
      expect(await files.list("apps/a/draft")).toEqual(["App.tsx", "lib/"]);
      expect(await files.read("apps/a/draft/lib/util.ts")).toBe("util");
      expect(await files.read("apps/a/stable/App.tsx")).toBe("app");
      await files.copy("apps/a/stable/App.tsx", "apps/b/App.tsx");
      expect(await files.read("apps/b/App.tsx")).toBe("app");
    });

    test("move renames a tree and replaces what was at the target", async () => {
      const files = await world()();
      await files.write("apps/a/draft/App.tsx", "new");
      await files.write("apps/a/stable/App.tsx", "old");
      await files.write("apps/a/stable/gone.ts", "old");
      await files.move("apps/a/draft", "apps/a/stable");
      expect(await files.exists("apps/a/draft")).toBe(false);
      expect(await files.list("apps/a/stable")).toEqual(["App.tsx"]);
      expect(await files.read("apps/a/stable/App.tsx")).toBe("new");
    });

    test("copy and move of nothing fail with not_found", async () => {
      const files = await world()();
      await expect(files.copy("apps/none", "apps/x")).rejects.toMatchObject({ code: "not_found" });
      await expect(files.move("apps/none", "apps/x")).rejects.toMatchObject({ code: "not_found" });
    });

    test("paths that could escape or are malformed fail with invalid_path, for every operation", async () => {
      const files = await world()();
      for (const path of BAD_PATHS) {
        await expect(files.read(path)).rejects.toMatchObject({ code: "invalid_path" });
        await expect(files.write(path, "x")).rejects.toMatchObject({ code: "invalid_path" });
        await expect(files.append(path, "x")).rejects.toMatchObject({ code: "invalid_path" });
        await expect(files.list(path)).rejects.toMatchObject({ code: "invalid_path" });
        await expect(files.exists(path)).rejects.toMatchObject({ code: "invalid_path" });
        await expect(files.remove(path)).rejects.toMatchObject({ code: "invalid_path" });
        await expect(files.copy("ok", path)).rejects.toMatchObject({ code: "invalid_path" });
        await expect(files.move(path, "ok")).rejects.toMatchObject({ code: "invalid_path" });
      }
    });

    test("survives a restart", async () => {
      const open = world();
      await (await open()).write("conversations/index.json", "[1]");
      expect(await (await open()).read("conversations/index.json")).toBe("[1]");
    });
  });
}
