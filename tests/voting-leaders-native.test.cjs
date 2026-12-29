// "Let leaders vote" on actual Prisma/PostgreSQL connections as the production app role; Auth identity is synthetic.
// Never inherits application DATABASE_URL or touches a hosted project.
const {test}=require('node:test'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{load}=require('./helpers/voting-harness.cjs');
const url=process.env.OUTCLASS_SECURITY_TEST_DATABASE_URL;
test('native: only an owner adds voting, only to current Recruiting Leads and Interviewers, once, and the setup counts follow',{skip:!url,timeout:120000},async()=>{
 const u=new URL(url);assert.equal(u.hostname,'127.0.0.1');assert.equal(u.pathname,'/outclass_security_test');
 const runtime=new URL(url);runtime.username='outclass_production_app';
 const {PrismaClient}=require('@prisma/client'),db=new PrismaClient({datasourceUrl:runtime.toString(),log:[]});
 try{
  const users=await Promise.all(Array.from({length:8},()=>db.user.create({data:{email:`leaders-${randomUUID()}@demo.invalid`}})));
  const club=await db.club.create({data:{name:'Synthetic leaders vote',slug:randomUUID(),tagline:'',description:'',color:'#142d45',category:'Other'}});
  const other=await db.club.create({data:{name:'Synthetic other club',slug:randomUUID(),tagline:'',description:'',color:'#142d45',category:'Other'}});
  const cycle=await db.recruitmentCycle.create({data:{clubId:club.id,name:'Synthetic cycle'}}),round=await db.pipelineRound.create({data:{clubId:club.id,name:'Interview',type:'INTERVIEW',order:0}});
  // The templates as they were before voting was added: existing clubs keep these until the owner presses the button.
  const oldLead=["application.manage","recruitment.manage","applications.review","applicants.identify","interviews.manage","decisions.manage","meetings.manage","meetings.attendance"],oldInterviewer=["applications.review","applicants.identify"];
  const member=(i,data,clubId=club.id)=>db.clubMember.create({data:{clubId,userId:users[i].id,...data}});
  const owner=await member(0,{isOwner:true,accessRole:'OWNER',permissions:[]}),lead=await member(1,{accessRole:'RECRUITING_ADMIN',permissions:oldLead}),interviewer=await member(2,{accessRole:'INTERVIEWER',permissions:oldInterviewer});
  const plain=await member(3,{accessRole:'MEMBER',permissions:[]}),left=await member(4,{accessRole:'INTERVIEWER',permissions:[],status:'LEFT'}),voting=await member(5,{accessRole:'INTERVIEWER',permissions:[...oldInterviewer,'decisions.vote']});
  const elsewhere=await member(1,{accessRole:'INTERVIEWER',permissions:oldInterviewer},other.id);
  await member(6,{accessRole:'OWNER',isOwner:true,permissions:[]},other.id);
  const all=['application.manage','recruitment.manage','applications.review','applicants.identify','interviews.manage','decisions.manage','decisions.start','decisions.vote','leaders.manage','members.manage'],admin=await member(7,{accessRole:'ADMIN',permissions:all});
  function api(user){const mocks={'@/utils/prisma':{prisma:db},'@/utils/auth':{requireAuth:async()=>({user:{id:user.id}}),requireClubPermission:async(clubId,permissions)=>{const m=await db.clubMember.findUnique({where:{userId_clubId:{userId:user.id,clubId}}});assert.ok(m&&m.status==='ACTIVE'&&(m.isOwner||permissions.every(p=>m.permissions.includes(p))),'Denied');return {user:{id:user.id},membership:m}}},'@/utils/club-write-transaction':{votingWriteLimits:{},clubWriteTransaction:fn=>db.$transaction(fn,{timeout:30000})},'@/utils/support-audit':{supportContext:async()=>null,supportRequested:async()=>false,auditSupportAction:async()=>{}},'next/cache':{revalidatePath(){}}};return load('actions/voting-room-setup.ts',mocks)}
  const scope={clubId:club.id,cycleId:cycle.id,roundId:round.id},perms=async id=>(await db.clubMember.findUnique({where:{id}})).permissions;
  const before=await api(users[0]).getLiveVotingSetup(scope);
  assert.equal(before.joinableVoterCount,3,'the owner, the admin and the interviewer who already votes');assert.equal(before.leadersCantVote,2);assert.equal(before.canLetLeadersVote,true);
  assert.deepEqual(before.voterRoles.map(r=>[r.role,r.count,r.canVote,r.reason??null]),[['OWNER',1,true,null],['ADMIN',1,true,null],['INTERVIEWER',1,true,null],['RECRUITING_ADMIN',1,false,'VOTING_OFF'],['INTERVIEWER',1,false,'VOTING_OFF'],['MEMBER',1,false,'NO_REVIEW']]);
  assert.doesNotMatch(JSON.stringify(before),new RegExp([lead.id,interviewer.id,plain.id].join('|')),'counts only, no member ids');
  // An admin who sets up sessions, and a Recruiting Lead, can't turn voting on: only an owner can.
  assert.equal((await api(users[7]).getLiveVotingSetup(scope)).canLetLeadersVote,false);
  await assert.rejects(api(users[7]).letLeadersVote({clubId:club.id}),/Only an owner/);await assert.rejects(api(users[1]).letLeadersVote({clubId:club.id}),/Only an owner/);
  assert.deepEqual(await perms(lead.id),oldLead);
  // Two presses at once add the permission once.
  const results=await Promise.allSettled([api(users[0]).letLeadersVote({clubId:club.id}),api(users[0]).letLeadersVote({clubId:club.id})]);
  assert.deepEqual(results.map(r=>r.status==='fulfilled'?r.value.updated:r.reason.message).sort(),[0,2]);
  assert.deepEqual(await perms(lead.id),[...oldLead,'decisions.vote']);assert.deepEqual(await perms(interviewer.id),[...oldInterviewer,'decisions.vote']);
  assert.deepEqual(await perms(voting.id),[...oldInterviewer,'decisions.vote'],'already voting: unchanged');
  assert.deepEqual(await perms(plain.id),[],'members are not leaders');assert.deepEqual(await perms(left.id),[],'former members are untouched');
  assert.deepEqual(await perms(elsewhere.id),oldInterviewer,'another club is untouched');assert.deepEqual(await perms(owner.id),[]);
  const audit=await db.auditLog.findMany({where:{clubId:club.id,action:'club.voting.leaders_enabled'}});
  assert.equal(audit.length,1);assert.equal(audit[0].actorId,users[0].id);assert.deepEqual([...audit[0].details.memberIds].sort(),[lead.id,interviewer.id].sort());
  const after=await api(users[0]).getLiveVotingSetup(scope);
  assert.equal(after.joinableVoterCount,5);assert.deepEqual(await perms(admin.id),all);assert.equal(after.leadersCantVote,0);assert.equal(after.canLetLeadersVote,false);
 }finally{await db.$disconnect()}
});
