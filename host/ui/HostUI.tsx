// The Host UI's screens and how they connect: sign-in (first run, and whenever chat needs it), home
// (the Mini App launcher, which opens signed out too), and settings (sign out).
import type { AuthState, ProviderAuth } from "@morph0/contracts";
import type { Services } from "../services";
import { cleanup, signal } from "nsh";
import { createNavStack, NavPage, NavStack } from "nsh/base";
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

type Route = { name: "loading" } | { name: "signIn" } | { name: "home" } | { name: "settings" };

export function HostUI(props: { auth: ProviderAuth; shell: Shell; services: Services }) {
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

  const goHome = () => nav.setRoutes([{ name: "home" }]);
  const goSignIn = () => nav.setRoutes([{ name: "signIn" }]);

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
                <Home services={services} signedIn={() => session() === "signedIn"} onSignIn={goSignIn} onSettings={() => nav.push({ name: "settings" })} />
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
