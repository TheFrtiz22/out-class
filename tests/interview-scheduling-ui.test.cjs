const {test}=require('node:test'),assert=require('node:assert/strict'),{harness}=require('./helpers/demo-harness.cjs')
const {schedulingEntry,bookingState,suggestedCycle}=harness().load('lib/interview-scheduling-ui.ts')
const settings={bookingPublishedAt:null,bookingPaused:false,bookingRevision:0,bookingCycleId:null,bookingAllowCancellation:true,bookingAllowRescheduling:true}
const data={rounds:[{id:'one',booking:{...settings}},{id:'two',booking:{...settings}}],rooms:[]}
test('booking progress reads the counts for one cohort',()=>{
 const {bookingProgress}=harness().load('lib/interview-scheduling-ui.ts')
 assert.equal(bookingProgress({invited:12,booked:1,open:1}),'1 of 12 invited applicants have booked. 1 open time left.')
 assert.equal(bookingProgress({invited:1,booked:1,open:0}),'Every invited applicant has booked. 0 open times left.')
 assert.equal(bookingProgress({invited:0,booked:0,open:3}),'No applicants are invited to this round yet. 3 open times left.')
})
test('new, configured and published rounds open their appropriate screen within the selected round',()=>{
 assert.equal(schedulingEntry(data,'one'),'rooms');data.rooms.push({roundId:'two'});assert.equal(schedulingEntry(data,'one'),'rooms');assert.equal(schedulingEntry(data,'two'),'review');data.rounds[1].booking.bookingPublishedAt='2026-01-01';assert.equal(schedulingEntry(data,'two'),'bookings');assert.equal(schedulingEntry(data,'one'),'rooms')
 assert.equal(schedulingEntry(data,'two','rooms'),'rooms');assert.equal(schedulingEntry(data,'two','fill'),'review');assert.equal(schedulingEntry(data,'two','nonsense'),'bookings')
})
test('booking presentation distinguishes draft, paused, full and published without changing server eligibility',()=>{
 const rooms=[{isOpen:true,slots:[{startTime:'2099-01-01',capacity:1,booked:1}]}],live={...settings,bookingPublishedAt:'2026-01-01'}
 assert.equal(bookingState(settings,rooms),'Draft');assert.equal(bookingState({...live,bookingPaused:true},rooms),'Paused');assert.equal(bookingState(live,rooms),'Full');rooms[0].slots[0].booked=0;assert.equal(bookingState(live,rooms),'Published');rooms[0].isOpen=false;assert.equal(bookingState(live,rooms),'Published')
})
test('Demo scheduling exposes saved per-round duration just like the live room workspace',async()=>{
 const h=harness(),store=h.load('lib/demo/store.ts').demoStore;store.start(h.load('lib/demo/seed.ts').createDemoSeed('2099-09-07'));const club=store.get().clubs[0];store.mutate(s=>s.perspective={role:'leader',clubId:club.id});const workspace=await h.load('lib/workspace-api.ts').getRoomWorkspace(club.id),round=workspace.rounds.find(r=>r.name==='Round 2');assert.equal(round.configuration.duration,35);assert.equal(h.calls(),0);store.stop()
})
test('publishing suggests the recruiting cycle that holds the invited applicants',()=>{
 assert.equal(suggestedCycle([{cycleId:'spring',count:6}],''),'spring')
 assert.equal(suggestedCycle([{cycleId:'spring',count:6},{cycleId:null,count:1}],''),null)
 assert.equal(suggestedCycle([{cycleId:'spring',count:2},{cycleId:'fall',count:5}],'winter'),'fall')
 assert.equal(suggestedCycle([{cycleId:null,count:3}],'spring'),'')
 assert.equal(suggestedCycle([],''),null)
})
test('booking settings and pausing save with the stored cycle, so a suggested cycle before the first publish cannot make them fail',()=>{
 const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'../components/interviews/booking-publication.tsx'),'utf8')
 assert.match(src,/cycleId: action === "PUBLISH" \? cycleId \|\| null : settings\.bookingCycleId \?\? null/)
})
test('publishing warns when there are fewer open times than invited applicants who still need one',()=>{
 const {bookingShortfall,bookingShortfallMessage}=harness().load('lib/interview-scheduling-ui.ts')
 const slot=(id,capacity=1,booked=0,startTime='2099-01-01T15:00:00Z')=>({id,startTime,capacity,booked})
 const rooms=[{isOpen:true,slots:[slot('a'),slot('b'),slot('c'),slot('d')]}],ready=['a','b','c','d']
 // Fewer: 4 times, 12 invited.
 const short=bookingShortfall({readySlotIds:ready,rooms,invited:12,booked:0})
 assert.deepEqual(short,{seats:4,needing:12,short:8})
 assert.equal(bookingShortfallMessage(short),'4 open times for 12 invited applicants. 8 won\u2019t be able to book.')
 // Equal and more: no warning.
 assert.equal(bookingShortfall({readySlotIds:ready,rooms,invited:4,booked:0}),null)
 assert.equal(bookingShortfall({readySlotIds:ready,rooms,invited:3,booked:0}),null)
 // A time that isn't ready (unstaffed or unapproved), in the past or in a closed room is not a seat.
 assert.deepEqual(bookingShortfall({readySlotIds:['a','b'],rooms,invited:3,booked:0}),{seats:2,needing:3,short:1})
 assert.deepEqual(bookingShortfall({readySlotIds:['p','a'],rooms:[{isOpen:true,slots:[slot('p',1,0,'2000-01-01T15:00:00Z'),slot('a')]}],invited:2,booked:0}),{seats:1,needing:2,short:1})
 assert.equal(bookingShortfall({readySlotIds:['x'],rooms:[{isOpen:false,slots:[slot('x',3)]}],invited:1,booked:0}).seats,0)
 // Capacity counts every seat, and applicants who already booked don't need another time.
 assert.equal(bookingShortfall({readySlotIds:['g'],rooms:[{isOpen:true,slots:[slot('g',3,1)]}],invited:3,booked:1}),null)
 assert.deepEqual(bookingShortfall({readySlotIds:['g'],rooms:[{isOpen:true,slots:[slot('g',2,1)]}],invited:4,booked:1}),{seats:1,needing:3,short:2})
 // Seats held by applicants outside the chosen cohort (kept from an earlier cycle) are taken, but don't reduce who still needs a time.
 const kept=[{isOpen:true,slots:[slot('k1',1,1),slot('k2',1,1),slot('k3',1,1),slot('k4',1,1),slot('f1'),slot('f2'),slot('f3'),slot('f4')]}]
 assert.deepEqual(bookingShortfall({readySlotIds:['k1','k2','k3','k4','f1','f2','f3','f4'],rooms:kept,invited:8,booked:0}),{seats:4,needing:8,short:4})
 assert.equal(bookingShortfallMessage({seats:1,needing:2,short:1}),'1 open time for 2 invited applicants. 1 won\u2019t be able to book.')
})
test('the publish button asks first when times fall short, and only Publish anyway or Add times follow',()=>{
 const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'../components/interviews/booking-publication.tsx'),'utf8')
 assert.match(src,/const publish = \(\) => \{ if \(shortfall\) setShort\(true\); else void save\("PUBLISH"\) \}/)
 assert.match(src,/onClick=\{publish\}/)
 assert.match(src,/>\{busy \? "Publishing…" : "Publish anyway"\}</)
 assert.match(src,/onClick=\{\(\) => \{ setShort\(false\); onTimes\(\) \}\}>Add times</)
 // The warning keeps the way to choose another cycle, and counts bookings for the chosen cohort only.
 const alert=src.split('\n').find(l=>l.includes('{shortfall && <p role="alert"'))
 assert.match(alert,/setCycleOpen\(true\)\}>Change cycle</)
 assert.match(src,/invited: invitedHere, booked: bookedIn\(cycleId\)/)
})
test('a round booked only from schedule sheets opens on its bookings and says what the sheets booked',()=>{
 const {sheetOnlyRound,sheetRoundSummary,schedulingEntry:entry}=harness().load('lib/interview-scheduling-ui.ts')
 const sheet={rounds:[{id:'r',booking:{...settings}},{id:'mixed',booking:{...settings}},{id:'empty',booking:{...settings}}],rooms:[{roundId:'r',imported:true},{roundId:'r',imported:true},{roundId:'mixed',imported:true},{roundId:'mixed'}]}
 assert.equal(sheetOnlyRound(sheet.rooms,'r'),true)
 assert.equal(sheetOnlyRound(sheet.rooms,'mixed'),false,'a round that also has OutClass times keeps the scheduling steps')
 assert.equal(sheetOnlyRound(sheet.rooms,'empty'),false,'a round with no rooms yet is a new round')
 const later=new Date(Date.now()+864e5).toISOString(),earlier=new Date(Date.now()-864e5).toISOString()
 assert.equal(sheetOnlyRound([{roundId:'p',imported:true,slots:[{startTime:later,panelScheduleVersionId:'v1'}]}],'p'),false,'an upcoming time with its own published panel keeps the panel workspace')
 assert.equal(sheetOnlyRound([{roundId:'p',imported:true,slots:[{startTime:earlier,panelScheduleVersionId:'v1'},{startTime:later,panelScheduleVersionId:null}]}],'p'),true,'a past per-time panel has nothing left to edit')
 assert.equal(entry(sheet,'r'),'bookings');assert.equal(entry(sheet,'mixed'),'review');assert.equal(entry(sheet,'empty'),'rooms');assert.equal(entry(sheet,'r','rooms'),'rooms')
 assert.equal(sheetRoundSummary(6,0),'6 interviews booked from schedule sheets. Interviewers can open them now. The sheet set the times and interviewers, so there’s nothing to assign or publish here.')
 assert.equal(sheetRoundSummary(6,1),'6 interviews booked from schedule sheets. 1 room’s interviewers wait for an owner’s approval before they can open those interviews. The sheet set the times and interviewers, so there’s nothing to assign or publish here.')
 assert.equal(sheetRoundSummary(4,2),'4 interviews booked from schedule sheets. Interviewers for 2 rooms wait for an owner’s approval before they can open those interviews. The sheet set the times and interviewers, so there’s nothing to assign or publish here.')
 assert.equal(sheetRoundSummary(0,0),'This round’s interviews come from schedule sheets. The sheet set the times and interviewers, so there’s nothing to assign or publish here.')
})
test('the schedule page hides the availability, Assign and Publish prompts only for a sheet-only round',()=>{
 const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'../components/interviews/room-manager.tsx'),'utf8')
 assert.match(src,/const sheetRound = !!data && !!round && sheetOnlyRound\(data\.rooms, round\)/)
 assert.match(src,/\{roundReplies && !sheetRound && \["rooms", "review", "fill"\]\.includes\(tab\)/,'no "share availability" warning for a sheet-only round')
 assert.match(src,/\{tab !== "bookings" && !sheetFlow && <Stepper/,'no scheduling steps on its bookings')
 assert.match(src,/\{panelVisited && !sheetRound && <div[^>]*>\{<PanelPreviewWorkspace/,'no "Not assigned" or Assign for times the sheet already staffed')
 assert.match(src,/\{stepIndex >= 0 && !sheetFlow && <StepperNav/)
 assert.match(src,/sheetRoundSummary\(sheetBooked, waitingRooms\.filter\(room => room\.roundId === round\)\.length\)/,'rooms still waiting for an owner are named')
 assert.match(src,/onClick=\{\(\) => navigateSection\("rooms"\)\}>Add OutClass interview times/)
 assert.match(src,/\{validated && waitingRooms\.length > 0 && <div role="status"/,'the panels-waiting notice still shows for every round')
})
test('the schedule workspace marks the rooms an approved schedule sheet made',()=>{
 const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'../actions/interview-rooms.ts'),'utf8')
 assert.match(src,/action: SCHEDULE_IMPORT_ROOM_ACTION, targetId: \{ in: rooms\.map\(r => r\.id\) \}/)
 assert.match(src,/rooms: rooms\.map\(r => \(\{ \.\.\.presentRoom\(r\), imported: imported\.has\(r\.id\) \}\)\)/)
})
