// The Host's UI entry. Prebuilt into the APK (scripts/build-host.sh) and loaded by the android-shell
// into its own NshView. Wires the real components to Kotlin (host.call) and the network, then mounts.
import { createCodexAuth, createHostTokenStore } from "@morph0/auth";
import { host, mount } from "nsh";
import { HostUI } from "./ui/HostUI";

const call = (name: string, data?: unknown) => host.call(name, data ?? null);

const auth = createCodexAuth({ store: createHostTokenStore(call) });

mount(() => (
  <HostUI
    auth={auth}
    shell={{
      ping: () => call("host.ping").then((reply) => (reply as { shell: string }).shell),
      openCustomTab: (url) => call("shell.openCustomTab", { url }).then(() => {}),
    }}
  />
));
