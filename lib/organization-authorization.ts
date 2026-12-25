import type { MembershipAccessRole } from "@prisma/client";
import { membershipRoleLabels } from "@/lib/copy/terms";
import { canGrantOnboardingRole, onboardingRolePermissions } from "@/lib/club-onboarding";
import { canDelegatePermission, hasPermission, isActiveMembership, isRosterMembership, type ClubAccess } from "@/lib/permissions";

export const organizationRoles = ["OWNER", "ADMIN", "RECRUITING_ADMIN", "INTERVIEWER", "MEMBER"] as const;
export const organizationRoleLabels: Record<MembershipAccessRole, string> = membershipRoleLabels;
export const organizationRolePermissions = onboardingRolePermissions;

/** Stored capabilities, not global User roles or role labels, authorize operations. */
export function organizationCapabilities(actor: ClubAccess | null | undefined) {
  return {
    canManageMembers: hasPermission(actor, "members.manage"),
    canManageRecruiting: hasPermission(actor, "recruitment.manage"),
    canManageInterviews: hasPermission(actor, "interviews.manage"),
    canManageOrganization: hasPermission(actor, "club.settings"),
    canChangeRoles: hasPermission(actor, "leaders.manage"),
    canTransferOwnership: isActiveMembership(actor) && actor?.isOwner === true,
  };
}

export function canControlOrganizationAccess(actor: ClubAccess | null | undefined, target: ClubAccess & { accessRole?: string; interviewOffices?: readonly string[] }) {
  if (!isActiveMembership(actor)) return false;
  if (actor?.isOwner) return true;
  if (target.interviewOffices?.length) return false;
  // A non-owner can't touch someone holding a president-only permission: only owners remove those.
  // Admins are the owner's to change, as before Admin left out the president-only permissions.
  return !target.isOwner && target.accessRole !== "OWNER" && target.accessRole !== "ADMIN" &&
    (target.permissions || []).every(p => canDelegatePermission(actor, p));
}

export function canChangeOrganizationRole(actor: ClubAccess | null | undefined, target: ClubAccess & { accessRole?: string }, role: MembershipAccessRole) {
  // A graduate kept as owner may only make a current member owner (lib/graduation.ts).
  if (actor?.handOverOnly && role !== "OWNER") return false;
  return organizationCapabilities(actor).canChangeRoles && isActiveMembership(target) &&
    canControlOrganizationAccess(actor, target) && canGrantOnboardingRole(actor || null, role);
}

export function canRemoveOrganizationMember(actor: ClubAccess & { id?: string } | null | undefined, target: ClubAccess & { id?: string; accessRole?: string }) {
  // Alumni stay removable (isRosterMembership), unlike role changes, which need a current member.
  // An Admin may still remove themselves, though changing another Admin is the owner's.
  const self = !!actor?.id && actor.id === target.id && !target.isOwner;
  return organizationCapabilities(actor).canManageMembers && isRosterMembership(target) && (self || canControlOrganizationAccess(actor, target));
}

/**
 * A recruitment offer is a ClubInvitation tied to an application: it names who was accepted.
 * Listing, revoking or resending one follows the Decisions gate (identify + decisions.manage),
 * not the membership gates, so members.manage alone never reveals accepted applicants.
 */
export function canSeeRecruitmentOffers(actor: ClubAccess | null | undefined) {
  return hasPermission(actor, "applicants.identify") && hasPermission(actor, "decisions.manage");
}
export function canManageOfferInvitation(actor: ClubAccess | null | undefined, invitation: { applicationId?: string | null }) {
  return !invitation.applicationId || canSeeRecruitmentOffers(actor);
}

export function canManageOrganizationInvitation(actor: ClubAccess | null | undefined, invitation: { requestedRole: MembershipAccessRole; permissions: readonly string[] }) {
  // A graduate kept as owner hands over by transfer or by making a current member owner, not by invitation.
  if (actor?.handOverOnly) return false;
  return canGrantOnboardingRole(actor || null, invitation.requestedRole) &&
    invitation.permissions.every(p => canDelegatePermission(actor, p));
}
