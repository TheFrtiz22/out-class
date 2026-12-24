const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs')
const {harness}=require('./helpers/demo-harness.cjs')

test('a live room polls every 2 s while the meeting is under way and every 5 s once it ended or before it loads',()=>{
 const {liveRoomPollInterval,LIVE_ROOM_POLL_MS,IDLE_ROOM_POLL_MS}=harness().load('lib/voting-room-subscription.ts')
 assert.equal(LIVE_ROOM_POLL_MS,2000);assert.equal(IDLE_ROOM_POLL_MS,5000)
 for(const status of ['DRAFT','OPEN','PAUSED','CLOSED'])assert.equal(liveRoomPollInterval({status}),2000,status)
 assert.equal(liveRoomPollInterval({status:'COMPLETED'}),5000)
 assert.equal(liveRoomPollInterval(null),5000)
})

test('the subscription reads its interval before each wait, so the rate follows the room, and backoff still applies (fake timers)',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:0})
 const {votingRoomSubscription}=harness().load('lib/voting-room-subscription.ts')
 const flush=async()=>{for(let i=0;i<5;i++)await Promise.resolve()}
 let calls=0,rate=2000,fail=false
 const sub=votingRoomSubscription(()=>{calls++;return fail?Promise.reject(new Error('down')):Promise.resolve({revision:calls})},()=>{},()=>rate)
 const advance=async ms=>{t.mock.timers.tick(ms);await flush()}
 await flush();assert.equal(calls,1)
 await advance(1999);assert.equal(calls,1);await advance(1);assert.equal(calls,2,'2 s while live')
 rate=5000;await advance(2000);assert.equal(calls,3,'a wait already started keeps its length')
 await advance(4999);assert.equal(calls,3);await advance(1);assert.equal(calls,4,'the next wait uses the new rate')
 rate=2000;fail=true;await advance(5000);assert.equal(calls,5,'the wait started at 5 s')
 await advance(3999);assert.equal(calls,5);await advance(1);assert.equal(calls,6,'a failure doubles the live rate')
 sub.close()
})

test('the room hook passes the room-following rate; Demo keeps its 1 s rate',()=>{
 const hook=fs.readFileSync('hooks/use-live-voting-room.ts','utf8')
 assert.match(hook,/isDemoActive\(\)\?1000:\(\)=>liveRoomPollInterval\(latest\)/)
 assert.match(hook,/\(room,error\)=>\{latest=room;setState/)
})

test('the finalize preview uses the Applicants status labels and lists only applicants who change',()=>{
 const {finalizationPreview,unchangedSummary}=harness().load('lib/voting-finalization-preview.ts')
 const row=(n,from,to,fromRound='r1',toRound='r1')=>({applicationId:`a${n}`,label:`Applicant ${n}`,fromStatus:from,toStatus:to,fromRoundId:fromRound,toRoundId:toRound})
 const preview=finalizationPreview([row(1,'INTERVIEWING','ACCEPTED'),row(2,'INTERVIEWING','INTERVIEWING'),row(3,'INTERVIEWING','INTERVIEWING'),row(4,'INTERVIEWING','IN_REVIEW','r1','r2'),row(5,'IN_REVIEW','REJECTED')],{roundName:'Interviews',targetRoundName:'Final round'})
 assert.deepEqual(preview.changed,[{applicationId:'a1',line:'Applicant 1: Interview → Accepted'},{applicationId:'a4',line:'Applicant 4: Interview → In review · Interviews → Final round'},{applicationId:'a5',line:'Applicant 5: In review → Not selected'}])
 assert.deepEqual(preview.unchanged,[{applicationId:'a2',line:'Applicant 2: Interview'},{applicationId:'a3',line:'Applicant 3: Interview'}])
 assert.equal(unchangedSummary(preview.unchanged.length),'2 unchanged')
 // A move to the next round with the same status still counts as a change.
 assert.equal(finalizationPreview([row(6,'INTERVIEWING','INTERVIEWING','r1','r2')],{roundName:'Interviews',targetRoundName:'Callbacks'}).changed[0].line,'Applicant 6: Interview · Interviews → Callbacks')
 assert.doesNotMatch(JSON.stringify(preview),/INTERVIEWING|ACCEPTED|Same round/)
})

test('the finalize dialog shows changed applicants and collapses the unchanged ones',()=>{
 const meeting=fs.readFileSync('components/live-voting/room-meeting.tsx','utf8')
 assert.match(meeting,/finalizationPreview\(plan\.changes,\{roundName:plan\.roundName,targetRoundName:plan\.targetRoundName\}\)/)
 assert.match(meeting,/<details><summary[^>]*>\{unchangedSummary\(preview\.unchanged\.length\)\}<\/summary>/)
 assert.doesNotMatch(meeting,/\{c\.fromStatus\} → \{c\.toStatus\}/)
})
