// Small building blocks shared by the Host's screens. nsh/base controls carry no look of their own.
import { Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button } from "nsh/base";

export function PrimaryButton(props: { label: string; onPress: () => void; disabled?: boolean }) {
  return (
    <Button onPress={props.onPress} disabled={props.disabled} class="rounded-xl bg-foreground px-5 py-3.5 active:opacity-80 disabled:opacity-40">
      <Text class="text-center text-base font-semibold text-background">{props.label}</Text>
    </Button>
  );
}

export function QuietButton(props: { label: string; onPress: () => void; destructive?: boolean }) {
  return (
    <Button onPress={props.onPress} class="rounded-xl px-5 py-3 active:bg-muted">
      <Text class={`text-center text-base font-medium ${props.destructive ? "text-destructive" : "text-foreground"}`}>{props.label}</Text>
    </Button>
  );
}

/** A screen's content inside the safe area (targetSdk 36 is edge-to-edge). */
export function SafeArea(props: { children?: JSX.Element; top?: boolean }) {
  return (
    <View
      class={`flex-1 pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] ${props.top === false ? "" : "pt-[env(safe-area-inset-top)]"}`}
    >
      {props.children}
    </View>
  );
}
