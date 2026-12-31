import { memo } from "react";
import { StyleSheet, View } from "react-native";
import { clubImage, clubRecruitment, shortRecruitmentDate } from "~/components/explore/directory";
import { Bookmark } from "~/components/icons";
import { Text } from "~/components/text";
import { clubColor, ClubMark, IconButton, Press, Skeleton } from "~/components/ui";
import { config } from "~/lib/config";
import { type Theme, fonts, useTheme } from "~/lib/theme";
import type { PublicClub } from "~/lib/types";

const PADDING = 14;
const MARK = 48;
/** The club-colour panel down the leading edge of each card, so a list of clubs reads like spines on a shelf. */
const SPINE = 70;
/** Space between cards in a list. */
export const CLUB_CARD_GAP = 10;

/**
 * The height of one club card at a font scale. Every line has a fixed line count (name 1, category 1,
 * pitch 2, recruitment 1, deadline 1), so the list can tell FlatList each row's position
 * (`getItemLayout`) and still grow with Dynamic Type.
 */
export function clubCardHeight(theme: Pick<Theme, "text" | "leading">, fontScale: number) {
  const scale = Math.min(Math.max(fontScale, 1), 2.2);
  const lines = theme.text.body * theme.leading.compact + 3 * theme.text.caption * theme.leading.compact + 2 * theme.text.small * theme.leading.compact;
  // The fixed gaps between lines (2 + 6 + 6) do not scale with the text.
  return Math.ceil(lines * scale) + 2 * PADDING + 14 + 4;
}

type Props = { club: PublicClub; saved: boolean; height: number; now: number; onOpen: (club: PublicClub) => void; onPressIn?: (club: PublicClub) => void; onToggleSaved?: (club: PublicClub, saved: boolean) => void; saveLocked?: boolean; selected?: boolean; testID?: string };

/** One club in Explore and Saved clubs (components/clubs/discovery-card.tsx at list density). */
/** `saveLocked`: the bookmark still shows the saved state but can't be changed (alumni accounts are read-only; the server refuses too). */
export const ClubCard = memo(function ClubCard({ club, saved, height, now, onOpen, onPressIn, onToggleSaved, saveLocked, selected = false, testID }: Props) {
  const { colors, radius, dark } = useTheme();
  const recruitment = clubRecruitment(club, now);
  const deadline = recruitment.deadline ? `${recruitment.expired ? "Closed" : "Deadline"} · ${shortRecruitmentDate(recruitment.deadline, now)}` : "Deadline not published";
  const label = onToggleSaved ? saved ? "Remove from saved clubs" : "Save to saved clubs" : "";
  return (
    <View style={{ height, backgroundColor: colors.card, borderRadius: radius.lg + 2, borderWidth: selected ? 2 : StyleSheet.hairlineWidth, borderColor: selected ? colors.brandInk : colors.border, shadowColor: colors.schoolPrimary, shadowOpacity: dark ? 0 : 0.05, shadowRadius: 10, shadowOffset: { width: 0, height: 4 } }}>
      <Press large testID={testID} accessibilityLabel={`View ${club.name} club page`} accessibilityState={{ selected }} accessibilityHint={`${club.category || "Student organization"}. ${recruitment.label}. ${deadline}.`} onPressIn={() => onPressIn?.(club)} onPress={() => onOpen(club)}
        style={{ flex: 1, flexDirection: "row", borderRadius: radius.lg, overflow: "hidden" }}>
        <View style={{ width: SPINE, alignItems: "center", paddingTop: PADDING, backgroundColor: clubColor(club.color) }}>
          <ClubMark flat name={club.name} color={club.color} logoUrl={clubImage(club.logoUrl, config.apiUrl)} size={MARK} />
        </View>
        <View style={{ flex: 1, paddingVertical: PADDING, paddingLeft: PADDING, paddingRight: onToggleSaved ? 48 : PADDING }}>
          <Text variant="bodyStrong" numberOfLines={1}>{club.name}</Text>
          <Text variant="caption" numberOfLines={1} style={{ marginTop: 2 }}>{club.category || "Student organization"}</Text>
          <Text variant="small" color={colors.foreground} numberOfLines={2} style={{ marginTop: 6 }}>{club.pitch || club.description || "Get to know this club and explore its profile."}</Text>
          <Text variant="caption" numberOfLines={1} color={recruitment.available ? colors.success : colors.mutedForeground} style={{ marginTop: 6, fontFamily: fonts.sansSemibold }}>{recruitment.label}</Text>
          <Text variant="caption" numberOfLines={1}>{deadline}</Text>
        </View>
      </Press>
      {onToggleSaved ? (
        <View style={{ position: "absolute", top: 6, right: 6 }}>
          <IconButton testID={testID ? `${testID}-save` : undefined} icon={Bookmark} selected={saved} label={`${label}: ${club.name}`} disabled={saveLocked} onPress={() => onToggleSaved(club, !saved)} />
        </View>
      ) : null}
    </View>
  );
});

/** Loading placeholder with the card's own height and layout. */
export function ClubCardSkeleton({ height }: { height: number }) {
  const { colors, radius } = useTheme();
  return (
    <View style={{ height, flexDirection: "row", overflow: "hidden", backgroundColor: colors.card, borderRadius: radius.lg + 2, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
      <Skeleton width={SPINE} height={height} radius={0} />
      <View style={{ flex: 1, gap: 9, padding: PADDING }}><Skeleton width="58%" height={16} /><Skeleton width="34%" height={11} /><Skeleton width="92%" /><Skeleton width="70%" /><Skeleton width="44%" height={11} /></View>
    </View>
  );
}
