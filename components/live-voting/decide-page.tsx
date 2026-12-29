"use client";
import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useDemoMode } from "@/contexts/demo-context";
import { DECISION_SHEET_IMPORT_PERMISSIONS, hasPermission, type ClubAccess } from "@/lib/permissions";
import { canExport } from "@/lib/club-exports-access";
import { clubFeatureOn } from "@/lib/club-features";
import { canLeaveWorkspace, decideAccess } from "@/lib/product-navigation";
import { decisionsHref, legacyVotingHistoryHref } from "@/lib/voting-navigation";
import { useStagedDecisions } from "@/hooks/use-staged-decisions";
import { stagedToSend } from "@/lib/staged-decisions";
import { decideCounts, decideTab, decideTabs, overviewDefaultRound, pendingApplicantsHref, readyToSend, roundsFromRooms, type DecideStep, type DecideTab } from "@/lib/decide";
import { listLiveVotingRooms } from "@/lib/voting-room-api";
import { getWorkspaceRounds } from "@/lib/workspace-api";
import { liveRoomPath } from "@/lib/voting-room";
import { navigateWithinClub } from "@/lib/workspace-navigation";
import { pluralize } from "@/lib/copy/terms";
import { Stepper, StepperNav } from "@/components/ui/stepper";
import { RoundSelect } from "@/components/ui/round-select";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { LoadingState } from "@/components/ui/loading-state";
import { WorkspaceLoading } from "@/components/workspace-loading";
import { DecisionSchedules } from "@/components/decision-schedules";
import { ActionWorkflow } from "@/components/product/action-workflow";
import { ClubExportLink } from "@/components/club-export-link";
import { Upload } from "@/components/icons";
import { DecideOverview } from "./decide-overview";
const VotingRoomLanding = dynamic(() => import("./room-landing").then(m => m.VotingRoomLanding), { loading: () => <WorkspaceLoading label="Loading voting sessions…" layout="rows" rows={3} /> });
const StagedDecisionsPanel = dynamic(() => import("@/components/applicant-review/staged-decisions-panel").then(m => m.StagedDecisionsPanel), { loading: () => <LoadingState label="Loading saved decisions…" layout="rows" rows={2} /> });
const DecisionSheetImporter = dynamic(() => import("@/components/decision-sheet-importer").then(m => m.DecisionSheetImporter), { loading: () => <LoadingState label="Loading the upload form…" layout="form" rows={1} /> });
const DecisionTemplateEditor = dynamic(() => import("@/components/communications/template-editor").then(m => m.DecisionTemplateEditor), { loading: () => <WorkspaceLoading label="Loading decision letters…" layout="form" rows={3} /> });

type DecideMember = ClubAccess & { club?: { name?: string; features?: unknown } };
type Rooms = Awaited<ReturnType<typeof listLiveVotingRooms>>;

const noRounds: never[] = [];
/**
 * Decide: pick a round, see its Overview (the default tab), then Review, Voting room and Send as ordered steps. The round
 * lives in the URL (`roundId`), as does the tab (`decisionTab`). Each step reuses the existing screen: the shared
 * applicant review (decisions are saved, not sent), the Voting room, and Send (saved decisions, letters, scheduled
 * sends). Board sessions are read-only history (FE-27).
 */
export function DecidePage({ clubId, member }: { clubId: string; member: DecideMember }) {
  const params = useSearchParams(), router = useRouter(), demo = useDemoMode();
  const access = decideAccess(member);
  const tab = decideTab(params.get("decisionTab"), access);
  const roundId = params.get("roundId") ?? "", cycleId = params.get("cycleId") ?? undefined;
  const canManageRounds = hasPermission(member, "recruitment.manage");
  // Rooms (counts and the ready-to-send list) need voting read access; the server filters them to this member.
  const identity = `${clubId}:${roundId}:${cycleId}:${demo.isDemoEnabled}:${member.permissions?.join()}`;
  const [rooms, setRooms] = useState<{ identity: string; rows: Rooms; failed?: boolean } | null>(null), [retry, setRetry] = useState(0);
  const [allRooms, setAllRooms] = useState<Rooms | null>(null);
  const [managedRounds, setManagedRounds] = useState<{ id: string; name: string; active?: number }[] | null>(null);
  useEffect(() => {
    if (!access.canVote || !demo.ready) return;
    let current = true;
    listLiveVotingRooms({ clubId, ...(cycleId ? { cycleId } : {}), ...(roundId ? { roundId } : {}) })
      .then(rows => { if (current) setRooms({ identity, rows }) })
      .catch(() => { if (current) setRooms({ identity, rows: [], failed: true }) });
    const reload = () => setRetry(n => n + 1);
    window.addEventListener("focus", reload);
    return () => { current = false; window.removeEventListener("focus", reload) };
  }, [identity, access.canVote, demo.ready, retry]);
  // Round picker: the club's rounds for recruitment managers; otherwise the rounds this member has sessions in.
  useEffect(() => {
    if (!demo.ready) return;
    let current = true;
    if (canManageRounds) getWorkspaceRounds(clubId, cycleId ? { cycleId } : {}).then(rows => { if (current) setManagedRounds(rows.map(r => ({ id: r.id, name: r.name, active: r.active }))) }).catch(() => { if (current) setManagedRounds(null) });
    else if (access.canVote) listLiveVotingRooms({ clubId }).then(rows => { if (current) setAllRooms(rows) }).catch(() => { if (current) setAllRooms(null) });
    return () => { current = false };
  }, [clubId, cycleId, canManageRounds, access.canVote, demo.ready]);
  const rows = rooms?.identity === identity ? rooms.rows : null, roomsFailed = !!rooms?.failed && rooms.identity === identity;
  // Decisions saved during review wait on Send too, so the Send badge counts them with closed sessions.
  const staged = useStagedDecisions(clubId, { enabled: access.canSend && !!access.canDecide, rounds: noRounds });
  // Out-of-date decisions are skipped by Send, so the badge leaves them out, like the panel's "Send all N".
  const stagedCount = stagedToSend(staged.items.values(), roundId).length;
  const counts = rows || staged.loaded ? decideCounts(rows ?? [], stagedCount) : null;
  const rounds = managedRounds ?? (allRooms ? roundsFromRooms(allRooms) : []);
  const search = params.toString();
  const go = (href: string, replace = false) => { if (!canLeaveWorkspace()) return; if (navigateWithinClub(href, replace)) return; if (replace) router.replace(href, { scroll: false }); else router.push(href, { scroll: false }) };
  const setRound = (value: string) => {
    const next = new URLSearchParams(search);
    // "All rounds" is an explicit empty roundId, so Overview never replaces that choice with a default round.
    next.set("roundId", value);
    // Pushed, not replaced: Back and Forward restore the round as well as the tab.
    go(`/club/${encodeURIComponent(clubId)}/workspace?${next}`);
  };
  // Overview opens on the current round when the URL names none: written into the URL (replace, so Back skips it).
  const needsDefault = tab === "overview" && !params.has("roundId");
  const roundsKnown = rounds.length > 0 && (!access.canVote || !!rows || roomsFailed);
  const defaultRound = needsDefault && roundsKnown ? overviewDefaultRound(rounds, rows) : null;
  useEffect(() => {
    if (!defaultRound) return;
    const next = new URLSearchParams(search);
    next.set("roundId", defaultRound);
    const href = `/club/${encodeURIComponent(clubId)}/workspace?${next}`;
    if (!navigateWithinClub(href, true)) router.replace(href, { scroll: false });
  }, [defaultRound, search, clubId, router]);
  if (!tab) return <p role="alert">Decide is unavailable with your current access.</p>;
  const label = (step: DecideStep) => {
    const count = counts?.[step];
    return count == null ? undefined : step === "voting" ? `${pluralize(count, "session")} to run` : `${pluralize(count, "applicant")} ready to send`;
  };
  // Overview (the default tab) leads the stepper; Review, Voting room and Send follow as ordered steps.
  const steps = decideTabs.filter(step => decideTab(step.id, access) === step.id);
  const index = steps.findIndex(step => step.id === tab);
  const open = (step: DecideTab) => go(decisionsHref(clubId, step, search));
  return <div className="oc-decide space-y-5">
    <div className="oc-decide-header">
      <Stepper label="Decide steps" className="oc-decide-steps" current={tab} onSelect={open}
        steps={steps.map(step => ({ id: step.id, label: <>{step.label}{step.id !== "overview" && label(step.id) && <span className="sr-only">, {label(step.id)}</span>}</>, badge: step.id === "overview" ? undefined : counts?.[step.id] ?? undefined }))} />
      {rounds.length > 0 && <RoundSelect rounds={rounds} value={rounds.some(r => r.id === roundId) ? roundId : ""} onChange={setRound} className="oc-decide-round" />}
    </div>
    <section aria-label={steps[index]?.label} className="space-y-6">
      {tab === "overview" && <DecideOverview clubId={clubId} member={member} access={access} rows={rows} failed={roomsFailed} onRetry={() => setRetry(n => n + 1)} roundId={roundId} cycleId={cycleId} stepHref={step => decisionsHref(clubId, step, search)} />}
      {tab === "review" && access.canDecide && <ReviewStep clubId={clubId} roundId={roundId} rounds={managedRounds} />}
      {tab === "review" && access.canDecide && <DecisionSheetPanel clubId={clubId} member={member} roundId={roundId} roundName={rounds.find(r => r.id === roundId)?.name} sendHref={decisionsHref(clubId, "letters", search)} onImported={staged.reload} />}
      {tab === "voting" && access.canVote && <VotingRoomLanding clubId={clubId} />}
      {tab === "letters" && access.canSend && <>{access.canDecide && <StagedDecisionsPanel clubId={clubId} roundId={roundId || undefined} />}<SendStep clubId={clubId} member={member} rows={rows} failed={roomsFailed} onRetry={() => setRetry(n => n + 1)} canVote={access.canVote} canScheduled={access.canScheduled} roundId={roundId} /></>}
    </section>
    <StepperNav onBack={index > 0 ? () => open(steps[index - 1].id) : undefined} backLabel={index > 0 ? `Back to ${steps[index - 1].label}` : undefined}
      onNext={index >= 0 && index < steps.length - 1 ? () => open(steps[index + 1].id) : undefined} nextLabel={index < steps.length - 1 ? `Next: ${steps[index + 1]?.label}` : undefined} />
  </div>;
}

/**
 * Step 1: a short summary and a link. The review itself is the Applicants review flow (decisions are saved, not
 * sent), so this step does not repeat the Applicants table. The count is Pipeline by round's "in progress" count.
 */
function ReviewStep({ clubId, roundId, rounds }: { clubId: string; roundId: string; rounds: { id: string; name: string; active?: number }[] | null }) {
  const round = rounds?.find(r => r.id === roundId);
  const active = round ? round.active : rounds && !roundId ? rounds.reduce((n, r) => n + (r.active ?? 0), 0) : undefined;
  return <Panel as="section" aria-labelledby="decide-review-heading" className="oc-workspace-stack">
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 id="decide-review-heading" className="oc-section-heading">Review</h2>
      <Button asChild variant="outline" size="sm"><Link scroll={false} href={pendingApplicantsHref(clubId, roundId, true)}>Review in Applicants</Link></Button></div>
    <p className="text-sm text-muted-foreground">{active != null ? `${pluralize(active, "applicant in progress", "applicants in progress")}${round ? ` in ${round.name}` : ""}. ` : ""}Decisions you save there wait here for Send.</p>
  </Panel>;
}

/**
 * The decision sheet, also in Applicants' Export and Import menus. It downloads the round picked above. Each button
 * keeps the same permission, club switch and Demo checks as there, and the server checks them again. "Go to Send" keeps
 * the round, so Send opens on the same applicants and not on every round's saved decisions.
 */
function DecisionSheetPanel({ clubId, member, roundId, roundName, sendHref, onImported }: { clubId: string; member: DecideMember; roundId: string; roundName?: string; sendHref: string; onImported: () => Promise<void> }) {
  const demo = useDemoMode();
  const [uploading, setUploading] = useState(false);
  const csvOn = !demo.isDemoEnabled && clubFeatureOn(member.club, "csvExport");
  const sheetDownload = csvOn && canExport(member, "decision-sheet");
  const sheetUpload = csvOn && DECISION_SHEET_IMPORT_PERMISSIONS.every(permission => hasPermission(member, permission));
  if (!sheetDownload && !sheetUpload) return null;
  return <Panel as="section" aria-labelledby="decide-sheet-heading" className="oc-workspace-stack">
    <h2 id="decide-sheet-heading" className="oc-section-heading">Decide in a spreadsheet</h2>
    <p className="text-sm text-muted-foreground">{sheetDownload && `The decision sheet lists applicants still waiting for a decision in ${roundId ? roundName ?? "this round" : "every round"}. `}{sheetUpload && "Uploaded decisions wait for Send."}</p>
    <div className="flex flex-wrap items-center gap-3">
      <ClubExportLink clubId={clubId} kind="decision-sheet" membership={member} label="Download decision sheet" filter={roundId} variant="outline" />
      {sheetUpload && <Button variant="outline" size="sm" onClick={() => setUploading(true)}><Upload aria-hidden="true" className="size-4" />Upload decision sheet</Button>}
    </div>
    {sheetUpload && <ActionWorkflow title="Upload decision sheet" description="Stage decisions made outside OutClass. Nothing is sent until you send from Decide." open={uploading} onOpenChange={setUploading} presentation="sheet">
      <DecisionSheetImporter clubId={clubId} decideHref={sendHref} decideLabel="Go to Send" onImported={onImported} />
    </ActionWorkflow>}
  </Panel>;
}

/** Step 2: what is ready to send in this round, letters by outcome, individual decisions, and scheduled sends. */
function SendStep({ clubId, member, rows, failed, onRetry, canVote, canScheduled, roundId }: {
  clubId: string; member: DecideMember; rows: Rooms | null; failed: boolean; onRetry: () => void
  canVote: boolean; canScheduled: boolean; roundId: string
}) {
  const demo = useDemoMode();
  const ready = rows?.filter(readyToSend) ?? [];
  const canLetters = hasPermission(member, "recruitment.manage");
  return <>
    {/* Applicants still pending a decision: a step-level link, not part of the letters card. The decisions already
        sent download here too, under ClubExportLink's own permission, club switch and Demo checks. */}
    <div className="flex flex-wrap justify-end gap-3"><ClubExportLink clubId={clubId} kind="decisions" membership={member} label="Export decisions" filter={roundId} variant="outline" /><Button asChild variant="outline" size="sm"><Link scroll={false} href={pendingApplicantsHref(clubId, roundId)}>Open applicants</Link></Button></div>
    {canVote && <Panel as="section" aria-labelledby="decide-ready-heading" className="oc-workspace-stack">
      <h2 id="decide-ready-heading" className="oc-section-heading">Ready to send</h2>
      <p className="text-sm text-muted-foreground">Closed voting sessions whose outcomes haven’t been sent. Each one shows Accepted, Waitlisted and Not accepted counts before you send or schedule it.</p>
      {failed ? <div role="alert"><p>Voting sessions could not be loaded.</p><Button variant="outline" onClick={onRetry}>Retry</Button></div>
        : !rows ? <LoadingState label="Loading sessions ready to send…" layout="rows" rows={2} />
        : !ready.length ? <p className="text-sm text-muted-foreground">Nothing is waiting to send in this round.</p>
        : <ul className="divide-y border-y">{ready.map(r => <li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div><p className="font-medium">{r.meeting?.name ?? r.roundName}</p><p className="text-sm text-muted-foreground">{r.cycleName} · {r.roundName} · {pluralize(r.applicantCount, "applicant")}</p></div>
            <Button asChild variant="outline" size="sm"><Link scroll={false} href={r.mode === "LIVE" ? `${liveRoomPath(clubId, r.id, r.view, demo.isDemoEnabled)}&cycleId=${encodeURIComponent(r.cycleId ?? "")}&roundId=${encodeURIComponent(r.roundId)}` : legacyVotingHistoryHref(clubId, r.id, demo.isDemoEnabled)}>{r.mode === "LIVE" ? "Review and send" : "View history"}<span className="sr-only"> · {r.meeting?.name ?? r.roundName}</span></Link></Button>
          </li>)}</ul>}
    </Panel>}
    <Panel as="section" aria-labelledby="decide-letters-heading" className="oc-workspace-stack">
      <h2 id="decide-letters-heading" className="oc-section-heading">Decision letters</h2>
      {canLetters ? <DecisionTemplateEditor clubId={clubId} inline /> : <p role="status" className="text-sm text-muted-foreground">Letter template editing requires recruitment management access.</p>}
    </Panel>
    {canScheduled && <DecisionSchedules clubId={clubId} />}
  </>;
}
