// The Host screen for the login spike. Kotlin compiles this on device and
// prepends assets/host/host.js (the Host TS bundle: codex-auth + Pi), which
// sets globalThis.__morph0.
import { host, mount, signal, Text, View } from "nsh";

const status = signal("Starting…");
const code = signal("");
const url = signal("");
const lines = signal<string[]>([]);

(globalThis as any).__morph0.run(host, {
  status(text: string) {
    status.set(text);
    lines.set([...lines().slice(-12), text]);
  },
  code(c: string, u: string) {
    code.set(c);
    url.set(u);
  },
});

function Host() {
  return (
    <View style={{ flex: 1, backgroundColor: "#ffffff", padding: 16, paddingTop: 56, gap: 12 }}>
      <Text style={{ fontSize: 22, fontWeight: "bold", color: "#111827" }}>Morph0: ChatGPT sign-in spike</Text>
      <View style={{ gap: 4, padding: 12, backgroundColor: "#eef2ff", borderRadius: 8 }}>
        <Text style={{ fontSize: 13, color: "#374151" }}>{code() ? "Open " + url() + " on any device and enter:" : "No device code yet"}</Text>
        <Text style={{ fontSize: 32, fontWeight: "bold", color: "#1e3a8a" }}>{code()}</Text>
      </View>
      <Text style={{ fontSize: 15, color: "#111827" }}>{status()}</Text>
      <Text style={{ fontSize: 11, color: "#6b7280" }}>{lines().join("\n")}</Text>
    </View>
  );
}

mount(Host);
