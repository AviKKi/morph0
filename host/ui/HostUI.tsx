// The Host UI's screens and how they connect: sign-in (first run, and whenever chat needs it), home
// (the Mini App launcher, which opens signed out too), settings (sign out), and the crash screen over a
// Mini App that crashed.
import type { AuthState, CrashReport, ProviderAuth } from "@morph0/contracts";
import type { Services } from "../services";
import { cleanup, signal } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import { AskBar, ChatCard } from "./Chat";
import { createChats } from "./chat-state";
import type { AgentDeps } from "./chat-state";
import { ConversationDrawer, HistoryButton } from "./Conversations";
import { CrashScreen } from "./CrashScreen";
import { Home } from "./Home";
import { Settings } from "./Settings";
import { SignIn } from "./SignIn";

/** What the Host UI asks of the android-shell. */
export type Shell = {
  /** The shell's name and version (host.ping). */
  ping(): Promise<string>;
  /** Opens an https URL in a Custom Tab over the Host. */
  openCustomTab(url: string): Promise<void>;
};

type Route = { name: "loading" } | { name: "signIn" } | { name: "home" } | { name: "settings" } | { name: "crash"; report: CrashReport };

export function HostUI(props: { auth: ProviderAuth; shell: Shell; services: Services; agent: AgentDeps }) {
  const { auth, shell, services } = props;
  const session = signal<AuthState | null>(null);
  const shellName = signal<string | null>(null);
  const nav = createNavStack<Route>([{ name: "loading" }]);

  shell.ping().then((name) => shellName.set(name), () => shellName.set("unreachable"));
  cleanup(auth.subscribe((state) => session.set(state)));
  auth.state().then(
    (state) => {
      session.set(state);
      nav.setRoutes([{ name: state === "signedIn" ? "home" : "signIn" }]);
    },
    () => {
      // The token store didn't answer: sign-in is the safe place to start.
      session.set("signedOut");
      nav.setRoutes([{ name: "signIn" }]);
    },
  );

  // A Mini App crashed, or failed to build on open: the crash screen, over its hidden view (#29).
  const crashed = (report: CrashReport) => {
    const top = nav.routes()[nav.routes().length - 1];
    if (top?.name === "crash" && top.report.app === report.app) nav.replace({ name: "crash", report });
    else nav.push({ name: "crash", report });
  };
  cleanup(services.runtime.onCrash(crashed));
  const restartAfterCrash = (route: Route & { name: "crash" }) => {
    nav.remove(route);
    services.runtime.restart(route.report.app).catch((e) => {
      const message = `Couldn't restart (${e instanceof Error ? e.message : String(e)}). ${route.report.error.message}`;
      crashed({ ...route.report, error: { ...route.report.error, message } });
    });
  };

  const goHome = () => nav.setRoutes([{ name: "home" }]);
  const goSignIn = () => nav.setRoutes([{ name: "signIn" }]);

  // Conversations (#24): saved as they go; home's composer starts a new one, the drawer resumes one.
  const chats = createChats({ ...props.agent, conversations: services.conversations });
  const chatOpen = signal(false);
  const drawerOpen = signal(false);

  return (
    <NavStack state={nav} class="flex-1 bg-background">
      {(route) => {
        switch (route.name) {
          case "loading":
            return <NavPage headerVisible={false} class="flex-1 bg-background" />;
          case "signIn":
            return (
              <NavPage headerVisible={false} class="flex-1 bg-background">
                <SignIn auth={auth} shell={shell} onSignedIn={goHome} onNotNow={goHome} />
              </NavPage>
            );
          case "home":
            return (
              <NavPage headerVisible={false} class="flex-1 bg-background">
                <Home
                  services={services}
                  signedIn={() => session() === "signedIn"}
                  onSignIn={goSignIn}
                  onSettings={() => nav.push({ name: "settings" })}
                  leading={<HistoryButton onPress={() => drawerOpen.set(true)} />}
                  composer={
                    <AskBar
                      onAsk={(text) => {
                        chats.start(text);
                        chatOpen.set(true);
                      }}
                      busy={() => false}
                      hasChat={() => (chats.current()?.rows().length ?? 0) > 0}
                      onOpenChat={() => chatOpen.set(true)}
                    />
                  }
                />
                {/* Keyed by the chat: another Conversation gets a card of its own. */}
                <Each of={chats.current() ? [chats.current()!] : []}>
                  {(chat) => (
                    <ChatCard
                      chat={chat()}
                      open={chatOpen}
                      onClose={() => chatOpen.set(false)}
                      onSignInAgain={() => {
                        chatOpen.set(false);
                        goSignIn();
                      }}
                    />
                  )}
                </Each>
                <ConversationDrawer
                  conversations={services.conversations}
                  open={drawerOpen}
                  onClose={() => drawerOpen.set(false)}
                  current={() => chats.current()?.id() ?? null}
                  onOpen={async (id) => {
                    drawerOpen.set(false);
                    try {
                      await chats.resume(id);
                      chatOpen.set(true);
                    } catch (e) {
                      console.warn(`Couldn't open Conversation ${id}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                  }}
                  onRenamed={(id, title) => chats.renamed(id, title)}
                  onDelete={(id) => {
                    if (chats.current()?.id() === id) chatOpen.set(false);
                    chats.forget(id);
                  }}
                />
              </NavPage>
            );
          case "crash":
            return (
              <NavPage headerVisible={false} class="flex-1 bg-background">
                <CrashScreen services={services} report={route.report} onRestart={() => restartAfterCrash(route)} />
              </NavPage>
            );
          case "settings":
            return (
              <NavPage title="Settings" class="flex-1 bg-background">
                <Settings
                  signedIn={() => session() === "signedIn"}
                  shellName={shellName}
                  onSignOut={async () => {
                    await auth.signOut();
                    goSignIn();
                  }}
                  onSignIn={goSignIn}
                />
              </NavPage>
            );
        }
      }}
    </NavStack>
  );
}
