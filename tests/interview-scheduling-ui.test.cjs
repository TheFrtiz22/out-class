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
