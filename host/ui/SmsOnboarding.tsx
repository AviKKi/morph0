// The SMS onboarding (#35): Android refused a Mini App's sms.read (`bridge.osDenied`). On Android 15+ a
// Host installed from a file or a browser can't get READ_SMS until the user turns on "Allow restricted
// settings" in its App info; after a "Don't allow", Android stops asking too. Either way the way through
// is App info, which "Open App info" deep-links to (`shell.openAppInfo`). Back leaves it.
//
// Kotlin steps the Mini App aside while it's up, and brings it back when App info opens or on Back.
import { signal, Text, View } from "nsh";
import type { Services } from "../services";
import { AppIconTile, BrandBand, Headline, PrimaryButton, SafeArea } from "./parts";

const STEPS = [
  "Tap Open App info below.",
  "If Android blocked SMS access: tap ⋮ at the top right, then Allow restricted settings, and confirm. Don't see it? Skip this step.",
  "Tap Permissions → SMS → Allow.",
  "Come back and try again.",
];

/** A step's number: a small square brand-orange marker, near-black display numeral (never white on orange). */
function StepMarker(props: { n: number }) {
  return (
    <View class="size-6 items-center justify-center rounded-sm bg-brand-orange">
      <Text class="font-display text-xs font-semibold text-brand-foreground">{`${props.n}.`}</Text>
    </View>
  );
}

export function SmsOnboarding(props: { services: Services; app: string; onOpenAppInfo: () => void }) {
  const name = signal(props.app);
  // Until the app's record loads: the default emoji on the tile's muted fallback fill.
  const icon = signal<{ emoji: string; color: string | null }>({ emoji: "💬", color: null });
  props.services.apps.get(props.app).then((app) => {
    name.set(app.name);
    icon.set(app.icon);
  }, () => {});

  return (
    <SafeArea>
      <View testID="sms-onboarding" class="flex-1 justify-center gap-6 px-6">
        <View class="gap-4">
          <AppIconTile emoji={icon().emoji} color={icon().color} size="lg" />
          <Headline testID="sms-onboarding-title">{`Let ${name()} read your SMS`}</Headline>
          <Text class="text-sm text-muted-foreground">
            {`You allowed ${name()} to read your SMS, but Android blocked it. On Android 15 and later, apps installed from a file or a browser need "Allow restricted settings" before they can read SMS.`}
          </Text>
        </View>
        <View class="overflow-hidden rounded-lg border border-border bg-card">
          <BrandBand height={4} />
          {STEPS.map((step, i) => (
            <View class={`flex-row items-start gap-3 px-4 py-3 ${i > 0 ? "border-t border-border" : ""}`}>
              <StepMarker n={i + 1} />
              <Text class="flex-1 text-sm text-foreground">{step}</Text>
            </View>
          ))}
        </View>
        <View class="gap-3">
          <PrimaryButton label="Open App info" onPress={props.onOpenAppInfo} />
          <Text class="text-center text-xs text-muted-foreground">{`Back returns to ${name()}. Installing Morph0 with adb install -g skips all this.`}</Text>
        </View>
      </View>
    </SafeArea>
  );
}
