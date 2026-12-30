const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {harness}=require('./helpers/demo-harness.cjs');
test('Demo chat: temporary, in memory only, cleared on leave, never a live action',async()=>{
 const h=harness(),{demoStore}=h.load('lib/demo/store.ts'),api=h.load('lib/workspace-api.ts'),sim=h.load('lib/demo/interview-collaboration.ts');
 demoStore.start();demoStore.mutate(s=>s.perspective.role='leader');const club=demoStore.get().clubs[0],round=club.rounds.find(r=>r.name==='Interview');
 const app=(await api.getInterviewWorkspace(club.id)).applications.find(a=>a.roundId===round.id&&!a.completedRoundIds.includes(round.id));
 const scope={clubId:club.id,roundId:round.id,applicationId:app.id},input={...scope,clientId:crypto.randomUUID()};await api.openInterviewSession(scope);
 const read=async()=>(await api.getInterviewCollaboration(input)).chat;
 assert.deepEqual(await read(),{open:true,messages:[]});
 await api.sendInterviewChatMessage({...scope,id:crypto.randomUUID(),body:' demo-chat-text '});sim.simulateDemoInterviewChat(scope);
 assert.deepEqual((await read()).messages.map(m=>m.mine),[true,false]);assert.equal((await read()).messages[0].body,'demo-chat-text');
 for(const v of global.localStorage.data.values())assert.ok(!String(v).includes('demo-chat-text'),'never saved on the device');
 await api.leaveInterviewCollaboration(input);assert.deepEqual((await read()).messages,[]);assert.equal(h.calls(),0);demoStore.stop();
});
test('the live chat component keeps no device copy and imports no demo code',()=>{
 for(const f of ['components/interview-room-chat.tsx','actions/interview-chat.ts','utils/interview-chat.ts','lib/interview-chat.ts','lib/interview-chat-client.ts','hooks/use-interview-chat.ts','app/api/interview-chat/route.ts']){
  const source=fs.readFileSync(f,'utf8');assert.doesNotMatch(source,/localStorage|sessionStorage|lib\/demo/,f);
  for(const [,logged] of source.matchAll(/console\.\w+\((.*)\)/g))assert.doesNotMatch(logged,/body|message|input|rows/,f+' logs no chat content');
 }
});
