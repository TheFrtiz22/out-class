// A large room must cost the same number of statements as a small one: Start (with Additional observations), one
// ballot and Send used to run queries per applicant or per earlier ballot, and 500 applicants reached the 30 s
// transaction limit. Also proves the batch publisher writes exactly what the single publisher writes.
// Disposable loopback PostgreSQL only (scripts/run-disposable-postgres.cjs security); Auth identity is synthetic.
const {test}=require('node:test'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{load}=require('./helpers/voting-harness.cjs');
const url=process.env.OUTCLASS_SECURITY_TEST_DATABASE_URL;
const caps=['applications.review','applicants.identify','decisions.vote','decisions.start','decisions.manage','decisions.finish','decisions.publish','recruitment.manage'];
const body='Synthetic first-hand observation';

test('native large voting room: constant statements, same records as one-at-a-time publishing',{skip:!url,timeout:180000},async t=>{
 const u=new URL(url);assert.equal(u.hostname,'127.0.0.1');assert.equal(u.pathname,'/outclass_security_test');
 const {PrismaClient}=require('@prisma/client'),runtime=new URL(url);runtime.username='outclass_production_app';
 let statements=[];const db=new PrismaClient({datasourceUrl:runtime.toString(),log:[{emit:'event',level:'query'}]});db.$on('query',e=>{statements.push(e.query);});
 t.after(()=>db.$disconnect());
 // Query events arrive a moment late, so let the previous call's settle before counting and this call's before reading.
 const settle=()=>new Promise(done=>setTimeout(done,50));
 const counted=async work=>{await settle();statements=[];const value=await work();await settle();const sql=statements;statements=[];return {value,sql,count:sql.length};};
 let actor;const mocks={'@/utils/prisma':{prisma:db},'@/utils/auth':{requireAuth:async()=>({user:{id:actor}}),requireClubPermission:async(clubId,permissions)=>{const m=await db.clubMember.findUnique({where:{userId_clubId:{userId:actor,clubId}}});assert.ok(m&&m.status==='ACTIVE'&&permissions.every(p=>m.permissions.includes(p)),'Denied');return {user:{id:actor},membership:m}}},'@/utils/club-write-transaction':{votingWriteLimits:{},clubWriteTransaction:fn=>db.$transaction(fn,{timeout:30000})},'next/cache':{revalidatePath(){}}};
 // One loaded copy of the server code; each caller sets who is signed in just before its call.
 const actions={...load('actions/voting-room.ts',mocks),...load('actions/voting-room-setup.ts',mocks),...load('actions/voting-room-finalization.ts',mocks)};
 const api=user=>Object.fromEntries(Object.entries(actions).filter(([,fn])=>typeof fn==='function').map(([name,fn])=>[name,(...args)=>{actor=user.id;return fn(...args);}]));
 const ok=r=>{assert.equal(r.ok,true,JSON.stringify(r));return r;};

 async function room(size,fields=['name','additionalObservations']){
  const club=await db.club.create({data:{name:'Synthetic large room',slug:randomUUID(),tagline:'',description:'',color:'#142d45',category:'Other'}});
  const cycle=await db.recruitmentCycle.create({data:{clubId:club.id,name:'Synthetic cycle'}}),mk=(name,order)=>db.pipelineRound.create({data:{clubId:club.id,name,type:'INTERVIEW',order}}),round=await mk('Interview',0),next=await mk('Next interview',1);
  const user=()=>({id:randomUUID()}),staff=[user(),user(),user()],students=Array.from({length:size},user);
  await db.user.createMany({data:[...staff,...students].map(x=>({id:x.id,email:`scale-${x.id}@demo.invalid`}))});
  await db.studentProfile.createMany({data:students.map((x,i)=>({userId:x.id,firstName:'Applicant',lastName:String(i),computingId:x.id,major:'Synthetic',gradYear:2029}))});
  const members=staff.map((x,i)=>({id:randomUUID(),userId:x.id,clubId:club.id,permissions:i===0?caps:caps.slice(0,3)}));await db.clubMember.createMany({data:members});
  const apps=students.map((x,i)=>({id:randomUUID(),clubId:club.id,studentId:x.id,roundId:round.id,recruitmentCycleId:cycle.id,status:'INTERVIEWING',submittedAt:new Date(Date.now()-i*1000)}));await db.application.createMany({data:apps});
  // Every other applicant has an observation; one of them was removed again.
  await db.applicantObservation.createMany({data:apps.filter((_,i)=>i%2===0).map((a,i)=>({applicationId:a.id,authorId:staff[1].id,kind:'ADDITIONAL',body,interactionContext:'Info session',revision:1,history:[{body,interactionContext:'Info session',removed:i===1}],deletedAt:i===1?new Date():null,anonymousReview:false,clubId:club.id,cycleId:cycle.id,roundId:round.id,updatedAt:new Date()}))});
  if(size>16){ // Never presented: one written in an earlier cycle, and one from a round that later became anonymous.
   const context={clubId:club.id,cycleId:cycle.id,roundId:round.id},write=(text,extra={})=>db.applicantObservation.create({data:{applicationId:apps[0].id,authorId:staff[0].id,kind:'ADDITIONAL',body:text,interactionContext:'Meeting',revision:1,history:[{body:text,interactionContext:'Meeting',removed:false}],anonymousReview:false,...context,...extra}});
   const old=await db.recruitmentCycle.create({data:{clubId:club.id,name:'Earlier cycle',archivedAt:new Date()}}),blind=await mk('Later anonymous',2),move=data=>db.application.update({where:{id:apps[0].id},data});
   await move({recruitmentCycleId:old.id});await write('Not presented',{cycleId:old.id});await move({recruitmentCycleId:cycle.id,roundId:blind.id});await write('Not presented',{roundId:blind.id});
   await move({roundId:round.id});await db.pipelineRound.update({where:{id:blind.id},data:{anonymousReview:true}});await write('From the leader');
  }
  const scope={clubId:club.id,sessionId:randomUUID()},leader=api(staff[0]),voters=[api(staff[1]),api(staff[2])];
  await leader.createLiveVotingRoom({...scope,cycleId:cycle.id,roundId:round.id,applicationIds:apps.map(a=>a.id),leaderMemberIds:[members[0].id],presentationOptions:{fields,highlights:{}}});
  const read=()=>leader.getLiveVotingRoom(scope),command=async(action,extra={})=>{const s=await read();return leader.commandLiveVotingRoom({...scope,action,requestId:randomUUID(),revision:s.revision,confirmed:true,...extra});};
  return {club,cycle,round,next,staff,members,students,apps,scope,leader,voters,read,command};
 }
 const start=async r=>{const s=await r.read();return counted(()=>r.leader.commandLiveVotingRoom({...r.scope,action:'START',requestId:randomUUID(),revision:s.revision,confirmed:true}));};
 const ballot=(as,r,s,choice,ballotRevision=null)=>as.castLiveVotingBallot({...r.scope,applicationId:s.currentApplicantId,passNumber:s.passNumber,ballotRevision,choice,requestId:randomUUID()});
 const small=await room(4),large=await room(60);

 await t.test('Start snapshots every current observation in a fixed number of statements',async()=>{
  const {listObservations}=load('utils/additional-observations.ts',mocks),{observationSnapshot}=load('lib/additional-observations.ts',mocks);
  const before=[];for(const a of large.apps)before.push(...(await db.$transaction(tx=>listObservations(tx,{clubId:large.club.id,applicationId:a.id},large.staff[0].id))).map(o=>[a.id,observationSnapshot.parse(o)]));
  const a=await start(small),b=await start(large);ok(a.value);ok(b.value);assert.equal(b.count,a.count,'Start statements do not grow with applicants');
  const pins=await db.votingObservationReference.findMany({where:{sessionId:large.scope.sessionId}});
  assert.equal(pins.length,30,'29 of 30 shared observations (one was removed) and the leader’s own');assert.ok(!JSON.stringify(pins).includes('Not presented'));
  assert.deepEqual(pins.map(p=>[p.applicationId,p.snapshot]).sort((x,y)=>x[1].id.localeCompare(y[1].id)),JSON.parse(JSON.stringify(before)).sort((x,y)=>x[1].id.localeCompare(y[1].id)),'each snapshot is exactly what the one-applicant read shows');
  assert.ok(pins.every(p=>p.revision===1&&p.observationId===p.snapshot.id));
 });
 await t.test('Start still refuses a room that holds the leader’s own application, and saves nothing',async()=>{
  const r=await room(3);await db.application.update({where:{id:r.apps[2].id},data:{studentId:r.staff[0].id}});
  const s=await r.read();await assert.rejects(r.leader.commandLiveVotingRoom({...r.scope,action:'START',requestId:randomUUID(),revision:s.revision,confirmed:true}),/Additional observations are unavailable/);
  assert.equal(await db.votingObservationReference.count({where:{sessionId:r.scope.sessionId}}),0);assert.equal((await r.read()).status,'DRAFT');
 });
 await t.test('a ballot reads only its own entry: same statements, own revision, and nobody else’s vote changes',async()=>{
  for(const r of [small,large])for(const v of r.voters)await v.joinLiveVotingRoom(r.scope);
  const counts=[];
  for(const r of [small,large]){
   ok(await r.command('OPEN_VOTING'));const s=await r.read();
   const first=await counted(()=>ballot(r.voters[0],r,s,'ACCEPT'));ok(first.value);counts.push(first.count);
   const reads=table=>first.sql.filter(q=>q.startsWith('SELECT')&&q.includes(`FROM "public"."${table}"`));
   assert.ok(reads('VotingBallot').length&&reads('VotingBallot').every(q=>q.includes('"VotingBallot"."memberId" =')),'reads only the voter’s own ballot');
   assert.ok(reads('VotingCandidate').length&&reads('VotingCandidate').every(q=>q.includes('"VotingCandidate"."applicationId" =')),'reads only the open applicant');
   ok(await ballot(r.voters[1],r,s,'REJECT'));
   assert.equal((await ballot(r.voters[0],r,s,'HOLD')).code,'STALE_BALLOT');
   const changed=ok(await ballot(r.voters[0],r,s,'HOLD',0));assert.equal(changed.result.ballotRevision,1);
   assert.deepEqual((await db.votingBallot.findMany({where:{sessionId:r.scope.sessionId},orderBy:{decision:'asc'},select:{decision:true,revision:true}})),[{decision:'HOLD',revision:1},{decision:'NOT_PASS',revision:0}]);
   const other=r.apps.find(a=>a.id!==s.currentApplicantId);
   assert.equal((await r.voters[0].castLiveVotingBallot({...r.scope,applicationId:other.id,passNumber:1,ballotRevision:null,choice:'ACCEPT',requestId:randomUUID()})).code,'VOTING_CLOSED');
   assert.equal((await r.voters[0].castLiveVotingBallot({...r.scope,applicationId:randomUUID(),passNumber:1,ballotRevision:null,choice:'ACCEPT',requestId:randomUUID()})).code,'VOTING_CLOSED');
  }
  assert.equal(counts[1],counts[0]);
 });
 await t.test('a replayed vote is counted once, a second pass starts its own ballot, and a voter who stepped out is refused',async()=>{
  const r=small,first=await r.read(),id=first.currentApplicantId;ok(await r.command('CLOSE_VOTING'));ok(await r.command('CONFIRM',{choice:'HOLD',reason:'Synthetic'}));ok(await r.command('ADVANCE'));
  for(let i=1;i<r.apps.length;i++){const s=await r.read();ok(await r.command('DECIDE_WITHOUT_VOTE_AND_ADVANCE',{applicationId:s.currentApplicantId,passNumber:1,choice:'REJECT',reason:'Synthetic'}));}
  ok(await r.command('NEXT_PASS'));ok(await r.command('OPEN_VOTING'));const s=await r.read();assert.equal(s.passNumber,2);assert.equal(s.currentApplicantId,id);
  const vote={...r.scope,applicationId:id,passNumber:2,ballotRevision:null,choice:'ACCEPT',requestId:randomUUID()},once=ok(await r.voters[0].castLiveVotingBallot(vote)),again=ok(await r.voters[0].castLiveVotingBallot(vote));
  assert.equal(once.result.ballotRevision,0);assert.deepEqual(again.result,once.result);
  assert.deepEqual(await db.votingBallot.findMany({where:{sessionId:r.scope.sessionId,memberId:r.members[1].id},orderBy:{passNumber:'asc'},select:{passNumber:true,decision:true,revision:true}}),[{passNumber:1,decision:'HOLD',revision:1},{passNumber:2,decision:'PASS',revision:0}]);
  await db.applicantRecusal.create({data:{applicationId:id,memberId:r.members[2].id,clubId:r.club.id,createdById:r.staff[2].id}});
  assert.equal((await ballot(r.voters[1],r,s,'ACCEPT')).code,'RECUSED');
  assert.equal(await db.votingBallot.count({where:{sessionId:r.scope.sessionId,passNumber:2}}),1);
 });

 await t.test('a viewer’s room and slide read no other member’s earlier ballot, and every viewer sees the same room',async()=>{
  const rooms=load('utils/voting-room.ts',mocks),r=small;
  // The full read of every ballot stays the reference for what each viewer may see.
  const same=async(x,label)=>{for(const m of await db.clubMember.findMany({where:{id:{in:x.members.map(m=>m.id)}}}))await db.$transaction(async tx=>{
   const full=await rooms.loadVotingRoom(tx,x.club.id,x.scope.sessionId),viewer=await rooms.loadVotingRoomForViewer(tx,x.club.id,x.scope.sessionId,m.id);
   const a=rooms.projectVotingRoom(full.s,m,false),b=rooms.projectVotingRoom(viewer.s,m,false);assert.deepEqual(b,a,label);
   // Earlier applicants hold only this member's own ballot; the applicant on screen holds all of them.
   for(const p of viewer.s.passes)for(const c of p.candidates)if(p.number!==viewer.s.currentPass||c.applicationId!==viewer.s.activeApplicationId)assert.ok(c.ballots.every(v=>v.memberId===m.id),label);
  });};
  await same(large,'first pass, voting open');await same(r,'second pass, voting open');
  const s=await r.read(),slide=await counted(()=>r.voters[0].getLiveVotingPresentation({...r.scope,applicationId:s.currentApplicantId}));
  assert.equal(slide.value.sections.find(x=>x.field==='name').items.length,1);
  assert.ok(!slide.sql.some(q=>q.includes('"VotingBallot"')),'a slide reads no ballot');
  const selects=(sql,table)=>sql.filter(q=>q.startsWith('SELECT')&&q.includes(`FROM "public"."${table}"`));
  for(const table of ['VotingCandidate','VotingPassCandidate'])assert.ok(selects(slide.sql,table).length&&selects(slide.sql,table).every(q=>q.includes(`"${table}"."applicationId" =`)),`a slide reads only its own ${table}`);
  const poll=await counted(()=>r.voters[0].getLiveVotingRoom(r.scope)),ballots=selects(poll.sql,'VotingBallot');
  assert.equal(ballots.length,2);assert.ok(ballots.every(q=>q.includes('GROUP BY')||q.includes('"VotingBallot"."memberId" =')),'a room read counts earlier ballots in the database');
  const first=poll.value.history.find(p=>p.number===1).candidates.find(c=>c.applicationId===s.currentApplicantId);
  assert.deepEqual(first.totals,{ACCEPT:0,HOLD:1,REJECT:1});assert.deepEqual(first.ownBallot,{choice:'HOLD',revision:1});
  ok(await r.command('CLOSE_VOTING'));await same(r,'voting closed');
  ok(await r.command('CONFIRM',{choice:'ACCEPT',reason:'Synthetic'}));await same(r,'decided, still on screen');
  ok(await r.command('ADVANCE'));assert.equal((await r.read()).currentApplicantId,null);await same(r,'nobody on screen');
 });

 /** Decide every applicant without a vote (Pass, Do not pass, alternating), end and finalize. */
 async function finalized(size,kind){
  const r=await room(size,['name']);ok(await r.command('START'));
  for(let i=0;i<size;i++){const s=await r.read();ok(await r.command('DECIDE_WITHOUT_VOTE_AND_ADVANCE',{applicationId:s.currentApplicantId,passNumber:1,choice:i%2?'REJECT':'ACCEPT',reason:'Synthetic'}));}
  ok(await r.command('END'));const mapping=kind==='ADVANCE'?{kind,roundId:r.next.id}:{kind},plan=await r.leader.previewLiveVotingFinalization({...r.scope,mapping});
  ok(await r.leader.finalizeLiveVotingRoom({...r.scope,mapping,guard:plan.guard,revision:plan.revision,requestId:randomUUID(),confirmed:true}));
  return {...r,send:()=>r.leader.sendLiveVotingNotifications({...r.scope,requestId:randomUUID(),confirmed:true})};
 }
 /** Everything one release writes about an applicant, without generated IDs or times. */
 async function record(a){
  const app=await db.application.findUnique({where:{id:a.id},include:{recruitmentOffer:true,decisionLetters:{orderBy:{version:'asc'}}}}),offer=app.recruitmentOffer,letters=app.decisionLetters;
  const known=[a.id,offer?.id,...letters.map(l=>l.id)].filter(Boolean),names=new Map([[a.id,'APP'],...(offer?[[offer.id,'OFFER']]:[]),...letters.map(l=>[l.id,`LETTER${l.version}`])]);
  const clean=v=>{let text=JSON.stringify(v);for(const [id,name] of names)text=text.replaceAll(id,name);return JSON.parse(text);};
  const audits=await db.auditLog.findMany({where:{clubId:a.clubId,targetId:{in:known}},select:{actorId:true,action:true,targetId:true,details:true}});
  const notices=await db.userNotification.findMany({where:{userId:a.studentId},select:{type:true,title:true,body:true,href:true,eventKey:true}});
  const outbox=await db.notificationEmailOutbox.findMany({where:{notification:{userId:a.studentId}},select:{status:true}});
  // Sorted once the generated ids are replaced, so the order never depends on them.
  const sorted=list=>list.map(x=>JSON.stringify(clean(x))).sort();
  return clean({status:app.status,version:app.decisionVersion,round:app.roundId,
   offer:offer&&{email:offer.email===`scale-${a.studentId}@demo.invalid`,school:offer.schoolId,role:offer.requestedRole,purpose:offer.purpose,source:offer.authoritySource,permissions:offer.permissions,status:offer.status,by:offer.invitedBy,days:Math.round((+offer.expiresAt-Date.now())/86400000)},
   letters:letters.map(l=>({version:l.version,decision:l.decision,content:Object.fromEntries(Object.entries(l.content).map(([k,v])=>[k,typeof v==='string'?v.replace(/Applicant \d+/g,'Applicant N').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g,'TIME'):v]))})),
   audits:sorted(audits.filter(x=>/^(offer|recruitment)\./.test(x.action))),
   notices:sorted(notices.map(n=>({type:n.type,title:n.title,body:n.body,href:n.href,key:n.eventKey.replace(/^application:.*/,'application')}))),outbox:sorted(outbox)});
 }
 await t.test('Send uses a fixed number of statements for admission and for round moves',async()=>{
  for(const kind of ['ADMISSION','ADVANCE']){
   const a=await finalized(4,kind),b=await finalized(16,kind);assert.equal(await db.userNotification.count({where:{userId:{in:b.students.map(x=>x.id)}}}),16,'nothing is announced before Send');
   const x=await counted(a.send),y=await counted(b.send);assert.equal(ok(x.value).data.sent,4);assert.equal(ok(y.value).data.sent,16);
   assert.equal(y.count,x.count,`${kind}: Send statements do not grow with applicants`);
   assert.equal(ok(await b.send()).data.sent,0,'a second Send releases nothing');
   assert.equal(await db.stagedDecision.count({where:{clubId:b.club.id}}),0);
   assert.equal(await db.decisionLetter.count({where:{clubId:b.club.id}}),kind==='ADMISSION'?16:8);
   if(kind==='ADVANCE'){assert.equal(await db.application.count({where:{clubId:b.club.id,roundId:b.next.id}}),8);
    const moves=await db.auditLog.findMany({where:{clubId:b.club.id,action:'club.round.move'}});assert.equal(new Set(moves.map(m=>m.targetId)).size,8);
    for(const m of moves){const {staged,...details}=m.details;assert.ok(staged);assert.equal(m.actorId,b.staff[0].id);assert.deepEqual(details,{sessionId:b.scope.sessionId,previousRoundId:b.round.id,newRoundId:b.next.id,previousStatus:'INTERVIEWING',status:'INTERVIEWING'});
     const row=await record(b.apps.find(a=>a.id===m.targetId));assert.equal(row.round,b.next.id);assert.equal(row.status,'INTERVIEWING');assert.equal(row.version,0);// One from being created at this status, one from Send.
     assert.equal(row.notices.length,2);assert.equal(row.outbox.length,2);}}
  }
 });
 await t.test('each applicant gets the same status, offer, letter, notices, emails and audit as the single publisher',async()=>{
  const offers=load('utils/recruitment-offers.ts',mocks);let r,items;
  // A later round, only an archived later round (a final rejection), and a club that sends no formal letters.
  for(const setup of ['later round','last round','no letters']){
   r=await room(6,['name']);const status=['ACCEPTED','ACCEPTED','REJECTED','REJECTED','WAITLISTED','WAITLISTED'];
   if(setup==='last round')await db.pipelineRound.update({where:{id:r.next.id},data:{archivedAt:new Date()}});
   if(setup==='no letters')await db.club.update({where:{id:r.club.id},data:{sendFormalDecisionLetters:false}});
   items=r.apps.map((a,i)=>({applicationId:a.id,status:status[i],expectedStatus:'INTERVIEWING',roundId:r.round.id}));
   await db.$transaction(async tx=>{for(const i of [0,2,4])await offers.publishRecruitmentDecision(tx,{clubId:r.club.id,...items[i]},r.staff[0].id);});
   await db.$transaction(tx=>offers.publishRecruitmentDecisions(tx,r.club.id,[items[1],items[3],items[5]],r.staff[0].id));
   for(const i of [0,2,4]){const single=await record(r.apps[i]);assert.ok(single.notices.length&&single.outbox.length);assert.equal(single.letters.length,setup==='no letters'?0:1);assert.deepEqual(await record(r.apps[i+1]),single,`${setup}: ${status[i]}`);}
  }
  // Someone with an offer on record takes the single path: reversing an acceptance still revokes the offer.
  await db.$transaction(tx=>offers.publishRecruitmentDecisions(tx,r.club.id,[{...items[0],status:'REJECTED',expectedStatus:'ACCEPTED'}],r.staff[0].id));
  assert.equal((await db.clubInvitation.findUnique({where:{applicationId:r.apps[0].id}})).status,'REVOKED');
  await assert.rejects(db.$transaction(tx=>offers.publishRecruitmentDecisions(tx,r.club.id,[{...items[1],expectedStatus:'IN_REVIEW',status:'REJECTED'}],r.staff[0].id)),/Application changed/);
 });
 await t.test('Decide › Send: fixed statements, the same records as one-at-a-time, and changed, own or recused applicants are skipped',async()=>{
  const decide=load('actions/review-decisions.ts',mocks),offers=load('utils/recruitment-offers.ts',mocks);
  const stage=async(r,plan)=>{await db.stagedDecision.createMany({data:r.apps.map((a,i)=>({clubId:r.club.id,applicationId:a.id,expectedStatus:'INTERVIEWING',expectedRoundId:r.round.id,stagedById:r.members[0].id,...plan(i,r)}))});};
  const send=async r=>{actor=r.staff[0].id;return ok(await decide.sendStagedDecisions({clubId:r.club.id,applicationIds:r.apps.map(a=>a.id),confirmed:true})).data;};
  const plan=(i,r)=>[{outcome:'ACCEPT',targetStatus:'ACCEPTED'},{outcome:'REJECT',targetStatus:'REJECTED'},{outcome:'WAITLIST',targetStatus:'WAITLISTED'},{outcome:'ROUND',targetStatus:'INTERVIEWING',targetRoundId:r.next.id},{outcome:'HOLD',targetStatus:'IN_REVIEW'},{outcome:'ROUND',targetStatus:'INTERVIEWING',targetRoundId:r.third.id}][i%6];
  const sized=async size=>{const r=await room(size,['name']);r.third=await db.pipelineRound.create({data:{clubId:r.club.id,name:'Third',type:'INTERVIEW',order:2}});return r;};
  const a=await sized(6),b=await sized(12);await stage(a,plan);await stage(b,plan);
  const x=await counted(()=>send(a)),y=await counted(()=>send(b));assert.deepEqual(x.value,{sent:6,stale:[]});assert.deepEqual(y.value,{sent:12,stale:[]});assert.equal(y.count,x.count,'Send statements do not grow with applicants');
  assert.equal(await db.stagedDecision.count({where:{clubId:b.club.id}}),0);assert.deepEqual(await send(b),{sent:0,stale:[]},'a second Send releases nothing');
  // The same decisions made one at a time, the way Send published them before.
  const c=await sized(6);
  await db.$transaction(async tx=>{for(const i of [0,1,2,4])await offers.publishRecruitmentDecision(tx,{clubId:c.club.id,applicationId:c.apps[i].id,status:plan(i,c).targetStatus,expectedStatus:'INTERVIEWING',roundId:c.round.id},c.staff[0].id);for(const i of [3,5])await tx.application.update({where:{id:c.apps[i].id},data:{roundId:plan(i,c).targetRoundId,status:'INTERVIEWING'}});});
  const same=async(r,i)=>{const {round,audits,...rest}=await record(r.apps[i]),names=[[r.round.id,'ROUND'],[r.next.id,'NEXT'],[r.third.id,'THIRD'],[r.staff[0].id,'LEADER'],[r.club.id,'CLUB']];let text=JSON.stringify({round,audits:audits.filter(v=>!v.includes('staged.sent')),rest});for(const [id,name] of names)text=text.replaceAll(id,name);return JSON.parse(text);};
  for(let i=0;i<12;i++)assert.deepEqual(await same(b,i),await same(c,i%6),`applicant ${i}`);
  assert.equal(await db.auditLog.count({where:{clubId:b.club.id,action:'recruitment.decision.staged.sent'}}),12);
  const moves=await db.auditLog.findMany({where:{clubId:b.club.id,action:'club.round.move'}});assert.equal(moves.length,4);
  for(const m of moves){const {staged,...details}=m.details;assert.ok(staged);assert.deepEqual(details,{previousRoundId:b.round.id,newRoundId:plan(b.apps.findIndex(v=>v.id===m.targetId),b).targetRoundId,previousStatus:'INTERVIEWING',status:'INTERVIEWING'});}
  // A waitlisted applicant decided again gets a second letter, exactly as one at a time.
  for(const r of [b,c])await db.stagedDecision.create({data:{clubId:r.club.id,applicationId:r.apps[2].id,expectedStatus:'WAITLISTED',expectedRoundId:r.round.id,stagedById:r.members[0].id,outcome:'ACCEPT',targetStatus:'ACCEPTED'}});
  assert.equal((await send(b)).sent,1);await db.$transaction(tx=>offers.publishRecruitmentDecision(tx,{clubId:c.club.id,applicationId:c.apps[2].id,status:'ACCEPTED',expectedStatus:'WAITLISTED',roundId:c.round.id},c.staff[0].id));
  const again=await same(b,2);assert.equal(again.rest.version,2);assert.equal(again.rest.letters.length,2);assert.deepEqual(again,await same(c,2));
  // Unlike a voting room, Decide sends the rest and leaves these saved.
  const d=await sized(5);await stage(d,()=>plan(1,d));
  await db.application.update({where:{id:d.apps[0].id},data:{status:'WAITLISTED'}});await db.application.update({where:{id:d.apps[1].id},data:{studentId:d.staff[0].id}});await db.applicantRecusal.create({data:{applicationId:d.apps[2].id,memberId:d.members[0].id,clubId:d.club.id,createdById:d.staff[0].id}});
  const partial=await send(d);assert.equal(partial.sent,2);assert.deepEqual(new Map(partial.stale.map(v=>[v.applicationId,v.reason])),new Map([[d.apps[0].id,'changed since the decision was staged'],[d.apps[1].id,'is your own application'],[d.apps[2].id,'you have stepped out of reviewing this applicant']]));
  assert.equal(await db.stagedDecision.count({where:{clubId:d.club.id}}),3);assert.equal(await db.decisionLetter.count({where:{clubId:d.club.id}}),2);
  // Without recruitment management, or once the target round is archived, a round move is skipped and stays saved.
  const e=await sized(2);await stage(e,i=>plan(i?1:3,e));await db.clubMember.update({where:{id:e.members[0].id},data:{permissions:caps.filter(p=>p!=='recruitment.manage')}});
  const limited=await send(e);assert.equal(limited.sent,1);assert.match(limited.stale[0].reason,/recruitment management/);
  await db.clubMember.update({where:{id:e.members[0].id},data:{permissions:caps}});await db.pipelineRound.update({where:{id:e.next.id},data:{archivedAt:new Date()}});
  const archived=await send(e);assert.equal(archived.sent,0);assert.match(archived.stale[0].reason,/no longer active/);assert.equal((await db.application.findUnique({where:{id:e.apps[0].id}})).roundId,e.round.id);assert.equal(await db.stagedDecision.count({where:{clubId:e.club.id}}),1);
 });
 await t.test('one applicant the sender stepped out of, the sender’s own application, or one changed since, still stops the whole Send',async()=>{
  const r=await finalized(4,'ADMISSION'),recusal=await db.applicantRecusal.create({data:{applicationId:r.apps[1].id,memberId:r.members[0].id,clubId:r.club.id,createdById:r.staff[0].id}});
  const refused=await r.send();assert.equal(refused.ok,false);assert.match(refused.error,/stepped out/);
  assert.equal(await db.application.count({where:{clubId:r.club.id,status:'INTERVIEWING'}}),4);assert.equal(await db.decisionLetter.count({where:{clubId:r.club.id}}),0);
  await db.applicantRecusal.update({where:{id:recusal.id},data:{liftedAt:new Date(),liftedById:r.staff[0].id}});
  await db.application.update({where:{id:r.apps[3].id},data:{studentId:r.staff[0].id}});const own=await r.send();assert.equal(own.ok,false);assert.match(own.error,/own application/);assert.equal(await db.decisionLetter.count({where:{clubId:r.club.id}}),0);
  await db.application.update({where:{id:r.apps[3].id},data:{studentId:r.apps[3].studentId}});await db.application.update({where:{id:r.apps[2].id},data:{status:'WAITLISTED'}});
  const stale=await r.send();assert.equal(stale.ok,false);assert.match(stale.error,/changed after finalization/);assert.equal(await db.decisionLetter.count({where:{clubId:r.club.id}}),0);assert.equal(await db.stagedDecision.count({where:{clubId:r.club.id}}),4);
 });
});
