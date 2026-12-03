// The Host lint (#32, spec "Agent tools and instructions"): the traps NSH code falls into without a type
// check (React and DOM names, signals read as values, row items read as values…), found in a Mini App's
// source and returned as run_draft warnings, `path:line:col` like every other problem. Each mistake
// renders wrong silently on the phone, so this is the only place it gets said.
//
// The checks are patterns over the source with comments and string contents blanked out (positions
// kept), so they are cheap and need no parser. They aim for no false alarms on correct NSH code: a rule
// only fires on a form that is wrong in NSH. COMMON_MISTAKES is the list the Agent's instructions carry,
// one entry per rule, so the instructions and the lint never drift apart.
import type { Diagnostic, SourceFiles } from "@morph0/contracts";

export type LintRule =
  | "className"
  | "onClick"
  | "row-item-call"
  | "signal-call"
  | "signal-mutation"
  | "list-props"
  | "dom-element"
  | "target-value"
  | "dom-global"
  | "class-function"
  | "number-of-lines"
  | "nsh-storage"
  | "desktop-window";

/** One lint finding: a warning Diagnostic, and which rule found it. */
export type LintWarning = Diagnostic & { severity: "warning"; rule: LintRule };

/** The common-mistakes list: what each rule catches, as the Agent's instructions say it. */
export const COMMON_MISTAKES: readonly { rule: LintRule; instruction: string }[] = [
  { rule: "className", instruction: "`class`, not `className`: a string of Tailwind classes." },
  { rule: "onClick", instruction: "`onPress`, not `onClick`." },
  { rule: "row-item-call", instruction: "In `<Each>` and `List` rows the item is a signal: `item().title`, never `item.title`." },
  { rule: "signal-call", instruction: "Call a signal to show its value: `{count()}`, never `{count}`." },
  { rule: "signal-mutation", instruction: "Never mutate a signal's value (`list().push(x)` notifies nobody): `list.update((l) => [...l, x])`." },
  { rule: "list-props", instruction: "`List` takes `each` and a row function as its child, not `data`/`renderItem`." },
  { rule: "dom-element", instruction: "No DOM elements (`div`, `span`, `p`, `button`, `input`…): use `View`, `Text`, `Button`, `Input`; text goes in `<Text>`." },
  { rule: "target-value", instruction: "An input's `onChange` gets `{ value }`, not a DOM event: no `e.target.value`." },
  { rule: "dom-global", instruction: "There is no `window` or `document`: use NSH's `windowSize()`, `colorScheme()` and the like." },
  { rule: "class-function", instruction: "`class` is a string, never a function: ``class={`px-3 ${active() ? \"bg-muted\" : \"\"}`}`` stays reactive." },
  { rule: "number-of-lines", instruction: "`numberOfLines` is a style key (`style={{ numberOfLines: 1 }}`), not a prop." },
  { rule: "nsh-storage", instruction: "Keep data in `localStorage` (the Bridge's), not NSH's `Storage` or `fs`." },
  { rule: "desktop-window", instruction: "`Window` from `nsh/desktop` is the desktop: on the phone, `mount(App)`." },
];

const MESSAGES: { [R in LintRule]: (name: string) => string } = {
  className: () => "`className` is React's: NSH takes `class` (a string).",
  onClick: () => "`onClick` is the DOM's: NSH presses are `onPress`.",
  "row-item-call": (read) => {
    const [item, prop] = read.split(".");
    return `\`${read}\` reads a row's item signal as a value: write \`${item}().${prop}\`.`;
  },
  "signal-call": (name) => `\`{${name}}\` shows the signal, not its value: write \`{${name}()}\`.`,
  "signal-mutation": (name) => `Mutating \`${name}()\` notifies nobody: set a new value with \`${name}.set(…)\` or \`${name}.update(…)\`.`,
  "list-props": (name) => `\`List\` has no \`${name}\`: it takes \`each={items}\` and a row function as its child, \`{(item) => …}\`.`,
  "dom-element": (name) => `\`<${name}>\` is a DOM element: NSH has \`View\`, \`Text\`, \`Button\`, \`Input\`, \`Image\`.`,
  "target-value": () => "An NSH input's `onChange` gets `{ value }`, not a DOM event: there is no `target.value`.",
  "dom-global": (name) => `There is no \`${name}\` in NSH: use its modules (\`windowSize()\`, \`colorScheme()\`, …).`,
  "class-function": () => "`class` takes a string, never a function: a template string that reads signals stays reactive.",
  "number-of-lines": () => "`numberOfLines` is a style key, not a prop: `style={{ numberOfLines: 1 }}`.",
  "nsh-storage": () => "Mini App data goes in `localStorage` (the Bridge's), not NSH's `Storage`.",
  "desktop-window": () => "`Window` from `nsh/desktop` is the desktop: a Mini App calls `mount(App)`.",
};

/** Not right after `const`/`let`/`var` (a variable of that name, not a JSX attribute). */
const NOT_DECLARED = "(?<!\\b(?:const|let|var)\\s+)";

const DOM_TAGS = "div|span|p|button|input|img|ul|ol|li|a|h[1-6]|section|form|label|br|table|textarea|select";

/** The lint of every `.ts`/`.tsx` file, path by path. */
export function lintFiles(files: SourceFiles): LintWarning[] {
  return Object.keys(files)
    .filter((path) => /\.tsx?$/.test(path))
    .sort()
    .flatMap((path) => lintSource(path, files[path]));
}

/** The lint of one file, in source order. */
export function lintSource(path: string, source: string): LintWarning[] {
  const code = blank(source, true);
  const withStrings = blank(source, false);
  const found: { at: number; rule: LintRule; name: string }[] = [];
  const each = (re: RegExp, text: string, hit: (m: RegExpExecArray) => void) => {
    for (const m of text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))) hit(m as RegExpExecArray);
  };
  const add = (at: number, rule: LintRule, name = "") => found.push({ at, rule, name });

  // As JSX attributes only: `const className = …` is a variable.
  each(new RegExp(`${NOT_DECLARED}\\bclassName\\s*=(?![=>])`), code, (m) => add(m.index, "className"));
  each(new RegExp(`${NOT_DECLARED}\\bonClick\\s*=(?![=>])`), code, (m) => add(m.index, "onClick"));
  each(/\.target\.value\b/, code, (m) => add(m.index + 1, "target-value"));
  each(/(?<![.\w$])(window|document)\s*\./, code, (m) => add(m.index, "dom-global", m[1]));
  each(/\bclass\s*=\s*\{\s*(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>/, code, (m) => add(m.index, "class-function"));
  each(new RegExp(`${NOT_DECLARED}\\bnumberOfLines\\s*=(?![=>])`), code, (m) => add(m.index, "number-of-lines"));
  each(new RegExp(`(?<![\\w$).\\]/])<(${DOM_TAGS})(?=[\\s>/])`), code, (m) => add(m.index + 1, "dom-element", m[1]));
  each(/\bimport\s*\{([^}]*)\}\s*from\s*["']nsh["']/, withStrings, (m) => {
    const at = m[1].search(/(?<![\w$])Storage(?![\w$])/);
    if (at >= 0) add(m.index + m[0].indexOf("{") + 1 + at, "nsh-storage");
  });
  each(/\bimport\s*\{([^}]*)\}\s*from\s*["']nsh\/desktop["']/, withStrings, (m) => {
    const at = m[1].search(/(?<![\w$])Window(?![\w$])/);
    if (at >= 0) add(m.index + m[0].indexOf("{") + 1 + at, "desktop-window");
  });

  // Signals and computeds declared in this file: shown without a call, or mutated.
  const signals = new Set<string>();
  each(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:signal|computed)\s*[<(]/, code, (m) => signals.add(m[1]));
  for (const name of signals) {
    // The same name as a function's parameter somewhere is another binding: too ambiguous without scopes.
    if (new RegExp(`(?<!\\b(?:if|while|for|switch)\\s*)\\([^()]*(?<![.\\w$])${escape(name)}(?![\\w$])[^()]*\\)\\s*(?::[^=;{]*)?(?:=>|\\{)`).test(code)) continue;
    // `{name}` as a JSX child: right after a tag or another child, or right before a tag.
    each(new RegExp(`\\{\\s*${escape(name)}\\s*\\}`), code, (m) => {
      const before = code.slice(0, m.index).trimEnd();
      const after = code.slice(m.index + m[0].length).trimStart();
      const child = (before.endsWith(">") && !before.endsWith("=>")) || before.endsWith("}") || after.startsWith("<");
      if (child && !/[=(,]$/.test(before) && !/\b(?:return|const|let|import|export)$/.test(before)) add(m.index, "signal-call", name);
    });
    each(new RegExp(`(?<![.\\w$])${escape(name)}\\(\\)\\s*\\.\\s*(?:push|pop|splice|shift|unshift|sort|reverse|fill)\\s*\\(`), code, (m) => add(m.index, "signal-mutation", name));
    each(new RegExp(`(?<![.\\w$])${escape(name)}\\(\\)\\s*(?:\\.[\\w$]+|\\[[^\\]]*\\])\\s*=(?![=>])`), code, (m) => add(m.index, "signal-mutation", name));
  }

  // Each and List: their opening tag's props, and the row function that is their child.
  each(/<(Each|List)\b/, code, (m) => {
    const tagEnd = openingTagEnd(code, m.index + m[0].length);
    if (tagEnd < 0) return;
    if (m[1] === "List") {
      const attrs = code.slice(m.index, tagEnd);
      each(/(?<![\w$])(data|renderItem)\s*=/, attrs, (a) => add(m.index + a.index, "list-props", a[1]));
    }
    if (code[tagEnd - 1] === "/") return;
    const child = /^\s*\{\s*\(\s*([A-Za-z_$][\w$]*)\s*(?:,[^)]*)?\)\s*=>/.exec(code.slice(tagEnd + 1));
    if (!child) return;
    const name = child[1];
    const start = tagEnd + 1 + code.slice(tagEnd + 1).indexOf("{");
    const end = matching(code, start);
    // The row function's body: after its parameters, up to the `}` that closes the child.
    const offset = start + child[0].trimStart().length;
    const body = code.slice(offset, end < 0 ? code.length : end);
    each(new RegExp(`(?<![.\\w$])${escape(name)}\\.([A-Za-z_$][\\w$]*)`), body, (r) => add(offset + r.index, "row-item-call", `${name}.${r[1]}`));
  });

  return found
    .sort((a, b) => a.at - b.at)
    .map(({ at, rule, name }) => {
      const { line, col } = position(source, at);
      return { path, line, col, message: MESSAGES[rule](name), severity: "warning" as const, rule };
    });
}

/**
 * The source with comments blanked out and, when `strings`, the contents of string and template
 * literals too (a template's `${…}` code stays). Same length and line breaks, so positions hold.
 */
function blank(source: string, strings: boolean): string {
  const out = source.split("");
  const n = source.length;
  const clear = (from: number, to: number) => {
    for (let i = from; i < to && i < n; i++) if (out[i] !== "\n") out[i] = " ";
  };
  /**
   * A quote or `//` right after a word character (or a URL's `:`) is JSX text, never the start of a string
   * or comment: code puts an operator, a bracket or a space there.
   */
  const inText = (i: number) => {
    const before = source[i - 1] ?? "";
    if (source[i] === "/") return before === ":" && /\w/.test(source[i - 2] ?? "");
    return /[\w.]/.test(before);
  };
  /** Scans code from `i`; inside a template expression it stops at the `}` that closes it. */
  const code = (start: number, inTemplate: boolean): number => {
    let depth = 0;
    let i = start;
    while (i < n) {
      const c = source[i];
      const next = source[i + 1];
      if ((c === '"' || c === "'" || c === "`" || (c === "/" && next === "/")) && inText(i)) {
        // JSX text (`<Text>Don't</Text>`, `https://…`): a word character right before it.
        i++;
      } else if (c === "/" && next === "/") {
        const end = source.indexOf("\n", i);
        clear(i, end < 0 ? n : end);
        i = end < 0 ? n : end;
      } else if (c === "/" && next === "*") {
        const end = source.indexOf("*/", i + 2);
        clear(i, end < 0 ? n : end + 2);
        i = end < 0 ? n : end + 2;
      } else if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < n && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1;
        if (strings) clear(i + 1, j);
        i = j + 1;
      } else if (c === "`") {
        i = template(i + 1);
      } else if (c === "{") {
        depth++;
        i++;
      } else if (c === "}") {
        if (inTemplate && depth === 0) return i + 1;
        depth--;
        i++;
      } else i++;
    }
    return n;
  };
  /** Scans a template literal's text from `i` (after the backtick); returns past its closing backtick. */
  const template = (start: number): number => {
    let i = start;
    let from = start;
    while (i < n) {
      if (source[i] === "\\") i += 2;
      else if (source[i] === "`") {
        if (strings) clear(from, i);
        return i + 1;
      } else if (source[i] === "$" && source[i + 1] === "{") {
        if (strings) clear(from, i);
        i = code(i + 2, true);
        from = i;
      } else i++;
    }
    if (strings) clear(from, n);
    return n;
  };
  code(0, false);
  return out.join("");
}

/** Where a JSX opening tag that starts before `from` ends: the index of its `>` (braces skipped), or -1. */
function openingTagEnd(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const c = code[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return i;
    else if (c === "<" && depth === 0) return -1;
  }
  return -1;
}

/** The index of the `}` matching the `{` at `open`, or -1. */
function matching(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

function position(source: string, at: number): { line: number; col: number } {
  const before = source.slice(0, at);
  const line = before.split("\n").length;
  return { line, col: at - before.lastIndexOf("\n") };
}

function escape(name: string): string {
  return name.replace(/\$/g, "\\$");
}
