// The device-code sign-in screen: get a code, copy it and open ChatGPT's device page in a Custom Tab,
// wait for the approval. Shown on first run and whenever the user asks to sign in.
import { AuthError } from "@morph0/contracts";
import type { DeviceCode, ProviderAuth } from "@morph0/contracts";
import { cleanup, Clipboard, signal, Text, View } from "nsh";
import type { Shell } from "./HostUI";
import { PrimaryButton, QuietButton, SafeArea } from "./parts";

type Step =
  | { kind: "start" }
  | { kind: "requesting" }
  | { kind: "code"; code: DeviceCode; opened: boolean }
  | { kind: "expired" }
  | { kind: "failed"; message: string };

export function SignIn(props: { auth: ProviderAuth; shell: Shell; onSignedIn: () => void; onNotNow: () => void }) {
  const step = signal<Step>({ kind: "start" });
  let attempt: AbortController | null = null;
  // Leaving the screen ends its sign-in: no poll keeps running for a code nobody sees.
  cleanup(() => attempt?.abort());

  async function start() {
    attempt?.abort();
    const controller = (attempt = new AbortController());
    step.set({ kind: "requesting" });
    try {
      await props.auth.signIn((code) => step.set({ kind: "code", code, opened: false }), controller.signal);
      if (attempt === controller) props.onSignedIn();
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof AuthError && error.code === "code_expired") step.set({ kind: "expired" });
      else step.set({ kind: "failed", message: error instanceof Error ? error.message : String(error) });
    }
  }

  function cancel() {
    attempt?.abort();
    attempt = null;
    step.set({ kind: "start" });
  }

  async function openPage(code: DeviceCode) {
    await Clipboard.writeText(code.userCode).catch(() => {});
    step.set({ kind: "code", code, opened: true });
    await props.shell.openCustomTab(code.verificationUri).catch(() => {});
  }

  return (
    <SafeArea>
      <View class="flex-1 justify-center gap-6 px-6">
        <View class="gap-2">
          <Text class="text-3xl font-semibold text-foreground">Morph0</Text>
          <Text class="text-base text-muted-foreground">
            Chat uses your ChatGPT account. You approve this phone with a one-time code; your password never touches Morph0.
          </Text>
        </View>
        {(() => {
          const s = step();
          switch (s.kind) {
            case "start":
              return (
                <View class="gap-2">
                  <PrimaryButton label="Sign in with ChatGPT" onPress={start} />
                  <QuietButton label="Not now" onPress={props.onNotNow} />
                </View>
              );
            case "requesting":
              return <Text class="text-base text-muted-foreground">Getting a code…</Text>;
            case "code":
              return (
                <View class="gap-4">
                  <View class="items-center gap-2 rounded-2xl bg-muted px-4 py-6">
                    <Text class="text-sm text-muted-foreground">Your code</Text>
                    <Text testID="user-code" class="font-mono text-4xl font-semibold tracking-widest text-foreground">
                      {s.code.userCode}
                    </Text>
                    <Text class="text-sm text-muted-foreground">Enter it on the ChatGPT page, then come back.</Text>
                  </View>
                  <PrimaryButton label="Copy code and open ChatGPT" onPress={() => openPage(s.code)} />
                  <Text class="text-center text-sm text-muted-foreground">Waiting for you to approve…</Text>
                  <QuietButton label="Cancel" onPress={cancel} />
                </View>
              );
            case "expired":
              return (
                <View class="gap-3">
                  <Text class="text-base text-foreground">Code expired, try again</Text>
                  <PrimaryButton label="Try again" onPress={start} />
                  <QuietButton label="Not now" onPress={props.onNotNow} />
                </View>
              );
            case "failed":
              return (
                <View class="gap-3">
                  <Text class="text-base text-foreground">Couldn't sign in. Check your connection and try again.</Text>
                  <Text class="text-sm text-muted-foreground">{s.message}</Text>
                  <PrimaryButton label="Try again" onPress={start} />
                  <QuietButton label="Not now" onPress={props.onNotNow} />
                </View>
              );
          }
        })()}
      </View>
    </SafeArea>
  );
}
