// The Host's UI entry. Prebuilt into the APK (scripts/build-host.sh) and loaded
// by the android-shell into its own NshView. For now: proof that the Host
// renders and reaches Kotlin through host.call (#20).
import { host, mount, signal, Text, View } from "nsh";

type Ping = { pong: true; shell: string };

const shell = signal<string>("Connecting to shell…");

host
  .call("host.ping")
  .then((reply) => shell.set(`Shell: ${(reply as Ping).shell}`))
  .catch(() => shell.set("Shell unreachable"));

function Host() {
  return (
    <View class="flex-1 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] items-center justify-center gap-3 bg-background">
      <Text class="text-3xl font-semibold text-foreground">Morph0</Text>
      <Text class="text-base text-muted-foreground">{shell()}</Text>
    </View>
  );
}

mount(Host);
