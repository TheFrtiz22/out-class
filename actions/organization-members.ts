"use server";
import { memberGroupSplitSchema, planMemberGroups } from "@/lib/member-groups";
import { revokeClubInvitations } from "@/utils/revoke-club-invitations";
import { memberAcademicProfile } from "@/lib/recruitment-profile";
import { normalizeProfileFieldVisibility, restrictProfileFields } from "@/lib/profile-field-visibility";

import { lockSchedulingPeople } from "@/utils/panel-publication";
import { contentionResult, retryTransactionConflict } from "@/utils/club-write-transaction";
import { assertOfficialPanelConflicts } from "@/utils/official-panel-conflicts";
import { lockOperationalClub } from "@/lib/club-suspension";
import { interviewCapabilities, interviewOfficesSchema, interviewScopeSchema } from "@/lib/interview-access";

import { activeMemberWhere, canDelegatePermission, clubPermissions, hasPermission } from "@/lib/permissions";
import { canControlOrganizationAccess } from "@/lib/organization-authorization";
import { enqueueInvitationEmails } from "@/utils/invitation-delivery";
import { invitationEmailConfig } from "@/utils/email";
import { scheduleInvitationDelivery } from "@/utils/invitation-background";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { graduationYearMessage, isSupportedGraduationYear } from "@/lib/graduation-years";
import { resendOrganizationInvitation } from "@/actions/invitation-emails";
import type { AppTransactionClient } from "@/utils/prisma";
import { prisma } from "@/utils/prisma";
import { requireAuth } from "@/utils/auth";
import { graduateClubAccessOrNull } from "@/lib/graduate-access";
import { ALUMNI_REFUSALS, ALUMNI_REFUSED } from "@/lib/graduation";
import { canChangeOrganizationRole, canRemoveOrganizationMember, canManageOfferInvitation, canManageOrganizationInvitation, canSeeRecruitmentOffers, organizationCapabilities, organizationRoles, organizationRolePermissions } from "@/lib/organization-authorization";
import { createClubIdentityInvitation } from "@/actions/club-onboarding";
import { notifyInterviewAssignment } from "@/utils/interview-assignment-notifications";
import { isRecused, RECUSED_MESSAGE } from "@/lib/recusal";
import { boundedParse } from "@/lib/bounded-input";
import { ActionError, actionResult } from "@/lib/action-result";

const id = z.string().uuid();

/** Group labels are targeting metadata, never an access-role or permission grant. */
async function assignOrganizationMemberGroupsCommand(input: unknown) {
  const data = boundedParse(z.object({
    clubId: id,
    targets: z.array(z.object({ id, updatedAt: z.coerce.date() }).strict()).min(1).max(100),
    group: z.string().trim().min(1).max(80),
    operation: z.enum(["ADD", "REMOVE"]),
  }).strict(), input);
  if (new Set(data.targets.map(target => target.id)).size !== data.targets.length) throw new ActionError("Duplicate members in selection.");
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    if (!hasPermission(actor, "members.manage")) throw new ActionError("Member management access denied.");
    const members = await tx.clubMember.findMany({ where: { clubId: data.clubId, id: { in: data.targets.map(target => target.id) }, ...activeMemberWhere, user: { disabledAt: null } } });
    if (members.length !== data.targets.length) throw new ActionError("Some members are no longer available. Check the list and try again.");
    for (const member of members) {
      const expected = data.targets.find(target => target.id === member.id)!;
      const groups = data.operation === "ADD" ? [...new Set([...member.groups, data.group])] : member.groups.filter(group => group !== data.group);
      if (groups.length > 20) throw new ActionError("A member can belong to up to 20 groups.");
      const result = await tx.clubMember.updateMany({ where: { id: member.id, clubId: data.clubId, updatedAt: expected.updatedAt }, data: { groups } });
      if (result.count !== 1) throw new ActionError("A member changed. Check the list and try again.");
    }
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, action: "club.member.groups.bulk", targetId: data.clubId, details: { memberIds: members.map(member => member.id), group: data.group, operation: data.operation } } });
    return { updated: members.length };
  });
}

/** Save a previewed group or partition as roster labels, without changing access or other groups. */
async function createOrganizationMemberGroupsCommand(input: unknown) {
  const data = boundedParse(z.object({ clubId: id, name: z.string().trim().min(1).max(64), targets: z.array(z.object({ id, updatedAt: z.coerce.date() }).strict()).min(1).max(500), split: memberGroupSplitSchema.nullable() }).strict(), input);
  if (new Set(data.targets.map(target => target.id)).size !== data.targets.length) throw new ActionError("Duplicate members in selection.");
  const plan = planMemberGroups(data.targets.map(target => target.id), data.name, data.split);
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    if (!hasPermission(actor, "members.manage")) throw new ActionError("Member management access denied.");
    const members = await tx.clubMember.findMany({ where: { clubId: data.clubId, id: { in: data.targets.map(target => target.id) }, ...activeMemberWhere, user: { disabledAt: null } } });
    if (members.length !== data.targets.length) throw new ActionError("Some members are no longer available. Check the list and try again.");
    for (const member of members) {
      const expected = data.targets.find(target => target.id === member.id)!;
      const subgroup = plan.find(group => group.memberIds.includes(member.id))!;
      const groups = [...new Set([...member.groups, data.name, subgroup.name])];
      if (groups.length > 20) throw new ActionError("A member can belong to up to 20 groups.");
      const saved = await tx.clubMember.updateMany({ where: { id: member.id, clubId: data.clubId, updatedAt: expected.updatedAt }, data: { groups } });
      if (saved.count !== 1) throw new ActionError("A member changed. Check the list and try again.");
    }
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: "club.member.groups.create", details: { name: data.name, memberIds: members.map(member => member.id), groups: plan.map(group => ({ name: group.name, count: group.memberIds.length })) } } });
    return { groups: plan, members: members.length };
  }, { maxWait: 10000, timeout: 30000 });
}

/** Explicit attestation by an active owner, never inferred from an access-role template. */
async function setMemberInterviewOfficesCommand(input: unknown) {
  const data = boundedParse(z.object({ clubId: id, memberId: id, offices: interviewOfficesSchema }).strict(), input);
  const { user } = await requireAuth({ verifyEmail: true });
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    if (!interviewCapabilities(actor).manageGrants) throw new ActionError("Only an active owner can attest interview offices.");
    const target = await tx.clubMember.findFirst({ where: { id: data.memberId, clubId: data.clubId, ...activeMemberWhere, user: { disabledAt: null } } });
    if (!target) throw new ActionError("Active member required.");
    await tx.clubMember.update({ where: { id: target.id }, data: { interviewOffices: data.offices } });
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: target.id, action: "interview.offices.change", details: { before: target.interviewOffices, after: data.offices } } });
    return { memberId: target.id, offices: data.offices };
  });
}

async function setInterviewPanelAssignmentCommand(input: unknown) {
  const data = interviewScopeSchema.extend({ memberId: id, assigned: z.boolean() }).strict().parse(input);
  const { user } = await requireAuth({ verifyEmail: true });
  // Two owners granting each other across clubs, or a grant racing a booking, can form a
  // lock cycle; PostgreSQL rolls the victim back and it is re-run whole. Exhausted retries
  // and timeouts (not retried) come back as a typed failure with their own wording.
  return contentionResult("interview.panel.assignment", () => retryTransactionConflict(() => prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    // Assignment conveys private evidence access; ordinary schedulers cannot self-grant.
    if (!interviewCapabilities(actor).manageGrants) throw new ActionError("Only an active owner can grant panel access.");
    const target = await tx.clubMember.findFirst({ where: { id: data.memberId, clubId: data.clubId }, include: { user: { select: { disabledAt: true } } } });
    const app = await tx.application.findFirst({ where: { id: data.applicationId, clubId: data.clubId, status: { not: "DRAFTING" } } });
    const round = await tx.pipelineRound.findFirst({ where: { id: data.roundId, clubId: data.clubId } });
    if (!target || !app || !round || app.studentId === target.userId) throw new ActionError("Panel scope unavailable.");
    // A grant adds the target's official commitments across clubs.
    if (data.assigned) await lockSchedulingPeople(tx, { exclusive: [target.userId] });
    if (data.assigned && (target.user.disabledAt || !interviewCapabilities(target).participate || app.roundId !== round.id || round.anonymousReview)) throw new ActionError("Active identified reviewer and current round required.");
    // "Assign me" is this same grant with the actor as target: someone who stepped out of this applicant stays out.
    const self = target.userId === user.id;
    if (data.assigned && self && await isRecused(tx, app.id, target.id)) throw new ActionError(RECUSED_MESSAGE);
    const key = { applicationId: app.id, roundId: round.id, memberId: target.id };
    const old = await tx.interviewPanelAssignment.findUnique({ where: { applicationId_roundId_memberId: key } });
    if (data.assigned) {
      const bookings=await tx.interviewBooking.findMany({where:{applicationId:app.id,roundId:round.id},include:{slot:{include:{room:true}}}});
      await assertOfficialPanelConflicts(tx,[target.userId],bookings.filter(b=>!b.slot.panelScheduleVersionId||b.slot.publishedPanelMemberIds.includes(target.id)).map(b=>({id:b.slot.id,startTime:b.slot.startTime.toISOString(),endTime:b.slot.endTime.toISOString(),buffer:b.slot.room?.buffer??0})));
      const grant = await tx.interviewPanelAssignment.upsert({ where: { applicationId_roundId_memberId: key }, create: { ...key, grantedBy: user.id }, update: { revokedAt: null, grantedBy: user.id, ...(old?.revokedAt ? { grantedAt: new Date() } : {}), bookingManaged: false, bookingId: null } });
      if ((!old || old.revokedAt) && !self) await notifyInterviewAssignment(tx, grant, "assigned");
    } else {
      if (old && !old.revokedAt) await notifyInterviewAssignment(tx, old, "cancelled");
      await tx.interviewPanelAssignment.updateMany({ where: key, data: { revokedAt: new Date(), bookingManaged: false, bookingId: null } });
    }
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: target.id, action: "interview.panel.change", details: { ...key, assigned: data.assigned } } });
    return { ...key, assigned: data.assigned };
  })));
}
async function actorFor(tx: AppTransactionClient, clubId: string, userId: string, lock = true) {
  if (lock) {
    await lockOperationalClub(tx, clubId);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
  }
  const account = await tx.user.findUnique({ where: { id: userId }, select: { disabledAt: true } });
  // A graduate kept as owner comes back handOverOnly: only transfer and naming a new owner pass below.
  const actor = await graduateClubAccessOrNull(tx, await tx.clubMember.findUnique({ where: { userId_clubId: { userId, clubId } } }));
  const caps = organizationCapabilities(actor);
  if (!account || account.disabledAt || (!caps.canManageMembers && !caps.canChangeRoles)) throw new ActionError("Member management access denied.");
  return actor!;
}

async function revokePendingGrants(tx: AppTransactionClient, clubId: string, userId: string, actorId: string) {
  const person = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  await tx.invitationDelivery.updateMany({ where: { status: "QUEUED", invitation: { clubId, status: "PENDING", OR: [{ email: person.email.toLowerCase() }, { schoolIdentity: { userId } }] } }, data: { status: "CANCELLED" } });
  await revokeClubInvitations(tx, { clubId, status: "PENDING", OR: [{ email: person.email.toLowerCase() }, { schoolIdentity: { userId } }] }, actorId, "organization-members.revocation");
}

async function protectLastOwner(tx: AppTransactionClient, clubId: string, target: { id: string; isOwner: boolean; status: string; alumniSince?: Date | null }) {
  // Alumni owners hold no capabilities, so they neither need protecting nor count as the remaining owner.
  if (target.isOwner && target.status === "ACTIVE" && !target.alumniSince && await tx.clubMember.count({ where: { clubId, id: { not: target.id }, isOwner: true, ...activeMemberWhere, user: { disabledAt: null } } }) === 0)
    throw new ActionError("Assign another active owner before removing the last owner.");
}

export async function getOrganizationMemberManagement(clubId: string) {
  id.parse(clubId);
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, clubId, user.id, false);
    const club = await tx.club.findUniqueOrThrow({ where: { id: clubId }, select: { schoolId: true, profileFieldVisibility: true } });
    // Roster identity (name, email), roles and permissions stay; academic fields follow the club's profile setting.
    const profileFields = normalizeProfileFieldVisibility(club.profileFieldVisibility);
    const [members, invitations, identifierTypes] = await Promise.all([
      tx.clubMember.findMany({ where: { clubId }, include: { user: { select: { email: true, disabledAt: true, studentProfile: { select: { firstName: true, lastName: true, major: true, gradYear: true, transferStudent: true } } } } }, orderBy: { joinedAt: "asc" } }),
      tx.clubInvitation.findMany({ where: { clubId, ...(canSeeRecruitmentOffers(actor) ? {} : { applicationId: null }) }, select: { id: true, email: true, invitedName: true, invitedYear: true, requestedRole: true, permissions: true, status: true, expiresAt: true, schoolIdentity: { select: { normalizedIdentifier: true } }, deliveries: { select: { status: true, createdAt: true, failureCode: true }, orderBy: { createdAt: "desc" }, take: 1 } }, orderBy: { createdAt: "desc" } }),
      tx.schoolIdentifierType.findMany({ where: { schoolId: club.schoolId, school: { active: true }, verification: "EMAIL_LOCAL_PART" }, select: { id: true, label: true }, orderBy: { id: "asc" } }),
    ]);
    return { actor, profileFields, members: members.map(m => ({ ...m, user: { ...m.user, studentProfile: m.user.studentProfile ? restrictProfileFields(memberAcademicProfile(m.user.studentProfile), profileFields) : null } })), invitations, identifierTypes };
  });
}

async function changeOrganizationMemberRoleCommand(input: unknown) {
  const data = z.object({ clubId: id, memberId: id, role: z.enum(organizationRoles) }).strict().parse(input);
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    const target = await tx.clubMember.findFirst({ where: { id: data.memberId, clubId: data.clubId }, include: { user: { select: { disabledAt: true } } } });
    if (!target || (!actor.isOwner && target.interviewOffices?.length) || !canChangeOrganizationRole(actor, target, data.role)) throw new ActionError("You cannot change this member's role.");
    if (target.user.disabledAt) throw new ActionError("Role changes require an active account.");
    if (data.role !== "OWNER") await protectLastOwner(tx, data.clubId, target);
    await tx.clubMember.update({ where: { id: target.id }, data: { accessRole: data.role, isOwner: data.role === "OWNER", permissions: organizationRolePermissions[data.role] } });
    await revokePendingGrants(tx, data.clubId, target.userId, user.id);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: target.id, action: "club.member.role", details: { before: { role: target.accessRole, permissions: target.permissions, isOwner: target.isOwner }, after: { role: data.role, permissions: organizationRolePermissions[data.role], isOwner: data.role === "OWNER" } } } });
  });
}

async function removeOrganizationMemberCommand(input: unknown) {
  const data = z.object({ clubId: id, memberId: id }).strict().parse(input);
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    const target = await tx.clubMember.findFirst({ where: { id: data.memberId, clubId: data.clubId } });
    if (!target || (!actor.isOwner && target.interviewOffices?.length) || !canRemoveOrganizationMember(actor, target)) throw new ActionError("You cannot remove this member.");
    await protectLastOwner(tx, data.clubId, target);
    await tx.clubMember.update({ where: { id: target.id }, data: { status: "LEFT", accessRole: "MEMBER", isOwner: false, permissions: [] } });
    await revokePendingGrants(tx, data.clubId, target.userId, user.id);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: target.id, action: "club.member.remove", details: { before: { role: target.accessRole, permissions: target.permissions, isOwner: target.isOwner, status: target.status }, after: { status: "LEFT" } } } });
  });
}

async function transferOrganizationOwnershipCommand(input: unknown) {
  const data = z.object({ clubId: id, memberId: id, confirm: z.literal(true) }).strict().parse(input);
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    const target = await tx.clubMember.findFirst({ where: { id: data.memberId, clubId: data.clubId, ...activeMemberWhere, user: { disabledAt: null } } });
    if (!organizationCapabilities(actor).canTransferOwnership || !target || target.userId === user.id || target.isOwner) throw new ActionError("Transfer requires a different active non-owner member.");
    await tx.clubMember.update({ where: { id: target.id }, data: { accessRole: "OWNER", isOwner: true, permissions: organizationRolePermissions.OWNER } });
    await tx.clubMember.update({ where: { id: actor.id }, data: { accessRole: "ADMIN", isOwner: false, permissions: organizationRolePermissions.ADMIN } });
    await revokePendingGrants(tx, data.clubId, target.userId, user.id);
    await revokePendingGrants(tx, data.clubId, actor.userId, user.id);
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: target.id, action: "club.owner.transfer", details: { previousOwnerId: actor.id, newOwnerId: target.id } } });
  });
}

async function inviteOrganizationMemberCommand(input: unknown) {
  const data = z.object({ clubId: id, identifierTypeId: z.string().min(1).max(100), identifier: z.string().min(1).max(128), invitedName: z.string().trim().min(1).max(200), invitedYear: z.string().refine(year => isSupportedGraduationYear(year), () => ({ message: graduationYearMessage() })).nullable(), requestedRole: z.enum(organizationRoles) }).strict().parse(input);
  return createClubIdentityInvitation(data);
}

async function manageOrganizationInvitationCommand(input: unknown) {
  const data = z.object({ clubId: id, invitationId: id, action: z.enum(["REVOKE", "RESEND"]) }).strict().parse(input);
  if (data.action === "RESEND") return resendOrganizationInvitation(data.clubId, data.invitationId);
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    const invitation = await tx.clubInvitation.findFirst({ where: { id: data.invitationId, clubId: data.clubId } });
    if (!invitation || invitation.status !== "PENDING" || invitation.acceptedAt || invitation.declinedAt || invitation.revokedAt || !canManageOrganizationInvitation(actor, invitation) || !canManageOfferInvitation(actor, invitation)) throw new ActionError("Invitation unavailable or above your authority.");
    if (data.action === "REVOKE") {
      await tx.invitationDelivery.updateMany({ where: { invitationId: invitation.id, status: "QUEUED" }, data: { status: "CANCELLED" } });
      await revokeClubInvitations(tx, { id: invitation.id, clubId: data.clubId, status: "PENDING" }, user.id, "organization.invitation.revoke");
    }
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: invitation.id, action: data.action === "REVOKE" ? "club.invite.revoke" : "club.invite.resend.request" } });
    return { queued: data.action === "RESEND", reused: false };
  });
}

/** One atomic mutation: authorization and sole-owner checks cover the complete selection. */
async function bulkOrganizationMembersCommand(input: unknown) {
  const data = boundedParse(z.object({ clubId: id, targets: z.array(z.object({ id, updatedAt: z.coerce.date() }).strict()).min(1).max(100), action: z.enum(["ROLE", "PERMISSIONS", "REMOVE"]), role: z.enum(organizationRoles).optional(), permissions: z.array(z.enum(clubPermissions)).max(clubPermissions.length).optional() }).strict(), input);
  if (new Set(data.targets.map(t => t.id)).size !== data.targets.length) throw new ActionError("Duplicate members in selection.");
  const { user } = await requireAuth();
  return prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    const targets = await tx.clubMember.findMany({ where: { clubId: data.clubId, id: { in: data.targets.map(t => t.id) } }, include: { user: { select: { disabledAt: true, email: true } } } });
    if (targets.length !== data.targets.length || targets.some(t => t.status !== "ACTIVE" || t.user.disabledAt || +t.updatedAt !== +data.targets.find(x => x.id === t.id)!.updatedAt)) throw new ActionError("Selected memberships changed. Reload the page and try again.");
    if (actor.handOverOnly && !(data.action === "ROLE" && data.role === "OWNER")) throw new ActionError(ALUMNI_REFUSALS.manage, ALUMNI_REFUSED);
    if (data.action === "ROLE" && (!data.role || targets.some(t => !canChangeOrganizationRole(actor, t, data.role!)))) throw new ActionError("You cannot grant this role to the complete selection.");
    if (data.action === "REMOVE" && targets.some(t => !canRemoveOrganizationMember(actor, t))) throw new ActionError("You cannot remove the complete selection.");
    if (data.action === "PERMISSIONS" && targets.some(t => t.alumniSince)) throw new ActionError("Alumni keep no club permissions. Remove alumni from the selection.");
    if (data.action === "PERMISSIONS" && (!data.permissions || !hasPermission(actor, "leaders.manage") || targets.some(t => t.isOwner || !canControlOrganizationAccess(actor, t)) || data.permissions.some(p => !canDelegatePermission(actor, p)))) throw new ActionError("These permissions exceed your authority, or the selection contains an owner.");
    const ids = targets.map(t => t.id);
    if ((data.action === "REMOVE" || data.action === "ROLE" && data.role !== "OWNER") && targets.some(t => t.isOwner && !t.alumniSince) && !await tx.clubMember.count({ where: { clubId: data.clubId, isOwner: true, ...activeMemberWhere, id: { notIn: ids }, user: { disabledAt: null } } })) throw new ActionError("Assign another active owner before changing all selected owners.");
    const fields = data.action === "REMOVE" ? { status: "LEFT" as const, accessRole: "MEMBER" as const, isOwner: false, permissions: [] } : data.action === "ROLE" ? { accessRole: data.role!, isOwner: data.role === "OWNER", permissions: organizationRolePermissions[data.role!] } : { permissions: [...new Set(data.permissions!)] };
    await tx.clubMember.updateMany({ where: { clubId: data.clubId, id: { in: ids } }, data: fields });
    const grants = { clubId: data.clubId, status: "PENDING" as const, OR: [{ email: { in: targets.map(t => t.user.email.toLowerCase()), mode: "insensitive" as const } }, { schoolIdentity: { userId: { in: targets.map(t => t.userId) } } }] };
    await tx.invitationDelivery.updateMany({ where: { status: "QUEUED", invitation: grants }, data: { status: "CANCELLED" } });
    await revokeClubInvitations(tx, grants, user.id, "organization-members.revocation");
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: `club.members.bulk.${data.action.toLowerCase()}`, details: { before: targets.map(t => ({ id: t.id, role: t.accessRole, isOwner: t.isOwner, permissions: t.permissions, status: t.status })), after: fields } } });
    return { count: targets.length };
  });
}
async function bulkOrganizationInvitationsCommand(input: unknown) {
  const data = boundedParse(z.object({ clubId: id, invitationIds: z.array(id).min(1).max(100), action: z.enum(["REVOKE", "RESEND"]) }).strict(), input);
  if (new Set(data.invitationIds).size !== data.invitationIds.length) throw new ActionError("Duplicate invitations in selection.");
  const { user } = await requireAuth();
  if (data.action === "RESEND") invitationEmailConfig();
  const result = await prisma.$transaction(async tx => {
    const actor = await actorFor(tx, data.clubId, user.id);
    const invitations = await tx.clubInvitation.findMany({ where: { id: { in: data.invitationIds }, clubId: data.clubId } });
    if (invitations.length !== data.invitationIds.length || invitations.some(i => i.status !== "PENDING" || i.revokedAt || i.acceptedAt || i.declinedAt || !canManageOrganizationInvitation(actor, i) || !canManageOfferInvitation(actor, i))) throw new ActionError("Selection contains unavailable invitations or grants above your authority.");
    let queued = 0;
    if (data.action === "REVOKE") {
      await tx.invitationDelivery.updateMany({ where: { invitationId: { in: data.invitationIds }, status: "QUEUED" }, data: { status: "CANCELLED" } });
      await revokeClubInvitations(tx, { clubId: data.clubId, id: { in: data.invitationIds } }, user.id, "organization-members.revocation");
    } else {
      // Cooldown, grant scope, and send limits are enforced by the shared outbox.
      queued = (await enqueueInvitationEmails(tx, data.clubId, user.id, invitations.map(i => ({ invitationId: i.id, key: randomUUID() })))).queued;
    }
    await tx.auditLog.create({ data: { actorId: user.id, clubId: data.clubId, targetId: data.clubId, action: `club.invites.bulk.${data.action.toLowerCase()}`, details: { invitationIds: data.invitationIds, queued } } });
    return { count: invitations.length, queued };
  }, { timeout: 30000 });
  if (result.queued) scheduleInvitationDelivery(data.clubId);
  return result;
}

export async function changeOrganizationMemberRole(...args: Parameters<typeof changeOrganizationMemberRoleCommand>) {
  return actionResult(() => changeOrganizationMemberRoleCommand(...args), "changeOrganizationMemberRole")
}

export async function removeOrganizationMember(...args: Parameters<typeof removeOrganizationMemberCommand>) {
  return actionResult(() => removeOrganizationMemberCommand(...args), "removeOrganizationMember")
}

export async function transferOrganizationOwnership(...args: Parameters<typeof transferOrganizationOwnershipCommand>) {
  return actionResult(() => transferOrganizationOwnershipCommand(...args), "transferOrganizationOwnership")
}

export async function inviteOrganizationMember(...args: Parameters<typeof inviteOrganizationMemberCommand>) {
  return actionResult(() => inviteOrganizationMemberCommand(...args), "inviteOrganizationMember")
}

export async function manageOrganizationInvitation(...args: Parameters<typeof manageOrganizationInvitationCommand>) {
  return actionResult(() => manageOrganizationInvitationCommand(...args), "manageOrganizationInvitation")
}

export async function bulkOrganizationMembers(...args: Parameters<typeof bulkOrganizationMembersCommand>) {
  return actionResult(() => bulkOrganizationMembersCommand(...args), "bulkOrganizationMembers")
}

export async function bulkOrganizationInvitations(...args: Parameters<typeof bulkOrganizationInvitationsCommand>) {
  return actionResult(() => bulkOrganizationInvitationsCommand(...args), "bulkOrganizationInvitations")
}

export async function createOrganizationMemberGroups(...args: Parameters<typeof createOrganizationMemberGroupsCommand>) {
  return actionResult(() => createOrganizationMemberGroupsCommand(...args), "createOrganizationMemberGroups")
}

export async function assignOrganizationMemberGroups(...args: Parameters<typeof assignOrganizationMemberGroupsCommand>) {
  return actionResult(() => assignOrganizationMemberGroupsCommand(...args), "assignOrganizationMemberGroups")
}

export async function setMemberInterviewOffices(...args: Parameters<typeof setMemberInterviewOfficesCommand>) {
  return actionResult(() => setMemberInterviewOfficesCommand(...args), "setMemberInterviewOffices")
}

export async function setInterviewPanelAssignment(...args: Parameters<typeof setInterviewPanelAssignmentCommand>) {
  return actionResult(() => setInterviewPanelAssignmentCommand(...args), "setInterviewPanelAssignment")
}
