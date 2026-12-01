// PROTOTYPE (issue #9): all fake, in-memory data. No Agent, no network, no persistence.

export type CapName = "storage" | "network" | "sms.read" | "sensors";
export type Grant = "allowed" | "denied" | "ask";

export type AppInfo = {
  id: string;
  name: string;
  glyph: string; // a letter for the tile
  color: string; // data colour of the tile
  blurb: string;
  stat: string; // a live-ish line for launcher cards
  caps: CapName[];
};

export const APPS: AppInfo[] = [
  { id: "budget", name: "Budget Tracker", glyph: "₹", color: "#16a34a", blurb: "Expenses by month and category", stat: "₹17,059 spent in Nov", caps: ["storage", "sms.read"] },
  { id: "steps", name: "Step Counter", glyph: "S", color: "#2563eb", blurb: "Daily steps from the step sensor", stat: "6,412 steps today", caps: ["storage", "sensors"] },
  { id: "fx", name: "Currency", glyph: "$", color: "#d97706", blurb: "Live INR/USD/EUR rates", stat: "1 USD = ₹84.31", caps: ["network"] },
  { id: "habits", name: "Habit Streaks", glyph: "H", color: "#9333ea", blurb: "Tick off daily habits", stat: "12-day streak", caps: ["storage"] },
];

export const CAP_INFO: Record<CapName, { label: string; ask: string; why: string; prompts: boolean }> = {
  storage: { label: "Storage", ask: "store data", why: "Keep its own data on this phone", prompts: false },
  network: { label: "Network", ask: "use the network", why: "Talk to the internet", prompts: true },
  "sms.read": { label: "Read SMS", ask: "read your SMS", why: "Read your text messages (e.g. bank alerts)", prompts: true },
  sensors: { label: "Sensors", ask: "use motion and location sensors", why: "Motion, light, step counter and location", prompts: true },
};

export type Conversation = { id: string; title: string; when: string; appId?: string };

export const CONVERSATIONS: Conversation[] = [
  { id: "c1", title: "Monthly chart for budget tracker", when: "Today", appId: "budget" },
  { id: "c2", title: "Build me a budget tracker", when: "Today", appId: "budget" },
  { id: "c3", title: "Explain Kotlin coroutines vs JS promises", when: "Yesterday" },
  { id: "c4", title: "Step counter that resets at midnight", when: "Yesterday", appId: "steps" },
  { id: "c5", title: "Trip packing list for Goa", when: "Last week" },
  { id: "c6", title: "Currency converter with live rates", when: "Last week", appId: "fx" },
];

export const MODELS = [
  { id: "gpt-5.5", label: "GPT-5.5", note: "Best for building and editing Mini Apps" },
  { id: "gpt-5.5-codex", label: "GPT-5.5 Codex", note: "Tuned for code edits" },
  { id: "gpt-5.4-mini", label: "GPT-5.4 mini", note: "Faster, lighter" },
];
export const EFFORTS = ["Low", "Medium", "High"] as const;
export type Effort = (typeof EFFORTS)[number];

export type Expense = { id: number; day: string; what: string; cat: string; amt: number };
export const EXPENSES: Expense[] = [
  { id: 1, day: "Nov 28", what: "Swiggy", cat: "Food", amt: 420 },
  { id: 2, day: "Nov 27", what: "Uber", cat: "Transport", amt: 310 },
  { id: 3, day: "Nov 26", what: "Electricity bill", cat: "Bills", amt: 2150 },
  { id: 4, day: "Nov 25", what: "BigBasket", cat: "Groceries", amt: 1870 },
  { id: 5, day: "Nov 24", what: "PVR Cinemas", cat: "Fun", amt: 760 },
  { id: 6, day: "Nov 22", what: "Rent", cat: "Bills", amt: 9000 },
  { id: 7, day: "Nov 21", what: "Zomato", cat: "Food", amt: 640 },
  { id: 8, day: "Nov 19", what: "Metro card", cat: "Transport", amt: 500 },
  { id: 9, day: "Nov 18", what: "DMart", cat: "Groceries", amt: 1290 },
  { id: 10, day: "Nov 15", what: "Spotify", cat: "Fun", amt: 119 },
];
export const BY_CATEGORY = (() => {
  const m: Record<string, number> = {};
  for (const e of EXPENSES) m[e.cat] = (m[e.cat] ?? 0) + e.amt;
  return Object.entries(m).map(([cat, amt]) => ({ cat, amt }));
})();

export const DEVICE_CODE = "K7QF-M2XP";

// ---------- the scripted Agent reply ----------

export const OLD_SRC = `import { mount, Storage, Text, View } from "nsh";
import { ExpenseList } from "./list";

function App() {
  const expenses = loadExpenses();
  return (
    <View class="flex-1 gap-3 p-4">
      <Total expenses={expenses()} />
      <ExpenseList expenses={expenses()} />
    </View>
  );
}

mount(App);
`;

export const NEW_SRC = `import { mount, Storage, Text, View } from "nsh";
import { Bar, Plot, PlotAxis } from "nsh/base/plot";
import { ExpenseList } from "./list";

function byCategory(list: Expense[]) {
  const totals: Record<string, number> = {};
  for (const e of list) totals[e.cat] = (totals[e.cat] ?? 0) + e.amt;
  return Object.entries(totals).map(([cat, amt]) => ({ cat, amt }));
}

function App() {
  const expenses = loadExpenses();
  return (
    <View class="flex-1 gap-3 p-4">
      <Total expenses={expenses()} />
      <Plot data={byCategory(expenses())} xScale={{ type: "band" }} class="h-40">
        <Bar value="amt" label="amt" />
        <PlotAxis />
      </Plot>
      <ExpenseList expenses={expenses()} />
    </View>
  );
}

mount(App);
`;

export const THINKING =
  "The user wants a monthly chart by category in **Budget Tracker**. I should read the current `App.tsx`, group expenses by `cat`, and add a `Plot` with a `Bar` mark above the list. Keep the stored data shape unchanged so existing expenses survive.";

export const REPLY_INTRO = "I'll add a **monthly chart by category** above your expense list. Your saved expenses stay as they are; only the screen changes.";

export const REPLY_BODY = `Done. The Draft now groups November's expenses by category:

| Category | Spent | Share |
|---|---:|---:|
| Bills | ₹11,150 | 65% |
| Groceries | ₹3,160 | 18% |
| Food | ₹1,060 | 6% |
| Fun | ₹879 | 5% |
| Transport | ₹810 | 5% |

Each bar is the sum for its category, so the share is $s_c = \\frac{\\sum_{e \\in c} a_e}{\\sum_e a_e}$.

The grouping is one small function:

\`\`\`ts
function byCategory(list: Expense[]) {
  const totals: Record<string, number> = {};
  for (const e of list) totals[e.cat] = (totals[e.cat] ?? 0) + e.amt;
  return Object.entries(totals).map(([cat, amt]) => ({ cat, amt }));
}
\`\`\`

Open the Draft to try it, then **Keep** it to replace your Stable app, or **Discard** it.`;

export const GENERIC_REPLY = `Here's a quick answer (this prototype replays a **scripted** reply, nothing is sent anywhere).

- Streaming markdown renders as it arrives
- \`inline code\`, **bold**, lists and tables work

\`\`\`kotlin
suspend fun load() = withContext(Dispatchers.IO) { repo.fetch() }
\`\`\`

Math too: $e^{i\\pi} + 1 = 0$.`;

export const CRASH_LOG = `TypeError: cannot read property 'amt' of undefined
    at byCategory (App.tsx:7:52)
    at App (App.tsx:15:22)
    at mount (nsh)
[budget] Draft 3 · runtime error after 41 ms · Stable is untouched`;
