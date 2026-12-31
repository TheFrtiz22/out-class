import { View } from "react-native";
import { useBlockedClubs, useSetClubBlock } from "~/components/block-club";
import { useNotice } from "~/components/explore/parts";
import { Header, useHeaderInset } from "~/components/header";
import { useRefetchOnFocus } from "~/components/inbox/use-refetch-on-focus";
import { Text } from "~/components/text";
import { Button, Card, ClubMark, Divider, EmptyState, ErrorState, ScreenScroll, SkeletonRows, TARGET } from "~/components/ui";
import { ApiError, errorMessage } from "~/lib/api";

/** Settings → Blocked clubs: every club this person blocked, each with Unblock. */
export default function BlockedClubsSettings() {
  const top = useHeaderInset();
  const notice = useNotice();
  const { query } = useBlockedClubs();
  useRefetchOnFocus(query);
  const unblock = useSetClubBlock();
  const pending = unblock.isPending ? unblock.variables.club.id : null;

  return (
    <View style={{ flex: 1 }}>
      <ScreenScroll top={top} testID="settings-blocked-screen" onRefresh={() => query.refetch()}>
        {query.data?.length ? (
          <>
            <Text variant="small">You don’t see these clubs or their events in Explore, and their announcements don’t reach you.</Text>
            <Card padded={false} style={{ paddingHorizontal: 16 }}>
              {query.data.map((club, index) => (
                <View key={club.clubId}>
                  {index ? <Divider /> : null}
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, minHeight: TARGET + 12 }}>
                    <ClubMark name={club.name} color={club.color} logoUrl={club.logoUrl} size={40} />
                    <Text variant="bodyStrong" style={{ flex: 1 }}>{club.name}</Text>
                    <Button variant="secondary" size="compact" label="Unblock" accessibilityHint={club.name} testID={`unblock-${index}`} loading={pending === club.clubId} disabled={unblock.isPending}
                      onPress={() => unblock.mutate({ club: { id: club.clubId, name: club.name }, blocked: false }, { onSuccess: () => notice.show(`${club.name} is unblocked.`, "ok"), onError: cause => notice.show(errorMessage(cause, "Couldn’t unblock this club. Try again.")) })} />
                  </View>
                </View>
              ))}
            </Card>
          </>
        ) : query.data ? (
          <Card><EmptyState title="No blocked clubs" body="To block a club, open its page and choose Block this club." /></Card>
        ) : query.isError ? (
          <Card><ErrorState message={errorMessage(query.error, "Couldn’t load your blocked clubs.")} offline={query.error instanceof ApiError && query.error.offline} onRetry={() => { void query.refetch(); }} /></Card>
        ) : <SkeletonRows count={3} />}
      </ScreenScroll>
      <Header title="Blocked clubs" back />
      {notice.element}
    </View>
  );
}
