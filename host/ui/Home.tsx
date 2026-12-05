// Home: the Mini App launcher and the chat composer. The launcher opens signed out too (Mini Apps don't
// need ChatGPT); the composer needs a session, so signed out it becomes a sign-in button.
import { Scroll, Text, View } from "nsh";
import type { JSX } from "nsh";
import type { Services } from "../services";
import { Launcher } from "./Launcher";
import { BrandBand, Hairline, PrimaryButton, QuietButton, SafeArea, SectionLabel } from "./parts";

export function Home(props: { services: Services; signedIn: () => boolean; onSignIn: () => void; onSettings: () => void; composer: JSX.Element; leading?: JSX.Element }) {
  return (
    <SafeArea>
      <View class="h-14 flex-row items-center justify-between pr-2 pl-4">
        <View class="flex-row items-center gap-1">
          {props.leading}
          <Text class="font-display text-title font-medium tracking-display text-foreground">Morph0</Text>
        </View>
        <QuietButton label="Settings" plain size="md" class="px-3" onPress={props.onSettings} />
      </View>
      <Hairline />
      <Scroll class="flex-1" contentClass="gap-3 px-4 pt-5 pb-6">
        <SectionLabel>Mini Apps</SectionLabel>
        <Launcher services={props.services} />
      </Scroll>
      <BrandBand />
      <View class="px-4 pt-3 pb-3">
        <If
          when={props.signedIn()}
          else={<PrimaryButton label="Sign in to chat" onPress={props.onSignIn} />}
        >
          {props.composer}
        </If>
      </View>
    </SafeArea>
  );
}
