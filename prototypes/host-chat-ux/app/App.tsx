// PROTOTYPE (issue #9): "Host and chat UX". Three structurally different Host navigation + chat layouts,
// switchable with the floating bar at the bottom-centre (← label →; tap/long-press the label for the screens menu).
// All data is fake and in memory. Not production code; lives only on branch prototype/host-chat-ux.
import { host, keyboardFrame, mount, safeArea, Scroll, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { SCREENS, type ScreenId, type Variant } from "./proto";
import { resetAll } from "./store";
import { VariantA } from "./VariantA";
import { VariantB } from "./VariantB";
import { VariantC } from "./VariantC";

const VARIANTS: Variant[] = [VariantA, VariantB, VariantC];
const current = signal(0);
const menuOpen = signal(false);
const lastScreen = signal<ScreenId>("home");

function go(variantKey: string, screen: ScreenId) {
  const i = Math.max(0, VARIANTS.findIndex((v) => v.key === variantKey));
  resetAll();
  current.set(i);
  lastScreen.set(screen);
  // let the variant mount, then drive it to the screen
  setTimeout(() => VARIANTS[i].go(screen), 30);
}

// Screenshot automation: MainActivity forwards `am start --es variant B --es screen chat-done`.
host.on("proto.go", (d: any) => go(String(d.variant ?? "A"), (d.screen ?? "home") as ScreenId));

function Switcher() {
  const v = () => VARIANTS[current()];
  const cycle = (d: number) => go(VARIANTS[(current() + d + VARIANTS.length) % VARIANTS.length].key, "home");
  return (
    <View style={{ height: 40, alignItems: "center", justifyContent: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "center", height: 34, borderRadius: 17, backgroundColor: "#000", borderWidth: 2, borderColor: "#facc15", boxShadow: "0 4px 14px rgba(0,0,0,0.35)" }}>
        <View role="button" accessibilityLabel="Previous variant" onPress={() => cycle(-1)} style={{ width: 40, height: 30, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: "#facc15", fontSize: 18, fontWeight: "800" }}>‹</Text>
        </View>
        <View role="button" accessibilityLabel="Screens" onPress={() => menuOpen.set(true)} onLongPress={() => menuOpen.set(true)} style={{ paddingHorizontal: 6, height: 30, justifyContent: "center" }}>
          <Text style={{ color: "#fff", fontSize: 13, fontWeight: "700" }}>
            {v().key} · {v().name} <Text style={{ color: "#facc15" }}>☰</Text>
          </Text>
        </View>
        <View role="button" accessibilityLabel="Next variant" onPress={() => cycle(1)} style={{ width: 40, height: 30, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: "#facc15", fontSize: 18, fontWeight: "800" }}>›</Text>
        </View>
      </View>
    </View>
  );
}

function ScreensMenu() {
  return (
    <Dialog open={menuOpen()} onOpenChange={(e) => menuOpen.set(e.open)} backdropStyle={{ backgroundColor: "rgba(0,0,0,0.5)" }} style={{ margin: "auto", width: 330, maxHeight: 640, backgroundColor: "#000", borderRadius: 18, borderWidth: 2, borderColor: "#facc15", padding: 8 }}>
      <Text style={{ color: "#facc15", fontWeight: "800", fontSize: 13, padding: 8 }}>PROTOTYPE · jump to a screen in {VARIANTS[current()].key}</Text>
      <Scroll style={{ maxHeight: 560 }}>
        <View style={{ gap: 2 }}>
          <Each of={SCREENS}>
            {(s) => (
              <View role="button" onPress={() => { menuOpen.set(false); go(VARIANTS[current()].key, s().id); }} activeStyle={{ backgroundColor: "#262626" }} style={{ paddingHorizontal: 10, paddingVertical: 9, borderRadius: 10, backgroundColor: lastScreen() === s().id ? "#1f2937" : "transparent" }}>
                <Text style={{ color: "#fff", fontSize: 14 }}>
                  {s().label} <Text style={{ color: "#737373", fontSize: 12 }}>{s().id}</Text>
                </Text>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </Dialog>
  );
}

function App() {
  const kb = () => keyboardFrame().height;
  return (
    <View style={{ flex: 1, backgroundColor: "#fff", paddingBottom: kb() > 0 ? kb() : safeArea().bottom }}>
      <View style={{ flex: 1 }}>
        {current() === 0 ? <VariantA.View /> : current() === 1 ? <VariantB.View /> : <VariantC.View />}
      </View>
      <If when={kb() === 0}>
        <Switcher />
      </If>
      <ScreensMenu />
    </View>
  );
}

mount(App);
host.post("proto.ready", {});
