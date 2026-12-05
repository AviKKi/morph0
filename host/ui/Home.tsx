import { Keyboard, Scroll, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Button } from "nsh/base";
import type { Services } from "../services";
import { Launcher } from "./Launcher";
import { Icon } from "./icons";
import type { IconName } from "./icons";
import { Hairline, Headline, SafeArea } from "./parts";

export type HomePage = "chats" | "apps" | "activity" | "discover";
type Tab = Exclude<HomePage, "discover">;

const TABS: ReadonlyArray<{ page: Tab; label: string; icon: IconName }> = [
  { page: "chats", label: "Chats", icon: "chat" },
  { page: "apps", label: "Apps", icon: "grid" },
  { page: "activity", label: "Activity", icon: "activity" },
];

export function Home(props: {
  services: Services;
  page: HomePage;
  onSelect: (page: HomePage) => void;
  onSettings: () => void;
  onCreate: () => void;
  chat: JSX.Element;
  working?: boolean;
}) {
  const tab = () => props.page === "discover" ? "apps" : props.page;
  return (
    <SafeArea avoidKeyboard={props.page === "chats"}>
      <View class={`flex-1 ${props.page === "chats" ? "" : "hidden"}`}>
        {props.chat}
      </View>
      <If when={props.page !== "chats"}>
        <View class="flex-1">
          <View class="h-14 flex-row items-center justify-between px-4">
            <View class="flex-row items-center gap-2">
              <If when={props.page === "discover"}>
                <Button accessibilityLabel="Back to Apps" onPress={() => props.onSelect("apps")} class="size-12 items-center justify-center rounded-md active:bg-soft">
                  <Icon name="left" />
                </Button>
              </If>
              <Text class="font-display text-title font-medium tracking-display text-foreground">Morph0</Text>
            </View>
            <Button testID="settings" accessibilityLabel="Settings" onPress={props.onSettings} class="size-12 items-center justify-center rounded-md active:bg-soft">
              <Icon name="settings" size={21} />
            </Button>
          </View>
          <Hairline />
          <If when={props.page === "activity"} else={
            <Scroll class="flex-1" contentClass="gap-4 px-4 pt-5 pb-8">
              <View class="min-h-12 flex-row items-center justify-between gap-2">
                <Headline>{props.page === "discover" ? "Discover" : "Your apps"}</Headline>
                <If when={props.page === "apps"}>
                  <Button testID="discover-apps" onPress={() => props.onSelect("discover")} class="min-h-12 flex-row items-center gap-2 rounded-md px-3 active:bg-soft">
                    <Icon name="spark" size={16} />
                    <Text class="font-display text-button font-medium tracking-button text-foreground">Examples</Text>
                  </Button>
                </If>
              </View>
              <Launcher services={props.services} discover={props.page === "discover"} onCreate={props.onCreate} />
            </Scroll>
          }>
            <View testID="activity-page" class="flex-1 gap-4 px-4 pt-5">
              <Headline>Activity</Headline>
              <View class="gap-3 border-y border-border bg-surface p-4">
                <Icon name="activity" size={24} class="tint-muted-foreground" />
                <Text class="text-body text-muted-foreground">Builds and updates will appear here.</Text>
              </View>
            </View>
          </If>
        </View>
      </If>
      <BottomBar tab={tab()} onSelect={(next) => {
        if (props.page === "chats" && next !== "chats") Keyboard.dismiss();
        props.onSelect(next);
      }} working={props.working} />
    </SafeArea>
  );
}

function BottomBar(props: { tab: Tab; onSelect: (tab: Tab) => void; working?: boolean }) {
  const width = signal(0);
  const tabWidth = () => width() / TABS.length;
  const selectedIndex = () => TABS.findIndex(({ page }) => page === props.tab);
  return (
    <View class="border-t border-border bg-surface px-3 py-1.5">
      <View class="flex-row" onLayout={(e) => width.set(e.bounds.size.width)}>
        <View
          class="absolute bottom-0 top-0 items-stretch px-1 transition-transform duration-200 ease-out motion-reduce:transition-none"
          style={{ width: tabWidth(), transform: [{ translateX: tabWidth() * selectedIndex() }], pointerEvents: "none" }}
        >
          <View class="flex-1 items-center rounded-md bg-soft">
            <View class="h-0.5 w-8 bg-brand" />
          </View>
        </View>
        {TABS.map(({ page, label, icon }) => (
          <View
            testID={`nav-${page}`}
            accessibilityLabel={label}
            accessibilityState={{ selected: props.tab === page, busy: page === "chats" && props.working }}
            onPress={() => props.onSelect(page)}
            class="h-14 flex-1 items-center justify-center gap-1 rounded-md active:opacity-65"
          >
            <View class="items-center">
              <Icon name={icon} size={20} class={props.tab === page ? "tint-foreground" : "tint-muted-foreground"} />
              <If when={page === "chats" && props.working}>
                <View class="absolute -right-3 top-0 flex-row animate-pulse motion-reduce:animate-none">
                  <View class="size-1 bg-brand-orange" />
                  <View class="size-1 bg-brand" />
                  <View class="size-1 bg-brand-red" />
                </View>
              </If>
            </View>
            <Text class={`font-display text-sm font-medium ${props.tab === page ? "text-foreground" : "text-muted-foreground"}`}>{label}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}
