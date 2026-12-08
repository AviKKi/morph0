// The Host UI's screens and how they connect: sign-in (first run, and whenever chat needs it), home
// (the Mini App launcher, which opens signed out too), settings (sign out), and the crash screen over a
// Mini App that crashed, the consent dialog a Mini App's first use of a Capability waits on (#33), and
// the SMS onboarding when Android refuses a Mini App's sms.read (#35).
import type { AuthState, CrashReport, ProviderAuth } from "@morph0/contracts";
import type { Services } from "../services";
import { cleanup, colorScheme, signal, token, View } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
import { Conversation } from "./Chat";
import type { MiniAppActions } from "./Chat";
import { createChats } from "./chat-state";
import type { AgentDeps } from "./chat-state";
import { ConversationDrawer } from "./Conversations";
import { CapabilitySettings } from "./CapabilitySettings";
import { ConsentScreen } from "./ConsentScreen";
import type { ConsentRequest } from "../services";
import { CrashScreen, startDraftForFix } from "./CrashScreen";
import { confirmDiscard } from "./draft-dialogs";
import { DraftStrip } from "./DraftStrip";
import { Home } from "./Home";
import type { HomePage } from "./Home";
import { Headline, PrimaryButton } from "./parts";
import { Settings } from "./Settings";
import { SmsOnboarding } from "./SmsOnboarding";
import { SignIn } from "./SignIn";
import { createWorking } from "./working";

/** What the Host UI asks of the android-shell. */
export type Shell = {
  /** The shell's name and version (host.ping). */
  ping(): Promise<string>;
  /** Opens an https URL in a Custom Tab over the Host. */
  openCustomTab(url: string): Promise<void>;
  /** Starts (true) or stops (false) the "Morph0 is working…" foreground service (#26). */
  turnService?(running: boolean): Promise<void>;
  /** Opens Morph0's App info in Android's settings: the SMS onboarding's deep link (#35). */
  openAppInfo?(): Promise<void>;
};

/** Every page sits on the canvas. */
const PAGE = "flex-1 bg-background";

type Route = { name: "loading" } | { name: "signIn" } | { name: "home" } | { name: "settings" } | { name: "crash"; report: CrashReport; problem?: string }
  | { name: "consent"; request: ConsentRequest } | { name: "smsOnboarding"; app: string };

export function HostUI(props: { auth: ProviderAuth; shell: Shell; services: Services; agent: AgentDeps }) {
  const { auth, shell, services } = props;
  const session = signal<AuthState | null>(null);
  const shellName = signal<string | null>(null);
  const nav = createNavStack<Route>([{ name: "loading" }]);
  const homePage = signal<HomePage>("apps");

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

  // A Mini App crashed, or failed to build on open: the crash screen, over its hidden view (#29). A new
  // crash of the app already on it replaces the screen and hands its view over (no close).
  let handover: string | null = null;
  const crashed = (report: CrashReport, problem?: string) => {
    const top = nav.routes()[nav.routes().length - 1];
    const route: Route = { name: "crash", report, problem };
    if (top?.name === "crash" && top.report.app === report.app) {
      handover = report.app;
      nav.replace(route);
    } else nav.push(route);
  };
  cleanup(services.runtime.onCrash((report) => crashed(report)));
  /** The crash screen went (Back, or replaced): its hidden view closes unless a new screen took it. */
  const leftCrash = (app: string) => {
    if (handover === app) handover = null;
    else services.runtime.close(app).catch(() => {});
  };
  // "Ask Agent to fix" (#32): home, with a new Conversation for the app and the crash card in its composer.
  // Leaving the crash screen closes the crashed view; nothing is sent until the user sends it. A Stable
  // crash starts a Draft, where the fix goes.
  const askAgentToFix = (report: CrashReport) => {
    if (report.version === "stable") {
      startDraftForFix(services.apps, report.app).catch((e) => console.warn(`Couldn't start a Draft of ${report.app}: ${e instanceof Error ? e.message : String(e)}`));
    }
    goHome();
    chats.startNew({ app: report.app, crash: report });
    homePage.set("chats");
  };
  const restartAfterCrash = (route: Route & { name: "crash" }) => {
    nav.remove(route);
    services.runtime.restart(route.report.app).catch((e) => {
      crashed(route.report, `Couldn't restart: ${e instanceof Error ? e.message : String(e)}`);
    });
  };

  // A Mini App's call waits on the user's answer (#33): the dialog over whatever is shown.
  cleanup(services.consent.onRequest((request) => nav.push({ name: "consent", request })));
  // Android refused a Mini App's sms.read (#35): the restricted-settings onboarding, once per app at a time.
  cleanup(services.consent.onOsDenied(({ app, capability }) => {
    if (capability !== "sms.read") return;
    if (nav.routes().some((r) => r.name === "smsOnboarding" && r.app === app)) return;
    nav.push({ name: "smsOnboarding", app });
  }));

  const goHome = () => nav.setRoutes([{ name: "home" }]);
  const goSignIn = () => {
    homePage.set("apps");
    chats.clearSelection();
    nav.setRoutes([{ name: "signIn" }]);
  };

  // Conversations (#24): Create starts one, and the Chats tab resumes it.
  // A turn in flight keeps the shell's "Morph0 is working…" service on (#26).
  const working = createWorking(shell.turnService);
  const chats = createChats({ ...props.agent, conversations: services.conversations, working, attachments: services.attachments, artifacts: services.artifacts });
  const drawerOpen = signal(false);
  const selectHomePage = (page: HomePage) => {
    if (page === "chats" && session() === "signedIn" && !chats.current()) chats.startNew();
    homePage.set(page);
  };
  const newChat = () => {
    if (session() !== "signedIn") return goSignIn();
    chats.startNew();
    homePage.set("chats");
  };

  // Opening a preview returns the launcher to Apps underneath the Mini App's native view.
  const miniApps: MiniAppActions = {
    get: (app) => services.apps.get(app),
    preview: (app, version) => services.preview?.(app, version) ?? Promise.resolve(null),
    open: async (app) => {
      const version = (await services.apps.get(app)).hasDraft ? "draft" : "stable";
      homePage.set("apps");
      await services.runtime.open(app, version);
    },
    keep: (app) => services.view.keep(app),
    // Discard from the card asks first, as the Draft strip does (#31).
    discard: async (app) => {
      if (await confirmDiscard(await services.apps.get(app))) await services.view.discard(app);
    },
    changed: services.appsChanged,
  };
  // "Edit with chat" over a Mini App (#31): always a new Conversation about it (its view has closed).
  cleanup(
    services.view.onEditWithChat((app) => {
      chats.startNew({ app });
      homePage.set("chats");
    }),
  );

  // Status bar content follows the appearance: dark icons on the light canvas, light ones on the dark.
  const statusBar = () => ({ foreground: colorScheme() === "dark" ? ("light" as const) : ("dark" as const) });

  return (
    <NavStack state={nav} class={PAGE}>
      {(route) => {
        switch (route.name) {
          case "loading":
            return <NavPage headerVisible={false} statusBar={statusBar()} class={PAGE} />;
          case "signIn":
            return (
              <NavPage headerVisible={false} statusBar={statusBar()} class={PAGE}>
                <SignIn auth={auth} shell={shell} onSignedIn={goHome} onNotNow={goHome} />
              </NavPage>
            );
          case "home":
            return (
              <NavPage
                headerVisible={false}
                statusBar={statusBar()}
                popOnBack={homePage() === "apps"}
                onBackPress={() => homePage.set("apps")}
                class={PAGE}
              >
                <Home
                  services={services}
                  page={homePage()}
                  onSelect={selectHomePage}
                  onSettings={() => nav.push({ name: "settings" })}
                  onCreate={newChat}
                  working={working.running()}
                  chat={
                    <If when={chats.current() !== null} else={
                      <View class="flex-1 gap-4 px-4 pt-5">
                        <Headline>Chats</Headline>
                        <PrimaryButton label={session() === "signedIn" ? "New conversation" : "Sign in to chat"} onPress={newChat} />
                      </View>
                    }>
                      <Each of={chats.current() ? [chats.current()!] : []}>
                        {(chat) => (
                          <Conversation
                            chat={chat()}
                            embedded
                            onClose={() => homePage.set("apps")}
                            onHistory={() => drawerOpen.set(true)}
                            onSignInAgain={goSignIn}
                            onNewConversation={(app) => chats.startNew({ app })}
                            miniApps={miniApps}
                            artifacts={services.artifacts}
                          />
                        )}
                      </Each>
                    </If>
                  }
                />
                {/* Over the page, in the gap Kotlin leaves above a Mini App with a Draft (#31). */}
                <DraftStrip services={services} />
                <ConversationDrawer
                  conversations={services.conversations}
                  listApps={() => services.apps.list()}
                  appsChanged={services.appsChanged}
                  history={chats.history}
                  open={drawerOpen}
                  onClose={() => drawerOpen.set(false)}
                  current={() => chats.current()?.id() ?? null}
                  onOpen={async (id) => {
                    drawerOpen.set(false);
                    try {
                      await chats.resume(id);
                      homePage.set("chats");
                    } catch (e) {
                      console.warn(`Couldn't open Conversation ${id}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                  }}
                  onNew={() => {
                    drawerOpen.set(false);
                    newChat();
                  }}
                  onSettings={() => {
                    drawerOpen.set(false);
                    nav.push({ name: "settings" });
                  }}
                  onRenamed={(id, title) => chats.renamed(id, title)}
                  onDelete={(id) => chats.forget(id)}
                />
              </NavPage>
            );
          case "crash":
            return (
              <NavPage headerVisible={false} statusBar={statusBar()} class={PAGE}>
                <CrashScreen
                  services={services}
                  report={route.report}
                  problem={route.problem}
                  onRestart={() => restartAfterCrash(route)}
                  onAskAgent={() => askAgentToFix(route.report)}
                  onLeave={() => leftCrash(route.report.app)}
                />
              </NavPage>
            );
          case "consent":
            return (
              <NavPage headerVisible={false} statusBar={statusBar()} class={PAGE}>
                <ConsentScreen services={services} request={route.request} onDone={() => nav.remove(route)} />
              </NavPage>
            );
          case "smsOnboarding":
            return (
              <NavPage headerVisible={false} statusBar={statusBar()} class={PAGE}>
                <SmsOnboarding
                  services={services}
                  app={route.app}
                  onOpenAppInfo={() => {
                    nav.remove(route);
                    shell.openAppInfo?.().catch((e) => console.warn(`Couldn't open App info: ${e instanceof Error ? e.message : String(e)}`));
                  }}
                />
              </NavPage>
            );
          case "settings":
            return (
              <NavPage
                title="Settings"
                statusBar={statusBar()}
                headerStyle={{ backgroundColor: token("background"), color: token("foreground"), tintColor: token("foreground") }}
                class={PAGE}
              >
                <Settings
                  signedIn={() => session() === "signedIn"}
                  shellName={shellName}
                  onSignOut={async () => {
                    await auth.signOut();
                    goSignIn();
                  }}
                  onSignIn={goSignIn}
                >
                  <CapabilitySettings services={services} />
                </Settings>
              </NavPage>
            );
        }
      }}
    </NavStack>
  );
}
