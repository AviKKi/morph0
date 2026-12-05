// Small building blocks shared by the Host's screens. nsh/base controls carry no look of their own: the look
// is the theme's (host/theme.json) through these parts. Screens compose them; a colour or font a screen
// needs goes in the theme, not inline.
import { keyboardFrame, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button } from "nsh/base";

// ---------------------------------------------------------------------------------------------------------
// Buttons: 6pt corners (no pills), display face 14/20 at +0.02em.

/** The button label's type: Hanken Grotesk 500, 14 on 20, +0.28 tracking. */
export const BUTTON_TEXT = "text-center font-display text-button font-medium tracking-button";

/**
 * The main action: a near-black fill (light) / ink fill (dark). `size` "lg" is 48 high (default), "md" 40.
 * `brand` fills it with the brand orange-red and near-black text (never white on orange).
 */
export function PrimaryButton(props: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  size?: "md" | "lg";
  brand?: boolean;
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      disabled={props.disabled}
      class={`items-center justify-center rounded-md px-4 active:opacity-85 disabled:opacity-40 ${props.size === "md" ? "h-10" : "h-12"} ${props.brand ? "bg-brand" : "bg-primary"} ${props.class ?? ""}`}
    >
      <Text class={`${BUTTON_TEXT} ${props.brand ? "text-brand-foreground" : "text-primary-foreground"}`}>{props.label}</Text>
    </Button>
  );
}

/**
 * The secondary action: a soft 5% ink tint, same size and corners as PrimaryButton. `destructive` turns the
 * label and tint brand-red. `plain` drops the tint (a text button).
 */
export function QuietButton(props: {
  label: string;
  onPress: () => void;
  destructive?: boolean;
  disabled?: boolean;
  plain?: boolean;
  size?: "md" | "lg";
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
}) {
  const fill = props.plain ? (props.destructive ? "active:bg-destructive/10" : "active:bg-soft") : props.destructive ? "bg-destructive/10 active:bg-destructive/20" : "bg-soft active:bg-foreground/10";
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      disabled={props.disabled}
      class={`items-center justify-center rounded-md px-4 disabled:opacity-40 ${props.size === "md" ? "h-10" : "h-12"} ${fill} ${props.class ?? ""}`}
    >
      <Text class={`${BUTTON_TEXT} ${props.destructive ? "text-destructive" : "text-foreground"}`}>{props.label}</Text>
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

/** A warm card: surface fill, hairline border, 8pt corners, 16pt padding. `onPress` makes it pressable. */
export function Card(props: { children?: JSX.Element; class?: string; testID?: string; accessibilityLabel?: string; onPress?: () => void; onLongPress?: () => void }) {
  return (
    <View
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      class={`rounded-lg border border-border bg-card p-4 ${props.onPress || props.onLongPress ? "active:opacity-80" : ""} ${props.class ?? ""}`}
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
export function BrandBand(props: { height?: number; vertical?: boolean; class?: string }) {
  const h = props.height ?? 4;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      class={`${props.vertical ? "flex-col" : "flex-row"} ${props.class ?? ""}`}
      style={props.vertical ? { width: h } : { height: h }}
    >
      <View class="flex-1 bg-brand" />
      <View class="flex-1 bg-brand-orange" />
      <View class="flex-1 bg-brand-red" />
      <View class="flex-1 bg-brand-crimson" />
    </View>
  );
}

// ---------------------------------------------------------------------------------------------------------
// Type

/** Display face for a screen's headline: Hanken Grotesk 500, 28 on 40, tight. */
export function Headline(props: { children?: JSX.Element; class?: string; testID?: string }) {
  return (
    <Text testID={props.testID} class={`font-display text-headline font-medium tracking-display text-foreground ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}

/** Display face for a title: Hanken Grotesk 500, 24 on 28, tight. `small` is 18 (sheet and card titles). */
export function Title(props: { children?: JSX.Element; class?: string; testID?: string; small?: boolean }) {
  return (
    <Text testID={props.testID} class={`font-display font-medium tracking-display text-foreground ${props.small ? "text-lg" : "text-title"} ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}

/** A small label over a group: display face 12, medium, muted. Write the text in the case you want shown. */
export function SectionLabel(props: { children?: JSX.Element; class?: string; testID?: string }) {
  return (
    <Text testID={props.testID} class={`font-display text-xs font-medium tracking-wide text-muted-foreground ${props.class ?? ""}`}>
      {props.children}
    </Text>
  );
}

// ---------------------------------------------------------------------------------------------------------
// App icon and version badges

const TILE = {
  xs: { box: "size-8 rounded-md", emoji: "text-[17px]" },
  sm: { box: "size-11 rounded-md", emoji: "text-[22px]" },
  md: { box: "size-16 rounded-lg", emoji: "text-[32px]" },
  lg: { box: "size-22 rounded-lg", emoji: "text-[44px]" },
} as const;

/** A Mini App's icon: its emoji on its colour. xs 32, sm 44, md 64 (launcher), lg 88. Falls back to the muted fill. */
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
    <View class={`self-start rounded-sm border border-draft-border bg-draft-surface px-1.5 py-0.5 ${props.class ?? ""}`}>
      <Text testID={props.testID} class="font-display text-[11px] font-semibold text-draft-foreground">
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
        <View class={`self-start rounded-sm border border-border bg-muted px-1.5 py-0.5 ${props.class ?? ""}`}>
          <Text testID={props.testID} class="font-display text-[11px] font-semibold text-stable">Stable</Text>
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
export const SHEET_POPUP = "rounded-t-xl bg-background";
/** A side drawer's popup (`side="left"`): square, canvas fill, hairline edge. */
export const DRAWER_POPUP = "h-full w-[85%] border-r border-border bg-background";
/** Every sheet's and drawer's backdrop. */
export const SHEET_BACKDROP = "bg-scrim";
/** The sheet's grabber (with `grabber`). */
export const SHEET_GRABBER = "mt-2 h-1 w-9 self-center rounded-full bg-border";
