// The linker's sample Mini App (from the #15 spike): a default export, named
// exports, a barrel (`export *`, `export {} from`) and NSH imports in several files.
import { host, mount, signal, Text, View } from "nsh";
import Header from "./components/Header";
import { Counter } from "./components/Counter";
import { describeDevice, theme } from "./lib";

host.post("bridge.loaded", { entry: "App.tsx", label: "LABEL" });

function App() {
  const device = signal("(calling bridge.deviceInfo)");
  host.call("bridge.deviceInfo", { from: "LABEL" }).then(
    (v: any) => device.set(describeDevice(v)),
    (e: Error) => device.set("rejected: " + e.message),
  );
  return (
    <View style={{ flex: 1, backgroundColor: theme.background, padding: 16, paddingTop: 48, gap: 12 }}>
      <Header title="LABEL" subtitle="ROUTE" />
      <Counter start={3} />
      <Text style={{ fontSize: 13, color: theme.muted }}>{device()}</Text>
    </View>
  );
}

mount(App);
