import { createContext, useContext, type ReactNode } from "react";
import { Platform } from "react-native";
import { useSafeAreaFrame, useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * The app's two size classes, as Apple's iPhone Duo guidance asks ("focus on two size classes: compact width on the
 * outer display and regular width on the inner display"). Compact is every iPhone and the Duo's outer display;
 * regular is the Duo's inner display and iPad, where screens show an extra level of hierarchy (list beside detail).
 * React Native has no size-class API, so it follows the window's width; the frame updates live as the Duo folds,
 * unfolds or rotates and as iPad split view resizes, so nothing is cached at launch.
 */
export type LayoutClass = "compact" | "regular";
/** Widths from here up are regular. iPhones top out near 440pt; the Duo's inner display and iPads start well above. */
export const REGULAR_MIN_WIDTH = 600;

export const layoutClassFor = (width: number): LayoutClass => (width >= REGULAR_MIN_WIDTH ? "regular" : "compact");

export function useLayoutClass(): LayoutClass {
  return layoutClassFor(useSafeAreaFrame().width);
}

/**
 * Where the tabs sit. "dock" is the horizontal bar at the bottom: every ordinary iPhone, iPad and the unfolded Duo.
 * "rail" is the vertical bar down one side, on the closed iPhone Duo: its outer display is short and wide, the system
 * keeps the camera and status down the side, and a bottom bar there cost a sixth of the height and sat away from the
 * thumb.
 */
export type TabPlacement = { kind: "dock" } | { kind: "rail"; side: "left" | "right"; strip: number };
const DOCK: TabPlacement = { kind: "dock" };
/** A side inset this wide is the closed Duo's status column; no other compact screen the app runs on has one. */
const SIDE_COLUMN_MIN = 32;
/** The outer display is 678 × 466 (1.45). The squattest ordinary iPhone, at 667 × 375, is 1.78. */
const SQUAT_ASPECT = 1.6;
/** The least width the side strip takes: the rail with a little air on both sides. */
export const RAIL_STRIP = 76;

type Metrics = { width: number; height: number; insets: { left: number; right: number } };
export function tabPlacementFor({ width, height, insets }: Metrics, phone: boolean): TabPlacement {
  if (layoutClassFor(width) === "regular") return DOCK;
  const side = insets.right >= SIDE_COLUMN_MIN ? "right" : insets.left >= SIDE_COLUMN_MIN ? "left" : phone && height / width < SQUAT_ASPECT ? "right" : null;
  return side ? { kind: "rail", side, strip: Math.max(RAIL_STRIP, insets[side]) } : DOCK;
}

const PlacementContext = createContext<TabPlacement>(DOCK);
/** Wraps the tab screens, so their gutters, header and bottom space follow the bar that is really on screen. Pushed screens have no bar. */
export function TabPlacementProvider({ children }: { children: ReactNode }) {
  const { width, height } = useSafeAreaFrame();
  const insets = useSafeAreaInsets();
  const phone = Platform.OS === "ios" && !Platform.isPad;
  return <PlacementContext.Provider value={tabPlacementFor({ width, height, insets }, phone)}>{children}</PlacementContext.Provider>;
}
export const useTabPlacement = () => useContext(PlacementContext);
