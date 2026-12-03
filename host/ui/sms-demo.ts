// The SMS demo Mini App (#35): one file the launcher's "Install SMS demo" writes and keeps. It declares
// "sms.read" and imports `sms` from "morph0", so on a device its first query shows the consent dialog,
// then Android's (or, when Android refuses, the Host's restricted-settings onboarding), then the newest
// inbox messages. Its text is what the emulator check looks for.
import type { NewApp } from "@morph0/contracts";

export const SMS_DEMO_APP: NewApp = {
  name: "SMS Demo",
  description: "Reads the SMS inbox behind the sms.read Capability.",
  icon: { emoji: "💬", color: "#7c3aed" },
  capabilities: ["storage", "sms.read"],
};

export const SMS_DEMO_FILES: Record<string, string> = {
  "App.tsx": `import { mount, signal, Text, View } from "nsh";
import { sms } from "morph0";

const result = signal("Ready");
const rows = signal<string[]>([]);

async function read(label: string, query: { limit?: number; contains?: string }) {
  result.set(\`\${label}…\`);
  rows.set([]);
  try {
    const messages = await sms.query(query);
    result.set(\`\${label}: \${messages.length} message\${messages.length === 1 ? "" : "s"}\`);
    rows.set(messages.map((m) => \`\${m.from}: \${m.body}\`));
  } catch (e: any) {
    result.set(e && e.name === "CapabilityError" ? \`\${label}: CapabilityError \${e.code} \${e.capability}\` : \`\${label}: \${e && e.name}: \${e && e.message}\`);
  }
}

function Button(props: { label: string; onPress: () => void }) {
  return (
    <View onPress={props.onPress} activeStyle={{ opacity: 0.6 }} style={{ padding: 12, borderRadius: 10, backgroundColor: "#ede9fe" }}>
      <Text style={{ fontSize: 16, color: "#4c1d95" }}>{props.label}</Text>
    </View>
  );
}

function App() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff", padding: 20, gap: 12, paddingTop: "env(safe-area-inset-top)" }}>
      <Text style={{ fontSize: 22, fontWeight: "600" }}>SMS Demo</Text>
      <Button label="Newest 5" onPress={() => read("newest", { limit: 5 })} />
      <Button label="Containing debited" onPress={() => read("debited", { contains: "debited" })} />
      <Text testID="sms-result" style={{ fontSize: 15 }}>{result()}</Text>
      {rows().map((row, i) => (
        <Text testID={\`sms-row-\${i}\`} style={{ fontSize: 14, color: "#334155" }}>{row}</Text>
      ))}
    </View>
  );
}

mount(App);
`,
};
