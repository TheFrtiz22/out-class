const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {harness}=require('./helpers/interview-sql-harness.cjs');
// Real migrated schema, triggers and server actions. Panel [panel, peer] is approved and booked; peer then leaves the club.
async function fixture(){
 const h=await harness(),i=h.ids,setup=h.load('actions/interview-access-setup.ts'),sessions=h.load('actions/interview-kits.ts');
 const room=randomUUID(),slot=randomUUID(),start=new Date(Date.now()+86400000);
 await h.db.query(`INSERT INTO "InterviewRoom"(id,"clubId","roundId",name,location,kind,timezone,duration,"panelMemberIds") VALUES ($1,$2,$3,'Room A','Rice 120','IN_PERSON','America/New_York',20,$4)`,[room,i.club,i.round,[i.panelMember,i.peerMember]]);
 await h.db.query(`INSERT INTO "InterviewSlot"(id,"clubId","roomId","startTime","endTime",location) VALUES ($1,$2,$3,$4,$5,'Rice 120')`,[slot,i.club,room,start,new Date(+start+20*60000)]);
 await h.db.query('INSERT INTO "InterviewBooking"(id,"slotId","applicationId","roundId") VALUES ($1,$2,$3,$4)',[randomUUID(),slot,i.app,i.round]);
 await h.db.query(`INSERT INTO "StudentProfile"(id,"userId","firstName","lastName","computingId",major,"gradYear") VALUES ($1,$2,'Pat','Former','pat1xx','History',2099)`,[randomUUID(),i.peer]);
 const base={clubId:i.club,roomId:room};
 const row=async()=>(await h.db.query('SELECT * FROM "InterviewRoom" WHERE id=$1',[room])).rows[0];
 const opens=async user=>{h.as(user);try{return await sessions.openInterviewSession(h.scope)}finally{h.as(i.owner)}};
 const view=async()=>(await setup.getInterviewAccessSetup(i.club)).rooms.find(r=>r.id===room);
 h.as(i.owner);await setup.approveInterviewRoomPanel({...base,revision:0,panelMemberIds:[i.panelMember,i.peerMember],confirm:true});
 await opens(i.panel);await opens(i.peer);
 // The membership write of removeOrganizationMember; the real trigger clears the approval.
 const leave=()=>h.db.query(`UPDATE "ClubMember" SET status='LEFT',"accessRole"='MEMBER',"isOwner"=false,permissions='{}' WHERE id=$1`,[i.peerMember]);
 return{...h,setup,base,row,opens,view,leave};
}
test('an interviewer leaving the club: owner sees them on the panel, edits, approves, and the remaining interviewer opens the interview',async t=>{
 const h=await fixture(),i=h.ids;t.after(()=>h.db.close());await h.leave();
 const left=await h.row();assert.deepEqual(left.approvedPanelMemberIds,[]);assert.deepEqual(left.panelMemberIds,[i.panelMember,i.peerMember]);assert.equal(left.panelApprovalRevision,2);
 const shown=await h.view();assert.deepEqual(shown.formerPanelMembers,[{id:i.peerMember,name:'Pat Former'}]);
 await assert.rejects(h.setup.approveInterviewRoomPanel({...h.base,revision:2,panelMemberIds:left.panelMemberIds,confirm:true}),/active identified reviewer/);
 // The screen still holds the former member's id when it saves.
 await h.setup.changeInterviewRoomPanel({...h.base,revision:2,panelMemberIds:left.panelMemberIds});
 const audit=(await h.db.query(`SELECT details FROM "AuditLog" WHERE action='interview.room.panel.change'`)).rows[0].details;assert.deepEqual(audit.droppedInactive,[i.peerMember]);
 assert.deepEqual((await h.view()).formerPanelMembers,[]);
 const saved=await h.row();assert.deepEqual(saved.panelMemberIds,[i.panelMember]);
 assert.deepEqual(saved.approvedPanelMemberIds,[],'saving never approves');assert.equal(saved.panelApprovedBy,null);
 await assert.rejects(h.opens(i.panel),/no longer have access/);
 await h.setup.approveInterviewRoomPanel({...h.base,revision:3,panelMemberIds:[i.panelMember],confirm:true});
 assert.equal((await h.opens(i.panel)).questions[0].id,i.question);await assert.rejects(h.opens(i.peer),/no longer have access/);
});
test('only people already on the panel are dropped; other inactive, foreign or stale saves and non-owner approvals are refused',async t=>{
 const h=await fixture(),i=h.ids;t.after(()=>h.db.close());await h.leave();const before=JSON.stringify(await h.row());
 const save=(panelMemberIds,revision=2)=>h.setup.changeInterviewRoomPanel({...h.base,revision,panelMemberIds});
 await h.db.query(`UPDATE "ClubMember" SET status='LEFT',permissions='{}' WHERE id=$1`,[i.schedulerMember]);
 await assert.rejects(save([i.panelMember,i.schedulerMember]),/active club members/);await assert.rejects(save([i.panelMember,randomUUID()]),/active club members/);
 const club=randomUUID(),foreign=randomUUID();await h.db.query(`INSERT INTO "Club"(id,slug,name,tagline,description,color,category) VALUES ($1,'second-club','Second','','','','')`,[club]);
 await h.db.query(`INSERT INTO "ClubMember"(id,"clubId","userId",permissions) VALUES ($1,$2,$3,'{}')`,[foreign,club,i.peer]);
 await assert.rejects(save([i.panelMember,foreign]),/active club members/);await assert.rejects(h.setup.changeInterviewRoomPanel({...h.base,clubId:club,revision:2,panelMemberIds:[]}),{message:/access/i});
 await assert.rejects(save([i.panelMember,i.peerMember],1),/Room panel changed/);assert.equal(JSON.stringify(await h.row()),before);
 await h.db.query(`UPDATE "ClubMember" SET status='ACTIVE',permissions='{interviews.manage}' WHERE id=$1`,[i.schedulerMember]);
 h.as(i.scheduler);await save([i.panelMember,i.peerMember]);
 await assert.rejects(h.setup.approveInterviewRoomPanel({...h.base,revision:3,panelMemberIds:[i.panelMember],confirm:true}),/owner/);
 assert.deepEqual((await h.row()).approvedPanelMemberIds,[]);
});
test('someone disabled or graduated is listed and dropped the same way, and a panel of only former members saves empty',async t=>{
 const h=await fixture(),i=h.ids;t.after(()=>h.db.close());
 await h.db.query('UPDATE "User" SET "disabledAt"=now() WHERE id=$1',[i.panel]);await h.db.query('UPDATE "ClubMember" SET "alumniSince"=now() WHERE id=$1',[i.peerMember]);
 const {revision,panelMemberIds,formerPanelMembers}=await h.view();assert.deepEqual(formerPanelMembers.map(m=>m.name),['Former member','Pat Former']);
 await h.setup.changeInterviewRoomPanel({...h.base,revision,panelMemberIds});assert.deepEqual((await h.row()).panelMemberIds,[]);
 await assert.rejects(h.opens(i.panel));await assert.rejects(h.opens(i.peer));
});
