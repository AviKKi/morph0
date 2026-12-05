// Host settings: the ChatGPT account (sign out keeps Conversations and Mini Apps), each Mini App's
// Capabilities (#33) and the shell's version.
import { Scroll, Text, View } from "nsh";
import type { JSX } from "nsh";
import { AlertDialog } from "nsh/base";
import { BrandBand, Hairline, PrimaryButton, QuietButton, SafeArea, SectionLabel } from "./parts";

export function Settings(props: {
  signedIn: () => boolean;
  shellName: () => string | null;
  onSignOut: () => Promise<void>;
  onSignIn: () => void;
  /** More sections, after the account (the Mini Apps' Capability toggles). */
  children?: JSX.Element;
}) {
  async function confirmSignOut() {
    const { action } = await AlertDialog.show({
      title: "Sign out of ChatGPT?",
      description: "Your Conversations and Mini Apps stay on this phone.",
      actions: [
        { id: "cancel", label: "Cancel", role: "cancel" },
        { id: "signOut", label: "Sign out", role: "destructive" },
      ],
    });
    if (action === "signOut") await props.onSignOut();
  }

  return (
    <SafeArea top={false}>
      <Hairline />
      <Scroll class="flex-1">
        <View class="gap-8 px-4 pt-5 pb-8">
          <View class="gap-2">
            <SectionLabel>Account</SectionLabel>
            <View class="overflow-hidden rounded-lg border border-border bg-card">
              <View class="flex-row items-center gap-3 px-4 py-4">
                <View class={`size-2 ${props.signedIn() ? "bg-brand" : "bg-muted-foreground/40"}`} />
                <If when={props.signedIn()} else={<Text class="flex-1 text-body text-foreground">Signed out</Text>}>
                  <Text class="flex-1 text-body text-foreground">Signed in with ChatGPT</Text>
                </If>
              </View>
              <Hairline />
              <View class="p-3">
                <If
                  when={props.signedIn()}
                  else={<PrimaryButton label="Sign in with ChatGPT" size="md" onPress={props.onSignIn} />}
                >
                  <QuietButton label="Sign out" size="md" destructive onPress={confirmSignOut} />
                </If>
              </View>
            </View>
          </View>
          {props.children}
          <View class="gap-2">
            <SectionLabel>About</SectionLabel>
            <View class="overflow-hidden rounded-lg border border-border bg-card">
              <BrandBand height={3} />
              <View class="px-4 py-4">
                <Text class="font-mono text-sm text-muted-foreground">{`Shell: ${props.shellName() ?? "…"}`}</Text>
              </View>
            </View>
          </View>
        </View>
      </Scroll>
    </SafeArea>
  );
}
