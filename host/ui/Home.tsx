// Home: the Mini App launcher and the chat composer. The launcher opens signed out too (Mini Apps don't
// need ChatGPT); the composer needs a session, so signed out it becomes a sign-in button.
import { Text, View } from "nsh";
import { Input } from "nsh/base";
import type { Services } from "../services";
import { Launcher } from "./Launcher";
import { PrimaryButton, QuietButton, SafeArea } from "./parts";

export function Home(props: { services: Services; signedIn: () => boolean; onSignIn: () => void; onSettings: () => void }) {
  return (
    <SafeArea>
      <View class="flex-row items-center justify-between px-4 py-2">
        <Text class="text-2xl font-semibold text-foreground">Morph0</Text>
        <QuietButton label="Settings" onPress={props.onSettings} />
      </View>
      <View class="flex-1 gap-2 px-4 pt-4">
        <Text class="text-sm font-semibold text-muted-foreground">Mini Apps</Text>
        <Launcher services={props.services} />
      </View>
      <View class="px-4 pb-3">
        <If
          when={props.signedIn()}
          else={<PrimaryButton label="Sign in to chat" onPress={props.onSignIn} />}
        >
          <Input
            testID="composer"
            placeholder="Ask or build…"
            class="rounded-2xl border border-border bg-muted px-4 py-3 text-base text-foreground"
          />
        </If>
      </View>
    </SafeArea>
  );
}
