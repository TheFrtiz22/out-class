import { useCanDismiss, useIsFocused, useRouter } from "expo-router";
import { type ReactNode, useId, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { Glass } from "~/components/glass";
import { ArrowLeft, Bell, QrCode } from "~/components/icons";
import { Text } from "~/components/text";
import { IconButton, TARGET, useScreenGutters } from "~/components/ui";
import { useApiQuery } from "~/lib/query";
import { useTabPlacement } from "~/lib/layout";
import { fonts, useTheme } from "~/lib/theme";
import type { HomeView } from "~/lib/types";

export const HEADER_HEIGHT = 56;
/** How far below the title the canvas takes to dissolve. It ends above where a screen's content starts. */
const FADE_HEIGHT = 20;
/** A fitted title never drops below 10pt (half of 20pt), which a 45-character name needs on a 320pt-wide phone. */
const TITLE_MIN_SCALE = 0.5;
/** Top inset a screen's scroll content needs to clear the floating header. */
export function useHeaderInset() {
  return useSafeAreaInsets().top + HEADER_HEIGHT + 8;
}

/** The bell and scanner together: two 44pt targets and the capsule's own padding. */
export const HEADER_TOOLS_LENGTH = TARGET * 2 + 4;

/**
 * The page title, set straight on the canvas, with round glass controls beside it. Tab screens lead with a large
 * Caslon title and end with the Inbox bell (with the unread count) and the scanner; on the closed Duo those two stand
 * above the tab rail instead (app/(tabs)/_layout.tsx). Pushed screens show Back and a smaller title. Content scrolling
 * up fades into the canvas under the title, so there is no bar to look at.
 *
 * A tab opened from a pushed screen (Update profile in a draft) is a second copy of the tabs on top
 * of the stack, with no way back but the swipe. Its tab headers show Back too, which closes that copy.
 *
 * Home (`root`) never shows Back, wherever it is: it is the bottom of the app, and a Back there had
 * nothing safe to go back to.
 *
 * `fitTitle` shrinks a long title (a club's full name) to fit the bar on one line instead of
 * cutting it off.
 */
export function Header({ title, back, root, actions, scanner = !back, fitTitle, right }: { title: string; /** The right gutter, for a header over one pane of a wide screen. */ right?: number; back?: boolean; root?: boolean; actions?: ReactNode; scanner?: boolean; fitTitle?: boolean }) {
  const insets = useSafeAreaInsets();
  const gutters = useScreenGutters();
  const router = useRouter();
  const placement = useTabPlacement();
  const focused = useIsFocused();
  const canDismiss = useCanDismiss();
  // Read while focused only: a focused tab's own copy of the tabs is the top of the root stack, so
  // something to dismiss means it was opened over another screen. (Unfocused, it is a screen above it.)
  // A hook, not navigation.getState(): reading navigation state during render is stale and warns.
  const stacked = !back && !root && focused && canDismiss;
  const { colors } = useTheme();
  const tools = scanner && placement.kind === "dock";
  const goBack = back && !root ? () => (router.canGoBack() ? router.back() : router.replace("/"))
    // `dismiss` pops the whole copy of the tabs; `back` would first step through the tabs' own history.
    : stacked ? () => (router.canDismiss() ? router.dismiss() : router.dismissTo("/")) : null;
  const large = !goBack;
  return (
    <>
      <HeaderFade solid={insets.top + HEADER_HEIGHT - 4} color={colors.background} />
      <View pointerEvents="box-none" style={{ position: "absolute", top: insets.top + 4, left: gutters.left, right: right ?? gutters.right, zIndex: 20, height: HEADER_HEIGHT, flexDirection: "row", alignItems: "center", gap: 10 }}>
        {goBack ? <HeaderCapsule><IconButton icon={ArrowLeft} label="Back" testID="header-back" onPress={goBack} /></HeaderCapsule> : null}
        {/* The header has a fixed height, so the title scales less than body text and shrinks or truncates rather than clips. */}
        <Text variant={large ? "title" : "section"} accessibilityRole="header" numberOfLines={1} maxFontSizeMultiplier={1.35} adjustsFontSizeToFit={large || fitTitle} minimumFontScale={fitTitle ? TITLE_MIN_SCALE : large ? 0.7 : undefined}
          style={large ? { flex: 1, fontSize: 28, lineHeight: 36 } : { flex: 1, fontSize: 20, lineHeight: 26 }}>{title}</Text>
        {actions ? <HeaderCapsule>{actions}</HeaderCapsule> : null}
        {tools ? <HeaderTools /> : null}
      </View>
    </>
  );
}

/** Round glass behind one or more header controls. */
function HeaderCapsule({ children, vertical }: { children: ReactNode; vertical?: boolean }) {
  return <Glass radius={TARGET / 2 + 2} style={{ flexDirection: vertical ? "column" : "row", alignItems: "center", justifyContent: "center", minHeight: TARGET + 4, padding: 2 }}>{children}</Glass>;
}

/** The Inbox bell and the code scanner. */
export function HeaderTools({ vertical }: { vertical?: boolean }) {
  const router = useRouter();
  return (
    <View style={{ alignItems: "center" }}>
      <HeaderCapsule vertical={vertical}>
        <InboxBell />
        <IconButton icon={QrCode} label="Scan a code" testID="header-scan" onPress={() => router.push("/scan")} />
      </HeaderCapsule>
    </View>
  );
}

/**
 * The canvas behind the status area and title, solid so nothing shows through the words, then dissolving below them
 * into whatever scrolls beneath. The gradient is drawn at its measured width: one sized by percentage kept its old
 * width after an iPad turned, and stopped partway across.
 */
function HeaderFade({ solid, color }: { solid: number; color: string }) {
  const id = `fade${useId().replace(/\W/g, "")}`;
  const [width, setWidth] = useState(0);
  return (
    <View testID="header-fade" onLayout={event => setWidth(Math.ceil(event.nativeEvent.layout.width))} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ position: "absolute", top: 0, left: 0, right: 0, zIndex: 18 }}>
      <View style={{ height: solid, backgroundColor: color }} />
      {width ? (
        <Svg key={width} width={width} height={FADE_HEIGHT}>
          <Defs>
            <LinearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor={color} stopOpacity={1} />
              <Stop offset="0.5" stopColor={color} stopOpacity={0.55} />
              <Stop offset="1" stopColor={color} stopOpacity={0} />
            </LinearGradient>
          </Defs>
          <Rect width={width} height={FADE_HEIGHT} fill={`url(#${id})`} />
        </Svg>
      ) : null}
    </View>
  );
}

/**
 * The Inbox, opened from the bell. The badge is the Inbox's own unread count, so marking everything
 * read there clears it. (`unread`, the web's bell count, also counts task notifications the Inbox
 * doesn't list; an older server sends only that.)
 */
function InboxBell() {
  const router = useRouter();
  const { colors } = useTheme();
  const home = useApiQuery<HomeView>("home.view", undefined, { staleTime: 30_000 });
  const unread = Math.max(0, Number(home.data?.inboxUnread ?? home.data?.unread) || 0);
  return (
    <View>
      <IconButton icon={Bell} label={unread ? `Inbox, ${unread} unread` : "Inbox"} testID="header-inbox" onPress={() => router.push("/inbox")} />
      {unread ? (
        <View pointerEvents="none" testID="header-inbox-badge" style={{ position: "absolute", top: 4, right: 2, minWidth: 18, height: 18, borderRadius: 9, paddingHorizontal: 4, backgroundColor: colors.brandInk, borderWidth: 1.5, borderColor: colors.card, alignItems: "center", justifyContent: "center" }}>
          <Text maxFontSizeMultiplier={1.2} style={{ fontFamily: fonts.sansBold, fontSize: 10, lineHeight: 13, color: colors.card }}>{unread > 99 ? "99+" : unread}</Text>
        </View>
      ) : null}
    </View>
  );
}
