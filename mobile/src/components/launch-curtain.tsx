import { useEffect, useState } from "react";
import { Appearance, StyleSheet, View } from "react-native";
import Animated, { Easing, interpolate, runOnJS, useAnimatedStyle, useDerivedValue, useFrameCallback, useReducedMotion, useSharedValue } from "react-native-reanimated";
import Svg, { G, Path } from "react-native-svg";

/**
 * The launch screen's colours, the same as the native splash in app.config.ts (the canvas, not a navy sheet).
 * Read once at launch, because the native splash follows the phone's scheme even when Settings holds the app to the other.
 */
export const LAUNCH = {
  light: { canvas: "#e8e5dc", mark: "#232d4b" },
  dark: { canvas: "#121213", mark: "#f4f2ec" },
} as const;
const launch = LAUNCH[Appearance.getColorScheme() === "dark" ? "dark" : "light"];

/** The app icon's O and C (assets/icon/OutClass.icon/Assets/oc.svg), apart so each can move. */
export const LETTER_O = "M585 82C780 82 919 218 919 405C919 592 780 734 585 734C390 734 253 592 253 405C253 218 390 82 585 82ZM588 103C462 103 388 236 388 405C388 580 462 713 588 713C714 713 790 580 790 405C790 236 714 103 588 103Z";
export const LETTER_C = "M1128 340C1119 353 1106 366 1086 363C1020 341 950 326 876 326C688 326 547 466 547 645C547 826 682 958 866 958C962 958 1048 934 1104 898C1128 866 1141 808 1150 751C1150 742 1142 741 1137 749C1086 866 1010 934 908 934C766 934 680 806 680 645C680 474 764 350 888 350C1002 350 1052 424 1106 520C1116 536 1124 546 1133 549C1140 508 1136 398 1128 340Z";

/** The splash image's width in app.config.ts. The two marks have to land on the same pixels. */
const MARK = 96;
/** Short, because every launch waits it out: it is the largest part of opening that is ours. */
const OPEN_MS = 250;
/** The most one frame may move the animation on: two frames at 60 a second. */
const MAX_FRAME_MS = 34;
const EASE = Easing.bezierFn(0.4, 0, 0.3, 1);

function Letter({ d }: { d: string }) {
  return (
    <Svg width={MARK} height={MARK} viewBox="68 68 888 888">
      <G transform="translate(512 512) scale(0.73143) translate(-701.5 -520)"><Path d={d} fill={launch.mark} fillRule="evenodd" /></G>
    </Svg>
  );
}

/**
 * Opening the app: this takes over from the native splash on the same frame, then the O and the C slide out of each other
 * and the canvas clears to the screen already waiting underneath. Touches pass through, so it never holds anyone up.
 */
export function LaunchCurtain({ open }: { open: boolean }) {
  const [gone, setGone] = useState(false);
  // Reanimated reads this before the first frame; the theme's copy arrives a moment later, too late for launch.
  const reduceMotion = useReducedMotion();
  const duration = reduceMotion ? 200 : OPEN_MS;
  const elapsed = useSharedValue(0);
  // The first screen mounts in these same frames and can hold one up for longer than the whole animation. Counted by
  // the clock, the letters then jumped straight to the end; counted by frames drawn, a late frame moves them one step.
  const frames = useFrameCallback(frame => {
    elapsed.value += Math.min(frame.timeSincePreviousFrame ?? 0, MAX_FRAME_MS);
    if (elapsed.value >= duration) runOnJS(setGone)(true);
  }, false);
  useEffect(() => { if (open) frames.setActive(true); }, [open, frames]);
  const progress = useDerivedValue(() => EASE(Math.min(1, elapsed.value / duration)));
  const canvas = useAnimatedStyle(() => ({ opacity: interpolate(progress.value, [0.05, 0.9], [1, 0], "clamp") }));
  const mark = useAnimatedStyle(() => ({ opacity: interpolate(progress.value, [0.4, 0.95], [1, 0], "clamp") }));
  const travel = reduceMotion ? 0 : 30;
  const o = useAnimatedStyle(() => ({ transform: [{ translateX: -travel * progress.value }, { translateY: -travel * 0.6 * progress.value }] }));
  const c = useAnimatedStyle(() => ({ transform: [{ translateX: travel * progress.value }, { translateY: travel * 0.6 * progress.value }] }));
  if (gone) return null;
  return (
    <View testID="launch-curtain" pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={StyleSheet.absoluteFill}>
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: launch.canvas }, canvas]} />
      <View style={[StyleSheet.absoluteFill, { alignItems: "center", justifyContent: "center" }]}>
        <Animated.View needsOffscreenAlphaCompositing style={[{ width: MARK, height: MARK }, mark]}>
          <Animated.View style={[StyleSheet.absoluteFill, o]}><Letter d={LETTER_O} /></Animated.View>
          <Animated.View style={[StyleSheet.absoluteFill, c]}><Letter d={LETTER_C} /></Animated.View>
        </Animated.View>
      </View>
    </View>
  );
}
