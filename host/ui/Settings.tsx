// Host settings: the ChatGPT account (sign out keeps Conversations and Mini Apps) and the shell's version.
import { Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { PrimaryButton, QuietButton, SafeArea } from "./parts";

export function Settings(props: {
  signedIn: () => boolean;
  shellName: () => string | null;
  onSignOut: () => Promise<void>;
  onSignIn: () => void;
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
      <View class="gap-6 px-4 py-4">
        <View class="gap-2">
          <Text class="text-sm font-semibold text-muted-foreground">Account</Text>
          <If
            when={props.signedIn()}
            else={
              <View class="gap-3">
                <Text class="text-base text-foreground">Signed out</Text>
                <PrimaryButton label="Sign in with ChatGPT" onPress={props.onSignIn} />
              </View>
            }
          >
            <View class="gap-3">
              <Text class="text-base text-foreground">Signed in with ChatGPT</Text>
              <QuietButton label="Sign out" destructive onPress={confirmSignOut} />
            </View>
          </If>
        </View>
        <View class="gap-1">
          <Text class="text-sm font-semibold text-muted-foreground">About</Text>
          <Text class="text-sm text-muted-foreground">{`Shell: ${props.shellName() ?? "…"}`}</Text>
        </View>
      </View>
    </SafeArea>
  );
}
