import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { activeMemberWhere } from "@/lib/permissions";
import type { FrozenLetterSettings } from "@/lib/decision-schedule";
import type { AppTransactionClient } from '@/utils/prisma';
import { decisionTypes, decisionDestination, resolveLetter, letterKindFor, type LetterDecision } from '@/lib/decision-letters';
import { clubAssetReference } from '@/lib/club-assets';
const communicationSelect={id:true,status:true,decisionVersion:true,studentId:true,clubId:true,round:{select:{name:true,order:true,clubId:true}},student:{select:{studentProfile:{select:{firstName:true,lastName:true}}}},club:{select:{name:true,color:true,logoUrl:true,decisionLetterTemplates:true,sendFormalDecisionLetters:true}},recruitmentOffer:{select:{expiresAt:true}}} as const;
type CommunicationApplication=Prisma.ApplicationGetPayload<{select:typeof communicationSelect}>;
const letterBranding=(app:CommunicationApplication,settings?:FrozenLetterSettings)=>settings ?? {enabled:app.club.sendFormalDecisionLetters,templates:app.club.decisionLetterTemplates,name:app.club.name,color:app.club.color,logoUrl:app.club.logoUrl};
// Only this club's own round names the round or counts as earlier; anything else is treated as final.
const ownRound=(app:CommunicationApplication)=>app.round?.clubId===app.clubId?app.round:null;
/** One applicant's letter. `laterRound`: a rejection before the club's last active round gets the "didn't advance" letter, not the final one. */
function letterData(app:CommunicationApplication,branding:ReturnType<typeof letterBranding>,laterRound:boolean,now:Date,names?:{firstName:string;fullName:string}){
 const profile=app.student.studentProfile;
 return {applicationId:app.id,clubId:app.clubId,version:app.decisionVersion,decision:app.status,content:resolveLetter(letterKindFor(app.status as LetterDecision,laterRound),branding.templates,{roundName:ownRound(app)?.name ?? null,firstName:names?.firstName ?? profile?.firstName ?? 'Student',fullName:names?.fullName ?? (profile ? `${profile.firstName} ${profile.lastName}` : 'Student'),clubName:branding.name,date:now,expiresAt:app.recruitmentOffer?.expiresAt ?? null,logoReference:clubAssetReference.safeParse(branding.logoUrl).success?branding.logoUrl:null,accent:branding.color})};
}
const noticeData=(app:CommunicationApplication,letterId?:string)=>({userId:app.studentId,clubId:app.clubId,type:'DECISION' as const,title:`Your decision from ${app.club.name} is available`,body:'Open your decision on OutClass.',href:decisionDestination(app.id,letterId),eventKey:`decision:${app.id}:${app.decisionVersion}`});
const communicationAudits=(app:CommunicationApplication,actorId:string,letterId?:string)=>[...(letterId ? ['recruitment.letter.published'] : []),'recruitment.notification.created','recruitment.email.queued'].map(action=>({actorId,clubId:app.clubId,targetId:letterId ?? app.id,action,details:{applicationId:app.id,version:app.decisionVersion}}));
/** Invoked only by the canonical publisher under its Club serialization lock. */
export async function publishDecisionCommunication(tx:AppTransactionClient,applicationId:string,actorId:string,settings?:FrozenLetterSettings,names?:{firstName:string;fullName:string}) {
 const app=await tx.application.findUniqueOrThrow({where:{id:applicationId},select:communicationSelect});
 if (!(decisionTypes as readonly string[]).includes(app.status)) return;
 const branding=letterBranding(app,settings),round=ownRound(app);
 const laterRound=round&&branding.enabled&&app.status==='REJECTED'?await tx.pipelineRound.count({where:{clubId:app.clubId,archivedAt:null,order:{gt:round.order}}})>0:false;
 const letter=branding.enabled ? await tx.decisionLetter.create({data:letterData(app,branding,laterRound,new Date(),names)}) : null;
 await tx.userNotification.create({data:noticeData(app,letter?.id)});
 // The canonical INSERT trigger atomically queues NotificationEmailOutbox.
 // Individual domain events pass through the existing support attribution layer.
 for (const data of communicationAudits(app,actorId,letter?.id)) await tx.auditLog.create({data});
}
/** The same letters, notices and audit events for many applicants of one club, written together. Invoked only by the
 * batch publisher (publishRecruitmentDecisions), whose callers refuse support sessions: audit rows are written as one batch. */
export async function publishDecisionCommunications(tx:AppTransactionClient,clubId:string,applicationIds:string[],actorId:string) {
 const apps=(await tx.application.findMany({where:{clubId,id:{in:applicationIds}},select:communicationSelect,orderBy:{id:'asc'}})).filter(app=>(decisionTypes as readonly string[]).includes(app.status));
 if(!apps.length)return;
 const now=new Date(),orders=(await tx.pipelineRound.findMany({where:{clubId,archivedAt:null},select:{order:true}})).map(r=>r.order);
 const letters=new Map<string,string>(),rows=apps.flatMap(app=>{
  const branding=letterBranding(app),round=ownRound(app);
  if(!branding.enabled)return [];
  const id=randomUUID();letters.set(app.id,id);
  return [{id,...letterData(app,branding,!!round&&app.status==='REJECTED'&&orders.some(order=>order>round.order),now)}];
 });
 if(rows.length)await tx.decisionLetter.createMany({data:rows});
 // One INSERT still fires the per-row triggers that queue each email and signal each inbox.
 await tx.userNotification.createMany({data:apps.map(app=>noticeData(app,letters.get(app.id)))});
 await tx.auditLog.createMany({data:apps.flatMap(app=>communicationAudits(app,actorId,letters.get(app.id)))});
}
export async function offerResponseNotification(tx:AppTransactionClient,app:{id:string;clubId:string;studentId:string},offerId:string,response:'ACCEPT'|'DECLINE') {
 const club=await tx.club.findUniqueOrThrow({where:{id:app.clubId},select:{name:true}});
 await tx.userNotification.upsert({where:{userId_eventKey:{userId:app.studentId,eventKey:`offer:${offerId}:${response}`}},update:{},create:{userId:app.studentId,clubId:app.clubId,type:'OFFER_RESPONSE',title:response==='ACCEPT'?`You're now a member of ${club.name}.`:`You declined ${club.name}'s offer.`,body:'Your response has been recorded.',href:decisionDestination(app.id),eventKey:`offer:${offerId}:${response}`}});
}

/** When an admitted applicant declines, a spot may open. Tell the members who
 * publish decisions how many applicants are waitlisted in the same cycle, and
 * link straight to the waitlist. Nothing is promoted automatically: a leader
 * still decides who gets the next offer. No applicant name is included. */
export async function declinedOfferLeaderNotification(tx:AppTransactionClient,app:{id:string;clubId:string},offerId:string) {
 const source=await tx.application.findUniqueOrThrow({where:{id:app.id},select:{recruitmentCycleId:true,club:{select:{name:true}}}});
 const waitlisted=await tx.application.count({where:{clubId:app.clubId,status:'WAITLISTED',...(source.recruitmentCycleId?{recruitmentCycleId:source.recruitmentCycleId}:{})}});
 const leaders=await tx.clubMember.findMany({where:{clubId:app.clubId,...activeMemberWhere,OR:[{isOwner:true},{permissions:{hasEvery:['decisions.manage','applicants.identify']}}]},select:{userId:true}});
 if(!leaders.length) return 0;
 const body=waitlisted?`${waitlisted} applicant${waitlisted===1?' is':'s are'} on the waitlist. Review the waitlist if you want to offer the spot.`:'No one is on the waitlist for this cycle.';
 const result=await tx.userNotification.createMany({skipDuplicates:true,data:leaders.map(l=>({userId:l.userId,clubId:app.clubId,type:'APPLICATION',title:`An offer to join ${source.club.name} was declined`,body,href:`/club/${encodeURIComponent(app.clubId)}/workspace?section=recruitment&tool=applicants&decision=waitlisted`,eventKey:`offer:${offerId}:declined:leaders`}))});
 return result.count;
}
