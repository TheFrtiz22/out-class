import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { Platform, StyleSheet, View, type ViewProps } from "react-native";
import { useTheme } from "~/lib/theme";

const liquid = Platform.OS === "ios" && (() => { try { return isLiquidGlassAvailable(); } catch { return false; } })();

/** `#rrggbb` at an opacity, so the washes follow the palette. */
export const tint = (hex: string, alpha: number) => `rgba(${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(",")},${alpha})`;

/**
 * The OutClass glass material on native: Liquid Glass where the system has it, a blur on older iOS, and a solid
 * surface on Android and under Reduce Transparency. Content surfaces stay solid.
 *
 * `surface` is ivory or graphite, for the header's round buttons. `dock` is the tab bar: school navy in light mode
 * and a raised graphite in dark mode, so the bar is the one dark, constant object the eye can find on every screen.
 */
export function Glass({ children, style, radius, tone = "surface", ...rest }: ViewProps & { radius?: number; tone?: "surface" | "dock" }) {
  const { colors, dark, a11y } = useTheme();
  const base = tone === "dock" ? (dark ? colors.secondary : colors.rail) : dark ? colors.secondary : colors.card;
  const darkGlass = dark || tone === "dock";
  const shape = { borderRadius: radius ?? 0, overflow: "hidden" as const };
  const edge = { borderWidth: StyleSheet.hairlineWidth, borderColor: darkGlass ? "rgba(255,255,255,0.16)" : tint(colors.schoolPrimary, 0.12) };
  // Android's BlurView draws only a translucent wash unless it is given a separate blur target, and even a
  // 94% wash let text scrolling under the dock show between the labels, so Android gets the solid surface too.
  if (a11y.reduceTransparency || Platform.OS === "android") return <View {...rest} style={[shape, edge, { backgroundColor: base }, style]}>{children}</View>;
  // Liquid Glass alone is clear enough that text scrolling underneath competes with the labels on top; a wash of
  // the surface colour keeps them legible. The dock's is the heaviest: its light labels must hold over a white card.
  const wash = tone === "dock" ? 0.88 : liquid ? 0.55 : 0.7;
  if (liquid) return (
    <GlassView {...rest} glassEffectStyle="regular" colorScheme={darkGlass ? "dark" : "light"} style={[shape, style]}>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tint(base, wash) }]} />
      {children}
    </GlassView>
  );
  return (
    <View {...rest} style={[shape, edge, style]}>
      <BlurView intensity={48} tint={darkGlass ? "dark" : "light"} style={StyleSheet.absoluteFill} />
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tint(base, wash) }]} />
      {children}
    </View>
  );
}
