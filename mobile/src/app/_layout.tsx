import { QueryClientProvider } from "@tanstack/react-query";
import { useFonts } from "expo-font";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider as NavigationTheme, useGlobalSearchParams, usePathname, useRouter, useSegments } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import * as Notifications from "expo-notifications";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { Component, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Appearance, Platform, Pressable, Text as NativeText, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { LaunchCurtain } from "~/components/launch-curtain";
import { AuthProvider, useAuth } from "~/lib/auth";
import { hideDevToolsButton } from "~/lib/dev-tools";
import { openRoute, resolveHref } from "~/lib/links";
import { pendingLinkFor } from "~/lib/pending-link";
import { isTwoStepRequired } from "~/lib/two-step";
// Also sets how a notification that arrives while the app is open is shown, so it runs at launch.
import "~/lib/push";
import { notificationPath } from "~/lib/push";
import { usePrefetchScreens } from "~/lib/prefetch";
import { createQueryClient, useApiQuery } from "~/lib/query";
import { reportError, startReporting } from "~/lib/report";
import { ThemeProvider, useTheme } from "~/lib/theme";
import type { Me } from "~/lib/types";

// First, so a failure anywhere in launch is reported (src/lib/report.ts; off when no DSN is configured).
startReporting();
SplashScreen.preventAutoHideAsync().catch(() => {});
hideDevToolsButton();

// Optional at runtime: a build made before the module was added simply has no shortcuts.
type QuickAction = { id: string; title: string; subtitle?: string; icon?: string; params?: { href?: string } };
type QuickActionsModule = { initial?: QuickAction; setItems(items: QuickAction[]): Promise<void>; addListener(listener: (action: QuickAction) => void): { remove(): void } };
const QuickActions: QuickActionsModule | null = (() => { try { return require("expo-quick-actions") as QuickActionsModule; } catch { return null; } })();

/** How long launch waits for fonts and the stored session before showing the app regardless. */
const LAUNCH_WAIT_MS = 6000;
const lightClock = Platform.OS === "ios" ? { statusBarStyle: "light" as const } : {};
/** How long launch waits for the first signed-out screen to say it is up. It normally does within a frame or two. */
const APPEAR_WAIT_MS = 500;

// The fallback's own colours (the light and dark canvas, ink and primary of lib/theme), so it draws even
// when the theme, fonts or any provider is what failed.
const FALLBACK = {
  light: { background: "#e8e5dc", title: "#232d4b", body: "#4c5661", button: "#232d4b", buttonText: "#ffffff" },
  dark: { background: "#121213", title: "#f4f2ec", body: "#b3b1ab", button: "#f4f2ec", buttonText: "#232d4b" },
};

/** The last line of defence: a calm screen and a way back, never a white screen. It depends on no provider. */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) {
    reportError(error, "render");
    // A failure before the first screen would otherwise leave the splash up for good.
    SplashScreen.hideAsync().catch(() => {});
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const palette = FALLBACK[Appearance.getColorScheme() === "dark" ? "dark" : "light"];
    return (
      <View accessibilityRole="alert" style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 12, backgroundColor: palette.background }}>
        <NativeText maxFontSizeMultiplier={1.6} style={{ fontSize: 26, lineHeight: 32, fontWeight: "600", textAlign: "center", color: palette.title }}>Something went wrong</NativeText>
        <NativeText maxFontSizeMultiplier={2} style={{ fontSize: 15, lineHeight: 21, textAlign: "center", color: palette.body }}>Anything you already saved is safe. Try again, or close and reopen the app.</NativeText>
        <Pressable accessibilityRole="button" accessibilityLabel="Try again" onPress={() => this.setState({ failed: false })}
          style={({ pressed }) => ({ marginTop: 8, minHeight: 48, minWidth: 140, paddingHorizontal: 22, borderRadius: 999, alignItems: "center", justifyContent: "center", backgroundColor: palette.button, opacity: pressed ? 0.85 : 1 })}>
          <NativeText maxFontSizeMultiplier={1.6} style={{ fontSize: 16, fontWeight: "600", color: palette.buttonText }}>Try again</NativeText>
        </Pressable>
      </View>
    );
  }
}

/** Exported for the gate tests (__tests__/render/two-step.test.tsx); the app renders it only below. */
export function Navigation() {
  const { session } = useAuth();
  const { colors, dark, loaded: themeLoaded } = useTheme();
  const segments = useSegments();
  const pathname = usePathname();
  const searchParams = useGlobalSearchParams();
  const router = useRouter();
  // A link opened while signed out (a /q check-in or club code, a meeting) is followed once the person is in, not dropped for Home.
  // Only a link that opened the app signed out counts: signing out from a screen must not bring the next sign-in back to it.
  const pendingPath = useRef<string | null>(null);
  const wasSignedIn = useRef(false);
  const ready = session !== undefined;
  // A signed-in account without a student profile (a new account, or one made on the web that never
  // finished) is held on complete-profile, as the web holds it on /signup.
  const me = useApiQuery<Me>("me", undefined, { enabled: !!session });
  // An account with two-step sign-in on is held on the code step until the server accepts a code
  // (the website's /auth/two-step). Only the server's answer counts, never the phone's own guess.
  const needsTwoStep = !!session && isTwoStepRequired(me.error);
  const needsProfile = !!session && !needsTwoStep && me.data?.profile === null;

  useEffect(() => {
    if (!ready) return;
    const onAuth = segments[0] === "sign-in" || segments[0] === "sign-up";
    const onProfile = segments[0] === "complete-profile";
    const onTwoStep = segments[0] === "two-step";
    if (session) wasSignedIn.current = true;
    // The emailed reset link opens its own screen signed in or out, and the gate leaves it there.
    if (segments[0] === "reset-password") return;
    if (!session) {
      if (!onAuth) {
        if (!wasSignedIn.current) pendingPath.current = pendingLinkFor(pathname, segments[0], searchParams, segments) ?? pendingPath.current;
        router.replace("/sign-in");
      }
    }
    else if (needsTwoStep) {
      if (!onTwoStep) {
        // A link that opened the app (or was being opened) is followed once the code is accepted.
        if (!onAuth && !onProfile) pendingPath.current = pendingLinkFor(pathname, segments[0], searchParams, segments) ?? pendingPath.current;
        router.replace("/two-step");
      }
    }
    // The code step stays until the account reads again with the verified session (going offline there
    // keeps it, rather than dropping into tabs that would only refuse; reconnecting reads `me` again).
    else if (onTwoStep && (!me.data || me.isError)) return;
    else if (needsProfile) { if (!onProfile) router.replace("/complete-profile"); }
    // Wait for `me` before leaving, so a new account never flashes the tabs on its way to its profile.
    else if ((onAuth || onProfile || onTwoStep) && (me.data || me.isError)) {
      const next = pendingPath.current;
      pendingPath.current = null;
      router.replace((next ?? "/") as never);
    }
  }, [ready, session, needsTwoStep, needsProfile, me.data, me.isError, segments, pathname, router]);
  // The splash stays until the session and the saved Light/Dark choice are both read, so the first frame is in the right theme.
  // LaunchCurtain is already drawn under the splash by then, on the same pixels, and opens as the splash goes.
  // Signed out, it also waits for sign-in to have replaced Home, which otherwise showed faintly through it. Once is
  // enough: signing out later must not count as launching again.
  const [launched, setLaunched] = useState(false);
  // The route changes before the phone has put the new screen up, so what counts is the screen saying it has appeared.
  const [appeared, setAppeared] = useState<string | null>(null);
  const onAuthScreen = segments[0] === "sign-in" || segments[0] === "sign-up";
  const inPlace = !!session || segments[0] === "reset-password" || (onAuthScreen && appeared === segments[0]);
  // Should that word never come, a moment later is late enough.
  useEffect(() => {
    if (launched || session !== null || !onAuthScreen) return;
    const timer = setTimeout(() => setAppeared(segments[0]), APPEAR_WAIT_MS);
    return () => clearTimeout(timer);
  }, [launched, session, onAuthScreen, segments]);
  useEffect(() => { if (ready && themeLoaded && inPlace) setLaunched(true); }, [ready, themeLoaded, inPlace]);
  const [splashGone, setSplashGone] = useState(false);
  useEffect(() => { if (launched) SplashScreen.hideAsync().catch(() => {}).finally(() => setSplashGone(true)); }, [launched]);
  // Should reading the stored session ever stall, the splash still goes away.
  useEffect(() => {
    const timer = setTimeout(() => setLaunched(true), LAUNCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  // The window behind every screen follows the theme, so transitions and the keyboard never flash white in dark mode.
  useEffect(() => { SystemUI.setBackgroundColorAsync(colors.background).catch(() => {}); }, [colors.background]);
  // The session object changes on every token refresh; these effects care only whether someone is signed in.
  const signedIn = !!session;
  usePrefetchScreens(signedIn, segments[0] === "(tabs)" && !!me.data?.profile);
  // A tapped push opens the screen for the path it carries (the same mapping as the Inbox), once.
  const lastResponse = Notifications.useLastNotificationResponse();
  const handledResponse = useRef<string | null>(null);
  // While the gate still holds sign-in, sign-up or complete-profile (waiting for `me`), the push waits:
  // opened now, it would land on top of that screen and the gate could no longer replace it.
  const gateHolding = segments[0] === "sign-in" || segments[0] === "sign-up" || segments[0] === "complete-profile" || segments[0] === "reset-password" || segments[0] === "two-step";
  useEffect(() => {
    const path = notificationPath(lastResponse);
    if (!ready || !signedIn || gateHolding || !path || !lastResponse) return;
    const id = lastResponse.notification.request.identifier;
    if (handledResponse.current === id) return;
    handledResponse.current = id;
    // "reuse": a push for the Inbox while the Inbox is open leaves it in place instead of stacking a second one.
    resolveHref(path).then(route => openRoute(router, route ?? { pathname: "/inbox" }, "reuse")).catch(() => {});
    Notifications.clearLastNotificationResponseAsync().catch(() => {});
  }, [ready, signedIn, gateHolding, lastResponse, router]);
  // Long-press app-icon shortcuts: offered only while signed in, and routed like any other link.
  useEffect(() => {
    QuickActions?.setItems(signedIn ? [
      { id: "scan", title: "Scan", subtitle: "Check in or open a code", icon: Platform.OS === "ios" ? "symbol:qrcode.viewfinder" : undefined, params: { href: "/scan" } },
    ] : [])?.catch(() => {});
  }, [signedIn]);
  // The shortcut that launched the app is followed once, not again after each sign-in or refresh.
  const launchedFromShortcut = useRef(false);
  useEffect(() => {
    if (!ready || !signedIn || !QuickActions) return;
    const go = (action: QuickAction | undefined) => { const href = action?.params?.href; if (href === "/scan") router.push(href); };
    if (!launchedFromShortcut.current) { launchedFromShortcut.current = true; go(QuickActions.initial); }
    const subscription = QuickActions.addListener(go);
    return () => subscription.remove();
  }, [ready, signedIn, router]);

  // React Navigation paints its own containers behind screens; without this they stay light grey in dark mode.
  const navigationTheme = useMemo(() => {
    const base = dark ? DarkTheme : DefaultTheme;
    return { ...base, colors: { ...base.colors, background: colors.background, card: colors.card, text: colors.foreground, border: colors.border, primary: colors.primary } };
  }, [dark, colors]);

  return (
    <NavigationTheme value={navigationTheme}>
      <StatusBar style={dark ? "light" : "dark"} />
      <Stack
        screenListeners={launched ? undefined : ({ route }) => ({ transitionEnd: (event: { data?: { closing?: boolean } }) => { if (!event.data?.closing) setAppeared(route.name); } })}
        screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.background }, animation: "default", gestureEnabled: true, fullScreenGestureEnabled: false }}>
        <Stack.Screen name="(tabs)" />
        {/* On iOS the clock takes its colour from the screen, not from <StatusBar>: light over the navy sign-in panel and the camera.
            Not on Android, where the clock follows <StatusBar> and a screen's own colour stays behind after it closes. */}
        <Stack.Screen name="sign-in" options={{ animation: launched ? "fade" : "none", ...lightClock }} />
        <Stack.Screen name="sign-up" options={{ animation: "slide_from_right" }} />
        <Stack.Screen name="complete-profile" options={{ animation: "fade", gestureEnabled: false }} />
        <Stack.Screen name="reset-password" options={{ animation: "fade" }} />
        <Stack.Screen name="two-step" options={{ animation: "fade", gestureEnabled: false }} />
        <Stack.Screen name="scan" options={{ presentation: "fullScreenModal", animation: "slide_from_bottom", ...lightClock }} />
        <Stack.Screen name="q/[code]" options={{ presentation: "fullScreenModal", animation: "slide_from_bottom" }} />
      </Stack>
      <LaunchCurtain open={splashGone} />
    </NavigationTheme>
  );
}

export default function RootLayout() {
  const [queryClient] = useState(createQueryClient);
  // Built into store builds (app.config.ts), where this is true on the first render; Expo Go loads them here.
  const [fontsLoaded, fontError] = useFonts({
    "LibreCaslonText-Regular": require("../../assets/fonts/LibreCaslonText-Regular.ttf"),
    "LibreCaslonText-SemiBold": require("../../assets/fonts/LibreCaslonText-SemiBold.ttf"),
    "SourceSans3-Regular": require("../../assets/fonts/SourceSans3-Regular.ttf"),
    "SourceSans3-Medium": require("../../assets/fonts/SourceSans3-Medium.ttf"),
    "SourceSans3-SemiBold": require("../../assets/fonts/SourceSans3-SemiBold.ttf"),
    "SourceSans3-Bold": require("../../assets/fonts/SourceSans3-Bold.ttf"),
  });
  // Fonts that fail fall back to the system faces; fonts that never answer must not hold the launch either.
  const [fontWaitOver, setFontWaitOver] = useState(false);
  useEffect(() => {
    if (fontError) reportError(fontError, "render");
    if (fontsLoaded || fontError) return;
    const timer = setTimeout(() => setFontWaitOver(true), LAUNCH_WAIT_MS);
    return () => clearTimeout(timer);
  }, [fontsLoaded, fontError]);
  if (!fontsLoaded && !fontError && !fontWaitOver) return null;
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ErrorBoundary>
        <SafeAreaProvider>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <AuthProvider>
                <Navigation />
              </AuthProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>
      </ErrorBoundary>
    </GestureHandlerRootView>
  );
}
