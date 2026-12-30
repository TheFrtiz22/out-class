import type { MembershipAccessRole, SchoolIdentifierType } from "@prisma/client";
import { clubPermissions, hasPermission, isActiveMembership, isOwnerDelegatedPermission, type ClubAccess, type ClubPermission } from "@/lib/permissions";

/** Roles are membership-local templates. Stored capabilities remain authoritative. */
export const onboardingRolePermissions: Record<MembershipAccessRole, ClubPermission[]> = {
  OWNER: [...clubPermissions],
  // Everything but the president-only imports and exports (OWNER_DELEGATED_PERMISSIONS).
  ADMIN: clubPermissions.filter(p => !isOwnerDelegatedPermission(p)),
  // Recruiting Leads and Interviewers vote in recruitment voting rooms by default. Existing clubs keep their
  // stored permissions until an owner turns this on (Voting room setup → Let leaders vote).
  RECRUITING_ADMIN: ["application.manage", "recruitment.manage", "applications.review", "applicants.identify", "interviews.manage", "decisions.manage", "decisions.vote", "meetings.manage", "meetings.attendance"],
  INTERVIEWER: ["applications.review", "applicants.identify", "decisions.vote"],
  MEMBER: [],
};

export function normalizeSchoolIdentifier(value: string, config: Pick<SchoolIdentifierType, "normalization" | "validationRegex">) {
  // Matches PostgreSQL btrim (ASCII spaces), deliberately excluding control characters.
  const trimmed = value.replace(/^ +| +$/g, "");
  const normalized = config.normalization === "TRIM_LOWERCASE" ? trimmed.toLowerCase() : trimmed;
  if (!normalized || normalized.length > 128 || /[\x00-\x1f\x7f]/.test(normalized)) throw new Error("Invalid school identifier.");
  if (config.validationRegex && !new RegExp(config.validationRegex).test(normalized)) throw new Error("Invalid school identifier.");
  return normalized;
}

export function canGrantOnboardingRole(actor: ClubAccess | null, role: MembershipAccessRole) {
  if (!actor || !isActiveMembership(actor)) return false;
  // A graduate kept as owner may only name a new owner (lib/graduation.ts).
  if (actor.handOverOnly) return role === "OWNER" && actor.isOwner === true;
  if (role === "OWNER") return actor.isOwner === true;
  // Admin used to mean every permission, so only an owner could name one; it still does now that
  // Admin leaves out the president-only imports and exports.
  if (role === "ADMIN") return actor.isOwner === true;
  if (role === "MEMBER") return hasPermission(actor, "members.manage") || hasPermission(actor, "leaders.manage");
  return hasPermission(actor, "leaders.manage") && onboardingRolePermissions[role].every(p => hasPermission(actor, p));
}

export function invitationPurpose(role: MembershipAccessRole) {
  return role === "OWNER" ? "OWNER_DESIGNATION" : role === "MEMBER" ? "MEMBERSHIP" : "ACCESS_GRANT";
}
