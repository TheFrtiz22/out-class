"use server";
import { activeMemberWhere } from "@/lib/permissions";

import { lockSchedulingPeople } from "@/utils/panel-publication";
import { assertOfficialPanelConflicts } from "@/utils/official-panel-conflicts";
import { lockOperationalClub } from "@/lib/club-suspension";
import { roomPanelApprovalSchema, roomPanelChangeSchema } from "@/lib/interview-setup";
import { SCHEDULE_IMPORT_BOOKING_ACTION } from "@/lib/interview-schedule-sheet";
import { z } from "zod";
import { prisma } from "@/utils/prisma";
import { requireAuth } from "@/utils/auth";
import { interviewActor } from "@/utils/interview-access";
import { syncBookingPanel } from "@/utils/interview-scheduling-access";
import { interviewCapabilities } from "@/lib/interview-access";
import { anonymousApplicantLabel } from "@/lib/anonymous-review";
import { overlaps } from "@/lib/interview-rooms";
import { boundedParse } from "@/lib/bounded-input";
import { contentionResult, retryTransactionConflict } from "@/utils/club-write-transaction";
const id=z.string().uuid();
export async function getInterviewAccessSetup(clubId: string) {
  id.parse(clubId); const { user }=await requireAuth({verifyEmail:true});
  return prisma.$transaction(async tx=>{
    const {caps}=await interviewActor(tx,clubId,user.id);if(!caps.manageGrants)throw Error("Owner interview-access management required.");
    const members=await tx.clubMember.findMany({where:{clubId,...activeMemberWhere,user:{disabledAt:null}},include:{user:{select:{studentProfile:{select:{firstName:true,lastName:true}}}}}});
    const applications=await tx.application.findMany({where:{clubId,status:{not:"DRAFTING"},studentId:{not:user.id}},select:{id:true,status:true,roundId:true,round:{select:{name:true,anonymousReview:true}},student:{select:{studentProfile:{select:{firstName:true,lastName:true}}}}}});
    const rooms=await tx.interviewRoom.findMany({where:{clubId},include:{slots:{include:{bookings:{select:{id:true,applicationId:true,roundId:true}}}}},orderBy:{createdAt:"desc"}});
    const grants=await tx.interviewPanelAssignment.findMany({where:{application:{clubId}},select:{id:true,applicationId:true,roundId:true,memberId:true,revokedAt:true,bookingManaged:true}});
    // Panel ids whose member has left, been suspended, graduated or been disabled: shown so an owner can take them off.
    const activeIds=new Set(members.map(m=>m.id)),formerIds=[...new Set(rooms.flatMap(r=>r.panelMemberIds))].filter(memberId=>!activeIds.has(memberId));
    const former=formerIds.length?await tx.clubMember.findMany({where:{id:{in:formerIds},clubId},select:{id:true,user:{select:{studentProfile:{select:{firstName:true,lastName:true}}}}}}):[];
    const formerName=(memberId:string)=>{const profile=former.find(m=>m.id===memberId)?.user.studentProfile;return profile?`${profile.firstName} ${profile.lastName}`:"Former member";};
    return {members:members.map(m=>({id:m.id,name:m.user.studentProfile?`${m.user.studentProfile.firstName} ${m.user.studentProfile.lastName}`:"Member",offices:m.interviewOffices,participate:interviewCapabilities(m).participate})),applications:applications.map(a=>({id:a.id,roundId:a.roundId,roundName:a.round.name,anonymous:a.round.anonymousReview,name:a.round.anonymousReview?anonymousApplicantLabel(a.id):a.student.studentProfile?`${a.student.studentProfile.firstName} ${a.student.studentProfile.lastName}`:"Profile not provided"})),rooms:rooms.map(r=>({id:r.id,name:r.name,roundId:r.roundId,isOpen:r.isOpen,panelMemberIds:r.panelMemberIds,formerPanelMembers:r.panelMemberIds.filter(memberId=>!activeIds.has(memberId)).map(memberId=>({id:memberId,name:formerName(memberId)})),approvedPanelMemberIds:r.approvedPanelMemberIds,revision:r.panelApprovalRevision,sessionManaged:r.slots.some(s=>!!s.panelScheduleVersionId&&+s.startTime>Date.now()),bookings:r.slots.flatMap(s=>s.bookings).map(b=>({id:b.id,applicationId:b.applicationId,unresolved:!applications.some(a=>a.id===b.applicationId&&a.roundId===r.roundId&&a.status==="INTERVIEWING"&&!a.round.anonymousReview)||b.roundId!==r.roundId}))})),grants};
  });
}
export async function approveInterviewRoomPanel(input: unknown) {
  const data=boundedParse(roomPanelApprovalSchema, input);const {user}=await requireAuth({verifyEmail:true});
  // Holds the owner's User row, then locks the panel's people: owners of two clubs approving
  // panels that include each other can deadlock. The victim is rolled back and re-run whole.
  return contentionResult("interview.room.panel.approve",()=>retryTransactionConflict(()=>prisma.$transaction(async tx=>{
    await lockOperationalClub(tx, data.clubId);
    const {caps}=await interviewActor(tx,data.clubId,user.id);if(!caps.manageGrants)throw Error("Only an owner can approve panel access.");
    const room=await tx.interviewRoom.findFirst({where:{id:data.roomId,clubId:data.clubId},include:{round:true,slots:{include:{bookings:true}}}});
    if(!room||!room.isOpen||room.round.anonymousReview||room.panelApprovalRevision!==data.revision||JSON.stringify([...room.panelMemberIds].sort())!==JSON.stringify([...new Set(data.panelMemberIds)].sort()))throw Error("Room panel changed or requires identified-round review. Reload the page and try again.");
    if(room.slots.some(s=>s.panelScheduleVersionId&&+s.startTime>Date.now()))throw Error("This room has published session panels. Use Edit Panels and the explicit schedule approval workflow.");
    const members=await tx.clubMember.findMany({where:{id:{in:room.panelMemberIds},clubId:data.clubId,...activeMemberWhere,user:{disabledAt:null}}});
    if(members.length!==room.panelMemberIds.length||members.some(m=>!interviewCapabilities(m).participate))throw Error("Every approved panel member must be an active identified reviewer.");
    // Approval adds these members' official commitments across clubs.
    await lockSchedulingPeople(tx,{exclusive:members.map(m=>m.userId)});
    // Times an interview schedule upload booked clash only with booked interviews, as the upload did; every other time keeps the full rule.
    const upcoming=room.slots.filter(s=>+s.startTime>Date.now()),bookingIds=upcoming.flatMap(s=>s.bookings.map(b=>b.id));
    const imported=new Set(bookingIds.length?(await tx.auditLog.findMany({where:{clubId:data.clubId,action:SCHEDULE_IMPORT_BOOKING_ACTION,targetId:{in:bookingIds}},select:{targetId:true}})).map(a=>a.targetId):[]);
    const uploaded=(s:typeof upcoming[number])=>s.bookings.some(b=>imported.has(b.id)),userIds=members.map(m=>m.userId);
    const target=(s:typeof upcoming[number])=>({id:s.id,startTime:s.startTime.toISOString(),endTime:s.endTime.toISOString(),buffer:room.buffer});
    await assertOfficialPanelConflicts(tx,userIds,upcoming.filter(s=>!uploaded(s)).map(target));
    await assertOfficialPanelConflicts(tx,userIds,upcoming.filter(uploaded).map(target),{bookedOnly:true});
    const changed=await tx.interviewRoom.updateMany({where:{id:room.id,panelApprovalRevision:data.revision},data:{approvedPanelMemberIds:room.panelMemberIds,panelApprovedBy:user.id,panelApprovalRevision:{increment:1}}});if(changed.count!==1)throw Error("Room panel changed.");
    let unresolved=0;
    for(const booking of room.slots.flatMap(s=>s.bookings)) {
      const app=await tx.application.findFirst({where:{id:booking.applicationId,clubId:data.clubId}});
      if(!app||booking.roundId!==room.roundId||app.roundId!==room.roundId||app.status!=="INTERVIEWING"){unresolved++;continue;}
      await tx.$queryRaw`SELECT id FROM "Application" WHERE id=${app.id} FOR UPDATE`;
      await syncBookingPanel(tx,app.id,room.roundId,user.id);
    }
    await tx.auditLog.create({data:{actorId:user.id,clubId:data.clubId,targetId:room.id,action:"interview.room.panel.approve",details:{members:room.panelMemberIds,revision:data.revision,unresolved}}});return{unresolved};
  },{isolationLevel:"ReadCommitted"})));
}
export async function changeInterviewRoomPanel(input: unknown) {
  const data=boundedParse(roomPanelChangeSchema, input);const {user}=await requireAuth();
  return prisma.$transaction(async tx=>{
    await lockOperationalClub(tx, data.clubId);
    const {member}=await interviewActor(tx,data.clubId,user.id);
    if(!member.isOwner&&!member.permissions.includes("interviews.manage"))throw Error("Scheduling access required.");
    const room=await tx.interviewRoom.findFirst({where:{id:data.roomId,clubId:data.clubId}});if(!room||room.panelApprovalRevision!==data.revision)throw Error("Room panel changed.");
    if(await tx.interviewSlot.findFirst({where:{roomId:room.id,panelScheduleVersionId:{not:null},startTime:{gt:new Date()}}}))throw Error("Use Edit Panels to revise this room's published session panels.");
    // Someone already on this panel who is no longer active is dropped; any other inactive or unknown id is refused.
    const submitted=[...new Set(data.panelMemberIds)],active=new Set((await tx.clubMember.findMany({where:{id:{in:submitted},clubId:data.clubId,...activeMemberWhere,user:{disabledAt:null}},select:{id:true}})).map(m=>m.id));
    if(submitted.some(memberId=>!active.has(memberId)&&!room.panelMemberIds.includes(memberId)))throw Error("Choose active club members.");
    const ids=submitted.filter(memberId=>active.has(memberId)),droppedInactive=submitted.filter(memberId=>!active.has(memberId));
    const slots=await tx.interviewSlot.findMany({where:{roomId:room.id,startTime:{gt:new Date()}}});
    const others=await tx.interviewSlot.findMany({where:{clubId:data.clubId,roomId:{not:room.id},OR:[{room:{isOpen:true}},{bookings:{some:{}}}]},include:{room:true}});
    if(slots.some(s=>others.some(o=>o.room?.panelMemberIds.some(memberId=>ids.includes(memberId))&&overlaps(s,o,Math.max(room.buffer,o.room?.buffer??0)))))throw Error("An interviewer already has an overlapping room schedule.");
    // Any edit invalidates owner approval; it never grants private access.
    await tx.interviewRoom.update({where:{id:room.id},data:{panelMemberIds:ids,approvedPanelMemberIds:[],panelApprovedBy:null,panelApprovalRevision:{increment:1}}});
    const bookings = await tx.interviewBooking.findMany({ where: { slot: { roomId: room.id }, roundId: room.roundId } });
    for (const booking of bookings) {
      await tx.$queryRaw`SELECT id FROM "Application" WHERE id=${booking.applicationId} FOR UPDATE`;
      await syncBookingPanel(tx, booking.applicationId, room.roundId, user.id);
    }
    await tx.auditLog.create({data:{actorId:user.id,clubId:data.clubId,targetId:room.id,action:"interview.room.panel.change",details:{before:room.panelMemberIds,after:ids,...(droppedInactive.length?{droppedInactive}:{})}}});
  });
}
