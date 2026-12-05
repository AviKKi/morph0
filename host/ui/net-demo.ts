// The network demo Mini App (#33): one file the launcher's "Install network demo" writes and keeps. It
// declares "network" (and not "sms.read"), so on a device it shows the consent dialog at its first
// fetch, that https works once allowed and plain http is blocked, what a request carries (an echo
// service's view of its headers: no cookie, no Host credentials), and a CapabilityError for an
// undeclared Capability. Its text is what the emulator check looks for.
import type { NewApp } from "@morph0/contracts";

export const NET_DEMO_APP: NewApp = {
  name: "Net Demo",
  description: "Fetches over https behind the network Capability.",
  icon: { emoji: "🌐", color: "#ff8204" },
  capabilities: ["storage", "network"],
};

export const NET_DEMO_FILES: Record<string, string> = {
  "App.tsx": `import { mount, signal, Text, View } from "nsh";

const result = signal("Ready");

function describe(e: any): string {
  return e && e.name === "CapabilityError" ? \`CapabilityError \${e.code} \${e.capability}\` : \`\${e && e.name}: \${e && e.message}\`;
}

async function run(label: string, work: () => Promise<string>) {
  result.set(\`\${label}…\`);
  try {
    result.set(\`\${label}: \${await work()}\`);
  } catch (e) {
    result.set(\`\${label}: \${describe(e)}\`);
  }
}

const https = () => run("https", async () => {
  const r = await fetch("https://example.com/");
  const body = await r.text();
  return \`\${r.status} \${body.includes("Example Domain") ? "Example Domain" : body.length + " bytes"}\`;
});
const http = () => run("http", async () => \`\${(await fetch("http://example.com/")).status}\`);
const echo = () => run("echo", async () => {
  const r = await fetch("https://postman-echo.com/headers", { headers: { "x-mini-app": "net-demo" } });
  const headers = (await r.json()).headers;
  const names = Object.keys(headers).map((n) => n.toLowerCase());
  return \`cookie=\${names.includes("cookie")} authorization=\${names.includes("authorization")} x-mini-app=\${headers["x-mini-app"]}\`;
});
// sms.read isn't declared: the Bridge refuses at once, no prompt.
const sms = () => run("sms", async () => JSON.stringify(await (globalThis as any).__morph0_bridge.call("sms.read", "morph0.sms.query", { limit: 1 })));

// Mistral's palette, light and dark, as classes: a Mini App's view has no Host theme.
const canvas = "bg-[#fbfbf8] dark:bg-[#101013]";
const ink = "text-[#18181b] dark:text-[#fafaf4]";
const card = "rounded-lg border border-[#e4e3de] bg-[#f5f4ef] dark:border-[#27272b] dark:bg-[#1a1a1e]";
const primary = "bg-[#09090b] dark:bg-[#fafaf4]";
const onPrimary = "text-[#fafafa] dark:text-[#09090b]";
const secondary = "border border-[#e4e3de] bg-[#f5f4ef] dark:border-[#27272b] dark:bg-[#1a1a1e]";

function Bands() {
  return (
    <View class="h-1.5 flex-row">
      <View class="flex-1 bg-[#ff5229]" />
      <View class="flex-1 bg-[#ff8204]" />
      <View class="flex-1 bg-[#e51300]" />
      <View class="flex-1 bg-[#c4001d]" />
    </View>
  );
}

function Button(props: { label: string; primary?: boolean; onPress: () => void }) {
  return (
    <View onPress={props.onPress} activeStyle={{ opacity: 0.6 }} class={\`h-11 items-center justify-center rounded-md px-4 \${props.primary ? primary : secondary}\`}>
      <Text class={\`text-[14px] font-medium tracking-[0.28px] \${props.primary ? onPrimary : ink}\`}>{props.label}</Text>
    </View>
  );
}

function App() {
  return (
    <View class={"flex-1 " + canvas} style={{ paddingTop: "env(safe-area-inset-top)" }}>
      <Bands />
      <View class="gap-3 p-5">
        <Text class={"pb-1 text-[28px] leading-[36px] font-medium tracking-[-0.28px] " + ink}>Net Demo</Text>
        <Button label="Fetch https" primary onPress={https} />
        <Button label="Fetch http" onPress={http} />
        <Button label="Echo headers" onPress={echo} />
        <Button label="Read SMS" onPress={sms} />
        <View class={"mt-1 p-4 " + card}>
          <Text testID="net-result" class={"font-mono text-[14px] leading-[20px] " + ink}>{result()}</Text>
        </View>
      </View>
    </View>
  );
}

mount(App);
`,
};
