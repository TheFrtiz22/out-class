const {test}=require('node:test'),assert=require('node:assert/strict');
const {chromium}=require('playwright'),{fixture}=require('./helpers/scheduling-ui-fixture.cjs');
// Real Interviewer access screen over the Demo actions: a former panelist is visible, removed on save, and approval stays a separate step.
test('owner removes a former panelist and then approves the remaining interviewer',async()=>{
 const f=await fixture({pipeline:true});let browser;
 try{
  browser=await chromium.launch({headless:true});let room,stays,gone;
  f.mutate(s=>{room=s.interviewRooms.find(r=>r.clubId===f.scope.clubId&&r.roundId===f.scope.roundId);const people=s.memberships.filter(m=>m.clubId===f.scope.clubId&&m.status==='ACTIVE'&&(m.isOwner||['applications.review','applicants.identify'].every(p=>m.permissions.includes(p))));
   [stays,gone]=people;assert.ok(gone,'two reviewers in the Demo club');for(const slot of room.slots)slot.panelScheduleVersionId=null;
   Object.assign(room,{isOpen:true,panelMemberIds:[stays.id,gone.id],approvedPanelMemberIds:[],panelApprovedBy:null});s.memberships.find(m=>m.id===gone.id).status='LEFT';});
  const saved=()=>f.state().interviewRooms.find(r=>r.id===room.id);
  const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[];page.setDefaultTimeout(10000);page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`${f.url}?interviewTab=schedule&roundId=${f.scope.roundId}`);
  await page.locator('.ir-manager').waitFor();
  await page.locator('summary',{hasText:'Interviewer access and question editors'}).click();
  const card=page.locator('div.rounded-lg',{has:page.getByRole('heading',{name:room.name,exact:true,level:4})});
  const former=card.getByRole('checkbox',{name:/\(no longer active\)$/}),approve=card.getByRole('button',{name:'Approve access'});
  await former.waitFor();assert.equal(await former.count(),1);assert.equal(await former.isChecked(),true);assert.equal(await approve.isDisabled(),true);
  await card.getByText('Remove anyone who is no longer active and save, then approve access.').waitFor();
  await former.uncheck();await page.getByRole('button',{name:'Save changes'}).click();
  await page.getByText('Changes saved. Approve access again for each room you changed.').waitFor();await approve.waitFor();
  assert.deepEqual(saved().panelMemberIds,[stays.id]);assert.deepEqual(saved().approvedPanelMemberIds,[]);assert.equal(await former.count(),0);
  await approve.click();await page.getByText(/^Access approved\./).waitFor();
  assert.deepEqual(saved().approvedPanelMemberIds,[stays.id]);assert.deepEqual(errors,[]);assert.equal(f.liveCalls(),0);
 }finally{await browser?.close();await f.close();}
});
