import { Tabs, useCanDismiss, useRouter } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";
import { Glass } from "~/components/glass";
import { HEADER_TOOLS_LENGTH, HeaderTools } from "~/components/header";
import type { IconComponent } from "~/components/icon-factory";
import { CalendarDays, Compass, FilePenLine, Home, UserRound, Users } from "~/components/icons";
import { Text } from "~/components/text";
import { haptics } from "~/lib/haptics";
import { DOCK_ICON, DOCK_MAX_WIDTH, DOCK_PADDING, DOCK_TAB_HEIGHT, RAIL_WIDTH, railTabHeight, restingSlot, slotAt } from "~/lib/dock";
import { useKeyboardShown } from "~/lib/keyboard";
import { spring } from "~/lib/motion";
import { useMiddleTab } from "~/lib/middle-tab";
import { fonts, useTheme } from "~/lib/theme";
import { useScreenGutters } from "~/components/ui";
import { TabPlacementProvider, useLayoutClass, useTabPlacement } from "~/lib/layout";

type Tab = { name: string; label: string; icon: IconComponent; href: "/" | "/explore" | "/clubs" | "/calendar" | "/profile" };
// Five tabs. The middle one is Apply while an application is still open and My Clubs once they are all
// settled (lib/middle-tab.ts). The Inbox is the bell in the header; Events are in Explore; Settings in Profile.
const tabs: Tab[] = [
  { name: "index", href: "/", label: "Home", icon: Home },
  { name: "explore", href: "/explore", label: "Explore", icon: Compass },
  { name: "clubs", href: "/clubs", label: "Apply", icon: FilePenLine },
  { name: "calendar", href: "/calendar", label: "Calendar", icon: CalendarDays },
  { name: "profile", href: "/profile", label: "Profile", icon: UserRound },
];
const middle = { apply: { label: "Apply", icon: FilePenLine }, clubs: { label: "My Clubs", icon: Users } } as const;

/** Space between the rail and the bell and scanner above it. */
const RAIL_GAP = 10;
/** How far a finger moves along the bar before the dock treats a touch as a drag rather than a tap. */
const DRAG_SLOP = 8;
/** How much the selection pill grows while it is held, as the system tab bars do. */
const LIFT_SCALE = 0.08;

/**
 * The round glass dock, floating above the content: along the bottom on a phone, centred at the bottom on iPad and
 * the unfolded Duo, and standing on end by the thumb on the closed Duo, with the bell and the scanner above it.
 * Tap a tab to switch; or hold and slide along the dock: the selection pill follows the finger,
 * ticks as it crosses each tab, and on release locks onto the tab under the finger (as Instagram's
 * and Apple Music's tab bars do).
 */
/**
 * What the navigator hands its tab bar. Expo Router 58 passes `emitter` (and `navigateToTab`) and no
 * `navigation`; reading `navigation` there threw on a Home tap and on a tap of the current tab, which
 * froze the app behind the error. `navigation` is still read if a navigator passes it.
 */
type TabPress = { type: "tabPress"; target: string; canPreventDefault: true };
type DockProps = { state: { index: number; routes: { key: string; name: string }[] }; emitter?: { emit: (event: TabPress) => unknown }; navigation?: { emit?: (event: TabPress) => unknown } };
function Dock({ state, emitter, navigation }: DockProps) {
  const router = useRouter();
  const { colors, radius, dark, a11y } = useTheme();
  const insets = useSafeAreaInsets();
  const gutters = useScreenGutters(12);
  const frame = useSafeAreaFrame();
  const placement = useTabPlacement();
  const rail = placement.kind === "rail";
  const bottom = Math.max(insets.bottom, 10);
  const regular = useLayoutClass() === "regular";
  // The dock steps aside for the keyboard rather than riding on top of it.
  const keyboard = useKeyboardShown();
  const mode = useMiddleTab();
  // Above 0 in the root stack: this copy of the tabs was opened over another screen.
  const stacked = useCanDismiss();
  const shape = (name: string) => {
    const tab = tabs.find(item => item.name === name)!;
    return tab.name === "clubs" ? { ...tab, ...middle[mode] } : tab;
  };

  const routes = state.routes.filter(route => tabs.some(tab => tab.name === route.name));
  const current = Math.max(0, routes.findIndex(route => route.key === state.routes[state.index]?.key));
  const count = routes.length;
  const [length, setLength] = useState(0);
  // The tab the pill is over while a finger drags it; null when nothing is held.
  const [hover, setHover] = useState<number | null>(null);
  const shown = hover ?? current;

  const position = useSharedValue(current);
  const lift = useSharedValue(0);
  const dockLength = useSharedValue(0);
  const hovered = useSharedValue(-1);
  const reduceMotion = a11y.reduceMotion;

  // A tab change from anywhere (a tap, a link, a release) glides the pill to it, unless a finger holds it.
  const holding = useRef(false);
  // A drag ends with the finger lifting over some tab; that lift must not also count as a tap on it.
  const droppedAt = useRef(0);
  useEffect(() => { if (!holding.current) position.value = spring(current, { reduceMotion }); }, [current, position, reduceMotion]);

  const go = (index: number) => {
    const tab = tabs.find(item => item.name === routes[index]?.name);
    if (!tab || index === current) return;
    // In a copy of the tabs opened over another screen, Home is the real Home underneath: close the
    // copy rather than show Home inside it, where it would need a Back arrow.
    if (tab.href === "/" && stacked) router.dismissTo("/");
    else router.navigate(tab.href);
  };
  const onGrab = (index: number) => { holding.current = true; haptics.grab(); setHover(index); };
  const onCross = (index: number) => { haptics.tick(); setHover(index); };
  const onRelease = (index: number) => { holding.current = false; droppedAt.current = Date.now(); setHover(null); if (index !== current) haptics.save(); go(index); };
  const onCancel = () => { holding.current = false; droppedAt.current = Date.now(); setHover(null); };

  const pan = Gesture.Pan().withTestId("tab-dock-drag").enabled(count > 1);
  const drag = (rail ? pan.activeOffsetY([-DRAG_SLOP, DRAG_SLOP]) : pan.activeOffsetX([-DRAG_SLOP, DRAG_SLOP]))
    .onStart(event => {
      const at = slotAt(rail ? event.y : event.x, dockLength.value, count);
      hovered.value = Math.round(at);
      position.value = spring(at, { kind: "quick", reduceMotion });
      lift.value = spring(1, { kind: "quick", reduceMotion });
      runOnJS(onGrab)(hovered.value);
    })
    .onUpdate(event => {
      const at = slotAt(rail ? event.y : event.x, dockLength.value, count);
      position.value = at;
      const index = Math.round(at);
      if (index !== hovered.value) { hovered.value = index; runOnJS(onCross)(index); }
    })
    .onEnd((_event, success) => {
      const index = restingSlot(position.value, success, current);
      position.value = spring(index, { reduceMotion });
      lift.value = spring(0, { kind: "quick", reduceMotion });
      hovered.value = -1;
      if (success) runOnJS(onRelease)(index); else runOnJS(onCancel)();
    });

  const slot = length > DOCK_PADDING * 2 && count ? (length - DOCK_PADDING * 2) / count : 0;
  const pill = useAnimatedStyle(() => {
    const step = dockLength.value > DOCK_PADDING * 2 && count ? (dockLength.value - DOCK_PADDING * 2) / count : 0;
    return { transform: [rail ? { translateY: position.value * step } : { translateX: position.value * step }, { scale: 1 + lift.value * LIFT_SCALE }] };
  });

  if (keyboard) return null;
  const tabHeight = rail ? railTabHeight(frame.height - bottom - HEADER_TOOLS_LENGTH - RAIL_GAP, count) : DOCK_TAB_HEIGHT;
  // The pill is ivory in both schemes, on navy glass in light and graphite in dark: the brightest thing in the bar is where you are.
  const pillColor = colors.railText, pillInk = colors.schoolPrimary, ink = dark ? colors.foreground : colors.railText;
  const railCorner = RAIL_WIDTH / 2;
  const corner = rail ? railCorner : radius.full;
  const bar = rail
    ? { [placement.side]: (placement.strip - RAIL_WIDTH) / 2, width: RAIL_WIDTH, bottom, gap: RAIL_GAP }
    : { left: gutters.left, right: gutters.right, bottom, alignItems: regular ? "center" as const : "stretch" as const };
  return (
    <View pointerEvents="box-none" testID={rail ? "tab-rail" : "tab-bar"} style={{ position: "absolute", ...bar }}>
      {rail ? <HeaderTools vertical /> : null}
      {/* The shadow sits on a wrapper: the glass clips its own corners, which would clip a shadow drawn on it. */}
      {/* Keyed by its shape: a row reusing the rail's layout after unfolding came out with uneven tabs. */}
      <View key={rail ? "rail" : "bar"} style={{ width: rail ? undefined : "100%", maxWidth: regular ? DOCK_MAX_WIDTH : undefined, borderRadius: corner, shadowColor: dark ? "#000000" : colors.schoolPrimary, shadowOpacity: dark ? 0.5 : 0.28, shadowRadius: 20, shadowOffset: { width: 0, height: 10 } }}>
        <GestureDetector gesture={drag}>
          <Glass tone="dock" radius={corner} accessibilityRole="tablist" testID="tab-dock" onLayout={event => { const { width, height } = event.nativeEvent.layout; const next = rail ? height : width; dockLength.value = next; setLength(next); }} style={{ flexDirection: rail ? "column" : "row", padding: DOCK_PADDING }}>
            {slot ? <Animated.View pointerEvents="none" testID="tab-selection" style={[{ position: "absolute", top: DOCK_PADDING, left: DOCK_PADDING, borderRadius: rail ? railCorner - DOCK_PADDING : radius.full, backgroundColor: pillColor }, rail ? { right: DOCK_PADDING, height: slot } : { bottom: DOCK_PADDING, width: slot }, pill]} /> : null}
            {routes.map((route, index) => {
              const tab = shape(route.name);
              const selected = current === index;
              // The icon and label read as selected under the pill, which during a drag is where the finger is.
              const lit = shown === index;
              const Icon = tab.icon;
              return (
                <Pressable
                  key={route.key}
                  testID={`tab-${tab.name === "clubs" ? `clubs-${mode}` : tab.label.toLowerCase()}`}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  accessibilityLabel={tab.label}
                  onPress={() => {
                    // Another tab switches at once, with a tick. The tab you are on gets the navigator's own
                    // tabPress, which its list answers by scrolling to the top (useScrollToTop), as iOS tab bars do.
                    if (holding.current || Date.now() - droppedAt.current < 400) return;
                    if (!selected) { haptics.tick(); go(index); }
                    else (emitter ?? navigation)?.emit?.({ type: "tabPress", target: route.key, canPreventDefault: true });
                  }}
                  style={({ pressed }) => ({ ...(rail ? null : { flex: 1 }), minHeight: tabHeight, alignItems: "center", justifyContent: "center", gap: rail ? 2 : 3, borderRadius: rail ? railCorner - DOCK_PADDING : radius.full, backgroundColor: !slot && selected ? pillColor : pressed && !lit ? "rgba(255,255,255,0.14)" : "transparent" })}
                >
                  <Icon size={rail ? 23 : DOCK_ICON} weight={lit ? "fill" : "regular"} color={lit ? pillInk : ink} />
                  <Text maxFontSizeMultiplier={rail ? 1.1 : 1.3} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85} style={{ fontFamily: lit ? fonts.sansSemibold : fonts.sansMedium, fontSize: rail ? 11 : 12, lineHeight: rail ? 13 : 15, color: lit ? pillInk : ink }}>{tab.label}</Text>
                </Pressable>
              );
            })}
          </Glass>
        </GestureDetector>
      </View>
    </View>
  );
}

export default function TabsLayout() {
  const { colors } = useTheme();
  return (
    <TabPlacementProvider>
      <Tabs tabBar={props => <Dock {...props} />} screenOptions={{ headerShown: false, sceneStyle: { backgroundColor: colors.background } }}>
        {tabs.map(tab => <Tabs.Screen key={tab.name} name={tab.name} options={{ title: tab.label }} />)}
      </Tabs>
    </TabPlacementProvider>
  );
}
