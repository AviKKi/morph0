// The Host's UI entry. Prebuilt into the APK (scripts/build-host.sh) and loaded by the android-shell
// into its own NshView. Wires the real components to Kotlin (host.call) and the network, then mounts.
import { createCodexAuth, createHostTokenStore } from "@morph0/auth";
import { createTurnRunner, userMessage } from "@morph0/turn-runner";
import { host, mount } from "nsh";
import { createServices } from "./services";
import { HostUI } from "./ui/HostUI";

const call = (name: string, data?: unknown) => host.call(name, data ?? null);

const auth = createCodexAuth({ store: createHostTokenStore(call) });
// Mini Apps: their files, builder and views (#27).
const services = createServices();
// The Agent's turns (#23).
const runner = createTurnRunner({ auth });

mount(() => (
  <HostUI
    auth={auth}
    services={services}
    shell={{
      ping: () => call("host.ping").then((reply) => (reply as { shell: string }).shell),
      openCustomTab: (url) => call("shell.openCustomTab", { url }).then(() => {}),
      // "Morph0 is working…" while a turn is in flight (#26).
      turnService: (running) => call("shell.turnService", { running }).then(() => {}),
    }}
    agent={{ runner, userMessage }}
  />
));
