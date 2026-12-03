// The SMS onboarding (#35): Android refused a Mini App's sms.read (`bridge.osDenied`). On Android 15+ a
// Host installed from a file or a browser can't get READ_SMS until the user turns on "Allow restricted
// settings" in its App info; after a "Don't allow", Android stops asking too. Either way the way through
// is App info, which "Open App info" deep-links to (`shell.openAppInfo`). Back leaves it.
//
// Kotlin steps the Mini App aside while it's up, and brings it back when App info opens or on Back.
import { signal, Text, View } from "nsh";
import type { Services } from "../services";
import { PrimaryButton, SafeArea } from "./parts";

const STEPS = [
  "Tap Open App info below.",
  "If Android blocked SMS access: tap ⋮ at the top right, then Allow restricted settings, and confirm. Don't see it? Skip this step.",
  "Tap Permissions → SMS → Allow.",
  "Come back and try again.",
];

export function SmsOnboarding(props: { services: Services; app: string; onOpenAppInfo: () => void }) {
  const name = signal(props.app);
  const icon = signal({ emoji: "💬", color: "#64748b" });
  props.services.apps.get(props.app).then((app) => {
    name.set(app.name);
    icon.set(app.icon);
  }, () => {});

  return (
    <SafeArea>
      <View testID="sms-onboarding" class="flex-1 justify-center gap-5 px-6">
        <View class="items-center gap-3">
          <View class="size-16 items-center justify-center rounded-2xl" style={{ backgroundColor: icon().color }}>
            <Text class="text-3xl">{icon().emoji}</Text>
          </View>
          <Text testID="sms-onboarding-title" class="text-center text-xl font-semibold text-foreground">{`Let ${name()} read your SMS`}</Text>
          <Text class="text-center text-sm text-muted-foreground">
            {`You allowed ${name()} to read your SMS, but Android blocked it. On Android 15 and later, apps installed from a file or a browser need "Allow restricted settings" before they can read SMS.`}
          </Text>
        </View>
        <View class="gap-2">
          {STEPS.map((step, i) => (
            <View class="flex-row gap-3">
              <Text class="text-sm font-semibold text-foreground">{`${i + 1}.`}</Text>
              <Text class="flex-1 text-sm text-foreground">{step}</Text>
            </View>
          ))}
        </View>
        <View class="gap-2">
          <PrimaryButton label="Open App info" onPress={props.onOpenAppInfo} />
          <Text class="text-center text-xs text-muted-foreground">{`Back returns to ${name()}. Installing Morph0 with adb install -g skips all this.`}</Text>
        </View>
      </View>
    </SafeArea>
  );
}
