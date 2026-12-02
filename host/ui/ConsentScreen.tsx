// The consent dialog (#33): a Mini App's first call of a Capability waits on this. Allow (Android's own
// dialog follows only when the Capability needs it), Not now (asked again next run) or Deny
// (remembered; settings can turn it back on). Leaving it any other way (Back) is Not now.
//
// Kotlin steps the Mini App aside while it's up: the screen is the Host's, over whatever the Host showed.
import { cleanup, signal, Text, View } from "nsh";
import type { ConsentAnswer, ConsentRequest, PromptingCapability, Services } from "../services";
import { PrimaryButton, QuietButton, SafeArea } from "./parts";

/** What each Capability lets a Mini App do, as the dialog and settings say it. */
export const CAPABILITY_TEXT: Record<PromptingCapability, { title: string; detail: string }> = {
  network: { title: "the internet", detail: "It can send and get data from any https:// website. It never gets your ChatGPT sign-in." },
  "sms.read": { title: "your SMS messages", detail: "It can read the messages in your SMS inbox. It can't send any." },
  sensors: { title: "motion and light sensors", detail: "It can read the phone's motion and light sensors while it's on screen." },
  location: { title: "your location", detail: "It can see where this phone is while it's on screen." },
};

export function ConsentScreen(props: { services: Services; request: ConsentRequest; onDone: () => void }) {
  const { services, request } = props;
  const name = signal(request.app);
  const icon = signal({ emoji: "", color: "#64748b" });
  let answered = false;

  services.apps.get(request.app).then((app) => {
    name.set(app.name);
    icon.set(app.icon);
  }, () => {});

  const answer = (choice: ConsentAnswer) => {
    if (answered) return;
    answered = true;
    services.consent.answer(request.requestId, choice).catch((e) => console.warn(`Couldn't answer consent: ${e instanceof Error ? e.message : String(e)}`));
    props.onDone();
  };
  // Back, or anything else that takes the screen away unanswered: Not now.
  cleanup(() => answer("not_now"));

  const text = CAPABILITY_TEXT[request.capability];
  return (
    <SafeArea>
      <View testID="consent-screen" class="flex-1 justify-center gap-4 px-6">
        <View class="items-center gap-3">
          <View class="size-16 items-center justify-center rounded-2xl" style={{ backgroundColor: icon().color }}>
            <Text class="text-3xl">{icon().emoji}</Text>
          </View>
          <Text testID="consent-title" class="text-center text-xl font-semibold text-foreground">{`Allow ${name()} to use ${text.title}?`}</Text>
          <Text class="text-center text-sm text-muted-foreground">{text.detail}</Text>
          <Text class="text-center text-xs text-muted-foreground">You can change this any time in Settings.</Text>
        </View>
        <View class="gap-2">
          <PrimaryButton label="Allow" onPress={() => answer("allow")} />
          <QuietButton label="Not now" onPress={() => answer("not_now")} />
          <QuietButton label="Deny" destructive onPress={() => answer("deny")} />
        </View>
      </View>
    </SafeArea>
  );
}
