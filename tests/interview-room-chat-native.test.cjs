// Real Prisma connections as the bounded runtime role; Auth identity and Supabase Realtime are stand-ins.
// Never inherits application DATABASE_URL or touches a hosted project.
const {unwrapActions}=require('./helpers/action-result.cjs');
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript'),path=require('node:path'),{randomUUID}=require('node:crypto');
const databaseUrl=process.env.OUTCLASS_SECURITY_TEST_DATABASE_URL;
function actor(prisma,userId){const cache={};function load(file){file=path.resolve(file);if(cache[file])return cache[file].exports;const m={exports:{}};cache[file]=m;const mocks={'@/utils/prisma':{prisma},'@/utils/site-settings':{assertSiteWritable:async()=>{}},'@/utils/auth':{requireAuth:async()=>({user:{id:userId}})},'next/cache':{revalidatePath(){}}};const code=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;new Function('require','module','exports',code)(n=>n in mocks?mocks[n]:n.startsWith('@/')?load(n.slice(2)+'.ts'):require(n),m,m.exports);return m.exports;}return{rooms:unwrapActions(load('actions/interview-collaboration.ts')),kits:unwrapActions(load('actions/interview-kits.ts')),chat:unwrapActions(load('actions/interview-chat.ts'))};}
const migration=fs.readFileSync(path.join(__dirname,'../prisma/migrations/20261229160100_interview_chat_signal/migration.sql'),'utf8');
test('native interviewer chat: signals reach only the others in the room, carry no text, and confine browsers; concurrent use never deadlocks',{skip:!databaseUrl,timeout:120000},async t=>{
 const url=new URL(databaseUrl);assert.ok(['localhost','127.0.0.1'].includes(url.hostname)&&url.pathname==='/outclass_security_test');
 const runtime=new URL(databaseUrl);runtime.username='outclass_production_app';
 const {PrismaClient}=require('@prisma/client'),admin=new PrismaClient({datasourceUrl:databaseUrl,log:[]}),db=new PrismaClient({datasourceUrl:runtime.toString(),log:[]}),other=new PrismaClient({datasourceUrl:runtime.toString(),log:[]});
 const [{existing}]=await admin.$queryRaw`SELECT to_regnamespace('realtime') IS NOT NULL AS existing`;assert.equal(existing,false,'the fixture owns the realtime stand-in');
 const [{uid}]=await admin.$queryRaw`SELECT to_regprocedure('auth.uid()') IS NOT NULL AS uid`;
 t.after(async()=>{await admin.$executeRawUnsafe('DROP SCHEMA IF EXISTS realtime CASCADE');if(!uid)await admin.$executeRawUnsafe('DROP FUNCTION IF EXISTS auth.uid()');await Promise.all([admin,db,other].map(c=>c.$disconnect()));});
 const people=await Promise.all(Array.from({length:4},()=>db.user.create({data:{email:randomUUID()+'@demo.invalid'}})));const [one,two,student,owner]=people;
 const club=await db.club.create({data:{slug:randomUUID(),name:'Synthetic chat native fixture',tagline:'',description:'Disposable local fixture',color:'#fff',category:'Other'}});
 const members=await Promise.all([one,two,owner].map((u,i)=>db.clubMember.create({data:{clubId:club.id,userId:u.id,isOwner:i===2,permissions:['applications.review','applicants.identify']}})));
 const round=await db.pipelineRound.create({data:{clubId:club.id,name:'Interview',order:0,interviewKit:[{id:randomUUID(),prompt:'Q',guidance:''}],configuration:{duration:20}}});
 const app=await db.application.create({data:{studentId:student.id,clubId:club.id,roundId:round.id,status:'INTERVIEWING'}});
 for(const m of members.slice(0,2))await db.interviewPanelAssignment.create({data:{applicationId:app.id,roundId:round.id,memberId:m.id,grantedBy:owner.id}});
 const a=actor(db,one.id),b=actor(other,two.id),scope={clubId:club.id,roundId:round.id,applicationId:app.id},ca=randomUUID(),cb=randomUUID();
 await Promise.all([a.kits.openInterviewSession(scope),b.kits.openInterviewSession(scope)]);
 const poll=(x,clientId)=>x.rooms.getInterviewCollaboration({...scope,clientId}),send=(x,body)=>x.chat.sendInterviewChatMessage({...scope,id:randomUUID(),body});
 const {sessionId}=await poll(a,ca);await poll(b,cb);
 await send(a,'without Realtime installed');
 for(const sql of [
  `CREATE SCHEMA realtime`,`CREATE TABLE realtime.messages (id bigserial PRIMARY KEY, topic text NOT NULL, extension text NOT NULL, event text, payload jsonb, private boolean)`,
  `CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_setting('realtime.topic', true) $$`,
  `CREATE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true) RETURNS void LANGUAGE sql AS $$ INSERT INTO realtime.messages(topic,extension,event,payload,private) VALUES (topic,'broadcast',event,payload,private) $$`,
  ...(uid?[]:[`CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$`]),
  `GRANT USAGE ON SCHEMA realtime, auth TO authenticated`,`GRANT SELECT, INSERT ON realtime.messages TO authenticated`,`GRANT USAGE ON SEQUENCE realtime.messages_id_seq TO authenticated`,`GRANT EXECUTE ON FUNCTION realtime.topic(), auth.uid() TO authenticated`])await admin.$executeRawUnsafe(sql);
 const policies=migration.match(/DO \$realtime\$[\s\S]*?\$realtime\$;/)?.[0];assert.ok(policies);
 await assert.rejects(admin.$executeRawUnsafe(policies),/row-level security/);
 await admin.$executeRawUnsafe('ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY');await admin.$executeRawUnsafe(policies);
 await send(a,'confidential words');const topic=`interview-chat:${two.id}:${sessionId}`;
 assert.deepEqual(await admin.$queryRaw`SELECT topic,event,payload::text,private FROM realtime.messages`,[{topic,event:'chat',payload:'{}',private:true}],'only the other interviewer, and no message text');
 const visible=(sub,joined)=>admin.$transaction(async tx=>{await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub',${sub},true),set_config('realtime.topic',${joined},true)`;await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');return(await tx.$queryRaw`SELECT count(*)::int n FROM realtime.messages`)[0].n;});
 assert.equal(await visible(two.id,topic),1);assert.equal(await visible(student.id,topic),0,'the applicant cannot join an interviewer topic');
 assert.equal(await visible(student.id,`interview-chat:${student.id}:x`)>0,true,'policy is by topic: a user may join only a topic carrying their own id, where nothing is ever sent');
 await assert.rejects(admin.$transaction(async tx=>{await tx.$executeRaw`SELECT set_config('request.jwt.claim.sub',${two.id},true)`;await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');await tx.$executeRaw`INSERT INTO realtime.messages(topic,extension) VALUES (${topic},'broadcast')`;}),/row-level security/);
 // Someone taken off the panel is not signalled, even while still marked present.
 await db.interviewPanelAssignment.updateMany({where:{applicationId:app.id,memberId:members[1].id},data:{revokedAt:new Date()}});await send(a,'after removal');
 assert.equal((await admin.$queryRaw`SELECT count(*)::int n FROM realtime.messages`)[0].n,1);
 await db.interviewPanelAssignment.updateMany({where:{applicationId:app.id,memberId:members[1].id},data:{revokedAt:null}});
 // Polls, chat reads, sends and a leave at once, over two connection pools.
 await Promise.all([...Array.from({length:4},(_,i)=>send(i%2?a:b,'burst '+i)),...Array.from({length:6},(_,i)=>poll(i%2?a:b,i%2?ca:cb)),...Array.from({length:6},(_,i)=>(i%2?a:b).chat.getInterviewChat(scope)),a.rooms.leaveInterviewCollaboration({...scope,clientId:randomUUID()})]);
 assert.equal((await b.chat.getInterviewChat(scope)).messages.length,7);
 // Server share of the delay: message committed and signalled, then read by the other side.
 const times=[];for(let i=0;i<5;i++){const from=performance.now();await send(b,'timed '+i);await a.chat.getInterviewChat(scope);times.push(performance.now()-from);}
 t.diagnostic('send + read ms: '+times.map(Math.round).join(', '));
 // A departed author's locked account row does not block the room.
 await b.rooms.leaveInterviewCollaboration({...scope,clientId:cb});
 await admin.$transaction(async tx=>{await tx.$queryRaw`SELECT id FROM "User" WHERE id=${two.id} FOR UPDATE`;const read=await Promise.race([poll(a,ca),new Promise(r=>setTimeout(r,4000,'blocked'))]);assert.notEqual(read,'blocked');assert.ok(read.chat.messages.length>0);},{timeout:10000});
 await a.rooms.leaveInterviewCollaboration({...scope,clientId:ca});assert.equal(await db.interviewChatMessage.count({where:{sessionId}}),0);
});
