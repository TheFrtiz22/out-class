const {test}=require('node:test'),assert=require('node:assert/strict');
const {harness,load,uuid,clubId,roundId,sessionId,leaderId,voterId,apps}=require('./helpers/voting-room-harness.cjs');
const ok=r=>assert.equal(r.ok,true,JSON.stringify(r));
function finalApi(h){return load('actions/voting-room-finalization.ts',h.mocks)}
test('full meeting: tie, missing ballots, shoo-in, two Hold passes, above target, early end, correction, guarded round finalization retry and no messages',async()=>{
 const h=harness(),extra=[uuid(13),uuid(14)];h.state().apps.push(...extra.map(id=>({...structuredClone(h.state().apps[0]),id})));
 await h.create({applicationIds:[...apps,...extra]});ok(await h.command('START'));ok(await h.command('OPEN_VOTING'));
 ok(await h.vote('ACCEPT'));h.as(voterId);ok(await h.vote('REJECT'));h.as(leaderId);assert.equal((await h.read()).history[0].candidates[0].ballotState,'OPEN','all voted never closes automatically');
 ok(await h.command('CLOSE_VOTING'));assert.equal((await h.command('CONFIRM',{choice:'HOLD'})).code,'REASON_REQUIRED');ok(await h.command('CONFIRM',{choice:'HOLD',reason:'Tied; discuss next pass'}));ok(await h.command('ADVANCE'));
 assert.equal((await h.command('ACCEPT_WITHOUT_VOTE',{reason:'Clear qualification'})).code,'CONFIRMATION_REQUIRED');ok(await h.command('ACCEPT_WITHOUT_VOTE',{reason:'Clear qualification',confirmed:true}));assert.equal(h.state().sessions[0].passes[0].candidates[1].ballots.length,0);ok(await h.command('ADVANCE'));
 ok(await h.command('OPEN_VOTING'));ok(await h.vote('ACCEPT'));assert.equal((await h.command('CLOSE_VOTING',{confirmed:false})).code,'EARLY_CLOSE_CONFIRMATION');ok(await h.command('CLOSE_VOTING'));ok(await h.command('CONFIRM',{choice:'ACCEPT'}));ok(await h.command('ADVANCE'));assert.equal((await h.read()).accepted,2,'target 1 is advisory');
 ok(await h.command('OPEN_VOTING'));ok(await h.vote('REJECT'));assert.equal((await h.command('CORRECT',{applicationId:apps[1],passNumber:1,choice:'HOLD',reason:'Reconsider'})).code,'CLOSE_REQUIRED');ok(await h.command('CLOSE_VOTING'));ok(await h.command('CONFIRM',{choice:'REJECT'}));ok(await h.command('ADVANCE'));
 assert.equal((await h.command('END',{confirmed:false})).code,'END_CONFIRMATION_REQUIRED');ok(await h.command('END'));let view=await h.read();assert.equal(view.outcomes[4].outcome,'UNREVIEWED');
 ok(await h.command('CORRECT',{applicationId:extra[0],passNumber:1,choice:'HOLD',reason:'New discussion warrants reconsideration'}));assert.equal(h.state().audit.at(-1).details.previousDecision,'NOT_PASS');
 const firstBallots=JSON.stringify(h.state().sessions[0].passes[0].candidates.map(c=>c.ballots));ok(await h.command('NEXT_PASS'));assert.deepEqual(h.state().sessions[0].passes[1].candidates.map(c=>c.applicationId),[apps[0],extra[0]]);
 for(let i=0;i<2;i++){ok(await h.command('OPEN_VOTING'));ok(await h.command('CLOSE_VOTING'));ok(await h.command('CONFIRM',{choice:'HOLD',reason:'Continue discussion'}));ok(await h.command('ADVANCE'))}
 ok(await h.command('NEXT_PASS'));assert.equal((await h.read()).passNumber,3);ok(await h.command('ACCEPT_WITHOUT_VOTE',{confirmed:true,reason:'Discussion resolved concerns'}));ok(await h.command('ADVANCE'));ok(await h.command('END'));assert.equal((await h.read()).outcomes[4].outcome,'UNREVIEWED');assert.equal(JSON.stringify(h.state().sessions[0].passes[0].candidates.map(c=>c.ballots)),firstBallots);
 const target={id:uuid(50),clubId,order:1,type:'INTERVIEW',name:'Final interview',archivedAt:null,anonymousReview:false},old=h.tx.pipelineRound.findFirst;h.tx.pipelineRound.findFirst=async arg=>arg.where.id===target.id?target:old(arg);h.members[0].permissions.push('recruitment.manage');
 const api=finalApi(h),mapping={kind:'ADVANCE',roundId:target.id},plan=await api.previewLiveVotingFinalization({...h.scope,mapping});assert.equal(plan.changes.filter(c=>c.toRoundId===target.id).length,3);assert.ok(plan.changes.filter(c=>['HOLD','UNREVIEWED'].includes(c.outcome)).every(c=>c.toRoundId===roundId&&c.toStatus==='IN_REVIEW'));
 const body={...h.scope,mapping,guard:plan.guard,revision:plan.revision,requestId:uuid(800),confirmed:true};const results=await Promise.all([api.finalizeLiveVotingRoom(body),api.finalizeLiveVotingRoom(body)]);results.forEach(ok);assert.equal(h.state().audit.filter(a=>a.action==='voting.room.finalized').length,1);// Finalizing stages three round moves and moves no one until Send.
 assert.equal(h.state().audit.filter(a=>a.action==='club.round.move').length,0);assert.equal(h.state().staged.filter(r=>r.targetRoundId).length,3);assert.equal(h.state().notifications.length,0);assert.equal(h.state().offers.length,0);assert.equal((await h.command('NEXT_PASS')).code,'FINALIZED');
});
test('finalization denies stale applicant ABA/revision and rolls back transitions on failure; admission is explicit and notification-free',async()=>{
 const h=harness();await h.create();ok(await h.command('START'));ok(await h.command('ACCEPT_WITHOUT_VOTE',{confirmed:true,reason:'Synthetic shoo-in'}));ok(await h.command('END'));const api=finalApi(h),mapping={kind:'ADMISSION'},plan=await api.previewLiveVotingFinalization({...h.scope,mapping});
 const body={...h.scope,mapping,guard:plan.guard,revision:plan.revision,requestId:uuid(801),confirmed:true};h.state().apps[0].decisionStateRevision++;assert.equal((await api.finalizeLiveVotingRoom(body)).ok,false);assert.equal(h.state().sessions[0].finalizedAt,null);assert.equal(h.state().offers.length,0);
 const next=await api.previewLiveVotingFinalization({...h.scope,mapping});const valid={...body,guard:next.guard};let create=h.tx.auditLog.create;h.tx.auditLog.create=async({data})=>{if(data.action==='voting.room.finalized')throw Error('Injected failure');return create({data})};await assert.rejects(api.finalizeLiveVotingRoom(valid),/Injected/);assert.equal(h.state().apps[0].status,'IN_REVIEW');assert.equal(h.state().offers.length,0);assert.equal(h.state().staged.length,0,'a failed finalization stages nothing');h.tx.auditLog.create=create;
 ok(await api.finalizeLiveVotingRoom(valid));assert.equal(h.state().apps[0].status,'IN_REVIEW','admission stays private until Send');assert.equal(h.state().staged[0].targetStatus,'ACCEPTED');assert.equal(h.state().offers.length,0);assert.equal(h.state().notifications.length,0);ok(await api.finalizeLiveVotingRoom(valid));assert.equal(h.state().offers.length,0);assert.equal(h.state().staged.length,1);
 const sent=await api.sendLiveVotingNotifications({...h.scope,requestId:uuid(802),confirmed:true});ok(sent);assert.equal(sent.data.sent,1);assert.equal(h.state().apps[0].status,'ACCEPTED');assert.equal(h.state().offers.length,1,'the offer exists from Send');assert.equal(h.state().notifications.length,1,'one decision notice on Send');assert.deepEqual(h.state().staged,[]);
 h.as(voterId);await assert.rejects(api.finalizeLiveVotingRoom(valid),/Denied/);
});
test('leading choice is plurality of actual ballots, missing votes never become Reject, ties have no default',()=>{
 const {recommendedOutcome}=load('lib/voting-room.ts');const entry={applicationId:apps[0],position:0,ballotState:'CLOSED',confirmedDecision:null,ballots:[]};assert.equal(recommendedOutcome(entry,10),null);entry.ballots=[{decision:'PASS'},{decision:'PASS'},{decision:'HOLD'},{decision:'NOT_PASS'}];assert.equal(recommendedOutcome(entry,10),'PASS');entry.ballots.push({decision:'HOLD'});assert.equal(recommendedOutcome(entry,10),null);
});
test('finalization requires current explicit leadership, decision and round permissions, protects anonymous summary and concurrent plans',async()=>{
 const h=harness();await h.create();ok(await h.command('START'));ok(await h.command('ACCEPT_WITHOUT_VOTE',{confirmed:true,reason:'Synthetic'}));const api=finalApi(h),mapping={kind:'ADMISSION'};await assert.rejects(api.previewLiveVotingFinalization({...h.scope,mapping}),/End voting/);ok(await h.command('END'));let plan=await api.previewLiveVotingFinalization({...h.scope,mapping});const body={...h.scope,mapping,guard:plan.guard,revision:plan.revision,requestId:uuid(900),confirmed:true};
 h.as(voterId);h.members[1].permissions.push('decisions.manage','decisions.start','decisions.publish');await assert.rejects(api.finalizeLiveVotingRoom(body),/leadership/);h.as(leaderId);h.members[0].permissions=h.members[0].permissions.filter(p=>p!=='decisions.publish');await assert.rejects(api.finalizeLiveVotingRoom(body),/Denied/);h.members[0].permissions.push('decisions.publish');
 h.round.anonymousReview=true;assert.equal((await api.finalizeLiveVotingRoom(body)).ok,false);assert.doesNotMatch(JSON.stringify((await api.getLiveVotingSummary(h.scope)).labels),/Synthetic/);h.round.anonymousReview=false;
 const result=await Promise.all([api.finalizeLiveVotingRoom(body),api.finalizeLiveVotingRoom({...body,requestId:uuid(901)})]);assert.equal(result.filter(r=>r.ok).length,1);assert.equal(h.state().offers.length,0);assert.equal(h.state().staged.filter(r=>r.targetStatus==='ACCEPTED').length,1);assert.equal(h.state().audit.filter(a=>a.action==='voting.room.finalized').length,1);
});
test('notifications are a separately confirmed, current-state guarded action with idempotent existing outbox keys',async()=>{
 const h=harness();h.members[0].permissions.push('recruitment.manage');await h.create();ok(await h.command('START'));ok(await h.command('ACCEPT_WITHOUT_VOTE',{confirmed:true,reason:'Synthetic'}));ok(await h.command('END'));
 const target={...h.round,id:uuid(51),order:1},find=h.tx.pipelineRound.findFirst;h.rounds.push(target);h.tx.pipelineRound.findFirst=async arg=>arg.where.id===target.id?target:find(arg);
 const api=finalApi(h),mapping={kind:'ADVANCE',roundId:target.id},plan=await api.previewLiveVotingFinalization({...h.scope,mapping});ok(await api.finalizeLiveVotingRoom({...h.scope,mapping,guard:plan.guard,revision:plan.revision,requestId:uuid(910),confirmed:true}));assert.equal(h.state().notifications.length,0);
 const input={...h.scope,requestId:uuid(911),confirmed:true};await assert.rejects(api.sendLiveVotingNotifications({...input,confirmed:false}));
 const send=extra=>api.sendLiveVotingNotifications({...input,...extra});
 // Send rechecks each staged outcome against the applicant: a change since finalization refuses the whole Send.
 h.state().apps[0].decisionStateRevision++;const refused=await send({requestId:uuid(913)});assert.equal(refused.ok,false);assert.match(refused.error,/changed/);assert.equal(h.state().apps[0].roundId,h.round.id);h.state().apps[0].decisionStateRevision--;
 const first=await send();assert.equal(first.ok,true,JSON.stringify(first));assert.equal(first.data.sent,1);assert.equal((await send()).data.sent,1,'the same request replays its receipt');
 assert.equal((await send({requestId:uuid(912)})).data.sent,0,'a second Send releases nothing new');
 assert.equal(h.state().apps[0].roundId,target.id);assert.deepEqual(h.state().staged,[]);
 assert.equal(h.state().audit.filter(a=>a.action==='club.round.move').length,1);
});
async function finalizedAdvance(h){
 h.members[0].permissions.push('recruitment.manage');await h.create();ok(await h.command('START'));ok(await h.command('ACCEPT_WITHOUT_VOTE',{confirmed:true,reason:'Synthetic'}));ok(await h.command('END'));
 const target={...h.round,id:uuid(51),order:1},find=h.tx.pipelineRound.findFirst;h.rounds.push(target);h.tx.pipelineRound.findFirst=async arg=>arg.where.id===target.id?target:find(arg);
 const api=finalApi(h),mapping={kind:'ADVANCE',roundId:target.id},plan=await api.previewLiveVotingFinalization({...h.scope,mapping});ok(await api.finalizeLiveVotingRoom({...h.scope,mapping,guard:plan.guard,revision:plan.revision,requestId:uuid(910),confirmed:true}));
 return {api,target,send:extra=>api.sendLiveVotingNotifications({...h.scope,requestId:uuid(911),confirmed:true,...extra})};
}
test('Send is refused during support impersonation and for an applicant the sender stepped out of; nothing is released',async()=>{
 const h=harness(),{send,target}=await finalizedAdvance(h);
 h.support({adminId:uuid(70)});const impersonated=await send();assert.equal(impersonated.ok,false);assert.equal(impersonated.code,'FORBIDDEN');assert.match(impersonated.error,/impersonation/);h.support(null);
 const findMany=h.tx.applicantRecusal.findMany;h.tx.applicantRecusal.findMany=async({where})=>where.applicationId.in.includes(apps[0])&&where.memberId===leaderId&&where.liftedAt===null?[{applicationId:apps[0]}]:[];
 const recused=await send({requestId:uuid(914)});assert.equal(recused.ok,false);assert.match(recused.error,/stepped out/);assert.match(recused.error,/Decide › Send/);h.tx.applicantRecusal.findMany=findMany;
 assert.equal(h.state().apps[0].roundId,h.round.id);assert.equal(h.state().staged.length,1);assert.equal(h.state().audit.filter(a=>a.action==='voting.room.notifications.requested').length,0);
 const sent=await send({requestId:uuid(915)});ok(sent);assert.equal(sent.data.sent,1);assert.equal(h.state().apps[0].roundId,target.id);
});
test('finalizing records a decision it replaces in the audit',async()=>{
 const h=harness();h.state().staged.push({id:uuid(72),clubId,applicationId:apps[0],outcome:'REJECT',targetStatus:'REJECTED',targetRoundId:null,expectedStatus:'IN_REVIEW',expectedRoundId:roundId,stagedById:uuid(73)});
 await finalizedAdvance(h);
 const entry=h.state().audit.find(a=>a.action==='voting.room.finalized').details.staged.find(e=>e.applicationId===apps[0]);
 assert.deepEqual(entry.replaced,{outcome:'REJECT',targetStatus:'REJECTED',targetRoundId:null,stagedById:uuid(73)});assert.equal(h.state().staged.length,1);assert.equal(h.state().staged[0].outcome,'ROUND');
});
test('a room finalized before release-on-send keeps its guarded, once-only message send',async()=>{
 const h=harness();await h.create();ok(await h.command('START'));ok(await h.command('ACCEPT_WITHOUT_VOTE',{confirmed:true,reason:'Synthetic'}));ok(await h.command('END'));
 const {decisionPublicationGuard}=load('lib/decision-publication-guard.ts',{}),app=h.state().apps[0];
 // The earlier code applied outcomes at finalization and recorded each applicant's resulting state.
 h.state().sessions[0].finalizedAt=new Date();h.state().audit.push({clubId,actorId:leaderId,targetId:sessionId,action:'voting.room.finalized',details:{mapping:{kind:'ADVANCE'},changes:[],finalGuards:[{applicationId:app.id,guard:decisionPublicationGuard(app)}]}});
 // outclass_notify returns void, which Prisma's $queryRaw cannot read back (it throws), so the send must use $executeRaw.
 const queryRaw=h.tx.$queryRaw;h.tx.$queryRaw=async(strings,...params)=>{if(Array.isArray(strings)&&strings.join('').includes('outclass_notify'))throw Error("Failed to deserialize column of type 'void'");return queryRaw?queryRaw(strings,...params):[]};
 h.tx.$executeRaw=async(strings,...params)=>{if(Array.isArray(strings)&&strings.join('').includes('outclass_notify'))h.state().notifications.push({userId:params[0],eventKey:params[2]});return 1};
 const api=finalApi(h),send=extra=>api.sendLiveVotingNotifications({...h.scope,requestId:uuid(911),confirmed:true,...extra});
 const first=await send();ok(first);assert.equal(first.data.sent,1);assert.equal((await send()).data.sent,1,'the same request replays its receipt');assert.equal((await send({requestId:uuid(912)})).data.sent,0);assert.equal(h.state().notifications.length,1);
 h.state().apps[0].decisionStateRevision++;const refused=await send({requestId:uuid(913)});assert.equal(refused.ok,false);assert.match(refused.error,/changed/);assert.equal(h.state().notifications.length,1);
});
