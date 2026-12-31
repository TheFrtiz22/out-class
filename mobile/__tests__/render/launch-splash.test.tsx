/** The splash at launch (src/app/_layout.tsx): it goes only once the screen the person will stay on is there. */
import * as SplashScreen from "expo-splash-screen";
import { act, waitFor } from "@testing-library/react-native";
import { supabase } from "~/lib/supabase";
import { captureConsole, releaseConsole, renderRoute } from "./harness";
import { routerState } from "./router-state";
import { session } from "./session";

const auth = supabase.auth as unknown as Record<string, jest.Mock>;
type Listeners = { transitionEnd: (event: { data: { closing: boolean } }) => void };
const hide = SplashScreen.hideAsync as jest.Mock;
const Root = () => { const { Navigation } = require("~/app/_layout"); return <Navigation />; };

beforeEach(() => { captureConsole(); hide.mockClear(); });
afterEach(() => { auth.getSession.mockImplementation(() => Promise.resolve({ data: { session }, error: null })); releaseConsole(); });

test("signed out, it covers Home until sign-in has taken its place", async () => {
  auth.getSession.mockImplementation(() => Promise.resolve({ data: { session: null }, error: null }));
  const view = await renderRoute(Root, { segments: ["(tabs)"], pathname: "/" });
  await waitFor(() => expect(routerState.router.replace).toHaveBeenCalledWith("/sign-in"));
  expect(hide).not.toHaveBeenCalled();
  routerState.segments = ["sign-in"]; routerState.pathname = "/sign-in";
  // Any update of the root re-reads the route, as the real router's change does.
  await act(async () => { view.client.setQueryData(["me", null], null); });
  // The route has changed, but the phone hasn't put the screen up yet. Home's own events don't count.
  const appear = (name: string, closing = false) => act(async () => {
    (routerState.stackProps.screenListeners as (props: unknown) => Listeners)({ route: { name } }).transitionEnd({ data: { closing } });
  });
  await appear("(tabs)", true);
  await appear("(tabs)");
  expect(hide).not.toHaveBeenCalled();
  await appear("sign-in");
  expect(hide).toHaveBeenCalledTimes(1);
  expect(routerState.stackProps.screenListeners).toBeUndefined();
});

test("a sign-in screen that never says it is up holds the splash only a moment", async () => {
  auth.getSession.mockImplementation(() => Promise.resolve({ data: { session: null }, error: null }));
  await renderRoute(Root, { segments: ["sign-in"], pathname: "/sign-in" });
  await waitFor(() => expect(hide).toHaveBeenCalledTimes(1), { timeout: 2000 });
});

test("signed in, it goes as soon as the session and theme are read", async () => {
  await renderRoute(Root, { segments: ["(tabs)"], pathname: "/" });
  await waitFor(() => expect(hide).toHaveBeenCalledTimes(1));
});
