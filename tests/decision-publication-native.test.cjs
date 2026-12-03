const {unwrapActions,refused}=require('./helpers/action-result.cjs');
const guard = require("./helpers/communications-loader.cjs").loader({})("lib/decision-publication-guard.ts").decisionPublicationGuard;
const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),{AsyncLocalStorage}=require('node:async_hooks');
const {loader}=require('./helpers/communications-loader.cjs');
// Fixture accounts carry no school identity; like the other native suites, every viewer here is a student of the club's school.
const {schoolScope}=require('./helpers/school-scope.cjs');
const url=process.env.OUTCLASS_AUDIENCE_TEST_DATABASE_URL;
test('decision controls, cycles and scheduled publication on bounded PostgreSQL',{skip:!url,timeout:180000},async t=>{
 const u=new URL(url);assert.equal(u.hostname,'127.0.0.1');assert.equal(u.port,'58453');assert.equal(u.pathname,'/outclass_audiences_test');
 const {PrismaClient}=require('@prisma/client'),op=new PrismaClient({datasourceUrl:url}),base=new PrismaClient({datasourceUrl:url.replace('fixture_superuser@','outclass_production_app@').replace('connection_limit=8','connection_limit=3')});
 let delay=0,failAudit=false,queryCount=0;
 const db=base.$extends({query:{$allModels:{$allOperations:async({model,operation,args,query})=>{queryCount++;if(delay)await new Promise(r=>setTimeout(r,delay));if(failAudit&&model==='AuditLog'&&operation==='create'&&args.data.action==='communication.schedule.publish')throw Error('Injected atomic failure');return query(args)}}}});
 t.after(async()=>{await base.$disconnect();await op.$disconnect()});
 const pollBase=new PrismaClient({datasourceUrl:url.replace('fixture_superuser@','outclass_production_app@').replace('connection_limit=8','connection_limit=4')});
 const pollDb=pollBase.$extends({query:{$allModels:{$allOperations:async({args,query})=>{await new Promise(r=>setTimeout(r,70));return query(args)}}}});
 t.after(()=>pollBase.$disconnect());
 const leader=await db.user.create({data:{email:randomUUID()+'@demo.invalid'}}),student=await db.user.create({data:{email:randomUUID()+'@demo.invalid'}});
 const club=await db.club.create({data:{slug:randomUUID(),name:'Decision fixture',tagline:'',description:'',category:'Other',color:'#142d45'}});
 const member=await db.clubMember.create({data:{clubId:club.id,userId:leader.id,isOwner:true}}),round=await db.pipelineRound.create({data:{clubId:club.id,name:'Review',order:0,type:'CUSTOM'}});
 let acting=leader,support=null;
 const load=loader({'@/utils/prisma':{prisma:db},'@/utils/auth':{requireClubPermission:async()=>({user:acting,membership:member}),requireAuth:async()=>({user:acting})},'@/utils/support-audit':{supportContext:async()=>support,supportRequested:async()=>!!support,supportTransactionScope:new AsyncLocalStorage()},'@/utils/admin-elevation':{requireAdminElevation:async()=>{throw Error('Unexpected elevation')}},'next/cache':{revalidatePath(){}},'@/utils/school-scope':schoolScope()});
 const schedules=unwrapActions(load('actions/decision-schedules.ts')),worker=load('utils/scheduled-communications.ts'),management=unwrapActions(load('actions/recruitment-management.ts')),rawManagement=load('actions/recruitment-management.ts'),communications=unwrapActions(load('actions/communications.ts')),offers=load('utils/recruitment-offers.ts');
 async function application(){const user=await db.user.create({data:{email:randomUUID()+'@demo.invalid'}});return db.application.create({data:{studentId:user.id,clubId:club.id,roundId:round.id,status:'IN_REVIEW',submittedAt:new Date()}})}
 const input=(app,status='WAITLISTED')=>({id:randomUUID(),clubId:club.id,localTime:new Date(Date.now()+3600000).toISOString().slice(0,16),timeZone:'UTC',occurrence:'EARLIER',selection:{kind:'DIRECT',applicationId:app.id,expectedGuard:guard(app),status}});
 const due=id=>db.scheduledCommunication.update({where:{id},data:{scheduledAt:new Date(Date.now()-1000)}});
 const publish=async(app,status)=>db.$transaction(tx=>offers.publishRecruitmentDecision(tx,{applicationId:app.id,clubId:club.id,status},leader.id));
 await t.test('default letters, disabled letters, valid status destination and immutable history',async()=>{
  const app=await application();await publish(app,'WAITLISTED');const letter=await db.decisionLetter.findFirstOrThrow({where:{applicationId:app.id}});
  await communications.setFormalDecisionLetters(club.id,false);await publish(app,'ACCEPTED');assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),1);
  const notice=await db.userNotification.findUniqueOrThrow({where:{userId_eventKey:{userId:app.studentId,eventKey:`decision:${app.id}:2`}}});assert.equal(notice.href,`/applications/${app.id}/decision`);assert.equal(await db.notificationEmailOutbox.count({where:{notificationId:notice.id}}),1);
  acting=await db.user.findUniqueOrThrow({where:{id:app.studentId}});const status=await communications.getDecisionLetter(app.id);assert.equal(status.letter,null);assert.equal(status.currentStatus,'ACCEPTED');assert.equal((await communications.getDecisionLetter(app.id,letter.id)).letter.id,letter.id);acting=leader;
  assert.deepEqual((await db.decisionLetter.findUniqueOrThrow({where:{id:letter.id}})).content,letter.content);
  await communications.setFormalDecisionLetters(club.id,true);
 });
 await t.test('no early outcomes, frozen templates/toggle, concurrent workers and idempotency',async()=>{
  const app=await application(),d=input(app,'REJECTED');await schedules.scheduleDecisionPublication(d);await schedules.scheduleDecisionPublication(d);
  assert.equal((await db.application.findUniqueOrThrow({where:{id:app.id}})).status,'IN_REVIEW');assert.equal(await db.userNotification.count({where:{userId:app.studentId,type:'DECISION'}}),0);assert.equal(await db.clubInvitation.count({where:{applicationId:app.id}}),0);
  await communications.setFormalDecisionLetters(club.id,false);await due(d.id);const results=await Promise.all([worker.processScheduledCommunications(),worker.processScheduledCommunications()]);assert.equal(results.reduce((n,r)=>n+r.published,0),1);
  assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),1);assert.equal(await db.userNotification.count({where:{userId:app.studentId,type:'DECISION'}}),1);const shown=(await schedules.getDecisionSchedules(club.id)).find(r=>r.id===d.id);assert.equal(shown.email.queued,1);assert.ok(!('snapshot' in shown));assert.equal((await worker.processScheduledCommunications()).published,0);await communications.setFormalDecisionLetters(club.id,true);
 });
 await t.test('letters disabled at capture stay disabled after later settings changes',async()=>{
  const app=await application();await communications.setFormalDecisionLetters(club.id,false);const d=input(app);await schedules.scheduleDecisionPublication(d);await communications.setFormalDecisionLetters(club.id,true);await due(d.id);assert.equal((await worker.processScheduledCommunications()).published,1);assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),0);assert.equal(await db.userNotification.count({where:{userId:app.studentId,type:'DECISION'}}),1);
 });
 await t.test('cancellation race has one atomic winner',async()=>{
  const app=await application(),d=input(app);await schedules.scheduleDecisionPublication(d);await due(d.id);await Promise.allSettled([schedules.cancelDecisionSchedule(club.id,d.id,0),worker.processScheduledCommunications()]);
  const row=await db.scheduledCommunication.findUniqueOrThrow({where:{id:d.id}});assert.ok(['CANCELLED','PUBLISHED'].includes(row.status));assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),row.status==='PUBLISHED'?1:0);
 });
 await t.test('ABA application changes and voting/round state conflicts never overwrite',async()=>{
  const app=await application(),d=input(app);await schedules.scheduleDecisionPublication(d);
  await db.application.update({where:{id:app.id},data:{status:'WAITLISTED'}});await db.application.update({where:{id:app.id},data:{status:'IN_REVIEW'}});await due(d.id);assert.equal((await worker.processScheduledCommunications()).failed,1);assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),0);
  const next=await application(),d2=input(next);await schedules.scheduleDecisionPublication(d2);await db.pipelineRound.update({where:{id:round.id},data:{configuration:{changed:true}}});await due(d2.id);assert.equal((await worker.processScheduledCommunications()).failed,1);
 });
 await t.test('revoked sender and cross-club application remain denied',async()=>{
  const app=await application(),d=input(app);await schedules.scheduleDecisionPublication(d);await db.clubMember.create({data:{clubId:club.id,userId:student.id,isOwner:true}});await db.clubMember.update({where:{id:member.id},data:{status:'LEFT',isOwner:false}});await due(d.id);assert.equal((await worker.processScheduledCommunications()).failed,1);assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),0);await db.clubMember.update({where:{id:member.id},data:{status:'ACTIVE',isOwner:true}});
  const other=await db.club.create({data:{slug:randomUUID(),name:'Other',tagline:'',description:'',category:'Other',color:'#142d45'}}),otherRound=await db.pipelineRound.create({data:{clubId:other.id,name:'Other',order:0}}),foreign=await db.application.create({data:{clubId:other.id,studentId:student.id,roundId:otherRound.id,status:'IN_REVIEW'}});await refused(schedules.scheduleDecisionPublication(input(foreign)));
 });
 await t.test('audit failure rolls back all domain writes and leaves an explicit failed intent',async()=>{
  const app=await application(),d=input(app,'ACCEPTED');await schedules.scheduleDecisionPublication(d);await due(d.id);failAudit=true;const result=await worker.processScheduledCommunications();failAudit=false;assert.equal(result.failed,1);assert.equal((await db.application.findUniqueOrThrow({where:{id:app.id}})).status,'IN_REVIEW');assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),0);assert.equal(await db.clubInvitation.count({where:{applicationId:app.id}}),0);assert.equal(await db.userNotification.count({where:{userId:app.studentId,type:'DECISION'}}),0);
 });
 await t.test('rejected reconsideration preserves answers/evaluations/letter and enables active targeting again',async()=>{
  const app=await application(),question=await db.applicationQuestion.create({data:{clubId:club.id,prompt:'Why?',type:'ESSAY',order:0}});await db.applicationAnswer.create({data:{applicationId:app.id,questionId:question.id,response:'Retained answer'}});await db.evaluation.create({data:{applicationId:app.id,interviewerId:member.id,roundId:round.id,round:'Review',score:8,notes:'Retained review'}});await publish(app,'REJECTED');const rejected=await db.application.findUniqueOrThrow({where:{id:app.id}});
  const resolver=load('utils/recipient-audience.ts');assert.ok(!(await db.$transaction(tx=>resolver.resolveRecipientAudience(tx,club.id,leader.id,{include:[{source:'APPLICANTS'}]}))).includes(app.studentId));assert.ok((await db.$transaction(tx=>resolver.resolveRecipientAudience(tx,club.id,leader.id,{include:[{source:'REJECTED'}]}))).includes(app.studentId));
  await management.reconsiderRejectedApplication({clubId:club.id,applicationId:app.id,expectedGuard:guard(rejected),reason:'Additional reviewed information'});await refused(rawManagement.reconsiderRejectedApplication({clubId:club.id,applicationId:app.id,expectedGuard:guard(rejected),reason:'Duplicate reconsideration'}),/This decision changed while you were viewing it/);
  assert.equal(await db.applicationAnswer.count({where:{applicationId:app.id}}),1);assert.equal(await db.evaluation.count({where:{applicationId:app.id}}),1);assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),1);assert.equal((await db.application.findUniqueOrThrow({where:{id:app.id}})).status,'IN_REVIEW');assert.ok((await db.$transaction(tx=>resolver.resolveRecipientAudience(tx,club.id,leader.id,{include:[{source:'APPLICANTS'}]}))).includes(app.studentId));
 });
 await t.test('cycles preserve unknown legacy assignments and enforce composite club ownership',async()=>{
  const app=await application(),id=randomUUID();assert.equal(app.recruitmentCycleId,null);await unwrapActions({save:management.saveRecruitmentCycle}).save({id,clubId:club.id,name:'Fall 2026',archived:false});await management.assignApplicationCycle({clubId:club.id,applicationId:app.id,cycleId:id,expectedCycleId:null});assert.equal((await db.application.findUniqueOrThrow({where:{id:app.id}})).recruitmentCycleId,id);
  const resolver=load('utils/recipient-audience.ts');assert.ok((await db.$transaction(tx=>resolver.resolveRecipientAudience(tx,club.id,leader.id,{include:[{source:'APPLICANTS',cycleIds:[id]}]}))).includes(app.studentId));await refused(management.saveRecruitmentCycle({id,clubId:club.id,name:'Fall 2026',archived:true}),/1 undecided application\. Record final decisions before archiving this cycle\./);assert.equal((await db.recruitmentCycle.findUniqueOrThrow({where:{id}})).archivedAt,null,'an applicant still in review keeps the cycle open');await db.application.update({where:{id:app.id},data:{status:'REJECTED'}});await unwrapActions({save:management.saveRecruitmentCycle}).save({id,clubId:club.id,name:'Fall 2026',archived:true});await refused(rawManagement.assignApplicationCycle({clubId:club.id,applicationId:app.id,cycleId:id,expectedCycleId:id}),/That cycle was archived or removed/);
  for(const role of ['anon','authenticated']){const [p]=await op.$queryRawUnsafe(`SELECT has_table_privilege('${role}','public."RecruitmentCycle"','SELECT,INSERT,UPDATE,DELETE') allowed`);assert.equal(p.allowed,false)}
  const [r]=await op.$queryRaw`SELECT pg_get_userbyid(relowner)='outclass_production_app' AS runtime_owner,relrowsecurity rls,relforcerowsecurity force FROM pg_class WHERE oid='public."RecruitmentCycle"'::regclass`;assert.deepEqual(r,{runtime_owner:false,rls:true,force:false});
 });
 await t.test('temporary support sessions cannot schedule authority beyond their lifetime',async()=>{support={id:randomUUID()};await refused(schedules.scheduleDecisionPublication(input(await application())),/support impersonation/);support=null;});
 await t.test('crashed claims recover once, disabled recipients stop publication, and voting revisions fence outcomes',async()=>{
  const app=await application(),d=input(app);await schedules.scheduleDecisionPublication(d);await due(d.id);await op.scheduledCommunication.update({where:{id:d.id},data:{status:'PROCESSING',revision:1,updatedAt:new Date(Date.now()-180000)}});assert.equal((await worker.processScheduledCommunications()).published,1);assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),1);
  const disabled=await application(),off=input(disabled);await schedules.scheduleDecisionPublication(off);await db.user.update({where:{id:disabled.studentId},data:{disabledAt:new Date()}});await due(off.id);assert.equal((await worker.processScheduledCommunications()).failed,1);assert.equal(await db.decisionLetter.count({where:{applicationId:disabled.id}}),0);
  const candidate=await application(),session=await db.votingSession.create({data:{clubId:club.id,roundId:round.id,targetSize:1,createdBy:leader.id,state:'COMPLETED',currentPass:1,candidates:{create:{applicationId:candidate.id,position:0,expectedStatus:candidate.status}},passes:{create:{number:1,state:'COMPLETED'}}}});await db.votingPassCandidate.create({data:{sessionId:session.id,passNumber:1,applicationId:candidate.id,position:0,override:'HOLD'}});
  const vote={...input(candidate),selection:{kind:'VOTING',sessionId:session.id,revision:0,applicationIds:[candidate.id]}};await schedules.scheduleDecisionPublication(vote);await db.votingSession.update({where:{id:session.id},data:{revision:{increment:1}}});await due(vote.id);assert.equal((await worker.processScheduledCommunications()).failed,1);assert.equal(await db.decisionLetter.count({where:{applicationId:candidate.id}}),0);
  await assert.rejects(schedules.scheduleDecisionPublication({...vote,id:randomUUID(),selection:{...vote.selection,applicationIds:Array.from({length:51},()=>randomUUID())}}));
 });
 await t.test('reconsidered acceptance creates a fresh offer while retaining closed offer history',async()=>{
  const app=await application();await publish(app,'ACCEPTED');const old=await db.clubInvitation.findUniqueOrThrow({where:{applicationId:app.id}});await publish(app,'REJECTED');const rejected=await db.application.findUniqueOrThrow({where:{id:app.id}});await management.reconsiderRejectedApplication({clubId:club.id,applicationId:app.id,expectedGuard:guard(rejected),reason:'Explicit fresh review authorized'});await db.$transaction(tx=>offers.publishRecruitmentDecision(tx,{clubId:club.id,applicationId:app.id,status:'ACCEPTED',expectedStatus:'IN_REVIEW'},leader.id));const fresh=await db.clubInvitation.findUniqueOrThrow({where:{applicationId:app.id}});assert.notEqual(fresh.id,old.id);assert.equal(fresh.status,'PENDING');assert.equal((await db.clubInvitation.findUniqueOrThrow({where:{id:old.id}})).status,'REVOKED');assert.equal(await db.auditLog.count({where:{targetId:old.id,action:'offer.superseded'}}),1);
 });
 await t.test('anonymous state guards support scheduling/reconsideration without exposing identity or versions',async()=>{
  const anonymous=await db.pipelineRound.create({data:{clubId:club.id,name:'Anonymous review',type:'CUSTOM',order:1,anonymousReview:true}}),app=await application();await db.application.update({where:{id:app.id},data:{roundId:anonymous.id}});await publish(app,'REJECTED');
  const crm=unwrapActions(load('actions/crm.ts')),pipeline=await crm.getClubPipeline(club.id),projected=pipeline.applications.find(a=>a.id===app.id);assert.equal(projected.student.email,'');assert.equal(projected.decisionVersion,0);assert.equal(projected.decisionStateRevision,0);assert.match(projected.publicationGuard,/^[a-f0-9]{64}$/);
  const d={...input(await db.application.findUniqueOrThrow({where:{id:app.id}}),'WAITLISTED'),selection:{kind:'DIRECT',applicationId:app.id,expectedGuard:projected.publicationGuard,status:'WAITLISTED'}};await schedules.scheduleDecisionPublication(d);await schedules.cancelDecisionSchedule(club.id,d.id,0);await management.reconsiderRejectedApplication({clubId:club.id,applicationId:app.id,expectedGuard:projected.publicationGuard,reason:'Anonymous additional review authorized'});assert.equal((await db.application.findUniqueOrThrow({where:{id:app.id}})).status,'IN_REVIEW');
 });
 await t.test('closed application deadline blocks new submissions but not authorized scheduled decisions or reconsideration',async()=>{
  const app=await application(),submittedAt=app.submittedAt,d=input(app,'REJECTED');
  await schedules.scheduleDecisionPublication(d);
  await db.club.update({where:{id:club.id},data:{applicationOpen:false,applicationDeadline:new Date(Date.now()-1000)}});
  try{
   const applications=unwrapActions(load('actions/applications.ts'));
   await refused(applications.submitApplication({clubId:club.id,answers:[]}),/Applications are closed/);
   assert.equal((await db.application.findUniqueOrThrow({where:{id:app.id}})).status,'IN_REVIEW');
   assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),0);
   await due(d.id);assert.equal((await worker.processScheduledCommunications()).published,1);
   const rejected=await db.application.findUniqueOrThrow({where:{id:app.id}});
   assert.equal(rejected.submittedAt.getTime(),submittedAt.getTime());
   await management.reconsiderRejectedApplication({clubId:club.id,applicationId:app.id,expectedGuard:guard(rejected),reason:'Authorized review after application deadline'});
   const reconsidered=await db.application.findUniqueOrThrow({where:{id:app.id}});
   assert.equal(reconsidered.status,'IN_REVIEW');assert.equal(reconsidered.submittedAt.getTime(),submittedAt.getTime());
   assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),1);
   const next=input(reconsidered,'WAITLISTED');await schedules.scheduleDecisionPublication(next);await due(next.id);
   assert.equal((await worker.processScheduledCommunications()).published,1);
   assert.equal(await db.decisionLetter.count({where:{applicationId:app.id}}),2);
   assert.equal(await db.userNotification.count({where:{userId:app.studentId,type:'DECISION'}}),2);
  }finally{await db.club.update({where:{id:club.id},data:{applicationOpen:true,applicationDeadline:null}});}
 });
 await t.test('mixed backlog waves preserve capacity, atomic decisions and slow-job rollback',async()=>{
  for(let wave=0;wave<4;wave++){
  const apps=[];for(let i=0;i<50;i++)apps.push(await application());
  const session=await db.votingSession.create({data:{clubId:club.id,roundId:round.id,targetSize:50,createdBy:leader.id,state:'COMPLETED',currentPass:1,candidates:{create:apps.map((a,position)=>({applicationId:a.id,position,expectedStatus:a.status}))},passes:{create:{number:1,state:'COMPLETED',completedAt:new Date()}}}});
  await db.votingPassCandidate.createMany({data:apps.map((a,position)=>({sessionId:session.id,passNumber:1,applicationId:a.id,position,override:position%3===0?'PASS':position%3===1?'HOLD':'NOT_PASS'}))});
  const d={...input(apps[0]),selection:{kind:'VOTING',sessionId:session.id,revision:0,applicationIds:apps.map(a=>a.id)}};await schedules.scheduleDecisionPublication(d);await due(d.id);
  await db.club.update({where:{id:club.id},data:{applicationOpen:false,applicationDeadline:new Date(Date.now()-1000)}});
  // Mixed due backlog: real announcements on four other clubs, plus a locked
  // club, cancelled send, revoked sender and an expired crashed claim. One slow
  // atomic 50-applicant decision must not monopolize small-send capacity.
  const announcements=unwrapActions(load('actions/communication-schedules.ts')),small=[];
  for(let c=0;c<4;c++){
   const fixture=await db.club.create({data:{slug:randomUUID(),name:'Capacity '+c,tagline:'',description:'',category:'Other',color:'#142d45'}});
   await db.clubMember.create({data:{clubId:fixture.id,userId:leader.id,isOwner:true}});
   for(let i=0;i<16;i++){
    const id=randomUUID();await announcements.saveCommunicationSchedule({id,clubId:fixture.id,revision:null,title:'Capacity '+i,body:'Synthetic inbox only',audience:{include:[{source:'MEMBERS'}]},recipientMode:'SEND_TIME',localTime:new Date(Date.now()+3600000).toISOString().slice(0,16),timeZone:'UTC',occurrence:'EARLIER'});await due(id);small.push({id,clubId:fixture.id});
   }
  }
  const revokedClub=await db.club.create({data:{slug:randomUUID(),name:'Revoked capacity',tagline:'',description:'',category:'Other',color:'#142d45'}});
  await db.clubMember.create({data:{clubId:revokedClub.id,userId:student.id,isOwner:true}});
  const revokedMember=await db.clubMember.create({data:{clubId:revokedClub.id,userId:leader.id,isOwner:true}}),revokedId=randomUUID();
  await announcements.saveCommunicationSchedule({id:revokedId,clubId:revokedClub.id,revision:null,title:'Revoked',body:'Must roll back',audience:{include:[{source:'MEMBERS'}]},recipientMode:'SEND_TIME',localTime:new Date(Date.now()+3600000).toISOString().slice(0,16),timeZone:'UTC',occurrence:'EARLIER'});await due(revokedId);await db.clubMember.update({where:{id:revokedMember.id},data:{status:'LEFT',isOwner:false}});
  const cancelled=small.pop();await announcements.cancelCommunicationSchedule(cancelled.clubId,cancelled.id,0);
  const crashed=small[0];await op.scheduledCommunication.update({where:{id:crashed.id},data:{status:'PROCESSING',revision:1,updatedAt:new Date(Date.now()-180000)}});
  const lockedClub=small[16].clubId;
  const lockedIds=small.filter(s=>s.clubId===lockedClub).map(s=>s.id);
  let release,entered;const gate=new Promise(r=>release=r),ready=new Promise(r=>entered=r);
  const holding=op.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM "Club" WHERE id=${lockedClub} FOR UPDATE`;entered();await gate;},{timeout:55000});await ready;
  let monitoring=true,maxActive=0,maxDecisions=0,maxClubActive=0;
  const monitor=(async()=>{while(monitoring){const [m]=await op.$queryRaw`SELECT count(*)::int total,count(*) FILTER(WHERE kind='DECISION')::int decisions,COALESCE((SELECT max(n)::int FROM (SELECT count(*) n FROM "ScheduledCommunication" WHERE status='PROCESSING' AND "updatedAt">=clock_timestamp()-INTERVAL '2 minutes' GROUP BY "clubId")c),0) club FROM "ScheduledCommunication" WHERE status='PROCESSING' AND "updatedAt">=clock_timestamp()-INTERVAL '2 minutes'`;maxActive=Math.max(maxActive,m.total);maxDecisions=Math.max(maxDecisions,m.decisions);maxClubActive=Math.max(maxClubActive,m.club);await new Promise(r=>setTimeout(r,20));}})();
  const intendedAt=new Date(Date.now()-1000);await op.scheduledCommunication.updateMany({where:{id:{in:[d.id,revokedId,...small.map(s=>s.id)]}},data:{scheduledAt:intendedAt}});await op.scheduledCommunication.update({where:{id:crashed.id},data:{updatedAt:new Date(Date.now()-180000)}});
  // Two continuously overlapping real voting snapshots use their own bounded
  // pool, isolating lock contention from worker pool acquisition pressure.
  const voting=loader({'@/utils/prisma':{prisma:pollDb},'@/utils/auth':{requireClubPermission:async()=>({user:leader,membership:await pollBase.clubMember.findUniqueOrThrow({where:{id:member.id}})})},'next/cache':{revalidatePath(){}}})('actions/voting.ts');
  let polling=true,pollReads=0;const pollLoop=async()=>{while(polling){await voting.getVotingWorkspace(club.id,session.id);pollReads++;}};
  const polls=[pollLoop(),pollLoop()];
  queryCount=0;const latency=wave<2?10:wave===2?20:50;delay=latency;const start=Date.now();const invocationCount=Math.min(3,wave+1);const results=await Promise.all(Array.from({length:invocationCount},()=>worker.processScheduledCommunications(128)));const elapsed=Date.now()-start;
  polling=false;await Promise.all(polls);assert.ok(pollReads>2,"Polling remains active throughout publication");
  monitoring=false;await monitor;assert.ok(maxActive<=3);assert.ok(maxDecisions<=1);assert.ok(maxClubActive<=1);
  release();await holding;
  const beforeUnlock=await db.scheduledCommunication.findMany({where:{id:{in:small.map(s=>s.id)},status:'PUBLISHED'},select:{id:true,clubId:true,updatedAt:true}});
  assert.equal((await db.scheduledCommunication.findUniqueOrThrow({where:{id:revokedId}})).status,'FAILED');assert.equal(await db.clubAnnouncement.count({where:{clubId:revokedClub.id}}),0);assert.equal(beforeUnlock.length,small.length-lockedIds.length);assert.ok(beforeUnlock.every(s=>!lockedIds.includes(s.id)));
  const bulk=await db.scheduledCommunication.findUniqueOrThrow({where:{id:d.id}});assert.ok(beforeUnlock.some(s=>s.updatedAt<bulk.updatedAt),'Small jobs publish before the bulk decision finishes');
  const follow={published:0};for(let tick=0;tick<3;tick++){const next=await worker.processScheduledCommunications(128);follow.published+=next.published;if(!await db.scheduledCommunication.count({where:{id:{in:small.map(s=>s.id)},status:'SCHEDULED'}}))break;}delay=0;
  const rows=await db.scheduledCommunication.findMany({where:{id:{in:small.map(s=>s.id)},status:'PUBLISHED'},select:{updatedAt:true}});
  const lateness=beforeUnlock.map(s=>s.updatedAt.getTime()-intendedAt.getTime()).sort((a,b)=>a-b),percentile=p=>lateness[Math.ceil(p*lateness.length)-1];
  console.log(JSON.stringify({capacityBacklog:{wave,pollReads,simulatedOrmLatencyMs:latency,maxActive,maxDecisions,maxClubActive,small:small.length,locked:lockedIds.length,bulkApplicants:50,overlappingInvocations:invocationCount,firstInvocationMs:elapsed,publishedBeforeUnlock:beforeUnlock.length,p50LatenessMs:percentile(.5),p95LatenessMs:percentile(.95),maxLatenessMs:percentile(1),conservativeMinuteCapacity:beforeUnlock.length+(wave===3?0:1),cronPhaseAdditionalMs:60000,afterUnlockPublished:follow.published}}));
  assert.equal(rows.length,small.length);assert.equal((await db.scheduledCommunication.findUniqueOrThrow({where:{id:cancelled.id}})).status,'CANCELLED');assert.equal((await worker.processScheduledCommunications()).published,0);
  const result={published:results.reduce((n,r)=>n+r.published,0)-beforeUnlock.length};console.log(JSON.stringify({bulkApplicants:50,simulatedOrmLatencyMs:latency,elapsedMs:elapsed,mixedOrmOperations:queryCount,workerPublicationTimeoutMs:20000}));assert.equal(result.published,wave===3?0:1);assert.ok(elapsed<52000);assert.equal(await db.decisionLetter.count({where:{applicationId:{in:apps.map(a=>a.id)}}}),wave===3?0:50);assert.equal(await db.userNotification.count({where:{type:'DECISION',userId:{in:apps.map(a=>a.studentId)}}}),wave===3?0:50);assert.equal(Boolean((await db.votingSession.findUniqueOrThrow({where:{id:session.id}})).publishedAt),wave!==3);if(wave===3){assert.equal(bulk.status,'FAILED');assert.equal(await db.application.count({where:{id:{in:apps.map(a=>a.id)},status:'IN_REVIEW'}}),50);}
  }
 });
});
