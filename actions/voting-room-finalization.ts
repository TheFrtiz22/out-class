"use server";
import {meetingDetails} from "@/lib/voting-session-setup";
import { votingReadLimits } from "@/lib/voting-transaction-limits";
import { prisma } from "@/utils/prisma";
import { requireClubPermission } from "@/utils/auth";
import { authorizeClubTransaction } from "@/lib/club-transaction-authorization";
import { clubWriteTransaction,votingWriteLimits } from "@/utils/club-write-transaction";
import { roomScope,finalizationPreviewInput,finalizeRoomInput } from "@/lib/voting-room";
import { loadVotingRoom,requireRoomLeader,roomFingerprint,roomAuthority } from "@/utils/voting-room";
import { votingFinalizationPlan } from "@/utils/voting-finalization";
import { publishRecruitmentDecisions } from "@/utils/recruitment-offers";
import { stagedIsStale } from "@/lib/staged-decisions";
import { anonymousApplicantLabel } from "@/lib/anonymous-review";
import { Prisma, type AppStatus } from "@prisma/client";
import {z} from "zod";
import {decisionPublicationGuard} from "@/lib/decision-publication-guard";
import {publishDecisionCommunication} from "@/utils/decision-communications";
import { hasPermission } from "@/lib/permissions";
import { ActionError, actionResult } from "@/lib/action-result";
import { recusedApplicationIds } from "@/lib/recusal";
import { boundedParse } from "@/lib/bounded-input";
import { supportContext } from "@/utils/support-audit";
import { assertDecisionReleaseEnabled } from "@/lib/decision-release";
const caps=["applications.review","decisions.start","decisions.manage","decisions.publish","applicants.identify"] as const;
export async function getLiveVotingSummary(input:unknown){
 const d=roomScope.parse(input),{user}=await requireClubPermission(d.clubId,["applications.review","decisions.start"]);
 return prisma.$transaction(async tx=>{
  const m=await authorizeClubTransaction(tx,d.clubId,user.id,["applications.review","decisions.start"],{readOnly:true});const {s,round}=await loadVotingRoom(tx,d.clubId,d.sessionId);requireRoomLeader(s,m,"decisions.start");roomAuthority(s,m,round.anonymousReview);
  const rows=await tx.application.findMany({where:{clubId:d.clubId,id:{in:s.candidates.map(c=>c.applicationId)}},include:{round:true,student:{select:{studentProfile:{select:{firstName:true,lastName:true}}}}}});
  const rounds=await tx.pipelineRound.findMany({where:{clubId:d.clubId,archivedAt:null,order:{gt:round.order}},orderBy:{order:"asc"},select:{id:true,name:true}});
  return {revision:s.revision,rounds,labels:rows.map(a=>({id:a.id,label:round.anonymousReview||a.round.anonymousReview?anonymousApplicantLabel(a.id):a.student.studentProfile?`${a.student.studentProfile.firstName} ${a.student.studentProfile.lastName}`:"Applicant"}))};
 },votingReadLimits);
}
export async function previewLiveVotingFinalization(input:unknown){
 const d=finalizationPreviewInput.parse(input),{user}=await requireClubPermission(d.clubId,[...caps]);
 return prisma.$transaction(async tx=>{const m=await authorizeClubTransaction(tx,d.clubId,user.id,[...caps,...(d.mapping.kind==="ADVANCE"?["recruitment.manage" as const]:[])],{readOnly:true});const {s}=await loadVotingRoom(tx,d.clubId,d.sessionId);requireRoomLeader(s,m,"decisions.publish");if(meetingDetails((s.presentationOptions as {meeting?:unknown})?.meeting)?.status==='CANCELLED'||s.state!=="COMPLETED"||s.finalizedAt)throw Error("End voting before previewing unfinalized decisions.");return votingFinalizationPlan(tx,s,d.mapping);},votingReadLimits);
}
export async function finalizeLiveVotingRoom(input:unknown){
 const d=finalizeRoomInput.parse(input),{user}=await requireClubPermission(d.clubId,[...caps]);
 try{return {ok:true as const,result:await clubWriteTransaction(async tx=>{
  const m=await authorizeClubTransaction(tx,d.clubId,user.id,[...caps,...(d.mapping.kind==="ADVANCE"?["recruitment.manage" as const]:[])]);const {s}=await loadVotingRoom(tx,d.clubId,d.sessionId,true);requireRoomLeader(s,m,"decisions.publish");
  const fingerprint=roomFingerprint(d),key={sessionId:s.id,requestId:d.requestId},prior=await tx.votingRoomCommand.findUnique({where:{sessionId_requestId:key}});
  if(prior){if(prior.actorId!==user.id||prior.fingerprint!==fingerprint)throw Error("Request ID reused with different content.");return {revision:s.revision};}
  if(meetingDetails((s.presentationOptions as {meeting?:unknown})?.meeting)?.status==='CANCELLED'||s.state!=="COMPLETED"||s.finalizedAt||s.revision!==d.revision)throw Error("Session changed. Preview decisions again.");
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Application" WHERE "clubId"=${d.clubId} AND id IN (${Prisma.join(s.candidates.map(c=>c.applicationId))}) ORDER BY id FOR UPDATE`);
  const plan=await votingFinalizationPlan(tx,s,d.mapping);if(plan.stale.length)throw Error(`Application changed since voting began: ${plan.stale.map(a=>`${a.label} (${a.reason})`).join("; ")}. Nothing was finalized; review these applicants first.`);if(plan.guard!==d.guard)throw Error("Applicant or pipeline state changed. Preview decisions again.");
  // Finalizing records each outcome as a staged decision and changes nothing an applicant can see:
  // status, round, offer, letter and notification are applied together by Send (sendLiveVotingNotifications).
  const staged:{applicationId:string;stagedId:string;guard:string;fromRoundId:string;toStatus:string;toRoundId:string;replaced?:{outcome:string;targetStatus:string;targetRoundId:string|null;stagedById:string}}[]=[];
  // A decision already staged for one of these applicants (in Decide or another room) is replaced; the audit keeps it.
  const earlier=await tx.stagedDecision.findMany({where:{clubId:d.clubId,applicationId:{in:plan.changes.map(c=>c.applicationId)}},select:{applicationId:true,outcome:true,targetStatus:true,targetRoundId:true,stagedById:true}});
  for(const c of plan.changes){
   if(c.outcome==="HOLD"||c.outcome==="UNREVIEWED")continue;
   const moves=c.toRoundId!==c.fromRoundId;if(!moves&&c.toStatus===c.fromStatus)continue;
   const outcome=moves?"ROUND":c.toStatus==="ACCEPTED"?"ACCEPT":c.toStatus==="REJECTED"?"REJECT":c.toStatus==="WAITLISTED"?"WAITLIST":"ADVANCE";
   const values={outcome,targetStatus:c.toStatus as AppStatus,targetRoundId:moves?c.toRoundId:null,expectedStatus:c.fromStatus as AppStatus,expectedRoundId:c.fromRoundId,stagedById:m.id};
   const row=await tx.stagedDecision.upsert({where:{applicationId:c.applicationId},create:{clubId:d.clubId,applicationId:c.applicationId,...values},update:values,select:{id:true}});
   const prior=earlier.find(e=>e.applicationId===c.applicationId);
   staged.push({applicationId:c.applicationId,stagedId:row.id,guard:c.guard,fromRoundId:c.fromRoundId,toStatus:c.toStatus,toRoundId:c.toRoundId,...(prior?{replaced:{outcome:prior.outcome,targetStatus:prior.targetStatus,targetRoundId:prior.targetRoundId,stagedById:prior.stagedById}}:{})});
  }
  await tx.votingSession.update({where:{id:s.id},data:{finalizedAt:new Date(),revision:{increment:1}}});const result={revision:s.revision+1};
  await tx.auditLog.create({data:{clubId:d.clubId,actorId:user.id,targetId:s.id,action:"voting.room.finalized",details:{mapping:d.mapping,changes:plan.changes.map(({label:_label,...change})=>change),staged,release:"ON_SEND"}}});await tx.votingRoomCommand.create({data:{...key,actorId:user.id,fingerprint,result}});return result;
 },votingWriteLimits)};}catch(e){if(e instanceof Error&&/^(Session changed|Applicant or pipeline|Application changed since|An application changed since voting started|Choose an active)/.test(e.message))return {ok:false as const,message:e.message};throw e;}
}
/** Send releases a finalized room. Each staged outcome is rechecked against the application it was made for,
 * then status, round, offer (its response window starts now), letter and notification are committed together.
 * A room already sent, or whose decisions were released from Decide › Send, releases nothing new. */
const stagedRecord=z.object({applicationId:z.string(),stagedId:z.string(),guard:z.string(),fromRoundId:z.string(),toStatus:z.string(),toRoundId:z.string()});
// A refusal (an applicant changed after finalization) reaches the leader who pressed Send.
export async function sendLiveVotingNotifications(input:unknown){
 return actionResult(()=>sendRoom(input),"sendLiveVotingNotifications");
}
async function sendRoom(input:unknown){
 const d=roomScope.extend({requestId:z.string().uuid(),confirmed:z.literal(true)}).parse(input),{user}=await requireClubPermission(d.clubId,[...caps]);
 // Finalizing only stages outcomes, so Send is where a room waits for the release switch. Checked here because a
 // round move below is a direct update, not publishRecruitmentDecision.
 assertDecisionReleaseEnabled();
 if(await supportContext())throw new ActionError("Exit temporary support impersonation before sending decisions.","FORBIDDEN");
 return clubWriteTransaction(async tx=>{
  const m=await authorizeClubTransaction(tx,d.clubId,user.id,caps);
  const {s}=await loadVotingRoom(tx,d.clubId,d.sessionId,true).catch((e:unknown)=>{throw e instanceof Error&&/archived/.test(e.message)?new ActionError("This room's round or cycle was archived after finalization. Nothing was sent; send these decisions from Decide › Send.","STALE"):e;});
  requireRoomLeader(s,m,"decisions.publish");
  if(!s.finalizedAt)throw new ActionError("Finalize decisions before sending them.","STALE");
  const fingerprint=roomFingerprint(d),key={sessionId:s.id,requestId:d.requestId},prior=await tx.votingRoomCommand.findUnique({where:{sessionId_requestId:key}});
  if(prior){if(prior.actorId!==user.id||prior.fingerprint!==fingerprint)throw new ActionError("Request ID reused with different content.","CONFLICT");return z.object({sent:z.number().int().nonnegative()}).parse(prior.result);}
  const audit=await tx.auditLog.findFirst({where:{clubId:d.clubId,targetId:s.id,action:"voting.room.finalized"},orderBy:{createdAt:"desc"}});
  const staged=z.object({release:z.literal("ON_SEND"),staged:z.array(stagedRecord)}).safeParse(audit?.details);
  // Moving applicants between rounds needs the same access at Send as it did at finalization.
  if(staged.success&&staged.data.staged.some(e=>e.toRoundId!==e.fromRoundId)&&!hasPermission(m,"recruitment.manage"))throw new ActionError("Moving applicants to another round needs recruitment management access.","FORBIDDEN");
  const sent=staged.success?await releaseStaged(tx,s,staged.data.staged,{userId:user.id,memberId:m.id}):await sendFinalizedBeforeRelease(tx,s,d.clubId,audit?.details,user.id);
  const result={sent};await tx.auditLog.create({data:{clubId:d.clubId,actorId:user.id,targetId:s.id,action:"voting.room.notifications.requested",details:{count:sent}}});await tx.votingRoomCommand.create({data:{...key,actorId:user.id,fingerprint,result}});return result;
 },votingWriteLimits);
}
type Tx=Parameters<Parameters<typeof clubWriteTransaction>[0]>[0];
type Room={id:string;clubId:string;cycleId:string|null};
async function releaseStaged(tx:Tx,s:Room,entries:z.infer<typeof stagedRecord>[],actor:{userId:string;memberId:string}){
 const actorId=actor.userId;
 // A finalized room is immutable, so the record of an earlier Send is its audit entry.
 if(!entries.length||await tx.auditLog.findFirst({where:{clubId:s.clubId,targetId:s.id,action:"voting.room.notifications.requested"},select:{id:true}}))return 0;
 const ids=[...new Set(entries.map(e=>e.applicationId))].sort();
 await tx.$queryRaw(Prisma.sql`SELECT id FROM "Application" WHERE "clubId"=${s.clubId} AND id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`);
 const [rows,stagedRows,rounds,recused]=await Promise.all([
  tx.application.findMany({where:{clubId:s.clubId,id:{in:ids}}}),
  tx.stagedDecision.findMany({where:{clubId:s.clubId,id:{in:entries.map(e=>e.stagedId)}}}),
  tx.pipelineRound.findMany({where:{clubId:s.clubId,archivedAt:null},select:{id:true}}),
  recusedApplicationIds(tx,ids,actor.memberId),
 ]);
 // The room is released together: one changed applicant refuses the whole Send and is named (by anonymous
 // label) so the leader can review it; the others can still be sent from Decide › Send.
 const refused:{label:string;reason:string}[]=[],refuse=(applicationId:string,reason:string)=>refused.push({label:anonymousApplicantLabel(applicationId),reason});
 const apply:{entry:z.infer<typeof stagedRecord>;app:(typeof rows)[number];item:(typeof stagedRows)[number]}[]=[];
 for(const entry of entries){
  const app=rows.find(a=>a.id===entry.applicationId),item=stagedRows.find(r=>r.id===entry.stagedId&&r.applicationId===entry.applicationId);
  if(!app||app.recruitmentCycleId!==s.cycleId){refuse(entry.applicationId,"no longer in this cycle");continue;}
  // Already released from Decide › Send: the applicant has this outcome, so nothing is sent twice.
  if(!item&&app.status===entry.toStatus&&app.roundId===entry.toRoundId)continue;
  if(!item||stagedIsStale(item,app)||decisionPublicationGuard(app)!==entry.guard||item.targetStatus!==entry.toStatus||(item.targetRoundId??app.roundId)!==entry.toRoundId){refuse(app.id,"changed after finalization");continue;}
  if(item.targetRoundId&&!rounds.some(r=>r.id===item.targetRoundId)){refuse(app.id,"its target round is no longer active");continue;}
  // The same limits as Decide › Send: never the sender's own application, never one they stepped out of.
  if(app.studentId===actorId){refuse(app.id,"is your own application");continue;}
  if(recused.has(app.id)){refuse(app.id,"you have stepped out of reviewing this applicant");continue;}
  apply.push({entry,app,item});
 }
 if(refused.length)throw new ActionError(`Nothing was sent. Review ${refused.map(r=>`${r.label} (${r.reason})`).join("; ")}, then send the others from Decide › Send.`,"STALE");
 // Written in groups, not one applicant at a time: a room holds hundreds of applicants and is released in one
 // transaction. Support sessions are refused above, so audit rows can be written together.
 const moves=apply.filter(a=>a.item.targetRoundId),groups=new Map<string,typeof moves>();
 for(const move of moves){const key=`${move.item.targetRoundId}:${move.item.targetStatus}`;groups.set(key,[...(groups.get(key)??[]),move]);}
 for(const group of groups.values()){
  // The Application notification trigger tells each applicant about the new round, as for any staged move.
  const {targetRoundId,targetStatus}=group[0].item;
  const moved=await tx.application.updateMany({where:{clubId:s.clubId,id:{in:group.map(a=>a.app.id)}},data:{roundId:targetRoundId!,status:targetStatus}});
  if(moved.count!==group.length)throw new ActionError("Recruitment decisions changed while sending. Nothing was sent; refresh to see where they stand.","STALE");
 }
 if(moves.length)await tx.auditLog.createMany({data:moves.map(({app,item})=>({clubId:s.clubId,actorId,targetId:app.id,action:"club.round.move",details:{sessionId:s.id,staged:item.id,previousRoundId:app.roundId,newRoundId:item.targetRoundId,previousStatus:app.status,status:item.targetStatus}}))});
 await publishRecruitmentDecisions(tx,s.clubId,apply.filter(a=>!a.item.targetRoundId).map(({app,item})=>({applicationId:app.id,roundId:app.roundId,expectedStatus:app.status,status:item.targetStatus})),actorId);
 if(apply.length&&(await tx.stagedDecision.deleteMany({where:{clubId:s.clubId,id:{in:apply.map(a=>a.item.id)}}})).count!==apply.length)throw new ActionError("Another leader sent or changed these decisions at the same time. Nothing was sent; refresh to see where they stand.","STALE");
 return apply.length;
}
/** Rooms finalized before release-on-send already hold their outcomes; only their messages remain. */
async function sendFinalizedBeforeRelease(tx:Tx,s:Room,clubId:string,details:unknown,actorId:string){
 const record=boundedParse(z.object({finalGuards:z.array(z.object({applicationId:z.string(),guard:z.string()}))}),details);
 const rows=await tx.application.findMany({where:{clubId,id:{in:record.finalGuards.map(r=>r.applicationId)}}});
 if(rows.length!==record.finalGuards.length||rows.some(a=>a.recruitmentCycleId!==s.cycleId||decisionPublicationGuard(a)!==record.finalGuards.find(r=>r.applicationId===a.id)?.guard))throw new ActionError("Recruitment decisions changed. Review their current communication workflow before sending.","STALE");
 let sent=0;
 for(const a of rows){
  const final=["ACCEPTED","REJECTED"].includes(a.status),eventKey=final?`decision:${a.id}:${a.decisionVersion}`:`voting-round:${s.id}:${a.id}`;
  if(await tx.userNotification.findUnique({where:{userId_eventKey:{userId:a.studentId,eventKey}}}))continue;
  if(final)await publishDecisionCommunication(tx,a.id,actorId);
  // outclass_notify returns void, which $queryRaw cannot read back; $executeRaw only runs it.
  else await tx.$executeRaw`SELECT outclass_notify(${a.studentId},${clubId},${eventKey},'APPLICATION','Application update','Your application has advanced. Open OutClass for your current round.','/applications')`;
  sent++;
 }
 return sent;
}
