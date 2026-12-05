// The consent dialog (#33): a Mini App's first call of a Capability waits on this. Allow (Android's own
// dialog follows only when the Capability needs it), Not now (asked again next run) or Deny
// (remembered; settings can turn it back on). Leaving it any other way (Back) is Not now.
//
// Kotlin steps the Mini App aside while it's up: the screen is the Host's, over whatever the Host showed.
import { cleanup, signal, Text, View } from "nsh";
import type { ConsentAnswer, ConsentRequest, PromptingCapability, Services } from "../services";
import { AppIconTile, BrandBand, Hairline, Headline, PrimaryButton, QuietButton, SafeArea } from "./parts";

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
  // Until the app's record loads: no emoji, the tile's muted fallback fill.
  const icon = signal<{ emoji: string; color: string | null }>({ emoji: "", color: null });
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
      <View testID="consent-screen" class="flex-1 justify-center gap-8 px-6">
        <View class="gap-5">
          <AppIconTile emoji={icon().emoji} color={icon().color} size="lg" />
          <Headline testID="consent-title">{`Allow ${name()} to use ${text.title}?`}</Headline>
        </View>
        <View class="gap-3">
          <View class="overflow-hidden rounded-lg border border-border bg-card">
            <BrandBand height={4} />
            <Text class="px-4 py-4 text-body text-foreground">{text.detail}</Text>
          </View>
          <Text class="text-sm text-muted-foreground">You can change this any time in Settings.</Text>
        </View>
        <Hairline />
        <View class="gap-3">
          <PrimaryButton label="Allow" onPress={() => answer("allow")} />
          <QuietButton label="Not now" onPress={() => answer("not_now")} />
          <QuietButton label="Deny" destructive plain onPress={() => answer("deny")} />
        </View>
      </View>
    </SafeArea>
  );
}
