/**
 * Two-step sign-in in the app: the code step after a password (src/app/two-step.tsx), the root
 * layout holding an enrolled account there until the server accepts a code, and turning it on and off
 * in Settings (src/app/settings/two-step.tsx). The server rules are tested in tests/mobile-two-step.test.cjs.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import * as Clipboard from "expo-clipboard";
import { Linking } from "react-native";
import TwoStepSettings from "~/app/settings/two-step";
import AccountSettings from "~/app/settings/account";
import TwoStepSignIn from "~/app/two-step";
import { ApiError } from "~/lib/api";
import { pendingLinkFor } from "~/lib/pending-link";
import { supabase } from "~/lib/supabase";
import { authenticatorLink, cleanCode, isTwoStepRequired, qrMarkup } from "~/lib/two-step";
import { apiState } from "./api-state";
import { captureConsole, loggedCrashes, releaseConsole, renderRoute } from "./harness";
import { routerState } from "./router-state";
import { session } from "./session";

const auth = supabase.auth as unknown as Record<string, jest.Mock>;
const issued = { accessToken: "aal2-access", refreshToken: "aal2-refresh", expiresAt: 4102444800 };
const SETUP = { factorId: "factor-new", qr: "data:image/svg+xml;utf-8,<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></svg>", secret: "JBSWY3DPEHPK3PXP", uri: "otpauth://totp/OutClass:student%40virginia.edu?secret=JBSWY3DPEHPK3PXP&issuer=OutClass" };
const calls = (operation: string) => apiState.calls.filter(call => call.operation === operation);

// The button treats taps closer than 450 ms as one, so each press here comes a moment after the last.
let clock = Date.now();
const press = async (testID: string) => { clock += 1000; jest.spyOn(Date, "now").mockReturnValue(clock); await act(async () => { await fireEvent.press(screen.getByTestId(testID)); }); };
const type = async (testID: string, text: string) => { await fireEvent.changeText(screen.getByTestId(testID), text); };

beforeEach(() => {
  captureConsole();
  for (const name of ["signOut", "setSession", "getSession"]) auth[name]?.mockClear?.();
  auth.setSession = jest.fn(async ({ access_token }: { access_token: string }) => ({ data: { session: { ...session, access_token } }, error: null }));
  jest.mocked(Linking.openURL).mockClear();
  jest.mocked(Clipboard.setStringAsync).mockClear();
});
afterEach(releaseConsole);

describe("pieces", () => {
  test("codes, the provider's QR and the authenticator link are taken only in their expected shapes", () => {
    expect(cleanCode(" 12 34-56 7")).toBe("123456");
    expect(qrMarkup(SETUP.qr)).toMatch(/^<svg/);
    expect(qrMarkup(`data:image/svg+xml,${encodeURIComponent("<svg></svg>")}`)).toBe("<svg></svg>");
    for (const bad of ["https://example.com/qr.png", "data:text/html,<svg></svg>", "data:image/svg+xml;utf-8,<script>1</script>"]) expect(qrMarkup(bad)).toBeNull();
    expect(authenticatorLink(SETUP.uri)).toBe(SETUP.uri);
    for (const bad of ["https://example.com/?secret=ABC", "otpauth://hotp/x?secret=ABC", "javascript:alert(1)//otpauth://totp/x?secret=ABC"]) expect(authenticatorLink(bad)).toBeNull();
    expect(isTwoStepRequired(new ApiError(401, "TWO_STEP_REQUIRED", "x"))).toBe(true);
    expect(isTwoStepRequired(new ApiError(401, "UNAUTHENTICATED", "x"))).toBe(false);
    expect(pendingLinkFor("/two-step", "two-step", {}, ["two-step"])).toBeNull();
  });
});

describe("the code step at sign-in", () => {
  test("a current code is sent once, and the verified session the server issued replaces this phone's", async () => {
    await renderRoute(TwoStepSignIn, { segments: ["two-step"], overrides: { "auth.twoStep": { session: issued } } });
    expect(screen.getByTestId("two-step-verify").props.accessibilityState?.disabled).toBe(true);
    await type("two-step-code", "12 3456");
    await press("two-step-verify");
    expect(calls("auth.twoStep")).toEqual([{ method: "POST", operation: "auth.twoStep", input: { action: "challenge", code: "123456" } }]);
    expect(auth.setSession).toHaveBeenCalledWith({ access_token: "aal2-access", refresh_token: "aal2-refresh" });
    expect(auth.signOut).not.toHaveBeenCalled();
    expect(screen.queryByTestId("two-step-error")).toBeNull();
    expect(loggedCrashes()).toEqual([]);
  });

  test("a wrong code says so, clears the field and can be tried again; a rate limit shows its words", async () => {
    let refusal = new ApiError(422, "CODE_REJECTED", "That code didn't work. Try the current one.");
    await renderRoute(TwoStepSignIn, { segments: ["two-step"], overrides: { "auth.twoStep": () => { throw refusal; } } });
    await type("two-step-code", "000000");
    await press("two-step-verify");
    expect(screen.getByTestId("two-step-error").props.children).toBe("That code didn't work. Try the current one.");
    expect(screen.getByTestId("two-step-code").props.value).toBe("");
    expect(auth.setSession).not.toHaveBeenCalled();
    refusal = new ApiError(429, "RATE_LIMITED", "Too many attempts. Try again in 15 minutes.");
    await type("two-step-code", "111111");
    await press("two-step-verify");
    expect(screen.getByTestId("two-step-error").props.children).toBe("Too many attempts. Try again in 15 minutes.");
    expect(calls("auth.twoStep")).toHaveLength(2);
  });

  test("a session issued for another account is never taken: this phone signs out instead", async () => {
    auth.setSession = jest.fn(async () => ({ data: { session: { ...session, user: { ...session.user, id: "someone-else" } } }, error: null }));
    await renderRoute(TwoStepSignIn, { segments: ["two-step"], overrides: { "auth.twoStep": { session: issued } } });
    await type("two-step-code", "123456");
    await press("two-step-verify");
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
  });

  test("signing out from the code step ends only this phone's session; recovery points to support", async () => {
    await renderRoute(TwoStepSignIn, { segments: ["two-step"] });
    expect(screen.queryByTestId("two-step-recovery")).toBeNull();
    await press("two-step-help");
    expect(screen.getByText(/can’t show backup codes/)).toBeTruthy();
    await press("two-step-support");
    expect(Linking.openURL).toHaveBeenCalledWith("mailto:hello@out-class.net");
    await press("two-step-sign-out");
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(calls("auth.twoStep")).toEqual([]);
  });
});

describe("the sign-in gate", () => {
  const RootLayout = () => { const { Navigation } = require("~/app/_layout"); return <Navigation />; };
  const twoStepRequired = () => { throw new ApiError(401, "TWO_STEP_REQUIRED", "Enter the code from your authenticator app to continue."); };

  test("an account whose code is pending goes to the code step from sign-in or from a link, and the link is kept", async () => {
    await renderRoute(RootLayout, { segments: ["q", "[code]"], pathname: "/q/abc123", params: { code: "abc123" }, overrides: { me: twoStepRequired } });
    await waitFor(() => expect(routerState.router.replace).toHaveBeenCalledWith("/two-step"));
    expect(routerState.router.replace).not.toHaveBeenCalledWith("/");
    expect(routerState.router.replace).not.toHaveBeenCalledWith("/complete-profile");
  });

  test("after the code, the link that opened the app is followed instead of Home", async () => {
    const view = await renderRoute(RootLayout, { segments: ["q", "[code]"], pathname: "/q/abc123", params: { code: "abc123" }, overrides: { me: twoStepRequired } });
    await waitFor(() => expect(routerState.router.replace).toHaveBeenCalledWith("/two-step"));
    // The code step is showing, and the server now accepts the session.
    routerState.segments = ["two-step"]; routerState.pathname = "/two-step"; routerState.params = {};
    delete apiState.overrides.me;
    await act(async () => { await view.client.refetchQueries({ queryKey: ["me", null] }); });
    await waitFor(() => expect(routerState.router.replace).toHaveBeenLastCalledWith("/q/abc123"));
  });

  test("once the account reads with the verified session, the code step gives way to Home", async () => {
    await renderRoute(RootLayout, { segments: ["two-step"], pathname: "/two-step" });
    await waitFor(() => expect(routerState.router.replace).toHaveBeenCalledWith("/"));
    expect(routerState.router.replace).not.toHaveBeenCalledWith("/two-step");
  });

  test("going offline on the code step keeps it rather than dropping into the tabs", async () => {
    await renderRoute(RootLayout, { segments: ["two-step"], pathname: "/two-step", overrides: { me: () => { throw new ApiError(0, "OFFLINE", "You're offline."); } } });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(routerState.router.replace).not.toHaveBeenCalled();
  });

  test("going offline there keeps it too when this phone has a saved copy of the account", async () => {
    const view = await renderRoute(RootLayout, { segments: ["two-step"], pathname: "/two-step", overrides: { me: twoStepRequired } });
    // The saved copy stays in the cache under the failed read.
    await act(async () => { view.client.getQueryCache().find({ queryKey: ["me", null] })!.setState({ data: { profile: { firstName: "Ada" }, memberships: [] }, error: new ApiError(0, "OFFLINE", "You're offline."), status: "error" }); });
    expect(routerState.router.replace).not.toHaveBeenCalled();
  });

  test("while the code is still pending the code step stays put", async () => {
    await renderRoute(RootLayout, { segments: ["two-step"], pathname: "/two-step", overrides: { me: twoStepRequired } });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(routerState.router.replace).not.toHaveBeenCalled();
  });
});

describe("Settings: turning two-step sign-in on and off", () => {
  const off = { available: true, pending: false, enabled: false, required: false, passwordAccount: true };

  test("Account & Security links to it only when the server offers it", async () => {
    await renderRoute(AccountSettings);
    await press("settings-two-step");
    expect(routerState.router.push).toHaveBeenCalledWith("/settings/two-step");
    releaseConsole(); captureConsole();
    await renderRoute(AccountSettings, { overrides: { "auth.twoStep.status": { ...off, available: false } } });
    expect(screen.queryByTestId("settings-two-step")).toBeNull();
  });

  test("a password account re-enters its password, adds OutClass to an authenticator and confirms a code", async () => {
    await renderRoute(TwoStepSettings, { overrides: { "auth.twoStep.status": off, "auth.twoStep": (input: unknown) => {
      const { action } = input as { action: string };
      return action === "enroll" ? { setup: SETUP } : { message: "Two-step sign-in is on.", session: issued };
    } } });
    expect(screen.getByTestId("two-step-state").props.children).toMatch(/^Off/);
    await press("two-step-turn-on");
    await type("two-step-password", "my current password");
    await press("two-step-continue");
    expect(calls("auth.twoStep")[0].input).toEqual({ action: "enroll", password: "my current password" });
    expect(screen.getByTestId("two-step-secret").props.children).toBe(SETUP.secret);
    expect(screen.getByTestId("two-step-qr")).toBeTruthy();
    await press("two-step-open-app");
    expect(Linking.openURL).toHaveBeenCalledWith(SETUP.uri);
    await press("two-step-copy");
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(SETUP.secret);
    await type("two-step-confirm-code", "654321");
    await press("two-step-confirm");
    expect(calls("auth.twoStep")[1].input).toEqual({ action: "confirm", factorId: "factor-new", code: "654321" });
    // Turning it on verifies a code, so this phone keeps working with the new verified session.
    expect(auth.setSession).toHaveBeenCalledWith({ access_token: "aal2-access", refresh_token: "aal2-refresh" });
    expect(screen.getByTestId("two-step-message").props.children).toBe("Two-step sign-in is on.");
    expect(screen.queryByTestId("two-step-setup")).toBeNull();
    expect(loggedCrashes()).toEqual([]);
  });

  test("cancel at any step sends nothing more; an expired set-up starts again", async () => {
    let expired = false;
    await renderRoute(TwoStepSettings, { overrides: { "auth.twoStep.status": off, "auth.twoStep": (input: unknown) => {
      if ((input as { action: string }).action === "enroll") return { setup: SETUP };
      expired = true; throw new ApiError(422, "SETUP_EXPIRED", "Set-up expired. Start again.");
    } } });
    await press("two-step-turn-on");
    await press("two-step-cancel");
    expect(screen.getByTestId("two-step-turn-on")).toBeTruthy();
    expect(calls("auth.twoStep")).toEqual([]);
    await press("two-step-turn-on");
    await type("two-step-password", "pw");
    await press("two-step-continue");
    await type("two-step-confirm-code", "123456");
    await press("two-step-confirm");
    expect(expired).toBe(true);
    expect(screen.getByTestId("two-step-settings-error").props.children).toBe("Set-up expired. Start again.");
    expect(screen.getByTestId("two-step-turn-on")).toBeTruthy();
  });

  test("a university sign-in account starts set-up without a password", async () => {
    await renderRoute(TwoStepSettings, { overrides: { "auth.twoStep.status": { ...off, passwordAccount: false }, "auth.twoStep": { setup: SETUP } } });
    await press("two-step-turn-on");
    expect(calls("auth.twoStep")[0].input).toEqual({ action: "enroll" });
    expect(screen.getByTestId("two-step-setup")).toBeTruthy();
  });

  test("turning off needs a current code; platform administrators keep theirs", async () => {
    await renderRoute(TwoStepSettings, { overrides: { "auth.twoStep": { message: "Two-step sign-in is off." } } });
    expect(screen.getByTestId("two-step-state").props.children).toMatch(/^On/);
    await press("two-step-turn-off");
    expect(screen.getByTestId("two-step-disable-confirm").props.accessibilityState?.disabled).toBe(true);
    await type("two-step-disable-code", "246810");
    await press("two-step-disable-confirm");
    expect(calls("auth.twoStep")[0].input).toEqual({ action: "disable", code: "246810" });
    expect(screen.getByTestId("two-step-message").props.children).toBe("Two-step sign-in is off.");
    releaseConsole(); captureConsole();
    await renderRoute(TwoStepSettings, { overrides: { "auth.twoStep.status": { ...off, enabled: true, required: true } } });
    expect(screen.getByTestId("two-step-required")).toBeTruthy();
    expect(screen.queryByTestId("two-step-turn-off")).toBeNull();
  });

  test("with the server flag off the screen says it isn't available and offers nothing", async () => {
    await renderRoute(TwoStepSettings, { overrides: { "auth.twoStep.status": { ...off, available: false } } });
    expect(screen.getByTestId("two-step-unavailable")).toBeTruthy();
    expect(screen.queryByTestId("two-step-turn-on")).toBeNull();
  });
});
