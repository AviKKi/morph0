// NSH's agent overview (the `docs()` overview of NSH's MCP server at https://mcp.nsh.dev, runtimeVersion
// 0.7.2, fetched 2026-12-03; NSH is Apache-2.0/MIT), adapted for Mini Apps: several files instead of one,
// built and run on the phone by run_draft instead of a web preview, Android only, and the Mini App rules.
// The topic list comes from the vendored pages, so it names exactly what nsh_docs serves.
import { NSH_DOCS } from "./docs";

const groups: Record<string, string[]> = {};
for (const [topic, page] of Object.entries(NSH_DOCS.pages)) (groups[page.group] ??= []).push(topic);

export const NSH_OVERVIEW = `# Native Shell (NSH) ${NSH_DOCS.tag.replace(/^v/, "")}: writing a Mini App

NSH apps are TSX: native views (\`View\`, \`Text\`, \`Scroll\`, \`List\`, ...) styled with style objects or
Tailwind classes (\`class\`), with fine-grained reactivity (\`signal\`, \`computed\`, \`effect\`). It is not React:
a component body runs once; what changes is read inside bindings (\`{count()}\`).

## On this phone

- A Mini App is several \`.ts\`/\`.tsx\` files by relative path. \`App.tsx\` is the entry and calls \`mount(App)\`.
- Imports are relative paths to the Mini App's own files (\`./components/Chart\`), \`nsh\` and its modules (below), and
  \`morph0\` (the Bridge). No npm packages, no import cycles, no \`import()\` of local files.
- Files compile without a type check, so a wrong prop is not reported and may render wrong. The mistakes models
  make most: \`class\` is a string, never a function; a template string that reads signals stays reactive
  (\`\`class={\`px-3 \${active() ? "bg-muted" : ""}\`}\`\`). Text's \`numberOfLines\` is a style key
  (\`style={{ numberOfLines: 1 }}\`), not a prop. Check each element's props on its page with nsh_docs.
- It runs on Android, full screen, edge to edge: pad the root with the safe-area insets (as below).
- Use \`createNavStack\`, \`NavStack\`, and \`NavPage\` from \`nsh/base\` for multiple screens. Push detail routes so Android Back pops them.
- If signals switch screens or show a custom overlay, register \`BackHandler.on("press", …)\` from \`nsh/mobile\`.
  Restore the previous screen or close the overlay and return \`true\`. Return \`false\` when there's nothing left to
  dismiss so Back can close the Mini App and return to Morph0. See \`navigation\` and \`nav-stack\`.
- The phone may be light or dark. Use the theme tokens, which follow the appearance (\`bg-background\`,
  \`text-foreground\`, \`bg-card\`, \`text-muted-foreground\`, \`border-border\`, \`bg-primary\`,
  \`text-primary-foreground\`), or give each fixed colour its dark one (\`bg-white dark:bg-zinc-900\`).
- The doc pages' examples wrap the app in \`Window\` from \`nsh/desktop\`: that is the desktop. On the phone, \`mount(App)\`.
- Data: \`localStorage\` (synchronous strings, the Bridge's), not NSH's \`Storage\` or \`fs\`.

## A minimal Mini App

\`\`\`tsx
import { mount, signal, Text, View } from "nsh";

function App() {
  const count = signal(Number(localStorage.getItem("count") ?? "0"));
  const tap = () => {
    count.update((c) => c + 1);
    localStorage.setItem("count", String(count()));
  };
  return (
    <View class="flex-1 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] items-center justify-center gap-4 bg-background">
      <Text class="text-3xl font-semibold text-foreground">{count()}</Text>
      <View onPress={tap} role="button" class="rounded-(--radius) bg-primary px-5 py-3 active:bg-primary/90">
        <Text class="text-lg text-primary-foreground">Tap</Text>
      </View>
    </View>
  );
}

mount(App);
\`\`\`

## Modules

| Module | Exports | Topic |
|---|---|---|
| \`nsh\` | \`signal\`, \`computed\`, \`effect\`, \`batch\`, \`untracked\`, \`cleanup\`, \`context\`, \`split\`, \`mount\`, \`ErrorBoundary\`; the primitives \`View\`, \`Text\`, \`Scroll\`, \`List\`, \`Image\`, \`Canvas\` (with \`Path2D\`), \`Video\`; \`If\`/\`Each\` control flow (no import); \`safeArea\`; \`Keyboard\`, \`keyboardFrame\`; animation (\`createAnimatedValue\`, \`Animated\`, \`Easing\`, \`LayoutAnimation\`); the environment (\`windowSize\`, \`colorScheme\`, \`fontScale\`, \`locale\`, \`platform\`, \`openUrl\`); \`PanResponder\`; \`Clipboard\`; \`Picker\`; accessibility; the types of elements, styles and events | \`nsh\` |
| \`nsh/base\` | \`Button\`, \`Input\`; \`TextView\` (Markdown); \`createNavStack\`, \`NavStack\`, \`NavPage\`, \`Dialog\`; \`AlertDialog\`; and the components on the element pages (\`Sheet\`, \`Tabs\`, \`Switch\`, \`Slider\`, \`Select\`, \`Toast\`, ...) | \`nsh-base\` |
| \`nsh/base/plot\` | Charts: \`Plot\` with \`Line\`, \`Area\`, \`Bar\`, \`Pie\`, \`Dot\`, \`Grid\`, \`PlotAxis\`, ... | \`plot\` |
| \`nsh/mobile\` | \`TabBar\` (the system's tab bar), \`BackHandler\` (Android), \`AppSettings\` | \`nsh-mobile\` |
| \`nsh/i18n\` | \`t\`, \`setLocale\`, \`addTranslations\` | \`nsh-i18n\` |
| Globals | \`fetch\` (needs the network Capability), \`URL\`, \`TextEncoder\`, \`AbortController\`, \`Intl\`, timers, \`console\`, \`requestAnimationFrame\`, \`localStorage\` (no import) | \`globals\` |

Reference pages: \`style-reference\` (every style key) and \`tailwind-reference\` (the utilities \`class\` accepts).

## What runs, and when

| You write | Runs | Runs again when |
|---|---|---|
| Component body | Once, when it is created | Never |
| A binding: \`{expr}\` or \`prop={expr}\` that calls or reads a property | Once, when the element is created | A signal it read changes; only that prop or child is updated |
| \`computed(fn)\` | When created | A signal it read changes |
| \`effect(fn)\` | After the elements of the current pass exist | A signal it read changes |
| \`<If when>\` | When created | Whether the condition holds changes |
| \`<Each of>\` row / \`List\` row | When its key first appears | Never; its item and index signals change instead |

## Common mistakes

- **Reading a signal in the component body and expecting updates.** \`const n = count(); return <Text>{n}</Text>\`
  never changes; write \`<Text>{count()}</Text>\`.
- **Reading props once.** \`const { title } = props\` reads \`title\` once: read \`props.title\` where you use it.
- **Row items are signals.** In \`<Each>\` and \`List\` rows the item is a signal: \`item().title\`, never \`item.title\`.
- **Mutating instead of setting.** \`list().push(x)\` notifies nobody: \`list.update((l) => [...l, x])\`.
- **Deriving state with effects.** Use \`computed\`, not \`effect(() => total.set(...))\`.
- **Effects outside components** (in handlers, timers) live forever: create them in a component body.
- **Asynchronous code isn't tracked.** Read the signals first, then start the async work.
- **React and DOM names.** \`class\`, not \`className\`; \`onPress\`, not \`onClick\`; an input's \`onChange\` gets
  \`{ value }\`, not a string; \`List\` takes \`each\` and a row function, not \`data\`/\`renderItem\`; there is no
  \`window\`, \`document\` or \`div\`; text goes in \`<Text>\`, never directly in a \`View\`; tags are capitalised.

## Topics

Ask nsh_docs for every page you need in one call: \`topics: ["button", "input", "list"]\`. A long page returns its
outline; ask for one part with \`"topic#section"\` (\`"nsh#storage"\`).

- Elements and components: ${(groups.elements ?? []).map((t) => `\`${t}\``).join(", ")}
- Modules and references: ${(groups.modules ?? []).map((t) => `\`${t}\``).join(", ")}
- Guides: ${(groups.docs ?? []).map((t) => `\`${t}\``).join(", ")}
`;
