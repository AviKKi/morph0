// The Host lint (#32): NSH's common-mistakes traps in a Mini App's source, as run_draft warnings. There is
// no type check on the phone, so each of these renders wrong silently; the lint is the only thing that
// says so. Each rule is checked on the mistake and on its correct form (no warning), and the fixture
// Mini Apps (the build fixture, the ten-file demo Mini App) lint clean.
import { describe, expect, test } from "nsh/test";
import { formatDiagnostic } from "@morph0/contracts";
import { COMMON_MISTAKES, lintFiles, lintSource } from "../index";
import fixture from "./fixtures/build-budget-tracker.json";
import { DEMO_FILES } from "../../../host/ui/demo-app";

/** The rule ids a source trips, in order. */
const rules = (source: string, path = "App.tsx") => lintSource(path, source).map((d) => d.rule);

describe("the common-mistakes lint", () => {
  test("className: a warning at the attribute, as path:line:col, with the fix", () => {
    const source = `import { Text, View } from "nsh";\n\nexport function Row() {\n  return <View className="p-4"><Text>x</Text></View>;\n}\n`;
    const [d] = lintSource("components/Row.tsx", source);
    expect(d).toMatchObject({ path: "components/Row.tsx", line: 4, col: 16, severity: "warning", rule: "className" });
    expect(formatDiagnostic(d)).toBe("components/Row.tsx:4:16: warning: `className` is React's: NSH takes `class` (a string).");
    expect(rules(`<View class="p-4" />`)).toEqual([]);
  });

  test("onClick: NSH presses are onPress", () => {
    expect(rules(`<View onClick={() => go()} />`)).toEqual(["onClick"]);
    expect(rules(`<View onPress={() => go()} />`)).toEqual([]);
  });

  test("a row item read as a value: item.title in an Each or List row is item().title", () => {
    const each = `<Each of={entries()}>{(entry) => <Text>{entry.title}</Text>}</Each>`;
    expect(rules(each)).toEqual(["row-item-call"]);
    expect(lintSource("App.tsx", each)[0].message).toContain("`entry().title`");
    expect(rules(`<Each of={entries()}>{(entry) => <Text>{entry().title}</Text>}</Each>`)).toEqual([]);
    expect(rules(`<List each={rows()} keyExtractor={(r) => r.id}>{(row, i) => <Text>{row.name}</Text>}</List>`)).toEqual(["row-item-call"]);
    expect(rules(`<List each={rows()} keyExtractor={(r) => r.id}>{(row) => <Text>{row().name}</Text>}</List>`)).toEqual([]);
    // keyExtractor gets the plain item: r.id is right.
    expect(rules(`<List each={rows()} keyExtractor={(r) => r.id}>{(row) => <Row row={row} />}</List>`)).toEqual([]);
  });

  test("a signal shown without calling it: {count} is {count()}", () => {
    const source = `const count = signal(0);\nconst total = computed(() => count() * 2);\nmount(() => <Text>{count} {total}</Text>);\n`;
    expect(rules(source)).toEqual(["signal-call", "signal-call"]);
    expect(rules(`const count = signal(0);\nmount(() => <Text>{count()}</Text>);\n`)).toEqual([]);
    // Passing the signal itself as a prop is fine.
    expect(rules(`const count = signal(0);\nmount(() => <Counter value={count} />);\n`)).toEqual([]);
  });

  test("mutating a signal's value notifies nobody", () => {
    expect(rules(`const list = signal<number[]>([]);\nlist().push(1);\n`)).toEqual(["signal-mutation"]);
    expect(rules(`const list = signal<number[]>([]);\nlist.update((l) => [...l, 1]);\n`)).toEqual([]);
  });

  test("React and DOM names: List's data/renderItem, DOM tags, window/document, e.target.value", () => {
    expect(rules(`<List data={rows()} renderItem={(r) => <Text />} />`)).toEqual(["list-props", "list-props"]);
    expect(rules(`<div><span>hi</span></div>`)).toEqual(["dom-element", "dom-element"]);
    expect(rules(`<Input onChange={(e) => name.set(e.target.value)} />`)).toEqual(["target-value"]);
    expect(rules(`<Input onChange={({ value }) => name.set(value)} />`)).toEqual([]);
    expect(rules(`const w = window.innerWidth;\ndocument.title = "x";\n`)).toEqual(["dom-global", "dom-global"]);
  });

  test("class is a string, never a function; numberOfLines is a style key", () => {
    expect(rules(`<View class={() => (on() ? "a" : "b")} />`)).toEqual(["class-function"]);
    expect(rules("<View class={`a ${on() ? \"b\" : \"\"}`} />")).toEqual([]);
    expect(rules(`<Text numberOfLines={1}>x</Text>`)).toEqual(["number-of-lines"]);
    expect(rules(`<Text style={{ numberOfLines: 1 }}>x</Text>`)).toEqual([]);
  });

  test("storage and the desktop: NSH's Storage instead of localStorage, a desktop Window", () => {
    expect(rules(`import { mount, Storage } from "nsh";\n`)).toEqual(["nsh-storage"]);
    expect(rules(`import { Window } from "nsh/desktop";\n`)).toEqual(["desktop-window"]);
  });

  test("comments and strings don't trip it", () => {
    expect(rules(`// className= and onClick= are React's\n/* <div> */\nconst s = "item.title className= <div>";\n`)).toEqual([]);
  });

  test("correct code that looks close doesn't trip it", () => {
    // Variables of those names are not JSX attributes.
    expect(rules(`const className = "p-4";\nlet onClick = 1;\nconst numberOfLines = 2;\n`)).toEqual([]);
    // Re-exporting or passing a signal is fine, and passing one doesn't hide a real mistake.
    expect(rules(`const count = signal(0);\nfunction f() {}\nexport { count };\n`)).toEqual([]);
    expect(rules(`const count = signal(0);\nshow(count);\nmount(() => <Text>{count}</Text>);\n`)).toEqual(["signal-call"]);
    // JSX text with quotes and URLs is text, not strings or comments: what follows is still checked.
    expect(rules(`<Text>Don't panic</Text>\n<View className="x" />\n`)).toEqual(["className"]);
    expect(rules(`<Text>See https://nsh.dev</Text>\n<View onClick={go} />\n`)).toEqual(["onClick"]);
    // Only source files are linted.
    expect(lintFiles({ "notes.md": `<div className="x">` })).toEqual([]);
  });

  test("the fixture Mini Apps lint clean", () => {
    const fixtureFiles = Object.fromEntries(
      (fixture.steps as { tool?: string; args?: { path?: string; content?: string } }[])
        .filter((s) => s.tool === "write_file")
        .map((s) => [s.args!.path!, s.args!.content!]),
    );
    expect(lintFiles(fixtureFiles)).toEqual([]);
    expect(lintFiles(DEMO_FILES)).toEqual([]);
  });

  test("every rule is in the list the instructions carry, with what it says to do", () => {
    const ids = COMMON_MISTAKES.map((m) => m.rule);
    for (const id of ["className", "onClick", "row-item-call", "signal-call", "signal-mutation", "list-props", "dom-element", "target-value", "dom-global", "class-function", "number-of-lines", "nsh-storage", "desktop-window"]) {
      expect(ids).toContain(id);
    }
    for (const m of COMMON_MISTAKES) expect(m.instruction.length > 10).toBe(true);
  });
});
