import type { ComponentType } from "react";
import type { IconProps as PhosphorIconProps } from "phosphor-react-native";
import { useTheme } from "~/lib/theme";

export type IconProps = { size?: number; color?: string; weight?: "regular" | "fill" | "bold"; label?: string };
export type IconComponent = (props: IconProps) => React.JSX.Element;

/** `load` hands over the drawing the first time the icon is shown, so opening the app doesn't run every icon's file. Regular by default; Fill for selected destinations and saved states (AGENTS.md). Icons are
 * decorative unless given a label: the control that holds one carries the accessible name. */
export function createIcon(name: string, load: () => ComponentType<PhosphorIconProps>): IconComponent {
  function Icon({ size = 24, color, weight = "regular", label }: IconProps) {
    const { colors } = useTheme();
    const Glyph = load();
    return (
      <Glyph size={size} color={color ?? colors.foreground} weight={weight} title={label} />
    );
  }
  Icon.displayName = name;
  return Icon;
}
