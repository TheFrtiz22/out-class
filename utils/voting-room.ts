import type { Prisma } from "@prisma/client";
import type { AppTransactionClient } from "@/utils/prisma";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { editorValue } from "@/lib/editor-value";
import { publicChoice, roomTally } from "@/lib/voting-room";
export function roomFingerprint(value:unknown) { return createHash("sha256").update(editorValue(value)).digest("hex"); }

/** Domain-separated key from the existing server-only secret (same derivation pattern as
 * utils/admin-elevation.ts). No secret configured means no tokens: callers keep the strict revision check. */
function roomViewKey(){
  const secret=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY;
  return secret?createHash("sha256").update("outclass-voting-room-view-v1\0"+secret).digest():null;
}
type RoomView={sessionId:string;revision:number;viewedAt:string;memberId:string};
const roomViewPayload=(v:RoomView)=>JSON.stringify([v.sessionId,v.revision,v.viewedAt,v.memberId]);
/** Binds a room snapshot's server read time to that snapshot, session, revision and viewer. */
export function signRoomView(v:RoomView){const key=roomViewKey();return key?createHmac("sha256",key).update(roomViewPayload(v)).digest("hex"):null;}
export function verifyRoomView(v:RoomView,token:string|undefined|null){
  const key=roomViewKey();if(!key||!token||!/^[a-f0-9]{64}$/.test(token))return false;
  const expected=createHmac("sha256",key).update(roomViewPayload(v)).digest();
  return timingSafeEqual(expected,Buffer.from(token,"hex"));
}

/** Every room projection, rule and tally reads only these ballot fields (lib/voting-room.ts RoomEntry). */
export const roomBallotSelect = { memberId: true, decision: true, revision: true } as const;
export const roomInclude = { participants: true, candidates: { orderBy: { position: "asc" as const } }, passes: { orderBy: { number: "asc" as const }, include: { candidates: { orderBy: { position: "asc" as const }, include: { ballots: { select: roomBallotSelect } } } } } };
export type LiveRoom = Prisma.VotingSessionGetPayload<{ include: typeof roomInclude }>;
/** Round-wide counts read confirmed outcomes and room access only, never ballots (lib/voting-target-summary.ts). */
export const roomOutcomeInclude = { participants: true, candidates: { orderBy: { position: "asc" as const } }, passes: { orderBy: { number: "asc" as const }, include: { candidates: { orderBy: { position: "asc" as const } } } } };
export type RoomOutcomes = Prisma.VotingSessionGetPayload<{ include: typeof roomOutcomeInclude }>;
/**
 * The room as `roomInclude` describes it. Ballots come from one flat, indexed read joined here by
 * (pass, applicant): Prisma's nested include matched 12,000 ballots to their candidates in about
 * 150 ms per poll for a 400-applicant, 30-voter room, and every voter polls every few seconds.
 */
async function loadRoomWithBallots(tx: AppTransactionClient, clubId: string, sessionId: string): Promise<LiveRoom | null> {
  const room = await tx.votingSession.findFirst({ where: { id: sessionId, clubId, mode: "LIVE" }, include: roomOutcomeInclude });
  if (!room) return null;
  const ballots = await tx.votingBallot.findMany({ where: { sessionId: room.id }, select: { passNumber: true, applicationId: true, ...roomBallotSelect } });
  const byEntry = new Map<string, LiveRoom["passes"][number]["candidates"][number]["ballots"]>();
  for (const { passNumber, applicationId, ...ballot } of ballots) {
    const key = `${passNumber}:${applicationId}`, entry = byEntry.get(key);
    if (entry) entry.push(ballot); else byEntry.set(key, [ballot]);
  }
  return { ...room, passes: room.passes.map(pass => ({ ...pass, candidates: pass.candidates.map(entry => ({ ...entry, ballots: byEntry.get(`${pass.number}:${entry.applicationId}`) ?? [] })) })) };
}
const lockVotingSession = (tx: AppTransactionClient, clubId: string, sessionId: string) => tx.$queryRaw`SELECT id FROM "VotingSession" WHERE id=${sessionId} AND "clubId"=${clubId} FOR UPDATE`;
export async function loadVotingRoom(tx: AppTransactionClient, clubId: string, sessionId: string, write = false) {
  if (write) await lockVotingSession(tx, clubId, sessionId);
  return votingScope(tx, clubId, await loadRoomWithBallots(tx, clubId, sessionId), write);
}
/**
 * The locked room as casting one ballot needs it: `candidates` and `passes` hold only the applicant and pass voted on,
 * and `ballots` only this member's own. Ballots in one session wait for each other on the session row, so loading every
 * earlier ballot here made each vote slower as a large session went on. Never use it for outcomes, tallies or a projection.
 */
export async function loadVotingRoomForBallot(tx: AppTransactionClient, clubId: string, sessionId: string, entry: { passNumber: number; applicationId: string; memberId: string }) {
  await lockVotingSession(tx, clubId, sessionId);
  const { passNumber: number, applicationId, memberId } = entry;
  const s: LiveRoom | null = await tx.votingSession.findFirst({ where: { id: sessionId, clubId, mode: "LIVE" }, include: {
    participants: true, candidates: { where: { applicationId } },
    passes: { where: { number }, include: { candidates: { where: { applicationId }, include: { ballots: { where: { memberId }, select: roomBallotSelect } } } } },
  } });
  return votingScope(tx, clubId, s, true);
}
/**
 * The room as one viewer's snapshot needs it (projectVotingRoom). Everyone in the room reads this every few seconds, so
 * earlier applicants carry a `tally` counted by the database plus this member's own ballot, not every ballot cast on
 * them: near the end of a 500-applicant, 40-voter session that was 20,000 rows per read. The applicant on screen keeps
 * every ballot. Never use it for another member's ballot, or for `ballots` of an applicant who is not on screen.
 */
export async function loadVotingRoomForViewer(tx: AppTransactionClient, clubId: string, sessionId: string, memberId: string) {
  const { s: room, round, cycle } = await votingScope(tx, clubId, await tx.votingSession.findFirst({ where: { id: sessionId, clubId, mode: "LIVE" }, include: roomOutcomeInclude }), false);
  const onScreen = room.activeApplicationId ? { passNumber: room.currentPass, applicationId: room.activeApplicationId } : null;
  const ballots = await tx.votingBallot.findMany({ where: { sessionId: room.id, OR: [{ memberId }, ...(onScreen ? [onScreen] : [])] }, select: { passNumber: true, applicationId: true, ...roomBallotSelect } });
  const counts = await tx.votingBallot.groupBy({ by: ["passNumber", "applicationId", "decision"], where: { sessionId: room.id }, _count: { _all: true } });
  const key = (e: { passNumber: number; applicationId: string }) => `${e.passNumber}:${e.applicationId}`;
  const byEntry = new Map<string, LiveRoom["passes"][number]["candidates"][number]["ballots"]>(), tallies = new Map<string, ReturnType<typeof roomTally>>();
  for (const { passNumber, applicationId, ...ballot } of ballots) {
    const k = key({ passNumber, applicationId }), entry = byEntry.get(k);
    if (entry) entry.push(ballot); else byEntry.set(k, [ballot]);
  }
  for (const row of counts) {
    const tally = tallies.get(key(row)) ?? { ACCEPT: 0, HOLD: 0, REJECT: 0 }, choice = publicChoice(row.decision);
    if (choice !== "UNREVIEWED") tally[choice] += row._count._all;
    tallies.set(key(row), tally);
  }
  const screen = onScreen && key(onScreen);
  const s = { ...room, passes: room.passes.map(pass => ({ ...pass, candidates: pass.candidates.map(entry => {
    const k = key({ passNumber: pass.number, applicationId: entry.applicationId }), own = byEntry.get(k) ?? [];
    // The applicant on screen is counted from the ballots read above, so its total and its ballots always agree.
    return { ...entry, ballots: own, tally: k === screen ? roomTally({ ballots: own }) : tallies.get(k) ?? { ACCEPT: 0, HOLD: 0, REJECT: 0 } };
  }) })) };
  return { s, round, cycle };
}
/**
 * The room as one applicant's slide needs it: who may see it, and only this applicant's place in the session. No ballots
 * and no other applicants, so a slide costs the same for the last applicant of a large session as for the first.
 */
export async function loadVotingRoomForSlide(tx: AppTransactionClient, clubId: string, sessionId: string, applicationId: string) {
  return votingScope(tx, clubId, await tx.votingSession.findFirst({ where: { id: sessionId, clubId, mode: "LIVE" }, include: {
    participants: true, candidates: { where: { applicationId } },
    passes: { orderBy: { number: "asc" }, include: { candidates: { where: { applicationId } } } },
  } }), false);
}
async function votingScope<S extends RoomOutcomes>(tx: AppTransactionClient, clubId: string, s: S | null, write: boolean) {
  if (!s) throw Error("Voting room unavailable.");
  const round = await tx.pipelineRound.findFirst({ where: { id: s.roundId, clubId } });
  const cycle = s.cycleId ? await tx.recruitmentCycle.findFirst({ where: { id: s.cycleId, clubId } }) : null;
  if (!round || !cycle || (write && (round.archivedAt || cycle.archivedAt))) throw Error("Voting scope unavailable or archived.");
  return { s, round, cycle };
}
export { roomAuthority,requireRoomLeader,projectVotingRoom,undoableDecision,onRoomRoster,roomRosterIds } from "@/lib/voting-room-projection";
