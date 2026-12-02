// The network demo Mini App (#33): one file the launcher's "Install network demo" writes and keeps. It
// declares "network" (and not "sms.read"), so on a device it shows the consent dialog at its first
// fetch, that https works once allowed and plain http is blocked, what a request carries (an echo
// service's view of its headers: no cookie, no Host credentials), and a CapabilityError for an
// undeclared Capability. Its text is what the emulator check looks for.
import type { NewApp } from "@morph0/contracts";

export const NET_DEMO_APP: NewApp = {
  name: "Net Demo",
  description: "Fetches over https behind the network Capability.",
  icon: { emoji: "🌐", color: "#0e7490" },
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

function Button(props: { label: string; onPress: () => void }) {
  return (
    <View onPress={props.onPress} activeStyle={{ opacity: 0.6 }} style={{ padding: 12, borderRadius: 10, backgroundColor: "#cffafe" }}>
      <Text style={{ fontSize: 16, color: "#164e63" }}>{props.label}</Text>
    </View>
  );
}

function App() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff", padding: 20, gap: 12, paddingTop: "env(safe-area-inset-top)" }}>
      <Text style={{ fontSize: 22, fontWeight: "600" }}>Net Demo</Text>
      <Button label="Fetch https" onPress={https} />
      <Button label="Fetch http" onPress={http} />
      <Button label="Echo headers" onPress={echo} />
      <Button label="Read SMS" onPress={sms} />
      <Text testID="net-result" style={{ fontSize: 15 }}>{result()}</Text>
    </View>
  );
}

mount(App);
`,
};
