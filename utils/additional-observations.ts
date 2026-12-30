import type {Prisma} from '@prisma/client';
import type {AppTransactionClient} from '@/utils/prisma';
import {authorizeClubTransaction} from '@/lib/club-transaction-authorization';
import {hasPermission} from '@/lib/permissions';
import {interviewCapabilities} from '@/lib/interview-access';
import {assertNotRecused} from '@/lib/recusal';
import {observationSnapshot,type AdditionalObservation} from '@/lib/additional-observations';
/** The applicant half of observation access, shared by the single read and the whole-room lock at START. */
function assertObservable(app:Prisma.ApplicationGetPayload<{include:{round:true}}>|null|undefined,member:Parameters<typeof hasPermission>[0],userId:string):asserts app is Prisma.ApplicationGetPayload<{include:{round:true}}>{
 if(!app||!app.recruitmentCycleId||app.studentId===userId||app.round.anonymousReview||!hasPermission(member,'applicants.identify'))throw Error('Additional observations are unavailable. An authorized identified applicant in a recruitment cycle is required.');
}
/** refuseRecused: member-facing reads and writes refuse a member who stepped out of this applicant.
 * Voting-session snapshots and room projections keep the room's own rules. */
export async function authorizeObservation(tx:AppTransactionClient,scope:{clubId:string;applicationId:string},userId:string,readOnly=false,refuseRecused=false){
 const member=await authorizeClubTransaction(tx,scope.clubId,userId,['applications.review','applicants.identify'],{readOnly});
 const app=await tx.application.findFirst({where:{id:scope.applicationId,clubId:scope.clubId,status:{not:'DRAFTING'}},include:{round:true}});
 assertObservable(app,member,userId);
 if(refuseRecused)await assertNotRecused(tx,app.id,member.id);
 return {app,member,moderator:interviewCapabilities(member).moderateResume};
}
const observationInclude={author:{select:{studentProfile:{select:{firstName:true,lastName:true}}}},presentationReferences:{select:{sessionId:true},take:1}} as const;
const observationOrder=[{createdAt:'asc' as const},{id:'asc' as const}];
type ObservationRow=Prisma.ApplicantObservationGetPayload<{include:typeof observationInclude}>;
export async function observationRows(tx:AppTransactionClient,scope:{clubId:string;applicationId:string;cycleId:string|null}){
 return tx.applicantObservation.findMany({where:{applicationId:scope.applicationId,clubId:scope.clubId,cycleId:scope.cycleId,kind:'ADDITIONAL',deletedAt:null},include:observationInclude,orderBy:observationOrder});
}
/** Rows from this club's identified rounds only, as the viewer sees them. */
async function observationViews(tx:AppTransactionClient,clubId:string,rows:ObservationRow[],userId:string,moderator:boolean):Promise<(AdditionalObservation&{applicationId:string})[]>{
 const rounds=new Map((await tx.pipelineRound.findMany({where:{clubId,anonymousReview:false,id:{in:[...new Set(rows.flatMap(r=>r.roundId?[r.roundId]:[]))]}},select:{id:true,name:true}})).map(r=>[r.id,r.name]));
 return rows.filter(row=>row.roundId&&rounds.has(row.roundId)).map(row=>{const p=row.author.studentProfile,locked=!!row.presentationReferences.length;return {applicationId:row.applicationId,id:row.id,revision:row.revision,body:row.body,interactionContext:row.interactionContext??'',author:p?`${p.firstName} ${p.lastName}`:'Club reviewer',createdAt:row.createdAt.toISOString(),updatedAt:row.updatedAt.toISOString(),roundId:row.roundId,roundName:rounds.get(row.roundId!)!,locked,canEdit:row.authorId===userId&&!locked,canModerate:moderator};});
}
export async function listObservations(tx:AppTransactionClient,scope:{clubId:string;applicationId:string},userId:string,refuseRecused=false):Promise<AdditionalObservation[]>{
 const {app,moderator}=await authorizeObservation(tx,scope,userId,true,refuseRecused),rows=await observationRows(tx,{...scope,cycleId:app.recruitmentCycleId});
 return (await observationViews(tx,scope.clubId,rows,userId,moderator)).map(({applicationId:_applicationId,...view})=>view);
}
/** Called once inside START's club/session transaction, before the first pass.
 * An empty reference list in a started session stays empty; later observations
 * never appear retroactively in that presentation. Every applicant is authorized as
 * authorizeObservation would, but the whole room is read and saved together: one
 * applicant at a time, 500 applicants ran into the transaction's time limit. */
export async function lockVotingObservations(tx:AppTransactionClient,s:{id:string;clubId:string;cycleId:string|null;roundId:string;candidates:{applicationId:string}[]},userId:string){
 const ids=s.candidates.map(c=>c.applicationId);if(!ids.length)return;
 const member=await authorizeClubTransaction(tx,s.clubId,userId,['applications.review','applicants.identify'],{readOnly:true});
 const apps=new Map((await tx.application.findMany({where:{id:{in:ids},clubId:s.clubId,status:{not:'DRAFTING'}},include:{round:true}})).map(a=>[a.id,a]));
 for(const id of ids)assertObservable(apps.get(id),member,userId);
 const rows=(await tx.applicantObservation.findMany({where:{applicationId:{in:ids},clubId:s.clubId,kind:'ADDITIONAL',deletedAt:null},include:observationInclude,orderBy:observationOrder})).filter(r=>r.cycleId===apps.get(r.applicationId)?.recruitmentCycleId);
 const views=await observationViews(tx,s.clubId,rows,userId,interviewCapabilities(member).moderateResume);
 if(views.length)await tx.votingObservationReference.createMany({data:views.map(({applicationId,...row})=>({sessionId:s.id,observationId:row.id,applicationId,revision:row.revision,snapshot:observationSnapshot.parse(row)}))});
}
/** Room and current applicant authorization must precede this projection. */
export async function votingObservations(tx:AppTransactionClient,s:{id:string;startedAt:Date|null;clubId:string;cycleId:string|null},applicationId:string,userId:string,selected:boolean,anonymous:boolean){
 if(!selected||anonymous)return {};
 const app=await tx.application.findFirst({where:{id:applicationId,clubId:s.clubId},select:{studentId:true}});if(app?.studentId===userId)return {};
 await authorizeObservation(tx,{clubId:s.clubId,applicationId},userId,true);
 let rows=s.startedAt?(await tx.votingObservationReference.findMany({where:{sessionId:s.id,applicationId},orderBy:[{createdAt:'asc'},{observationId:'asc'}]})).map(r=>observationSnapshot.parse(r.snapshot)):(await listObservations(tx,{clubId:s.clubId,applicationId},userId)).map(r=>observationSnapshot.parse(r));
 const rounds=await tx.pipelineRound.findMany({where:{clubId:s.clubId,anonymousReview:false,id:{in:rows.flatMap(r=>r.roundId?[r.roundId]:[])}},select:{id:true}});rows=rows.filter(row=>rounds.some(r=>r.id===row.roundId));
 return {additionalObservations:rows};
}
