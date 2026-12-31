import {meetingDetails} from "@/lib/voting-session-setup";
import type { Prisma } from "@prisma/client";
import { hasPermission, type ClubPermission } from "@/lib/permissions";
import { roomOutcomes, roomTally, publicChoice, roomCommandResultSchema, isOpenElectorate } from "@/lib/voting-room";
import type { z } from "zod";

export type UndoableDecision=NonNullable<z.infer<typeof roomCommandResultSchema>["decision"]>;
type UndoRoom={revision:number;state:string;currentPass:number;activeApplicationId:string|null;finalizedAt:Date|string|null;passes:{number:number;candidates:{applicationId:string;ballotState:string;ballots:unknown[]}[]}[]};
/**
 * The one Undo rule, shared by UNDO_DECISION and the leader's room snapshot so Undo shows exactly when the
 * server will accept it. `receipt` is a stored command result. Its decision is undoable only while it is the
 * latest room activity (its revision is the room's), in the current pass, with the room OPEN or PAUSED, the
 * applicant still confirmed, and the next applicant current and untouched (no ballot, voting not opened).
 */
export function undoableDecision(s:UndoRoom,receipt:unknown):UndoableDecision|null{
  const saved=roomCommandResultSchema.safeParse(receipt),decision=saved.success?saved.data.decision:undefined;
  if(!saved.success||!decision||s.finalizedAt||saved.data.revision!==s.revision||decision.passNumber!==s.currentPass||!["OPEN","PAUSED"].includes(s.state)||s.activeApplicationId!==decision.nextApplicationId)return null;
  const pass=s.passes.find(p=>p.number===s.currentPass),old=pass?.candidates.find(c=>c.applicationId===decision.applicationId),current=pass?.candidates.find(c=>c.applicationId===s.activeApplicationId);
  if(old?.ballotState!=="CONFIRMED"||current&&(current.ballots.length>0||current.ballotState!=="PENDING"))return null;
  return decision;
}
import { roundTargetSummary, sessionTargetSummary } from "@/lib/voting-target-summary";
export type LiveRoom=Prisma.VotingSessionGetPayload<{include:typeof import("@/utils/voting-room").roomInclude}>;
type RoomOutcomes=Prisma.VotingSessionGetPayload<{include:typeof import("@/utils/voting-room").roomOutcomeInclude}>;
/** A viewer's read may hold only some ballots of an entry, with the counts in `tally` (utils/voting-room.ts loadVotingRoomForViewer). */
type CountedRoom=Omit<LiveRoom,"passes">&{passes:(Omit<LiveRoom["passes"][number],"candidates">&{candidates:(LiveRoom["passes"][number]["candidates"][number]&{tally?:ReturnType<typeof roomTally>})[]})[]};
type RoomAccess=Pick<LiveRoom,"leaderMemberIds"|"participants"|"presentationOptions">;
type Member={id:string}&NonNullable<Parameters<typeof hasPermission>[0]>;
export function roomAuthority(s: RoomAccess, m: Member, anonymous: boolean) {
  if (!hasPermission(m, "applications.review") || (!anonymous && !hasPermission(m, "applicants.identify"))) throw Error("Voting presentation access denied.");
  const leader = s.leaderMemberIds.includes(m.id) && hasPermission(m, "decisions.start");
  // Open-electorate sessions: any member who may vote can join. Legacy sessions: only their saved voter list.
  const voter = (s.participants.some(p => p.memberId === m.id) || isOpenElectorate(s.presentationOptions)) && hasPermission(m, "decisions.vote");
  const observer = hasPermission(m, "decisions.view");
  if (!leader && !voter && !observer) throw Error("Voting room access denied.");
  return { leader, voter, observer };
}
/** This session's voter roster: members who joined (open electorate) or the saved list (legacy). */
export function roomRosterIds(s: { presentationOptions: unknown; participants: { memberId: string; joinedAt: Date | string | null }[] }) {
  const open = isOpenElectorate(s.presentationOptions);
  return s.participants.filter(p => !open || p.joinedAt).map(p => p.memberId);
}
/** Ballots and discussion requests need a place on the roster, not only the permission to join. */
export function onRoomRoster(s: Parameters<typeof roomRosterIds>[0], memberId: string) {
  return roomRosterIds(s).includes(memberId);
}
export function requireRoomLeader(s: Pick<LiveRoom,"leaderMemberIds">, m: Member, capability: ClubPermission) {
  if (!s.leaderMemberIds.includes(m.id) || !hasPermission(m, capability) || !hasPermission(m,"decisions.start")) throw Error("Current session leadership permission required.");
}
/** A deliberate projection: no other member's ballot or open tally leaves the server. */
/** `round.final`: no later non-archived round exists, so passing admits (class size) rather than advances. */
export function projectVotingRoom(s: CountedRoom, m: Member, anonymous: boolean, round: { name: string; final: boolean } | null = null) {
  const permissions = roomAuthority(s,m,anonymous), outcomes = roomOutcomes(s);
  return {
    meeting:(()=>{const m=meetingDetails((s.presentationOptions as {meeting?:unknown})?.meeting);if(!m)return null;const {announcedUserIds,...visible}=m;return {...visible,announced:announcedUserIds.length>0};})(),
    id:s.id, clubId:s.clubId, cycleId:s.cycleId!, roundId:s.roundId, revision:s.revision, status:s.state,ballotRosterSize:s.participants.length,ballotsReceived:s.passes.find(p=>p.number===s.currentPass)?.candidates.find(c=>c.applicationId===s.activeApplicationId)?.ballots.length??0,
    currentApplicantId:s.activeApplicationId, passNumber:s.currentPass, targetSize:s.targetUnset?null:s.targetSize,
    // Counts from confirmed outcomes only (the same `outcomes` every room viewer already receives); no ballots.
    targetSummary:sessionTargetSummary({revision:s.revision,targetSize:s.targetSize,targetUnset:s.targetUnset,outcomes,round}),
    finalizedAt:s.finalizedAt, displayConfig:s.displayConfig, permissions:{...permissions,
      canEnd:permissions.leader&&hasPermission(m,"decisions.finish"),
      canFinalize:permissions.leader&&hasPermission(m,"decisions.manage")&&hasPermission(m,"decisions.publish")&&hasPermission(m,"applicants.identify"),
      canCorrect:permissions.leader&&hasPermission(m,"decisions.manage"),
      canDecideWithoutVote:permissions.leader&&hasPermission(m,"decisions.manage")},
    outcomes, queue:outcomes.filter(o=>o.outcome==="HOLD"||o.outcome==="UNREVIEWED"), accepted:outcomes.filter(o=>o.outcome==="ACCEPT").length,
    history:s.passes.map(p=>({number:p.number,status:p.state,candidates:p.candidates.map(c=>{
      const own=c.ballots.find(b=>b.memberId===m.id),closed=c.ballotState==="CLOSED"||c.ballotState==="CONFIRMED";
      return {applicationId:c.applicationId,position:c.position,ballotState:c.ballotState,outcome:publicChoice(c.confirmedDecision),
        // A leader decision made without (or despite) a vote; ballot totals stay separate. The stored flag
        // covers decisions with no ballot; the override fallback covers decisions made after ballots were
        // cast (the flag stays false there) and rows confirmed before 20261109150000.
        withoutVote:c.withoutVote||(!!c.override&&c.override===c.confirmedDecision),ownBallot:own?{choice:publicChoice(own.decision),revision:own.revision}:null,
        ...(closed?{totals:c.tally??roomTally(c)}:{})};
    })})),
  };
}

/**
 * Entire-round scope: canonical outcomes from every live voting room in the
 * round that this member could open (same rule as the room itself), counts
 * only. Cancelled rooms are excluded; `partial` says some rooms were not
 * counted. No applicant IDs, ballots or tallies are returned.
 */
export function projectRoundTargetSummary(rooms: RoomOutcomes[], m: Member, round: { name: string; final: boolean; anonymousReview: boolean }, truncated = false) {
  if (!hasPermission(m, "applications.review") || (!round.anonymousReview && !hasPermission(m, "applicants.identify"))) throw Error("Applicant access denied.");
  const live = rooms.filter(s => meetingDetails((s.presentationOptions as { meeting?: unknown })?.meeting)?.status !== "CANCELLED");
  const visible = live.filter(s => { try { roomAuthority(s, m, round.anonymousReview); return true; } catch { return false; } });
  const summary = roundTargetSummary({ round, sessions: visible.map(s => ({ id: s.id, createdAt: s.createdAt, revision: s.revision, targetSize: s.targetSize, targetUnset: s.targetUnset, outcomes: roomOutcomes(s) })) });
  return { ...summary, sessions: visible.length, partial: truncated || visible.length < live.length };
}
