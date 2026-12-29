const {test}=require('node:test'),assert=require('node:assert/strict')
const {chromium}=require('playwright'),{fixture}=require('./helpers/scheduling-ui-fixture.cjs')
// Interview schedule › Review › Approve new times. Approving refreshes the signed-in leader's access, and the
// real page then hides its content and loads again while it checks that access. The result of the approval
// must stay on screen through that, until the leader closes it, and a leader who isn't an owner must be able
// to read that an owner still has to approve the panels.
// move: a non-owner's sheet that only moves a time within a room an owner already approved (nothing waits).
const schedulePage=(move=false)=>fixture({
 entry:`import React from'react';import{createRoot}from'react-dom/client';import{InterviewReadScope}from'@/components/interviews/interview-read-scope';import{RoomManager}from'@/components/interviews/room-manager';
  createRoot(document.getElementById('root')).render(<main className="mx-auto max-w-6xl p-5"><InterviewReadScope clubId={window.initial.club.id}><RoomManager clubId={window.initial.club.id}/></InterviewReadScope></main>);`,
 extraMocks:{
  // A live (not Demo) club with schedule sheets on; the approver holds every permission but is not an owner.
  // 'fixture:access-refreshed' hands the page a new identity snapshot, as a refresh of the signed-in user does.
  '@/contexts/demo-context':"exports.useDemoMode=()=>({ready:true,isDemoEnabled:false})",
  '@/contexts/auth-context':`const React=require('react');exports.useAuth=()=>{const[n,set]=React.useState(0);
   React.useEffect(()=>{const next=()=>set(v=>v+1);addEventListener('fixture:access-refreshed',next);return()=>removeEventListener('fixture:access-refreshed',next)},[]);
   return React.useMemo(()=>({user:{...window.initial.user,memberships:window.initial.user.memberships.map(m=>({...m,isOwner:false,club:{...m.club,features:{...m.club.features,csvExport:true}}}))},loading:false,refreshUser:async()=>{}}),[n])}`,
  '@/lib/availability-workspace-read':"exports.getRoundStaffingCoverage=async()=>null",
  '@/actions/interview-schedule':`const ok=data=>({$action:'outclass.action/v1',ok:true,data}),no=async()=>{throw Error('Not in this fixture')};
   const row={rowNumber:2,status:'READY',message:'',warnings:[],applicationId:'a',applicant:'Ada Lee',when:'Mon, Sep 14, 3:00 PM',room:'Rouss 101',interviewers:['Ian Interviewer'],plan:{}};
   let pending={id:'import',filename:'schedule.csv',uploadedBy:'Uma Uploader',uploadedAt:'2099-09-07T15:00:00.000Z',rows:[row,{...row,rowNumber:3,applicant:'Eve Park'}],summary:{ready:2,moves:0,unchanged:0,problems:0},planKey:'k',timezone:'America/New_York',approvesPanels:false,leavesPanelsWaiting:true};
   if(${move})pending={...pending,rows:[{...row,status:'MOVE',message:'Moves from Mon, Sep 14, 2:00 PM.'}],summary:{ready:0,moves:1,unchanged:0,problems:0},leavesPanelsWaiting:false};
   exports.previewInterviewSchedule=no;exports.saveInterviewSchedule=no;exports.discardInterviewSchedule=no;
   exports.getPendingInterviewSchedule=async()=>ok(pending);
   exports.approveInterviewSchedule=async()=>{pending=null;const refreshed=()=>dispatchEvent(new Event('fixture:access-refreshed'));refreshed();setTimeout(refreshed,150);return ok(${move}?{booked:0,moved:1,rooms:0,panelsApproved:false,panelsWaiting:0,ownersNotified:0}:{booked:2,moved:0,rooms:1,panelsApproved:false,panelsWaiting:1,ownersNotified:1})}`,
 },
 })
// Holds the page's reload (getRoomWorkspace) so the moment it is hidden while access is checked can be read.
async function holdReload(page){let release;const gate=new Promise(r=>release=r);await page.route('**/action',async route=>{if(route.request().postData()?.includes('"getRoomWorkspace"'))await gate;await route.continue()});return release}
const hidden=page=>page.waitForFunction(()=>!!document.querySelector('.ir-manager')?.closest('[hidden]'))
const shown=page=>page.waitForFunction(()=>!document.querySelector('.ir-manager')?.closest('[hidden]'))

test('schedule approval: the result stays open through the page reload until the leader closes it, with the owner-approval line',{timeout:120000},async()=>{
 const f=await schedulePage()
 let browser
 try{
  browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message))
  let approved=false,reloads=0;page.on('request',r=>{if(approved&&r.url().endsWith('/action')&&r.postData()?.includes('"getRoomWorkspace"'))reloads++})
  await page.goto(f.url);await page.getByText('Interview schedule waiting for approval').waitFor()
  await page.getByRole('button',{name:'Review'}).click()
  const panel=page.getByRole('dialog',{name:'Approve new times'});await panel.getByText('New rooms’ panels then need an owner’s approval under Schedule › Edit schedule').waitFor()
  const release=await holdReload(page);approved=true;await panel.getByRole('button',{name:'Approve 2 new times'}).click()
  const result=panel.getByRole('status').filter({hasText:'2 booked · 1 new room'});await result.waitFor()
  // The page reloads underneath (both access refreshes land and the schedule loads again); the result is still there afterward.
  await hidden(page);assert.ok(await result.isVisible(),'the result stays on screen while the page is hidden and checks access')
  release();await shown(page);await page.waitForTimeout(1500)
  assert.ok(reloads>=1,'the page reloaded after the approval')
  assert.ok(await result.isVisible(),'the result stays on screen after the page reloads')
  await result.getByText('Applicants were told their interview times.').waitFor()
  const owner=result.getByText('An owner approves the new rooms’ panels under Schedule › Edit schedule › “Interviewer access and question editors”; interviewers can open the interviews after that. An owner has been notified.')
  assert.ok(await owner.isVisible(),'a leader who is not an owner reads that an owner still has to approve the panels')
  await owner.scrollIntoViewIfNeeded();const box=await owner.boundingBox();assert.ok(box&&box.y>=0&&box.y+box.height<=900,'the owner-approval line is on screen, not below the fold')
  assert.equal(await panel.getByRole('button',{name:/^Approve/}).count(),0,'nothing is left to approve')
  assert.equal(await page.getByText('Interview schedule waiting for approval').count(),0,'the approved schedule no longer waits')
  // It closes when the leader closes it, and not before.
  await panel.getByRole('button',{name:'Done'}).click();await panel.waitFor({state:'detached'})
  assert.equal(await page.getByText('2 booked · 1 new room').count(),0)
  assert.deepEqual(errors,[])
 }finally{await browser?.close();await f.close()}
})

test('schedule approval: while access is checked again, the waiting schedule and its applicants are off the screen',{timeout:120000},async()=>{
 const f=await schedulePage();let browser
 try{
  browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message))
  await page.goto(f.url);const waiting=page.getByText('Interview schedule waiting for approval');await waiting.waitFor()
  await page.getByRole('button',{name:'Review'}).click();const panel=page.getByRole('dialog',{name:'Approve new times'});await panel.getByText('Ada Lee').waitFor()
  const release=await holdReload(page);await page.evaluate(()=>dispatchEvent(new Event('fixture:access-refreshed')));await hidden(page)
  await panel.waitFor({state:'detached'})
  assert.equal(await page.getByText('Ada Lee').count(),0,'no applicant is on the page while access is checked')
  assert.equal(await waiting.count(),0,'the waiting notice is gone while access is checked')
  // Access confirmed: the schedule is read again, and nothing reopens by itself.
  release();await shown(page);await waiting.waitFor();assert.equal(await panel.count(),0)
  await page.getByRole('button',{name:'Review'}).click();await panel.getByText('Ada Lee').waitFor()
  assert.deepEqual(errors,[])
 }finally{await browser?.close();await f.close()}
})

test('schedule approval: a non-owner who only moves a time within an approved room is told interviewers keep their access, not to wait for an owner',{timeout:120000},async()=>{
 const f=await schedulePage(true);let browser
 try{
  browser=await chromium.launch({headless:true});const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message))
  await page.goto(f.url);await page.getByText('Interview schedule waiting for approval').waitFor()
  await page.getByRole('button',{name:'Review'}).click()
  const panel=page.getByRole('dialog',{name:'Approve new times'});await panel.getByText('Interviewers keep their access to these interviews.').waitFor()
  assert.equal(await panel.getByText(/New rooms’ panels/).count(),0,'the review names no room waiting for an owner')
  await panel.getByRole('button',{name:'Approve 1 new time'}).click()
  const result=panel.getByRole('status').filter({hasText:'0 booked · 1 moved'});await result.waitFor()
  await result.getByText('Applicants were told their interview times. Interviewers can open these interviews now.').waitFor()
  assert.equal(await result.getByText(/owner/).count(),0,'no owner approval is claimed')
  assert.deepEqual(errors,[])
 }finally{await browser?.close();await f.close()}
})
