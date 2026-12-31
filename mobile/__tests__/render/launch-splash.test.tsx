/** The splash at launch (src/app/_layout.tsx): it goes only once the screen the person will stay on is there. */
import * as SplashScreen from "expo-splash-screen";
import { act, waitFor } from "@testing-library/react-native";
import { supabase } from "~/lib/supabase";
import { captureConsole, releaseConsole, renderRoute } from "./harness";
import { routerState } from "./router-state";
import { session } from "./session";

const auth = supabase.auth as unknown as Record<string, jest.Mock>;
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
  await waitFor(() => expect(hide).toHaveBeenCalledTimes(1));
});

test("signed in, it goes as soon as the session and theme are read", async () => {
  await renderRoute(Root, { segments: ["(tabs)"], pathname: "/" });
  await waitFor(() => expect(hide).toHaveBeenCalledTimes(1));
});
