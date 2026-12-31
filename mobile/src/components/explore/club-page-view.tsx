import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import { View } from "react-native";
import { BlockClubSheet, type BlockTarget, useBlockedClubs, useSetClubBlock } from "~/components/block-club";
import { ALUMNI_REFUSALS, isAlumniProfile } from "~/components/alumni-banner";
import { AboutSection, ClubEventsSection, ClubIdentity, FaqSection, LifeSection, MembersSection, RecruitmentSection, UnclaimedNotice } from "~/components/explore/club-sections";
import { applicationStatusCode, applicationStatusLabel, clubRecruitment, recruitmentDate } from "~/components/explore/directory";
import { clubQuery, useSavedClubs } from "~/components/explore/hooks";
import { useNotice } from "~/components/explore/parts";
import { Header, useHeaderInset } from "~/components/header";
import type { IconComponent } from "~/components/icon-factory";
import { ArrowRight, Bookmark, Share } from "~/components/icons";
import { ReportButton } from "~/components/report-sheet";
import { ShareSheet, clubShareTarget } from "~/components/share-sheet";
import { Text } from "~/components/text";
import { Button, Card, EmptyState, ErrorState, ScreenScroll, Skeleton, StatusChip } from "~/components/ui";
import { ApiError, api, errorMessage } from "~/lib/api";
import { haptics } from "~/lib/haptics";
import { useApiQuery } from "~/lib/query";
import { useTheme } from "~/lib/theme";
import type { ClubDirectory, MyApplicationSummary, PublicClub, SavedClubs } from "~/lib/types";

const BookmarkFilled: IconComponent = props => <Bookmark {...props} weight="fill" />;
type Account = { applications?: MyApplicationSummary[]; memberships?: { clubId: string; alumniSince: string | null }[]; profile?: { graduatedAt?: string | null } | null };
type StartResult = { applicationId: string } | { applicationId: null; unavailable: string };

/**
 * A club's page. As a screen it has a back button; as the detail pane beside Explore's list on a wide screen
 * (`pane`), it has no back button, because the list stays on screen beside it.
 */
export function ClubPageView({ id, pane = false }: { id: string; pane?: boolean }) {
  const { colors } = useTheme();
  const router = useRouter();
  const top = useHeaderInset();
  const queryClient = useQueryClient();
  // In a pane the tab dock floats over the bottom, so notices sit above it as the content does.
  const notice = useNotice({ dock: pane });
  const saved = useSavedClubs(notice.show);
  const me = useApiQuery<Account>("me", undefined, { staleTime: 5 * 60_000 });
  // The list a student came from already holds the club's summary: show it while the full profile loads.
  const summary = () => queryClient.getQueryData<ClubDirectory>(["explore.directory", null])?.clubs.find(item => item.id === id)
    ?? queryClient.getQueryData<SavedClubs>(["clubs.saved", null])?.items.find(item => item.club.id === id)?.club;
  const profile = useQuery({ ...clubQuery(id), enabled: !!id, placeholderData: () => { const club = summary(); return club ? { club } : undefined; } });
  const club = profile.data?.club ?? null;
  // Anyone but the club's own members can flag its profile (App Store 1.2); the server re-checks.
  const reportable = !!club && !me.data?.memberships?.some(item => item.clubId === club.id && !item.alumniSince);
  const blocks = useBlockedClubs();
  const unblock = useSetClubBlock();
  const [blocking, setBlocking] = useState<BlockTarget | null>(null);
  const [now] = useState(() => Date.now());
  const [sharing, setSharing] = useState(false);
  const [error, setError] = useState("");

  const application = club ? me.data?.applications?.find(item => item.clubId === club.id) : undefined;
  const start = useMutation({
    mutationFn: (clubId: string) => api.post<StartResult>("applications.start", { clubId }),
    onSuccess: result => {
      if (result.applicationId === null) { haptics.error(); setError(result.unavailable); return; }
      void queryClient.invalidateQueries({ queryKey: ["me"] });
      void queryClient.invalidateQueries({ queryKey: ["home.view"] });
      void queryClient.invalidateQueries({ predicate: query => typeof query.queryKey[0] === "string" && query.queryKey[0].startsWith("applications") });
      router.push({ pathname: "/application/[id]", params: { id: result.applicationId } });
    },
    onError: cause => { haptics.error(); setError(errorMessage(cause, "We couldn’t open your application. Please try again.")); },
  });
  const refresh = () => Promise.all([profile.refetch(), me.refetch(), saved.query.refetch()]);

  let body;
  if (!id) body = <EmptyState title="This club is no longer available." action={<Button variant="secondary" label="Browse clubs" onPress={() => router.dismissTo("/explore")} />} />;
  else if (!club && profile.isPending) body = <ClubSkeleton />;
  else if (!club && profile.isError) body = <ErrorState message={errorMessage(profile.error, "We couldn’t load this club. Please try again.")} offline={profile.error instanceof ApiError && profile.error.offline} onRetry={refresh} />;
  else if (!club) body = profile.data?.error ? <ErrorState message={profile.data.error} onRetry={refresh} /> : <EmptyState title="This club is no longer available." action={<Button variant="secondary" label="Browse clubs" onPress={() => router.dismissTo("/explore")} />} />;
  // A direct link still opens a blocked club, but nothing of it shows until it is unblocked.
  else if (blocks.isBlocked(club.id)) body = (
    <EmptyState title="You blocked this club" body={`Unblock ${club.name} to see its page and events.`} action={<Button variant="secondary" label="Unblock" testID="club-unblock" loading={unblock.isPending} disabled={unblock.isPending} onPress={() => unblock.mutate({ club: { id: club.id, name: club.name }, blocked: false }, { onError: cause => notice.show(errorMessage(cause, "Couldn’t unblock this club. Try again.")) })} />} />
  );
  else body = renderClub(club);

  // A plain render function (not a component): the sections keep their state across re-renders.
  function renderClub(club: PublicClub) {
    const recruitment = clubRecruitment(club, now);
    const following = saved.ids.has(club.id);
    const alumni = isAlumniProfile(me.data?.profile);
    const draft = !!application && /draft/i.test(application.status);
    // A rejected student may start a new application in the club's next cycle.
    const reapply = !alumni && application?.status === "REJECTED" && recruitment.available;
    // A current member has no application to start here: the club's own page is the next step (web bug: members saw "Start application").
    const member = !alumni && !!me.data?.memberships?.some(item => item.clubId === club.id && !item.alumniSince);
    const closed = !application && (!recruitment.available || member || alumni);
    const applyLabel = start.isPending ? "Opening…" : reapply ? "Apply again" : application ? draft ? "Continue draft" : "View status" : "Start application";
    const deadlineText = recruitment.deadline ? `Application deadline: ${recruitmentDate(recruitment.deadline)}` : "";
    const apply = () => {
      setError("");
      if (application && !reapply) router.push({ pathname: "/application/[id]", params: { id: application.id } });
      else start.mutate(club.id);
    };
    const follow = (variant: "primary" | "secondary") => (
      <Button full variant={variant} size="large" testID="club-follow" icon={following ? BookmarkFilled : Bookmark} label={following ? "Saved" : "Save"} accessibilityHint={following ? `Removes ${club.name} from your saved clubs` : `Saves ${club.name} to your saved clubs`} disabled={saved.query.isPending || alumni} onPress={() => saved.setSaved(club, !following)} />
    );
    const share = <Button full variant="secondary" size="large" testID="club-share" icon={Share} label="Share" onPress={() => setSharing(true)} />;
    const action = (
      <View style={{ gap: 10 }}>
        {member ? (
          <>
            <Button full size="large" testID="club-workspace" icon={ArrowRight} label="Open club workspace" onPress={() => router.push({ pathname: "/my-club/[clubId]", params: { clubId: club.id } })} />
            <View style={{ flexDirection: "row", gap: 10 }}><View style={{ flex: 1 }}>{follow("secondary")}</View><View style={{ flex: 1 }}>{share}</View></View>
            <Text variant="small">You’re a member of this club.</Text>
          </>
        ) : closed ? (
          <>
            <View style={{ flexDirection: "row", gap: 10 }}><View style={{ flex: 1 }}>{follow(alumni ? "secondary" : "primary")}</View><View style={{ flex: 1 }}>{share}</View></View>
            <Text variant="small">{alumni ? ALUMNI_REFUSALS.apply : recruitment.expired ? "The application deadline has passed · Save it to find it again in Saved clubs" : "Applications aren’t open yet · Save it to find it again in Saved clubs"}</Text>
          </>
        ) : (
          <>
            <Button full size="large" testID="club-apply" icon={start.isPending ? undefined : ArrowRight} loading={start.isPending} disabled={me.isPending} label={applyLabel} onPress={apply} />
            <View style={{ flexDirection: "row", gap: 10 }}><View style={{ flex: 1 }}>{follow("secondary")}</View><View style={{ flex: 1 }}>{share}</View></View>
            {deadlineText ? <Text variant="small">{recruitment.closingSoon ? "Closing soon · " : ""}{deadlineText}</Text> : null}
          </>
        )}
        {application ? <StatusChip label={applicationStatusLabel(application.status)} code={applicationStatusCode(application.status)} /> : null}
        {error ? <Text variant="small" color={colors.destructive} accessibilityRole="alert" testID="club-action-error">{error}</Text> : null}
      </View>
    );
    const events = (club.publicEvents ?? []).filter(event => +new Date(event.endDate || event.date) >= now);
    return (
      <>
        <ClubIdentity club={club} action={action} />
        {club.claimed === false ? <UnclaimedNotice /> : null}
        <AboutSection club={club} />
        <MembersSection club={club} />
        <RecruitmentSection club={club} deadlineText={deadlineText} expired={recruitment.expired} application={application} />
        <LifeSection club={club} />
        <FaqSection club={club} />
        <ClubEventsSection events={events} onOpen={event => router.push({ pathname: "/events/[id]", params: { id: event.id } })} />
        {reportable ? <Button full variant="ghost" label="Block this club" testID="club-block" onPress={() => setBlocking({ id: club.id, name: club.name })} /> : null}
        <ShareSheet open={sharing} onClose={() => setSharing(false)} target={clubShareTarget(club)} />
      </>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <ScreenScroll top={top} dock={pane} onRefresh={refresh} testID={pane ? "club-pane" : "club-screen"}>{body}</ScreenScroll>
      <Header title={club?.name ?? "Club"} back={!pane} scanner={pane ? false : undefined} fitTitle actions={reportable ? <ReportButton target={{ type: "club", id: club.id }} subject="this club" club={{ id: club.id, name: club.name }} /> : undefined} />
      <BlockClubSheet club={blocking} onClose={() => setBlocking(null)} />
      {notice.element}
    </View>
  );
}

function ClubSkeleton() {
  return (
    <View accessibilityLabel="Loading club profile…" accessibilityRole="progressbar" style={{ gap: 16 }}>
      <Card padded={false} style={{ overflow: "hidden" }}>
        <Skeleton height={112} radius={0} />
        <View style={{ padding: 16, gap: 12 }}>
          <Skeleton width={72} height={72} radius={16} style={{ marginTop: -52 }} />
          <Skeleton width="70%" height={28} /><Skeleton width="92%" /><Skeleton width="30%" height={11} />
          <Skeleton height={48} radius={24} style={{ marginTop: 8 }} />
        </View>
      </Card>
      <Skeleton width="30%" height={22} />
      <Card style={{ gap: 10 }}><Skeleton /><Skeleton width="94%" /><Skeleton width="80%" /></Card>
    </View>
  );
}
