// Left pane: a stand-in Mini App. MainActivity compiles this on device,
// then edits LABEL/COLOR in the source, recompiles and swaps it in.
import { host, mount, signal, Text, View } from "nsh";

host.post("bridge.loaded", { app: "App.tsx", label: "LABEL" });

function App() {
  const reply = signal("(calling bridge.deviceInfo)");
  host.call("bridge.deviceInfo", { from: "LABEL" }).then(
    (v) => {
      reply.set(JSON.stringify(v));
      console.log("host.call reply " + JSON.stringify(v));
    },
    (e: Error) => reply.set("rejected: " + e.message),
  );
  return (
    <View style={{ flex: 1, backgroundColor: "COLOR", padding: 12, paddingTop: 48, gap: 10 }}>
      <Text style={{ fontSize: 20, fontWeight: "bold", color: "#111827" }}>LABEL</Text>
      <Text style={{ fontSize: 13, color: "#374151" }}>host.call("bridge.deviceInfo") from Kotlin:</Text>
      <Text style={{ fontSize: 12, color: "#111827" }}>{reply()}</Text>
    </View>
  );
}

mount(App);
