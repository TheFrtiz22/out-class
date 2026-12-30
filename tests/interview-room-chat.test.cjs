const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {harness}=require('./helpers/interview-sql-harness.cjs');
const REVOKED={message:'You no longer have access to this interview.',code:'ACCESS_REVOKED'};
// Real server actions over every migration; Auth is synthetic.
async function setup(){
 const h=await harness(),rooms=h.load('actions/interview-collaboration.ts'),kit=h.load('actions/interview-kits.ts'),chat=h.load('actions/interview-chat.ts'),util=h.load('utils/interview-chat.ts');
 for(const m of ['panel','peer'])await h.db.query('INSERT INTO "InterviewPanelAssignment"(id,"applicationId","roundId","memberId","grantedBy") VALUES ($1,$2,$3,$4,$5)',[randomUUID(),h.ids.app,h.ids.round,h.ids[m+'Member'],h.ids.owner]);
 const own={};for(const m of ['panel','peer']){h.as(h.ids[m]);own[m]=await kit.openInterviewSession(h.scope);}
 const client={panel:randomUUID(),peer:randomUUID()};
 const read=who=>{h.as(h.ids[who]);return rooms.getInterviewCollaboration({...h.scope,clientId:client[who]??=randomUUID()});};
 const leave=who=>{h.as(h.ids[who]);return rooms.leaveInterviewCollaboration({...h.scope,clientId:client[who]});};
 const send=(who,body,id=randomUUID())=>{h.as(h.ids[who]);return chat.sendInterviewChatMessage({...h.scope,id,body});};
 const finish=who=>{h.as(h.ids[who]);return kit.saveInterviewSession({...h.scope,revision:0,draft:{...own[who].draft,score:8},complete:true});};
 const stored=async()=>(await h.db.query('SELECT count(*)::int n FROM "InterviewChatMessage"')).rows[0].n;
 const age=(table,column,minutes)=>h.db.query(`UPDATE "${table}" SET "${column}"="${column}"-interval '${minutes} minutes'`);
 return{...h,rooms,kit,chat,util,read,leave,send,finish,stored,age};
}
test('panelists in the room exchange messages in order; a retried send posts once',async()=>{
 const h=await setup();try{
 await h.read('panel');await h.read('peer');const id=randomUUID();
 await h.send('panel','  Ask about the case next  ',id);await h.send('panel','Ask about the case next',id);await h.send('peer','On it');
 const mine=(await h.read('panel')).chat,theirs=(await h.read('peer')).chat;
 assert.deepEqual(mine.messages.map(m=>[m.body,m.mine]),[['Ask about the case next',true],['On it',false]]);
 assert.deepEqual(theirs.messages.map(m=>m.mine),[false,true]);assert.equal(mine.open,true);
 assert.deepEqual(Object.keys(mine.messages[0]).sort(),['body','id','mine','name'],'no user ids or emails');
 await assert.rejects(h.send('peer','Reusing an id',id),/couldn’t be sent/);
 await assert.rejects(h.send('peer','   '));await assert.rejects(h.send('peer','x'.repeat(1001)));assert.equal(await h.stored(),2);
 }finally{await h.db.close();}
});
test('the applicant, outsiders, recused and removed panelists can neither read nor send',async()=>{
 const h=await setup();try{
 await h.read('panel');await h.read('peer');await h.send('panel','Private to the panel');
 // The applicant, even when they are also a club member who was mistakenly put on their own panel.
 await assert.rejects(h.read('student'),REVOKED);await assert.rejects(h.send('student','hi'),REVOKED);
 const member=randomUUID();await h.db.query('INSERT INTO "ClubMember"(id,"clubId","userId","isOwner",permissions,"interviewOffices") VALUES ($1,$2,$3,false,$4,$5)',[member,h.ids.club,h.ids.student,'{applications.review,applicants.identify}','{}']);
 await h.db.query('INSERT INTO "InterviewPanelAssignment"(id,"applicationId","roundId","memberId","grantedBy") VALUES ($1,$2,$3,$4,$5)',[randomUUID(),h.ids.app,h.ids.round,member,h.ids.owner]).catch(()=>{/* The database may refuse the assignment itself. */});
 await assert.rejects(h.read('student'),REVOKED);await assert.rejects(h.send('student','hi'),REVOKED);
 // Members of the club who are not on this panel, the owner included.
 for(const who of ['owner','scheduler']){await assert.rejects(h.read(who),REVOKED);await assert.rejects(h.send(who,'hi'),REVOKED);}
 await h.db.query('INSERT INTO "ApplicantRecusal"(id,"clubId","applicationId","memberId","createdById") VALUES ($1,$2,$3,$4,$5)',[randomUUID(),h.ids.club,h.ids.app,h.ids.peerMember,h.ids.owner]);
 await assert.rejects(h.read('peer'),REVOKED);await assert.rejects(h.send('peer','hi'),REVOKED);
 await h.db.query('UPDATE "InterviewPanelAssignment" SET "revokedAt"=NOW() WHERE "memberId"=$1',[h.ids.panelMember]);
 await assert.rejects(h.read('panel'),REVOKED);await assert.rejects(h.send('panel','hi'),REVOKED);assert.equal(await h.stored(),1);
 }finally{await h.db.close();}
});
test('sending answers with the chat; the chat-only read matches the room poll and refuses the same people',async()=>{
 const h=await setup();try{
 const mine=(await h.read('panel')).chat;await h.read('peer');assert.match(mine.channel,new RegExp(`^interview-chat:${h.ids.panel}:`),'each viewer gets only their own signal topic');
 assert.deepEqual((await h.send('peer','hello')).messages.map(m=>m.body),['hello']);
 const only=who=>{h.as(h.ids[who]);return h.chat.getInterviewChat(h.scope);};
 assert.deepEqual(await only('panel'),(await h.read('panel')).chat);for(const who of ['student','owner','scheduler'])await assert.rejects(only(who),REVOKED);
 }finally{await h.db.close();}
});
test('a support session sees no chat, cannot send, and does not keep an emptied room open',async()=>{
 const h=await setup();try{
 await h.read('panel');await h.send('panel','one');await h.db.query(`UPDATE "InterviewPresence" SET "seenAt"="seenAt"-interval '11 minutes'`);
 h.as(h.ids.peer);h.support(true);assert.equal((await h.rooms.getInterviewCollaboration({...h.scope,clientId:randomUUID()})).chat,null);assert.equal(await h.chat.getInterviewChat(h.scope),null);
 await assert.rejects(h.send('peer','hi'),/support sessions/);await h.leave('peer');assert.equal(await h.stored(),1,'support leaving clears nothing');h.support(false);
 await h.db.query('DELETE FROM "InterviewChatMessage"');const {sessionId}=await h.rooms.getInterviewCollaboration({...h.scope,clientId:randomUUID()});await h.db.query(`UPDATE "InterviewPresence" SET "seenAt"="seenAt"-interval '11 minutes'`);await h.db.query(`INSERT INTO "InterviewChatMessage"(id,"sessionId","memberId",body,"createdAt") VALUES ($1,$2,$3,'old',(NOW() AT TIME ZONE 'UTC')-interval '11 minutes')`,[randomUUID(),sessionId,h.ids.panelMember]);h.support(true);await h.rooms.getInterviewCollaboration({...h.scope,clientId:randomUUID()});h.support(false);
 assert.deepEqual((await h.read('peer')).chat.messages,[]);assert.equal(await h.stored(),0);
 }finally{await h.db.close();}
});
test('a panelist who stepped out does not hold a finished chat open; leaving a finished interview clears it at once',async()=>{
 const h=await setup();try{
 await h.read('panel');await h.read('peer');await h.send('panel','one');await h.finish('panel');
 await h.db.query('INSERT INTO "ApplicantRecusal"(id,"clubId","applicationId","memberId","createdById") VALUES ($1,$2,$3,$4,$5)',[randomUUID(),h.ids.club,h.ids.app,h.ids.peerMember,h.ids.owner]);
 await h.leave('panel');assert.equal(await h.stored(),0,'the stepped-out panelist was still marked present');assert.equal((await h.read('panel')).chat.open,false);
 }finally{await h.db.close();}
});
test('booked room: someone taken off its approved panel does not hold a finished chat open',async()=>{
 const h=await setup();try{
 const i=h.ids,room=randomUUID(),slot=randomUUID(),start=new Date(Date.now()+3600000);
 await h.db.query(`INSERT INTO "InterviewRoom"(id,"clubId","roundId",name,location,kind,timezone,duration,"panelMemberIds","approvedPanelMemberIds","panelApprovedBy") VALUES ($1,$2,$3,'Room A','Rice 120','IN_PERSON','America/New_York',20,$4,$4,$5)`,[room,i.club,i.round,[i.panelMember,i.peerMember],i.owner]);
 await h.db.query(`INSERT INTO "InterviewSlot"(id,"clubId","roomId","startTime","endTime",location) VALUES ($1,$2,$3,$4,$5,'Rice 120')`,[slot,i.club,room,start,new Date(+start+20*60000)]);
 await h.db.query('INSERT INTO "InterviewBooking"(id,"slotId","applicationId","roundId") VALUES ($1,$2,$3,$4)',[randomUUID(),slot,i.app,i.round]);
 await h.read('panel');await h.read('peer');await h.send('panel','one');await h.finish('panel');assert.equal((await h.read('panel')).chat.open,true,'the other panelist is still working');
 await h.db.query('UPDATE "InterviewRoom" SET "approvedPanelMemberIds"=$2 WHERE id=$1',[room,[i.panelMember]]);
 await assert.rejects(h.read('peer'));assert.equal((await h.read('panel')).chat.open,false);assert.equal(await h.stored(),0);
 }finally{await h.db.close();}
});
test('one person leaving keeps the chat; the last person leaving deletes it',async()=>{
 const h=await setup();try{
 await h.read('panel');await h.read('peer');await h.send('panel','one');
 await h.leave('peer');assert.equal(await h.stored(),1);
 await h.leave('panel');assert.equal(await h.stored(),0);
 assert.deepEqual((await h.read('panel')).chat.messages,[]);
 }finally{await h.db.close();}
});
test('a background tab polling once a minute keeps the chat for everyone',async()=>{
 const h=await setup();try{
 await h.read('panel');await h.read('peer');await h.send('panel','one');await h.age('InterviewPresence','seenAt',1);
 const view=await h.read('panel');assert.equal(view.participants.length,1,'the idle tab drops off the visible list as before');
 await h.leave('panel');assert.equal(await h.stored(),1);assert.equal((await h.read('peer')).chat.messages.length,1);
 }finally{await h.db.close();}
});
test('the chat clears once everyone who opened the interview has submitted, and then refuses messages',async()=>{
 const h=await setup();try{
 await h.read('panel');await h.read('peer');await h.send('panel','one');await h.finish('panel');
 assert.deepEqual([(await h.read('panel')).chat.open,await h.stored()],[true,1],'one reviewer is still working');await h.send('panel','still here');
 await h.finish('peer');const done=(await h.read('panel')).chat;assert.deepEqual([done.open,done.messages],[false,[]]);assert.equal(await h.stored(),0);
 await assert.rejects(h.send('peer','late'),/chat has closed/);assert.equal(await h.stored(),0);
 }finally{await h.db.close();}
});
test('closed tabs: the sweep deletes abandoned chats only, and a returning viewer never sees leftovers',async()=>{
 const h=await setup();try{
 const {sessionId}=await h.read('panel');await h.db.query(`INSERT INTO "InterviewChatMessage"(id,"sessionId","memberId",body,"createdAt") VALUES ($1,$2,$3,'one',(NOW() AT TIME ZONE 'UTC')-interval '11 minutes')`,[randomUUID(),sessionId,h.ids.panelMember]);
 assert.equal(await h.util.purgeAbandonedInterviewChats(),0,'someone is still in the room');
 await h.age('InterviewPresence','seenAt',11);assert.equal(await h.util.purgeAbandonedInterviewChats(),1);assert.equal(await h.stored(),0);
 assert.deepEqual((await h.send('panel','two')).messages.map(m=>m.body),['two'],'sent before the sender’s next room poll');assert.deepEqual((await h.read('peer')).chat.messages.map(m=>m.body),['two'],'not lost');
 }finally{await h.db.close();}
});
test('sending is rate limited and a room keeps its newest 200 messages',async()=>{
 const h=await setup();try{
 const {sessionId}=await h.read('panel');await h.read('peer');
 for(let i=0;i<10;i++)await h.send('panel','m'+i);await assert.rejects(h.send('panel','too fast'),/too quickly/);await h.send('peer','unaffected');
 await h.db.query(`INSERT INTO "InterviewChatMessage"(id,"sessionId","memberId",body,"createdAt") SELECT gen_random_uuid()::text,$1,$2,'old',(NOW() AT TIME ZONE 'UTC')-interval '5 minutes' FROM generate_series(1,195)`,[sessionId,h.ids.panelMember]);
 await h.send('peer','newest');assert.equal(await h.stored(),200);assert.equal((await h.read('peer')).chat.messages.at(-1).body,'newest');
 }finally{await h.db.close();}
});
test('database: same-club authors, bounded text, immutable, server-only access, removed with the room',async()=>{
 const h=await harness({runtimeRole:true,permissiveDefaults:true});try{
 await h.db.query('INSERT INTO "InterviewCollaboration"(id,"clubId","applicationId","roundId","roomKey",questions) VALUES (\'room\',$1,$2,$3,\'k\',\'[]\')',[h.ids.club,h.ids.app,h.ids.round]);
 await h.db.query(`INSERT INTO "Club"(id,slug,name,tagline,description,color,category) VALUES('c2','c2','x','','','','')`);await h.db.query(`INSERT INTO "ClubMember"(id,"clubId","userId") VALUES('foreign','c2',$1)`,[h.ids.peer]);
 const add=(id,member,body)=>h.db.query('INSERT INTO "InterviewChatMessage"(id,"sessionId","memberId",body) VALUES ($1,\'room\',$2,$3)',[id,member,body]);
 await assert.rejects(add('a','foreign','x'),/member scope/);await assert.rejects(add('a',h.ids.panelMember,''),/_body/);await assert.rejects(add('a',h.ids.panelMember,'x'.repeat(1001)),/_body/);
 await add('a',h.ids.panelMember,'hello');await assert.rejects(h.db.query(`UPDATE "InterviewChatMessage" SET body='edited'`),/immutable/);
 const can=async(role,p)=>(await h.db.query(`SELECT has_table_privilege($1,'"InterviewChatMessage"',$2) ok`,[role,p])).rows[0].ok;
 for(const role of ['anon','authenticated'])for(const p of ['SELECT','INSERT','UPDATE','DELETE'])assert.equal(await can(role,p),false,role+p);
 for(const role of ['anon','authenticated'])for(const fn of ['outclass_interview_chat_guard()','outclass_signal_interview_chat(text,text[])'])assert.equal((await h.db.query(`SELECT has_function_privilege($1,$2,'EXECUTE') ok`,[role,fn])).rows[0].ok,false,role+fn);
 assert.equal((await h.db.query(`SELECT relrowsecurity r FROM pg_class WHERE relname='InterviewChatMessage'`)).rows[0].r,true);
 await h.db.exec('SET ROLE outclass_production_app');assert.equal((await h.db.query('DELETE FROM "InterviewChatMessage" RETURNING id')).rows.length,1,'the server role can clear a chat');await h.db.exec('RESET ROLE');
 await add('b',h.ids.panelMember,'hello');await h.db.query('DELETE FROM "InterviewCollaboration"');assert.equal((await h.db.query('SELECT count(*)::int n FROM "InterviewChatMessage"')).rows[0].n,0);
 }finally{await h.db.close();}
});
