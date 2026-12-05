// Small building blocks shared by the Host's screens. nsh/base controls carry no look of their own: the look
// is the theme's (host/theme.json) through these parts. Screens compose them; a colour or font a screen
// needs goes in the theme, not inline.
import { keyboardFrame, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button } from "nsh/base";
import { Icon } from "./icons";
import type { IconName } from "./icons";

// ---------------------------------------------------------------------------------------------------------
// The button surface is compact. The outer button supplies the 48dp tap target.

export const BUTTON_TEXT = "text-center font-body text-label font-medium tracking-button";

type ActionProps = {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
};

export function PrimaryButton(props: ActionProps & { brand?: boolean; icon?: IconName }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      disabled={props.disabled}
      class={`min-h-12 justify-center active:opacity-85 disabled:opacity-40 ${props.class ?? ""}`}
    >
      <View class={`min-h-10 flex-row items-center justify-center gap-2 rounded-control px-3 py-2 ${props.brand ? "bg-brand" : "bg-primary"}`}>
        <If when={props.icon}>
          {(icon) => <Icon name={icon()} size={16} class={props.brand ? "tint-brand-foreground" : "tint-primary-foreground"} />}
        </If>
        <Text class={`${BUTTON_TEXT} shrink ${props.brand ? "text-brand-foreground" : "text-primary-foreground"}`}>{props.label}</Text>
      </View>
    </Button>
  );
}

export function QuietButton(props: ActionProps & { plain?: boolean; destructive?: boolean }) {
  const fill = () => {
    if (props.destructive) return props.plain ? "group-active:bg-destructive/10" : "bg-destructive/10 group-active:bg-destructive/20";
    return props.plain ? "group-active:bg-soft" : "bg-soft group-active:bg-foreground/10";
  };
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      disabled={props.disabled}
      class={`group min-h-12 justify-center disabled:opacity-40 ${props.class ?? ""}`}
    >
      <View class={`min-h-9 items-center justify-center rounded-control px-3 py-2 ${fill()}`}>
        <Text class={`${BUTTON_TEXT} ${props.destructive ? "text-destructive" : "text-foreground"}`}>{props.label}</Text>
      </View>
    </Button>
  );
}

export function IconButton(props: { label: string; icon: IconName; onPress: () => void; testID?: string }) {
  return (
    <Button testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress} class="group size-12 items-center justify-center">
      <View class="size-8 items-center justify-center rounded-control group-active:bg-soft">
        <Icon name={props.icon} />
      </View>
    </Button>
  );
}

// ---------------------------------------------------------------------------------------------------------
// Layout

/** The keyboard and bottom system bar occupy the same edge. Reserve just the overlapping inset. */
export function bottomInset(avoidKeyboard = false) {
  return avoidKeyboard && keyboardFrame().height > 0
    ? "pb-[env(keyboard-inset-height)]"
    : "pb-[env(safe-area-inset-bottom)]";
}

/** A screen's content inside the safe area (targetSdk 36 is edge-to-edge), on the canvas. */
export function SafeArea(props: { children?: JSX.Element; top?: boolean; avoidKeyboard?: boolean; class?: string }) {
  return (
    <View
      class={`flex-1 bg-background pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] ${bottomInset(props.avoidKeyboard)} ${props.top === false ? "" : "pt-[env(safe-area-inset-top)]"} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

/** A 1pt rule in the border colour: hairlines are the structure. `vertical` for a column divider. */
export function Hairline(props: { vertical?: boolean; class?: string }) {
  return <View class={`${props.vertical ? "w-px self-stretch" : "h-px w-full"} bg-border ${props.class ?? ""}`} />;
}

/** A warm card: surface fill, hairline border, 8pt corners, 12pt padding. `onPress` makes it pressable. */
export function Card(props: { children?: JSX.Element; class?: string; testID?: string; accessibilityLabel?: string; onPress?: () => void; onLongPress?: () => void }) {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      class={`rounded-card border border-border bg-card p-3 ${props.onPress || props.onLongPress ? "active:opacity-80" : ""} ${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

/** A square warm band or tile (0 corners, surface fill): sections, list groups, footers. */
export function Surface(props: { children?: JSX.Element; class?: string; testID?: string }) {
  return (
    <View testID={props.testID} class={`bg-surface ${props.class ?? ""}`}>
      {props.children}
    </View>
  );
}

/** Decorative: the four brand colours as adjoining stripes (#ff5229, #ff8204, #e51300, #c4001d). */
export function BrandBand() {
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" class="h-[3px] flex-row">
      <View class="flex-1 bg-brand" />
      <View class="flex-1 bg-brand-orange" />
      <View class="flex-1 bg-brand-red" />
      <View class="flex-1 bg-brand-crimson" />
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------
// Type

/** An editorial page heading: Inter 500, 24 on 30. */
export function Headline(props: { children?: JSX.Element; class?: string; testID?: string }) {
  return (
    <Text testID={props.testID} class={`font-body text-headline font-medium tracking-display text-foreground ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}

/** An 18pt title or a 16pt card heading. */
export function Title(props: { children?: JSX.Element; class?: string; testID?: string; small?: boolean }) {
  return (
    <Text testID={props.testID} class={`font-body font-medium tracking-display text-foreground ${props.small ? "text-card-title" : "text-title"} ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}

/** A small label over a group: Inter 12, medium, muted. Write the text in the case you want shown. */
export function SectionLabel(props: { children?: JSX.Element; class?: string; testID?: string }) {
  return (
    <Text testID={props.testID} class={`font-body text-caption font-medium tracking-wide text-muted-foreground ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}

// ---------------------------------------------------------------------------------------------------------
// App icon and version badges

const TILE = {
  xs: { box: "size-8 rounded-control", emoji: "text-[17px]" },
  sm: { box: "size-9 rounded-control", emoji: "text-[22px]" },
  md: { box: "size-14 rounded-app", emoji: "text-[28px]" },
  lg: { box: "size-22 rounded-app", emoji: "text-[44px]" },
} as const;

/** A Mini App's icon: its emoji on its colour. xs 32, sm 36, md 56 (launcher), lg 88. Falls back to the muted fill. */
export function AppIconTile(props: { emoji: string; color?: string | null; size?: "xs" | "sm" | "md" | "lg"; class?: string; testID?: string }) {
  const t = () => TILE[props.size ?? "md"];
  return (
    <View
      testID={props.testID}
      class={`items-center justify-center bg-muted ${t().box} ${props.class ?? ""}`}
      style={props.color ? { backgroundColor: props.color } : undefined}
    >
      <Text class={t().emoji}>{props.emoji}</Text>
    </View>
  );
}

/** The Draft label: "Draft", or "Draft pending" when a Stable exists. Brand-orange family, legible. */
export function DraftBadge(props: { pending?: boolean; label?: string; testID?: string; class?: string }) {
  return (
    <View class={`self-start rounded-badge border border-draft-border bg-draft-surface px-1.5 py-0.5 ${props.class ?? ""}`}>
      <Text testID={props.testID} class="font-body text-badge font-medium text-draft-foreground">
        {props.label ?? (props.pending ? "Draft pending" : "Draft")}
      </Text>
    </View>
  );
}

/** Which version runs: "Draft" (DraftBadge's look) or "Stable" (neutral). `testID` goes on the text. */
export function VersionBadge(props: { version: "draft" | "stable"; testID?: string; class?: string }) {
  return (
    <If
      when={props.version === "draft"}
      else={
        <View class={`self-start rounded-badge border border-border bg-muted px-1.5 py-0.5 ${props.class ?? ""}`}>
          <Text testID={props.testID} class="font-body text-badge font-medium text-stable">Stable</Text>
        </View>
      }
    >
      <DraftBadge testID={props.testID} class={props.class} />
    </If>
  );
}

// ---------------------------------------------------------------------------------------------------------
// Sheet chrome: pass these to nsh/base `Sheet` (popupClass, backdropClass, grabberClass).

/** A bottom sheet's popup: small top corners, canvas fill. Add `max-h-[85%]` etc. after it. */
export const SHEET_POPUP = "rounded-t-sheet bg-background";
/** A side drawer's popup (`side="left"`): square, canvas fill, hairline edge. */
export const DRAWER_POPUP = "h-full w-[85%] border-r border-border bg-background";
/** Every sheet's and drawer's backdrop. */
export const SHEET_BACKDROP = "bg-scrim";
/** The sheet's grabber (with `grabber`). */
export const SHEET_GRABBER = "mt-2 h-1 w-9 self-center rounded-full bg-border";
