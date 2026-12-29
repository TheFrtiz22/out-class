const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs')
const {chromium}=require('playwright'),{fixture}=require('./helpers/scheduling-ui-fixture.cjs')
// Interview schedule › Edit schedule › "Interviewer access and question editors": each room card lists its
// current panel and keeps the other club members behind "Add someone". The real components and Demo actions
// (same save and approve calls as before), at a phone width and at desktop.
// The test names its two rooms itself, so Demo content can change freely.
const ROOM='Picker test room',MANAGED='Picker test managed room'
async function open(page,f,width){
 await page.setViewportSize({width,height:width<600?844:900})
 await page.goto(f.url+'?interviewTab=schedule&schedule=review');await page.locator('.ir-manager').waitFor()
 await page.getByText('Interviewer access and question editors',{exact:true}).click()
 const card=page.locator('div.rounded-lg.border').filter({has:page.getByRole('heading',{name:ROOM,exact:true})});await card.waitFor()
 return card
}
const noSidewaysScroll=async(page,label)=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),`${label}: the page does not scroll sideways`)

test('room panel picker: the current panel first, everyone else behind a searchable Add someone; save and approve unchanged',{timeout:180000},async()=>{
 const f=await fixture({pipeline:true});let browser
 try{
  // A mid-size club: 25 active members. One newcomer has no review permission; one room is set per time slot.
  f.mutate(s=>{
   const clubId=f.scope.clubId,taken=new Set(s.memberships.filter(m=>m.clubId===clubId).map(m=>m.userId)),template=s.memberships.find(m=>m.clubId===clubId&&!m.isOwner)
   const extra=s.students.filter(p=>!taken.has(p.id)).slice(0,25-taken.size)
   extra.forEach((p,i)=>s.memberships.push({...structuredClone(template),id:`de000000-0000-4000-8000-0000007f${String(i).padStart(4,'0')}`,userId:p.id,interviewOffices:[],isOwner:false,role:'MEMBER',permissions:i===0?[]:['applications.review','applicants.identify']}))
   const [room,managed]=s.interviewRooms.filter(r=>r.clubId===clubId&&r.panelMemberIds.length===1&&r.approvedPanelMemberIds?.length===1);room.name=ROOM;managed.name=MANAGED;managed.slots[0].panelScheduleVersionId='published';managed.slots[0].startTime='2099-12-01T15:00:00.000Z'
  })
  const setup=await f.api.getInterviewAccessSetup(f.scope.clubId),room=setup.rooms.find(r=>r.name===ROOM),managed=setup.rooms.find(r=>r.name===MANAGED)
  assert.equal(setup.members.length,25);assert.equal(room.panelMemberIds.length,1);assert.equal(managed.sessionManaged,true)
  const current=setup.members.find(m=>m.id===room.panelMemberIds[0]),others=setup.members.filter(m=>m!==current),limited=others.find(m=>!m.participate)
  // Someone whose name no one else's contains, so one search leaves one row.
  const pick=others.find(m=>m.participate&&others.filter(o=>o.name.toLowerCase().includes(m.name.toLowerCase())).length===1)
  assert.ok(limited&&pick)
  browser=await chromium.launch({headless:true,...(fs.existsSync(chromium.executablePath())?{}:fs.existsSync('/opt/pw-browsers/chromium')?{executablePath:'/opt/pw-browsers/chromium'}:{channel:'chrome'})})
  const page=await browser.newPage({hasTouch:true});page.setDefaultTimeout(10000)

  // Phone width.
  let card=await open(page,f,390)
  const boxes=card.getByRole('checkbox'),add=card.getByRole('button',{name:`Add someone to ${ROOM}`,exact:true}),approve=card.getByRole('button',{name:'Approve access',exact:true})
  assert.equal(await boxes.count(),1,'only the current panel is listed');assert.equal(await card.getByLabel(current.name,{exact:true}).isChecked(),true)
  assert.equal(await card.getByText(pick.name).count(),0,'other members are not on the card')
  await noSidewaysScroll(page,'390px closed');assert.ok((await add.boundingBox()).height>=(await approve.boundingBox()).height,'Add someone is as tall as the card\'s Approve access button')
  // A room whose interviewers are set per time slot: its panel is read-only and nothing can be added here.
  const managedCard=page.locator('div.rounded-lg.border').filter({has:page.getByRole('heading',{name:MANAGED,exact:true})})
  assert.equal(await managedCard.getByRole('button',{name:/Add someone/}).count(),0);assert.equal(await managedCard.getByRole('checkbox').count(),managed.panelMemberIds.length);assert.ok(managed.panelMemberIds.length>0);for(const box of await managedCard.getByRole('checkbox').all())assert.equal(await box.isDisabled(),true)

  await add.click()
  const search=page.getByRole('combobox',{name:`Search members to add to ${ROOM}`}),options=page.locator('[data-slot="command-list"]').getByRole('option');await search.waitFor()
  assert.equal(await options.count(),24,'everyone not on the panel');assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('role')),'combobox','search has focus')
  await page.locator('[data-slot="popover-content"]').evaluate(e=>Promise.all(e.getAnimations().map(a=>a.finished)))
  assert.equal(await add.getAttribute('aria-expanded'),'true');assert.equal(await add.evaluate(e=>document.getElementById(e.getAttribute('aria-controls'))?.getAttribute('data-slot')),'popover-content','the button points at the open list');await page.getByRole('dialog',{name:`Add someone to ${ROOM}`,exact:true}).waitFor()
  const pop=await page.locator('[data-slot="popover-content"]').boundingBox();assert.ok(pop.x>=0&&pop.x+pop.width<=390&&pop.y>=0&&pop.y+pop.height<=844,`the list fits the phone screen (${JSON.stringify(pop)})`)
  assert.ok((await options.first().boundingBox()).height>=44,'rows keep a 44px touch target');await noSidewaysScroll(page,'390px open')
  assert.equal(await options.filter({hasText:`${limited.name} (review permissions required)`}).count(),1,'the review-permission note carries over')
  await search.fill('zzzz no such person');await page.getByText('No member matches.',{exact:true}).waitFor();assert.equal(await options.count(),0)
  await search.fill(pick.name.toUpperCase().slice(0,-1));assert.equal(await options.count(),1,'search by name, any case');await page.keyboard.press('Enter')
  await search.waitFor({state:'detached'});await page.waitForFunction(()=>document.activeElement?.textContent==='Add someone');
  assert.equal(await boxes.count(),2);assert.equal(await card.getByLabel(pick.name,{exact:true}).isChecked(),true)
  await page.getByText('1 unsaved change',{exact:true}).waitFor();assert.equal(await approve.isDisabled(),true,'approve waits for the saved panel, as before');assert.equal(f.writes.length,0)
  await add.click();await search.waitFor();assert.equal(await options.count(),23);assert.equal(await options.filter({hasText:pick.name}).count(),0,'someone already added is not offered again');await page.keyboard.press('Escape');await search.waitFor({state:'detached'})
  // Unticking keeps the row until the change is saved or discarded.
  await card.getByLabel(pick.name,{exact:true}).uncheck();assert.equal(await boxes.count(),2);assert.equal(await page.getByText('1 unsaved change',{exact:true}).count(),0)
  await card.getByLabel(current.name,{exact:true}).uncheck();assert.equal(await boxes.count(),2);await page.getByRole('button',{name:'Discard',exact:true}).click()
  assert.equal(await boxes.count(),1,'Discard returns to the saved panel');assert.equal(await card.getByLabel(current.name,{exact:true}).isChecked(),true)

  // Same save, then the same per-room approval.
  await add.click();await search.fill(pick.name);await options.first().tap();await search.waitFor({state:'detached'})
  await page.getByRole('button',{name:'Save changes',exact:true}).click();await page.getByRole('status').filter({hasText:'Approve access again for each room you changed.'}).waitFor()
  assert.deepEqual(f.writes.map(w=>w.name),['changeInterviewRoomPanel']);assert.deepEqual(f.writes[0].args[0],{clubId:f.scope.clubId,roomId:room.id,revision:room.revision,panelMemberIds:[current.id,pick.id]})
  await card.getByText('Needs owner approval').waitFor();assert.equal(await boxes.count(),2);await approve.click();await card.getByText('Approved by owner').waitFor()
  assert.deepEqual(f.writes.map(w=>w.name),['changeInterviewRoomPanel','approveInterviewRoomPanel']);assert.deepEqual(f.writes[1].args[0],{clubId:f.scope.clubId,roomId:room.id,revision:room.revision+1,panelMemberIds:[current.id,pick.id],confirm:true})
  assert.deepEqual(f.state().interviewRooms.find(r=>r.id===room.id).approvedPanelMemberIds,[current.id,pick.id])

  // Saving a removal drops the row; an emptied panel says so and offers every member again.
  await card.getByLabel(current.name,{exact:true}).uncheck();await card.getByLabel(pick.name,{exact:true}).uncheck();assert.equal(await boxes.count(),2);await page.getByRole('button',{name:'Save changes',exact:true}).click()
  await card.getByText('No interviewers yet.',{exact:true}).waitFor();assert.equal(await boxes.count(),0);assert.deepEqual(f.writes[2].args[0].panelMemberIds,[]);assert.equal(await approve.isDisabled(),true)
  await add.click();await search.waitFor();assert.equal(await options.count(),25);await search.fill(current.name);await options.first().tap();await search.waitFor({state:'detached'})
  await page.getByRole('button',{name:'Save changes',exact:true}).click();await card.getByText('Needs owner approval').waitFor();assert.equal(await boxes.count(),1);assert.deepEqual(f.writes[3].args[0].panelMemberIds,[current.id])
  await add.click();await search.fill(pick.name);await options.first().tap();await search.waitFor({state:'detached'});await page.getByRole('button',{name:'Save changes',exact:true}).click();await page.getByText('1 unsaved change',{exact:true}).waitFor({state:'detached'});await card.getByLabel(pick.name,{exact:true}).waitFor()

  // Desktop: the same card, with the saved pair listed and 23 left to add.
  card=await open(page,f,1280);assert.equal(await card.getByRole('checkbox').count(),2);await noSidewaysScroll(page,'1280px')
  await card.getByRole('button',{name:`Add someone to ${ROOM}`,exact:true}).click();await page.getByRole('combobox',{name:`Search members to add to ${ROOM}`}).waitFor();assert.equal(await page.locator('[data-slot="command-list"]').getByRole('option').count(),23)
  // Someone on the panel who has left the club still shows, and can be taken off.
  f.mutate(s=>{s.memberships.find(m=>m.id===pick.id).status='INACTIVE'});card=await open(page,f,390)
  await card.getByLabel(`${pick.name} (no longer active)`,{exact:true}).uncheck();await page.getByRole('button',{name:'Save changes',exact:true}).click();await card.getByLabel(`${pick.name} (no longer active)`,{exact:true}).waitFor({state:'detached'})
  assert.deepEqual(f.writes.at(-1).args[0].panelMemberIds,[current.id])
  assert.equal(f.liveCalls(),0)
 }finally{await browser?.close();await f.close()}
})
