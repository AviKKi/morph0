// The SMS demo Mini App (#35): one file the launcher's "Install SMS demo" writes and keeps. It declares
// "sms.read" and imports `sms` from "morph0", so on a device its first query shows the consent dialog,
// then Android's (or, when Android refuses, the Host's restricted-settings onboarding), then the newest
// inbox messages. Its text is what the emulator check looks for.
import type { NewApp } from "@morph0/contracts";

export const SMS_DEMO_APP: NewApp = {
  name: "SMS Demo",
  description: "Reads the SMS inbox behind the sms.read Capability.",
  icon: { emoji: "💬", color: "#c4001d" },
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

// Mistral's palette, light and dark, as classes: a Mini App's view has no Host theme.
const canvas = "bg-[#fbfbf8] dark:bg-[#101013]";
const ink = "text-[#18181b] dark:text-[#fafaf4]";
const hairline = "border-[#e4e3de] dark:border-[#27272b]";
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
    <View onPress={props.onPress} activeStyle={{ opacity: 0.6 }} class={"h-11 items-center justify-center rounded-md px-4 " + (props.primary ? primary : secondary)}>
      <Text class={"text-[14px] font-medium tracking-[0.28px] " + (props.primary ? onPrimary : ink)}>{props.label}</Text>
    </View>
  );
}

function App() {
  return (
    <View class={"flex-1 " + canvas} style={{ paddingTop: "env(safe-area-inset-top)" }}>
      <Bands />
      <View class="gap-3 p-5">
        <Text class={"pb-1 text-[28px] leading-[36px] font-medium tracking-[-0.28px] " + ink}>SMS Demo</Text>
        <Button label="Newest 5" primary onPress={() => read("newest", { limit: 5 })} />
        <Button label="Containing debited" onPress={() => read("debited", { contains: "debited" })} />
        <View class={"mt-1 p-4 " + card}>
          <Text testID="sms-result" class={"font-mono text-[14px] leading-[20px] " + ink}>{result()}</Text>
        </View>
        <View>
          {rows().map((row, i) => (
            <View class={"border-b py-3 " + hairline}>
              <Text testID={\`sms-row-\${i}\`} class={"text-[15px] leading-[22px] " + ink}>{row}</Text>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}

mount(App);
`,
};
