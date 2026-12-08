// The Host's UI entry. Prebuilt into the APK (scripts/build-host.sh) and loaded by the android-shell
// into its own NshView. Wires the real components to Kotlin (host.call) and the network, then mounts.
import { createCodexAuth, createHostTokenStore } from "@morph0/auth";
import { createHostFiles } from "@morph0/host-files";
import { createTurnRunner } from "@morph0/turn-runner";
import { host, mount } from "nsh";
import { agentTurn } from "./agent";
import { scriptedAgent } from "./scripted-agent";
import { createServices, pruneDeleted } from "./services";
import { HostUI } from "./ui/HostUI";

const call = (name: string, data?: unknown) => host.call(name, data ?? null);

// Mini Apps: their files, builder and views (#27).
const services = createServices();

(async () => {
  // Attachments, working files, outputs and artifacts of Conversations deleted while their own delete didn't
  // finish, and anything still staged, go.
  await pruneDeleted(services);
  // A device check's scripted Agent when its script is in the Host's files on a debug build (#30); otherwise ChatGPT.
  const debug = await call("host.ping").then((reply) => (reply as { debug?: boolean }).debug === true, () => false);
  const scripted = await scriptedAgent(createHostFiles(call), { debug });
  const auth = scripted?.auth ?? createCodexAuth({ store: createHostTokenStore(call) });
  // The Agent's turns (#23), with its tools and instructions (#30).
  const capabilities = scripted?.capabilities;
  const runner = createTurnRunner({ auth, fetch: scripted?.fetch, ...(capabilities ? { capabilities } : {}) });

  mount(() => (
    <HostUI
      auth={auth}
      services={services}
      shell={{
        ping: () => call("host.ping").then((reply) => (reply as { shell: string }).shell),
        openCustomTab: (url) => call("shell.openCustomTab", { url }).then(() => {}),
        // "Morph0 is working…" while a turn is in flight (#26).
        turnService: (running) => call("shell.turnService", { running }).then(() => {}),
        // The SMS onboarding's deep link (#35).
        openAppInfo: () => call("shell.openAppInfo").then(() => {}),
      }}
      agent={{ runner, ...(capabilities ? { capabilities } : {}), tools: (id, app, model) => agentTurn(services, id, app, model, capabilities?.(model)) }}
    />
  ));
})();
