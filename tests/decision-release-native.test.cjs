// Decision release contract on native PostgreSQL with every migration applied.
// Actual Prisma connections as the production runtime role; only Auth identity is synthetic.
// Never inherits application DATABASE_URL or touches a hosted project.
//
// Contract: what a club decides stays with the club until it sends. Finalizing a
// room changes nothing an applicant can read or do. Send (or a scheduled send that
// comes due) releases status, round, offer, letter and notification together, and
// the offer's response window is measured from that release.
const {test}=require('node:test'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {load}=require('./helpers/voting-harness.cjs');
const {schoolScope}=require('./helpers/school-scope.cjs');
const url=process.env.OUTCLASS_SECURITY_TEST_DATABASE_URL;
const DAY=86400000,OFFER_DAYS=30;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

test('native decision release: nothing an applicant can see or do changes before Send',{skip:!url,timeout:240000},async t=>{
 const u=new URL(url);assert.equal(u.hostname,'127.0.0.1');assert.equal(u.pathname,'/outclass_security_test');
 const {PrismaClient}=require('@prisma/client'),owner=new PrismaClient({datasourceUrl:url,log:[]});
 const runtime=new URL(url);runtime.username='outclass_production_app';const db=new PrismaClient({datasourceUrl:runtime.toString(),log:[]});
 try{
  const [who]=await db.$queryRaw`SELECT current_user AS role,inet_server_addr()='127.0.0.1'::inet AS loopback`;assert.equal(who.role,'outclass_production_app');assert.equal(who.loopback,true);
  const club=await db.club.create({data:{name:'Synthetic decision release',slug:randomUUID(),tagline:'',description:'',color:'#142d45',category:'Other'}});
  const cycle=await db.recruitmentCycle.create({data:{clubId:club.id,name:'Synthetic cycle'}});
  const round=await db.pipelineRound.create({data:{clubId:club.id,name:'Final interview',type:'INTERVIEW',order:0}});
  const later=await db.pipelineRound.create({data:{clubId:club.id,name:'Second interview',type:'INTERVIEW',order:1}});
  const caps=['applications.review','applicants.identify','decisions.vote','decisions.start','decisions.manage','decisions.finish','decisions.publish','recruitment.manage'];
  const staff=await Promise.all(Array.from({length:2},()=>db.user.create({data:{email:`release-${randomUUID()}@demo.invalid`}})));
  const [leaderMember,voterMember]=await Promise.all(staff.map((user,i)=>db.clubMember.create({data:{clubId:club.id,userId:user.id,permissions:i===0?caps:['applications.review','applicants.identify','decisions.vote']}})));
  void voterMember;

  const mocks=user=>({
   '@/utils/prisma':{prisma:db},
   '@/utils/auth':{
    requireAuth:async()=>({user:{id:user.id,email:user.email}}),
    requireClubPermission:async(clubId,permissions)=>{const m=await db.clubMember.findUnique({where:{userId_clubId:{userId:user.id,clubId}}});assert.ok(m&&m.status==='ACTIVE'&&permissions.every(p=>m.permissions.includes(p)),'Denied');return {user:{id:user.id},membership:m}},
   },
   '@/utils/club-write-transaction':{votingWriteLimits:{},clubWriteTransaction:fn=>db.$transaction(fn,{timeout:30000})},
   '@/utils/support-audit':{supportContext:async()=>null,auditSupportAction:async()=>{}},
   'next/cache':{revalidatePath(){},revalidateTag(){}},
   'server-only':{},
  });
  const leaderApi=user=>{const m=mocks(user);return {...load('actions/voting-room.ts',m),...load('actions/voting-room-setup.ts',m),...load('actions/voting-room-finalization.ts',m),...load('actions/decision-schedules.ts',m),...load('actions/review-decisions.ts',m)}};
  const {anonymousApplicantLabel}=load('lib/anonymous-review.ts');
  const studentApi=user=>{const m=mocks(user);return {...load('actions/applications.ts',m),...load('actions/communications.ts',m),...load('actions/recruitment-offers.ts',m)}};
  const {calendarFeedEvents}=load('utils/calendar-feed.ts',mocks(staff[0]));
  const {decisionPublicationGuard}=load('lib/decision-publication-guard.ts');
  const leader=leaderApi(staff[0]),voter=leaderApi(staff[1]);

  // Everything one applicant can read or act on: the website's actions, and the mobile API's
  // screen reads (lib/mobile-api/views.ts) for Applications and Calendar.
  async function seen(student,applicationId){
   const as=studentApi(student);
   const mobile=load('lib/mobile-api/views.ts',{...mocks(student),'@/utils/current-user':{getCurrentUser:async()=>({id:student.id,profile:null})},'@/utils/school-scope':schoolScope(),'next/headers':{cookies:async()=>({has:()=>false,get:()=>undefined}),headers:async()=>new Headers()}});
   const mApp=(await mobile.getMobileApplications()).applications.find(a=>a.id===applicationId);
   const mCalendar=(await mobile.getMobileCalendar()).events.map(e=>e.id).sort();
   const app=(await as.getStudentApplications()).find(a=>a.id===applicationId);
   const letter=await as.getDecisionLetter(applicationId);
   const feed=(await db.$transaction(tx=>calendarFeedEvents(tx,student.id))).map(e=>e.id).sort();
   return {
    status:app?.status,roundId:app?.round?.id,offer:app?.recruitmentOffer??null,letterIds:(app?.decisionLetters??[]).map(l=>l.id),
    letterView:letter&&{currentStatus:letter.currentStatus,offer:letter.offer??null,letter:letter.letter?.id??null},
    // Every notice the applicant holds from this club (meeting and booking notices included),
    // and separately the decision notices, keyed decision:<application>:<version> or voting-round:<room>:<application>.
    notices:(await db.userNotification.findMany({where:{userId:student.id,clubId:club.id},select:{eventKey:true},orderBy:{eventKey:'asc'}})).map(n=>n.eventKey),
    notifications:await db.userNotification.count({where:{userId:student.id,clubId:club.id,OR:[{eventKey:{startsWith:`decision:${applicationId}:`}},{eventKey:{startsWith:'voting-round:'},AND:{eventKey:{endsWith:`:${applicationId}`}}}]}}),
    outbox:await db.notificationEmailOutbox.count({where:{notification:{userId:student.id,clubId:club.id,OR:[{eventKey:{startsWith:`decision:${applicationId}:`}},{eventKey:{startsWith:'voting-round:'},AND:{eventKey:{endsWith:`:${applicationId}`}}}]}}}),
    membership:(await db.clubMember.findUnique({where:{userId_clubId:{userId:student.id,clubId:club.id}}}))?.status??null,
    calendar:feed,
    mobile:{statusLabel:mApp?.statusLabel,stage:mApp?.stage,decision:mApp?.decision,nextStep:mApp?.nextStep,offerStatus:mApp?.offerStatus??null,roundId:mApp?.round?.id,calendar:mCalendar},
   };
  }

  // A closed LIVE room on `round`. Votes: first applicant passes, second does not.
  async function closedRoom({count=2,mapping={kind:'ADMISSION'}}={}){
   const students=await Promise.all(Array.from({length:count},()=>db.user.create({data:{email:`release-student-${randomUUID()}@demo.invalid`}})));
   const apps=await Promise.all(students.map(user=>db.application.create({data:{clubId:club.id,studentId:user.id,roundId:round.id,recruitmentCycleId:cycle.id,status:'IN_REVIEW',submittedAt:new Date()}})));
   // A future interview the student already booked in the current round stays on their calendar.
   const slot=await db.interviewSlot.create({data:{clubId:club.id,startTime:new Date(Date.now()+5*DAY),endTime:new Date(Date.now()+5*DAY+1800000),location:'Synthetic room',capacity:count}});
   await Promise.all(apps.map(a=>db.interviewBooking.create({data:{applicationId:a.id,slotId:slot.id,roundId:round.id}}).catch(()=>null)));
   const scope={clubId:club.id,sessionId:randomUUID()};
   await leader.createLiveVotingRoom({...scope,cycleId:cycle.id,roundId:round.id,applicationIds:apps.map(a=>a.id),leaderMemberIds:[leaderMember.id],targetSize:1,presentationOptions:{fields:['name'],highlights:{}}});
   await leader.joinLiveVotingRoom(scope);await voter.joinLiveVotingRoom(scope);
   const read=()=>leader.getLiveVotingRoom(scope);
   const command=async(action,extra={})=>{const r=await leader.commandLiveVotingRoom({...scope,action,requestId:randomUUID(),revision:(await read()).revision,confirmed:true,...extra});assert.equal(r.ok,true,`${action}: ${JSON.stringify(r)}`);return r};
   const vote=async(as,choice)=>{const s=await as.getLiveVotingRoom(scope),e=s.history.find(p=>p.number===s.passNumber).candidates.find(c=>c.applicationId===s.currentApplicantId);const r=await as.castLiveVotingBallot({...scope,applicationId:s.currentApplicantId,passNumber:s.passNumber,ballotRevision:e.ownBallot?.revision??null,choice,requestId:randomUUID()});assert.equal(r.ok,true,JSON.stringify(r))};
   await command('START');
   for(let i=0;i<count;i++){
    if(i%2===0)await command('ACCEPT_WITHOUT_VOTE',{reason:'Synthetic decision'});
    else{await command('OPEN_VOTING');await vote(leader,'REJECT');await vote(voter,'REJECT');await command('CLOSE_VOTING');await command('CONFIRM',{choice:'REJECT',reason:'Synthetic decision'});}
    if(i<count-1)await command('ADVANCE');
   }
   await command('END');
   const plan=await leader.previewLiveVotingFinalization({...scope,mapping});
   const before=await Promise.all(students.map((s,i)=>seen(s,apps[i].id)));
   const finalize=async()=>{const r=await leader.finalizeLiveVotingRoom({...scope,mapping,guard:plan.guard,revision:plan.revision,requestId:randomUUID(),confirmed:true});assert.equal(r.ok,true,JSON.stringify(r));return r};
   const sendRaw=(as=leader)=>as.sendLiveVotingNotifications({...scope,requestId:randomUUID(),confirmed:true});
   const send=async requestId=>{const r=await leader.sendLiveVotingNotifications({...scope,requestId:requestId??randomUUID(),confirmed:true});assert.equal(r.ok,true,JSON.stringify(r));return r.data};
   return {scope,students,apps,before,plan,finalize,send,sendRaw,now:()=>Promise.all(students.map((s,i)=>seen(s,apps[i].id)))};
  }

  await t.test('finalizing an admission room changes nothing an applicant sees on the website, mobile API, notifications or calendar',async()=>{
   const room=await closedRoom();
   await room.finalize();
   const after=await room.now();
   for(const i of [0,1])assert.deepEqual(after[i],room.before[i],`applicant ${i===0?'passed':'not passed'}: view unchanged before Send`);
  });

  await t.test('an offer cannot be answered before Send',async()=>{
   const room=await closedRoom();
   await room.finalize();
   const result=await studentApi(room.students[0]).respondToOffer(room.apps[0].id,'ACCEPT');
   assert.equal(result?.ok,false,`respondToOffer before Send: ${JSON.stringify(result)}`);
   assert.equal((await db.clubMember.findUnique({where:{userId_clubId:{userId:room.students[0].id,clubId:club.id}}}))?.status??null,null,'no membership before Send');
   const offer=await db.clubInvitation.findUnique({where:{applicationId:room.apps[0].id}});
   assert.ok(!offer||offer.status==='PENDING','offer not consumed before Send');
  });

  await t.test('a round move stays private until Send',async()=>{
   const room=await closedRoom({mapping:{kind:'ADVANCE',roundId:later.id}});
   await room.finalize();
   const after=await room.now();
   assert.deepEqual(after[0],room.before[0],'advanced applicant: round and status unchanged before Send');
   assert.deepEqual(after[1],room.before[1],'held-back applicant: unchanged before Send');
   const r=await room.send();assert.equal(r.sent,2,JSON.stringify(r));
   const released=await room.now();
   assert.equal(released[0].roundId,later.id,'Send moves the advanced applicant');
   assert.equal(released[0].notices.length,room.before[0].notices.length+1,'the move reaches the applicant as one notice at Send');
   assert.equal(released[0].mobile.roundId,later.id,'the mobile API shows the move after Send');
   assert.equal(released[1].status,'REJECTED');
  });

  await t.test('Send releases status, offer, letter and notification together, and the offer window starts at Send',async()=>{
   const room=await closedRoom();
   await room.finalize();
   await sleep(1500);
   const sentAt=Date.now();
   const r=await room.send();
   assert.ok(r&&r.sent>=2,JSON.stringify(r));
   const [passed,notPassed]=await room.now();
   assert.equal(passed.status,'ACCEPTED');assert.equal(notPassed.status,'REJECTED');
   for(const v of [passed,notPassed]){assert.equal(v.notifications,1,`one decision notice: ${v.notices}`);assert.equal(v.outbox,1,'one decision email');assert.equal(v.letterIds.length,1,'one letter');}
   assert.ok(passed.offer,'the accepted applicant has an offer after Send');
   assert.ok(+new Date(passed.offer.expiresAt)>=sentAt+OFFER_DAYS*DAY-1000,`offer window counts from Send: expires ${new Date(passed.offer.expiresAt).toISOString()}, sent ${new Date(sentAt).toISOString()}`);
   assert.equal(notPassed.offer,null);
   const answered=await studentApi(room.students[0]).respondToOffer(room.apps[0].id,'ACCEPT');
   assert.equal(answered?.ok,true,`respondToOffer after Send: ${JSON.stringify(answered)}`);
  });

  await t.test('a repeated Send releases once and does not restart the offer window',async()=>{
   const room=await closedRoom();
   await room.finalize();
   const first=await room.send();assert.ok(first.sent>=2,JSON.stringify(first));
   const offer=await db.clubInvitation.findUnique({where:{applicationId:room.apps[0].id}});
   await sleep(1100);
   const results=await Promise.allSettled([room.send(),room.send()]);
   for(const r of results){assert.equal(r.status,'fulfilled',String(r.reason));assert.equal(r.value.sent,0,'a repeated Send sends nothing new');}
   const [passed,notPassed]=await room.now();
   for(const v of [passed,notPassed]){assert.equal(v.notifications,1,`one decision notice: ${v.notices}`);assert.equal(v.outbox,1,'one decision email');assert.equal(v.letterIds.length,1,'one letter');}
   const again=await db.clubInvitation.findUnique({where:{applicationId:room.apps[0].id}});
   assert.equal(again.id,offer.id,'same offer');assert.equal(+again.expiresAt,+offer.expiresAt,'offer window unchanged by a repeated Send');
  });

  await t.test('two overlapping rooms: Send in one room releases only that room',async()=>{
   const a=await closedRoom(),b=await closedRoom();
   await a.finalize();await b.finalize();
   const r=await a.send();assert.ok(r.sent>=2,JSON.stringify(r));
   const [sentPassed]=await a.now();assert.equal(sentPassed.status,'ACCEPTED','room A released');
   const afterB=await b.now();
   for(const i of [0,1])assert.deepEqual(afterB[i],b.before[i],`room B applicant ${i}: unchanged until room B sends`);
  });

  await t.test('after Decide › Send releases one room applicant, room Send releases the rest and nobody hears twice',async()=>{
   const room=await closedRoom();
   await room.finalize();
   const early=await leader.sendStagedDecisions({clubId:club.id,applicationIds:[room.apps[0].id],confirmed:true});
   assert.equal(early.ok,true,JSON.stringify(early));assert.equal(early.data.sent,1);
   const r=await room.send();assert.equal(r.sent,1,JSON.stringify(r));
   const [passed,notPassed]=await room.now();
   assert.equal(passed.status,'ACCEPTED');assert.equal(notPassed.status,'REJECTED');
   for(const v of [passed,notPassed]){assert.equal(v.notifications,1,`one decision notice: ${v.notices}`);assert.equal(v.outbox,1,'one decision email');assert.equal(v.letterIds.length,1,'one letter');}
  });

  await t.test('a decision cleared after finalization refuses room Send, names that applicant and releases nobody',async()=>{
   const room=await closedRoom();
   await room.finalize();
   await leader.clearStagedDecision({clubId:club.id,applicationId:room.apps[1].id});
   const r=await room.sendRaw();
   assert.equal(r.ok,false,JSON.stringify(r));assert.ok(r.error.includes(anonymousApplicantLabel(room.apps[1].id)),r.error);assert.match(r.error,/Decide › Send/);
   const after=await room.now();
   for(const i of [0,1])assert.deepEqual(after[i],room.before[i],`applicant ${i}: unchanged after a refused Send`);
  });

  await t.test('Send without round access, or to an archived round, is refused and moves nobody',async()=>{
   const target=await db.pipelineRound.create({data:{clubId:club.id,name:'Synthetic later round',type:'INTERVIEW',order:2}});
   const room=await closedRoom({mapping:{kind:'ADVANCE',roundId:target.id}});
   await room.finalize();
   await owner.clubMember.update({where:{id:leaderMember.id},data:{permissions:caps.filter(c=>c!=='recruitment.manage')}});
   try{const r=await room.sendRaw();assert.equal(r.ok,false,JSON.stringify(r));assert.equal(r.code,'FORBIDDEN');}
   finally{await owner.clubMember.update({where:{id:leaderMember.id},data:{permissions:caps}});}
   await owner.pipelineRound.update({where:{id:target.id},data:{archivedAt:new Date()}});
   const archived=await room.sendRaw();assert.equal(archived.ok,false,JSON.stringify(archived));assert.match(archived.error,/target round is no longer active/);
   const after=await room.now();
   for(const i of [0,1])assert.deepEqual(after[i],room.before[i],`applicant ${i}: unchanged after refused Sends`);
  });

  // Leader-side exports: before Send a decision reads as staged, never as released or delivered.
  await t.test('before Send, the applicants export shows decisions as staged, not released or delivered',async()=>{
   const {applicantExport}=load('lib/club-exports.ts',mocks(staff[0])),{applicationStatusLabel}=load('lib/application-status.ts');
   const room=await closedRoom({mapping:{kind:'ADVANCE',roundId:later.id}});
   await room.finalize();
   const member=await db.clubMember.findUniqueOrThrow({where:{id:leaderMember.id}});
   const table=await db.$transaction(tx=>applicantExport(tx,club.id,member));
   const status=table.header.indexOf('Status'),roundCol=table.header.indexOf('Round');
   for(const [i,student] of room.students.entries()){
    const row=table.rows.find(r=>r.includes(student.email));assert.ok(row,`applicant ${i} exported`);
    const released=['SUBMITTED','IN_REVIEW','INTERVIEWING','ACCEPTED','WAITLISTED','REJECTED'].map(s=>applicationStatusLabel(s)).filter(l=>l!==applicationStatusLabel('IN_REVIEW'));
    assert.ok(!released.includes(row[status]),`applicant ${i}: status cell "${row[status]}" must not read as a released outcome before Send`);
    assert.equal(row[roundCol],round.name,`applicant ${i}: round cell shows the round the applicant was told`);
    assert.ok(row.some(c=>/staged|not sent/i.test(String(c))),`applicant ${i}: the row marks the decision as staged`);
    assert.ok(!row.some(c=>/\b(sent|delivered|notified)\b/i.test(String(c))&&!/not sent/i.test(String(c))),`applicant ${i}: nothing marks the decision delivered`);
   }
  });

  // Direct decisions: the scheduled path already writes nothing until publication.
  // These guard that property while the live-room path changes.
  async function directApplicant(){
   const student=await db.user.create({data:{email:`release-direct-${randomUUID()}@demo.invalid`}});
   const app=await db.application.create({data:{clubId:club.id,studentId:student.id,roundId:round.id,recruitmentCycleId:cycle.id,status:'IN_REVIEW',submittedAt:new Date()}});
   const tomorrow=new Date(Date.now()+2*DAY),p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(tomorrow).map(v=>[v.type,v.value]));
   const id=randomUUID();
   const scheduled=await leader.scheduleDecisionPublication({id,clubId:club.id,localTime:`${p.year}-${p.month}-${p.day}T20:00`,timeZone:'America/New_York',occurrence:'EARLIER',selection:{kind:'DIRECT',applicationId:app.id,expectedGuard:decisionPublicationGuard(app),status:'ACCEPTED'}});
   assert.ok(scheduled?.ok!==false,JSON.stringify(scheduled));
   return {student,app,id,before:await seen(student,app.id)};
  }
  const runScheduler=async()=>{const {processScheduledCommunications}=load('utils/scheduled-communications.ts',mocks(staff[0]));return processScheduledCommunications()};

  await t.test('a room finalized before release-on-send sends once, round moves included',async()=>{
   // Finalize the way rooms were finalized before release-on-send: outcomes applied at once with the
   // applicant notification suppressed, no staged rows, and finalGuards in the audit entry.
   const mapping={kind:'ADVANCE',roundId:later.id},room=await closedRoom({mapping});
   const changes=room.plan.changes.filter(c=>c.outcome!=='HOLD'&&c.outcome!=='UNREVIEWED');
   assert.equal(changes.length,2,JSON.stringify(room.plan.changes));
   await owner.$transaction(async tx=>{
    await tx.$executeRaw`SELECT set_config('outclass.voting_finalization',${room.scope.sessionId},true)`;
    for(const c of changes)await tx.application.update({where:{id:c.applicationId},data:{roundId:c.toRoundId,status:c.toStatus,...(['ACCEPTED','WAITLISTED','REJECTED'].includes(c.toStatus)?{decisionVersion:{increment:1}}:{})}});
    await tx.$executeRaw`SELECT set_config('outclass.voting_finalization','',true)`;
    await tx.votingSession.update({where:{id:room.scope.sessionId},data:{finalizedAt:new Date(),revision:{increment:1}}});
    const finalRows=await tx.application.findMany({where:{id:{in:changes.filter(c=>c.outcome==='ACCEPT'||c.outcome==='REJECT').map(c=>c.applicationId)}}});
    await tx.auditLog.create({data:{clubId:club.id,actorId:staff[0].id,targetId:room.scope.sessionId,action:'voting.room.finalized',details:{mapping,changes:changes.map(({label:_label,...c})=>c),finalGuards:finalRows.map(a=>({applicationId:a.id,guard:decisionPublicationGuard(a)})),notifications:'DEFERRED'}}});
   });
   const before=await room.now();
   assert.equal(before[0].roundId,later.id,'older rooms moved the applicant at finalize');
   assert.equal(before[1].status,'REJECTED');
   for(const v of before)assert.equal(v.notifications,0,'older rooms sent nothing at finalize');
   const first=await room.send();assert.equal(first.sent,2,JSON.stringify(first));
   const [advanced,rejected]=await room.now();
   assert.equal(advanced.notifications,1,`one round-move notice: ${advanced.notices}`);assert.equal(advanced.outbox,1,'one round-move email');
   assert.equal(rejected.notifications,1,`one decision notice: ${rejected.notices}`);assert.equal(rejected.outbox,1,'one decision email');assert.equal(rejected.letterIds.length,1,'one letter');
   const again=await room.send();assert.equal(again.sent,0,'a repeated Send sends nothing new');
   const after=await room.now();
   for(const i of [0,1]){assert.equal(after[i].notifications,1);assert.equal(after[i].outbox,1);}
  });

  await t.test('a cancelled scheduled decision never reaches the applicant',async()=>{
   const d=await directApplicant();
   const row=await db.scheduledCommunication.findUniqueOrThrow({where:{id:d.id}});
   const cancelled=await leader.cancelDecisionSchedule(club.id,d.id,row.revision);assert.ok(cancelled?.ok!==false,JSON.stringify(cancelled));
   await owner.scheduledCommunication.update({where:{id:d.id},data:{scheduledAt:new Date(Date.now()-60000)}});
   await runScheduler();
   assert.deepEqual(await seen(d.student,d.app.id),d.before,'unchanged after a cancelled schedule passes its time');
  });

  await t.test('a scheduled decision that comes due releases together and its offer window starts at release',async()=>{
   const d=await directApplicant();
   assert.deepEqual(await seen(d.student,d.app.id),d.before,'nothing visible while scheduled');
   await owner.scheduledCommunication.update({where:{id:d.id},data:{scheduledAt:new Date(Date.now()-60000)}});
   const releasedAt=Date.now();
   await runScheduler();
   assert.equal((await db.scheduledCommunication.findUniqueOrThrow({where:{id:d.id}})).status,'PUBLISHED');
   const v=await seen(d.student,d.app.id);
   assert.equal(v.status,'ACCEPTED');assert.equal(v.notifications,1,`one decision notice: ${v.notices}`);assert.equal(v.outbox,1,'one decision email');
   assert.ok(v.offer&&+new Date(v.offer.expiresAt)>=releasedAt+OFFER_DAYS*DAY-1000,'offer window counts from release');
  });
 }finally{await db.$disconnect();await owner.$disconnect()}
});
