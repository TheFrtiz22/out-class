import { z } from "zod";
import {meetingDetailsSchema} from "@/lib/voting-session-setup";
import { votingDisplaySchema, defaultVotingDisplay } from "@/lib/voting-presentation";
import { votingRulesSchema } from "@/lib/voting-rules";

export const roomChoice = z.enum(["ACCEPT", "HOLD", "REJECT"]);
export const storedChoice = { ACCEPT: "PASS", HOLD: "HOLD", REJECT: "NOT_PASS" } as const;
export function publicChoice(value: string | null):"ACCEPT"|"HOLD"|"REJECT"|"UNREVIEWED" { return value === "PASS" ? "ACCEPT" : value === "NOT_PASS" ? "REJECT" : value === "HOLD" ? "HOLD" : "UNREVIEWED"; }
export const roomScope = z.object({ clubId: z.string().uuid(), sessionId: z.string().uuid() }).strict();
export const liveRoomFields=["photo","name","major","academicYear","scholarStatus","gpa","sat","act","resumeHighlight","interviewScore","finalInterviewThoughts","additionalObservations"] as const;
export type LiveRoomField=typeof liveRoomFields[number];
export const roomPresentationSchema=z.object({fields:z.array(z.enum(liveRoomFields)).max(liveRoomFields.length).refine(v=>new Set(v).size===v.length),highlights:z.record(z.string().uuid(),z.string().uuid()).default({}),meeting:meetingDetailsSchema.optional(),
  /** Absent means leader-confirmed voting (the original behaviour). */
  rules:votingRulesSchema.optional(),
  /** Set by the server on every session created or edited since the voter picker was retired (see isOpenElectorate). */
  electorate:z.literal("OPEN").optional()}).strict();
/**
 * Open electorate: any current member who may vote in the club joins with the join QR or link, and joining
 * adds them to the session's voters (a VotingParticipant row with joinedAt). Sessions without the marker were
 * set up with a saved voter list and keep it (legacy): only those listed members may join or vote.
 */
export const OPEN_ELECTORATE="OPEN" as const;
export function isOpenElectorate(presentationOptions:unknown){return !!presentationOptions&&typeof presentationOptions==="object"&&(presentationOptions as {electorate?:unknown}).electorate===OPEN_ELECTORATE;}
/** Most people one session can hold as voters (the ballot rule snapshot's bound). */
export const MAX_ROOM_VOTERS=500;
/** One running (open or paused) live session per round and cycle: starting or reopening another is refused. */
export const ROUND_SESSION_OPEN_MESSAGE="Another voting session for this round is already open. End it before starting this one.";
export function otherOpenRoundSession<T extends {id:string;clubId:string;roundId:string;cycleId?:string|null;mode?:string|null;state:string;finalizedAt?:unknown}>(sessions:readonly T[],s:Pick<T,"id"|"clubId"|"roundId"|"cycleId">){
  return sessions.find(o=>o.id!==s.id&&o.clubId===s.clubId&&o.roundId===s.roundId&&(o.cycleId??null)===(s.cycleId??null)&&o.mode==="LIVE"&&(o.state==="OPEN"||o.state==="PAUSED")&&!o.finalizedAt);
}
/** Slide fields read by the voting loaders themselves, outside the Applicant Display contract. */
const slideOnlyFields=["scholarStatus","resumeHighlight","interviewScore","finalInterviewThoughts","additionalObservations"] as const;
export function roomDisplayConfig(fields:LiveRoomField[]){return {version:1 as const,fields:liveRoomFields.filter((f):f is Exclude<LiveRoomField,typeof slideOnlyFields[number]>=>fields.includes(f)&&!(slideOnlyFields as readonly string[]).includes(f))};}
export function liveRoomPath(clubId:string,sessionId:string,view:"leader"|"present"|"member"="member",demo=false){return `/voting/rooms/${encodeURIComponent(sessionId)}?clubId=${encodeURIComponent(clubId)}&view=${view}${demo?"&demo=1":""}`;}
export const createRoomSchema = roomScope.extend({
  cycleId: z.string().uuid(), roundId: z.string().uuid(),
  leaderMemberIds: z.array(z.string().uuid()).min(1).max(50),
  /** Legacy: sessions no longer take a saved voter list. Older clients may still send one; it is ignored. */
  participantIds: z.array(z.string().uuid()).max(500).default([]),
  applicationIds: z.array(z.string().uuid()).min(1).max(2000),
  targetSize: z.number().int().min(1).max(2000).nullable().default(null), displayConfig: votingDisplaySchema.default(defaultVotingDisplay),
  presentationOptions:roomPresentationSchema.optional(), notifyVoters:z.boolean().optional(),
});
export const roomCommandSchema = roomScope.extend({ requestId: z.string().uuid(), revision: z.number().int().nonnegative(),
  action: z.enum(["START", "OPEN_VOTING", "CLOSE_VOTING", "CONFIRM", "ACCEPT_WITHOUT_VOTE", "ADVANCE", "NEXT_PASS", "END", "FINALIZE", "CORRECT", "DECIDE_AND_ADVANCE", "PASS_WITHOUT_VOTE_AND_ADVANCE", "DECIDE_WITHOUT_VOTE_AND_ADVANCE", "UNDO_DECISION"]),
  undoRequestId: z.string().uuid().optional(),
  confirmed: z.boolean().optional(),
  applicationId: z.string().uuid().optional(), passNumber: z.number().int().positive().optional(),
  choice: roomChoice.optional(), reason: z.string().trim().min(1).max(1000).optional(),
  /** Threshold rooms: explicitly recount without voters who lost eligibility (reason required). */
  resolveElectorate: z.boolean().optional(),
  /** Database time the leader's room snapshot was read (snapshot.viewedAt); bounds the ballot-only drift check. */
  viewedAt: z.string().datetime().optional(),
  /** Server HMAC binding viewedAt to that snapshot's session, revision and viewer (snapshot.viewToken). */
  viewToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export const roomBallotSchema = roomScope.extend({ requestId: z.string().uuid(), passNumber: z.number().int().positive(), applicationId: z.string().uuid(), choice: roomChoice, ballotRevision: z.number().int().nonnegative().nullable() });
/** The room moved to another applicant after this viewer's last snapshot: a normal race, not a failure. */
export class VotingPresentationChanged extends Error { readonly stale=true as const; constructor(message="Voting presentation changed. Reload the page to continue."){super(message);this.name="VotingPresentationChanged";} }
export function isStalePresentation(value:unknown):value is {stale:true}{return !!value&&typeof value==="object"&&(value as {stale?:unknown}).stale===true;}
/** The applicant on screen is the viewer: nobody sees or votes on their own application. Carries no applicant data. */
export type OwnApplicationPresentation={ownApplication:true};
export const OWN_APPLICATION_MESSAGE="You’re the applicant on screen; you can’t see or vote on this one.";
export function isOwnApplicationPresentation(value:unknown):value is OwnApplicationPresentation{return !!value&&typeof value==="object"&&(value as {ownApplication?:unknown}).ownApplication===true;}
export function uniqueSelection(values: string[]) { if (new Set(values).size !== values.length) throw Error("Duplicate selection."); }
export type RoomEntry = { applicationId: string; passNumber?: number; position: number; ballotState: string; confirmedDecision: string | null; ballots: { memberId: string; decision: string; revision: number }[] };
export function roomOutcomes(s: { candidates: { applicationId: string }[]; passes: { number: number; candidates: Pick<RoomEntry, "applicationId" | "confirmedDecision">[] }[] }) {
  return s.candidates.map(c => {
    const ordered=[...s.passes].sort((a,b)=>b.number-a.number);
    // An unfinished revisit does not erase the previously confirmed Hold.
    const pass = ordered.find(p => p.candidates.some(e => e.applicationId === c.applicationId && e.confirmedDecision))
      ?? ordered.find(p => p.candidates.some(e => e.applicationId === c.applicationId));
    const entry = pass?.candidates.find(e => e.applicationId === c.applicationId);
    return { applicationId: c.applicationId, passNumber: pass?.number ?? 0, outcome: publicChoice(entry?.confirmedDecision ?? null) };
  });
}
export function roomTally(entry: { ballots: readonly { decision: string }[] }) { return { ACCEPT: entry.ballots.filter(b => b.decision === "PASS").length, HOLD: entry.ballots.filter(b => b.decision === "HOLD").length, REJECT: entry.ballots.filter(b => b.decision === "NOT_PASS").length }; }
export function recommendedOutcome(entry: RoomEntry, _count?: number) {
  const choice=leadingBallotChoice(roomTally(entry));return choice?storedChoice[choice]:null;
}
export function leadingBallotChoice(totals:ReturnType<typeof roomTally>){const highest=Math.max(...Object.values(totals)),leaders=Object.entries(totals).filter(([,n])=>n===highest);return highest>0&&leaders.length===1?leaders[0][0] as keyof typeof storedChoice:null;}
export const finalizationMapping=z.discriminatedUnion("kind",[
 z.object({kind:z.literal("ADVANCE"),roundId:z.string().uuid()}).strict(),
 z.object({kind:z.literal("ADMISSION")}).strict(),
]);
export const finalizationPreviewInput=roomScope.extend({mapping:finalizationMapping});
export const finalizeRoomInput=finalizationPreviewInput.extend({requestId:z.string().uuid(),revision:z.number().int().nonnegative(),guard:z.string().regex(/^[a-f0-9]{64}$/),confirmed:z.literal(true)});

export const outcomeLabels={ACCEPT:"Pass",HOLD:"Hold",REJECT:"Do not pass",UNREVIEWED:"Unreviewed"} as const;
export const savedOutcomeLabels={ACCEPT:"Passed",HOLD:"Held",REJECT:"Not passed"} as const;
export type RoomResult={outcome:keyof typeof savedOutcomeLabels;withoutVote:boolean};
/** The between-applicant result slide: outcome only, never ballot totals. Without-vote wording matches the pass history. */
export function resultOutcomeLabel({outcome,withoutVote}:RoomResult){
  // Hold is the club's private marker for a later voting session, never an applicant-facing decision.
  if(outcome==="HOLD")return "Held for another vote";
  return withoutVote?`${savedOutcomeLabels[outcome]} without a vote`:savedOutcomeLabels[outcome];
}
/** A candidate's confirmed outcome as every room viewer already receives it (room.history), or null while undecided. */
export function confirmedResult(history:readonly {number:number;candidates:readonly {applicationId:string;ballotState:string;outcome:string;withoutVote?:boolean}[]}[],passNumber:number,applicationId:string):RoomResult|null{
  const c=history.find(p=>p.number===passNumber)?.candidates.find(c=>c.applicationId===applicationId);
  if(!c||c.ballotState!=="CONFIRMED"||!(c.outcome in savedOutcomeLabels))return null;
  return {outcome:c.outcome as RoomResult["outcome"],withoutVote:!!c.withoutVote};
}
/**
 * Whether a viewer moving from the applicant it last showed to the room's current one should animate: only between
 * neighbours in the same pass (one advance, or one Undo back), or from a pass's last applicant to its end.
 * Anything else (several advances missed while a tab was hidden or offline, a new pass) is reconciled directly to the
 * current applicant, never by replaying the transitions this viewer missed.
 */
export function adjacentApplicants(history:readonly {number:number;candidates:readonly {applicationId:string;position:number}[]}[],from:{passNumber:number;applicationId:string},to:{passNumber:number;applicationId:string|null}){
  if(from.passNumber!==to.passNumber)return false;
  const candidates=history.find(p=>p.number===from.passNumber)?.candidates??[];
  const a=candidates.find(c=>c.applicationId===from.applicationId);
  if(!a)return false;
  if(to.applicationId===null)return a.position===Math.max(...candidates.map(c=>c.position));
  const b=candidates.find(c=>c.applicationId===to.applicationId);
  return !!b&&Math.abs(b.position-a.position)===1;
}
export const decisionReceiptSchema=z.object({requestId:z.string().uuid(),applicationId:z.string().uuid(),passNumber:z.number().int().positive(),choice:roomChoice,nextApplicationId:z.string().uuid().nullable(),withoutVote:z.boolean()}).strict();
export const roomCommandResultSchema=z.object({revision:z.number().int().nonnegative(),decision:decisionReceiptSchema.optional(),undone:z.boolean().optional()}).strict();
// Voting after an interview round starts with what the interviews found; other rounds start without it. Either can be changed.
const interviewEvidence:LiveRoomField[]=["interviewScore","finalInterviewThoughts"];
export function interviewRoundFields(fields:LiveRoomField[],type?:string|null):LiveRoomField[]{const interview=type==="INTERVIEW"||type==="GROUP_INTERVIEW";return interview?[...fields,...interviewEvidence.filter(f=>!fields.includes(f))]:fields.filter(f=>!interviewEvidence.includes(f));}


/** What ending voting leaves unresolved, naming only the groups that have someone in them. */
export function endVotingDescription(held:number,unreviewed:number){
 const parts=[held&&`${held} held`,unreviewed&&`${unreviewed} unreviewed`].filter(Boolean) as string[];
 const left=parts.length?`${parts.join(" and ")} applicant${held+unreviewed===1?"":"s"} will stay unresolved. `:"Every applicant has an outcome. ";
 return `${left}No messages will be sent.`;
}
