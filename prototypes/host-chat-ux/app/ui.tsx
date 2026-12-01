// PROTOTYPE (issue #9): tiny shared look (icons, buttons, chips). Not a design system.
import { Image, type JSX, Text, View } from "nsh";

const P: Record<string, string> = {
  menu: "M4 7h16M4 12h16M4 17h10",
  plus: "M12 5v14M5 12h14",
  edit: "M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4",
  send: "M12 19V5M6 11l6-6 6 6",
  stop: "M7 7h10v10H7z",
  down: "M6 9l6 6 6-6",
  right: "M9 6l6 6-6 6",
  back: "M15 6l-6 6 6 6",
  x: "M6 6l12 12M18 6L6 18",
  check: "M5 12.5l4.5 4.5L19 7",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  chat: "M4 5h16v11H9l-5 4z",
  gear: "M12 9a3 3 0 100 6 3 3 0 000-6zM12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9L7 7M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1",
  history: "M4 12a8 8 0 108-8 8 8 0 00-6.3 3M4 4v4h4M12 8v4l3 2",
  more: "M6 12h.01M12 12h.01M18 12h.01",
  copy: "M8 8h11v11H8zM5 16V5h11",
  retry: "M20 12a8 8 0 11-2.3-5.7M20 4v5h-5",
  tool: "M14 6a4 4 0 00-5 5l-5 5 3 3 5-5a4 4 0 005-5l-3 3-3-3z",
  file: "M6 3h8l4 4v14H6zM14 3v4h4",
  spark: "M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z",
  alert: "M12 4l9 16H3zM12 10v4M12 17h.01",
  shield: "M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z",
  split: "M4 4h16v16H4zM4 12h16",
  swap: "M7 7h13l-3-3M17 17H4l3 3",
  trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
  user: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21a8 8 0 0116 0",
  open: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  play: "M8 5l11 7-11 7z",
  search: "M11 18a7 7 0 100-14 7 7 0 000 14zM20 20l-4-4",
  dot: "M12 11a1 1 0 100 2 1 1 0 000-2z",
};
export type IconName = keyof typeof P;

const svg = (d: string, w: number) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="${d}" fill="none" stroke="#000" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/></svg>`)}`;

export function Icon(props: { name: IconName; size?: number; tint?: string; weight?: number }) {
  return <Image src={svg(P[props.name], props.weight ?? 2)} style={{ pointerEvents: "none", width: props.size ?? 20, height: props.size ?? 20, tintColor: props.tint ?? "#111827" }} />;
}

export const C = {
  fg: "#0f172a",
  muted: "#64748b",
  faint: "#94a3b8",
  line: "#e2e8f0",
  soft: "#f1f5f9",
  bg: "#ffffff",
  accent: "#111827",
  draft: "#d97706",
  draftBg: "#fef3c7",
  ok: "#16a34a",
  okBg: "#dcfce7",
  bad: "#dc2626",
  badBg: "#fee2e2",
  blue: "#2563eb",
};

export function IconBtn(props: { name: IconName; onPress?: () => void; tint?: string; size?: number; label: string; bg?: string }) {
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      hitSlop={6}
      style={{ width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center", backgroundColor: props.bg ?? "transparent" }}
      activeStyle={{ backgroundColor: C.soft }}
    >
      <Icon name={props.name} tint={props.tint ?? C.fg} size={props.size ?? 22} />
    </View>
  );
}

export function Btn(props: { label: string; onPress?: () => void; kind?: "primary" | "secondary" | "danger" | "ghost" | "draft"; icon?: IconName; small?: boolean; grow?: boolean }) {
  const k = () => props.kind ?? "primary";
  const bg = () => ({ primary: C.accent, secondary: C.soft, danger: C.badBg, ghost: "transparent", draft: C.draft })[k()];
  const fg = () => ({ primary: "#fff", secondary: C.fg, danger: C.bad, ghost: C.fg, draft: "#fff" })[k()];
  return (
    <View
      role="button"
      onPress={props.onPress}
      activeStyle={{ opacity: 0.8 }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        height: props.small ? 34 : 44,
        paddingHorizontal: props.small ? 12 : 18,
        borderRadius: 22,
        backgroundColor: bg(),
        flexGrow: props.grow ? 1 : 0,
        flexShrink: props.grow ? 1 : 0,
        flexBasis: props.grow ? 0 : "auto",
      }}
    >
      {props.icon ? <Icon name={props.icon} tint={fg()} size={props.small ? 16 : 18} /> : null}
      <Text style={{ color: fg(), fontSize: props.small ? 13 : 15, fontWeight: "600" }}>{props.label}</Text>
    </View>
  );
}

export function Badge(props: { label: string; tone: "draft" | "stable" | "bad" | "muted" }) {
  const c = () => ({ draft: [C.draftBg, C.draft], stable: [C.okBg, C.ok], bad: [C.badBg, C.bad], muted: [C.soft, C.muted] })[props.tone];
  return (
    <View style={{ paddingHorizontal: 8, height: 20, borderRadius: 10, justifyContent: "center", backgroundColor: c()[0] }}>
      <Text style={{ fontSize: 11, fontWeight: "700", color: c()[1], letterSpacing: 0.4 }}>{props.label}</Text>
    </View>
  );
}

export function AppGlyph(props: { glyph: string; color: string; size?: number; radius?: number }) {
  const s = () => props.size ?? 48;
  return (
    <View style={{ width: s(), height: s(), borderRadius: props.radius ?? s() * 0.28, backgroundColor: props.color, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: "#fff", fontSize: s() * 0.45, fontWeight: "700" }}>{props.glyph}</Text>
    </View>
  );
}

export function Row(props: { children?: JSX.Element; onPress?: () => void; onLongPress?: () => void; selected?: boolean; pad?: number }) {
  return (
    <View
      role={props.onPress ? "button" : undefined}
      onPress={props.onPress}
      onLongPress={props.onLongPress}
      activeStyle={{ backgroundColor: C.soft }}
      style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: props.pad ?? 16, minHeight: 48, paddingVertical: 8, backgroundColor: props.selected ? C.soft : "transparent", borderRadius: 12 }}
    >
      {props.children}
    </View>
  );
}

export function SectionLabel(props: { text: string }) {
  return <Text style={{ fontSize: 12, fontWeight: "600", color: C.muted, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 4, letterSpacing: 0.3 }}>{props.text}</Text>;
}
