export const clubPermissions = [
  "club.settings",
  "members.manage",
  "meetings.manage",
  "meetings.attendance",
  "data.export",
  "tasks.manage",
  "application.manage",
  "recruitment.manage",
  "applications.review",
  "applicants.identify",
  "applicants.import",
  "interviews.manage",
  "interviews.import",
  "decisions.import",
  "attendance.import",
  "members.import",
  "rsvps.import",
  "scores.import",
  "decisions.vote",
  "decisions.manage",
  "decisions.publish",
  "decisions.view",
  "decisions.start",
  "decisions.reopen",
  "decisions.finish",
  "leaders.manage",
] as const
export type ClubPermission = (typeof clubPermissions)[number]
/**
 * handOverOnly: set by the shared membership checks (lib/graduate-access.ts) on a graduate whose
 * membership is still current, usually an owner the graduation job kept so the club has one. Such a
 * member keeps only what handing the club over needs (HAND_OVER_PERMISSIONS, making someone owner).
 */
export type ClubAccess = { isOwner?: boolean; permissions?: readonly string[]; status?: string; interviewOffices?: readonly string[]; alumniSince?: Date | string | null; handOverOnly?: boolean }
/** The only permission a graduate kept as owner still holds: assigning a new owner (lib/graduation.ts). */
export const HAND_OVER_PERMISSIONS: readonly ClubPermission[] = ["leaders.manage"]
/**
 * "Upload and approve interview schedules": uploading, reviewing, approving and discarding a schedule
 * sheet need every permission here. The server (actions/interview-schedule.ts, and the sheet's download
 * in lib/club-exports-access.ts) and the screens (lib/interview-schedule-access.ts) all read this list.
 */
/**
 * Imports and exports move applicant and member data in and out of OutClass in bulk, so they are the
 * president's to use and to hand out. Owners hold them; a non-owner holds one only when an owner
 * granted it, and only an owner can grant or remove one (canDelegatePermission). No role other than
 * OWNER includes them, so naming someone Admin never passes them on.
 */
export const OWNER_DELEGATED_PERMISSIONS = ["data.export", "applicants.import", "interviews.import", "decisions.import", "attendance.import", "members.import", "rsvps.import", "scores.import"] as const satisfies readonly ClubPermission[]
export function isOwnerDelegatedPermission(permission: string): boolean {
  return (OWNER_DELEGATED_PERMISSIONS as readonly string[]).includes(permission)
}
/** Whether `actor` may give or take away `permission`: owners for the president-only set, otherwise
 * anyone who holds it. Callers still apply their own role-management checks. */
export function canDelegatePermission(actor: ClubAccess | null | undefined, permission: string): boolean {
  if (isOwnerDelegatedPermission(permission)) return isActiveMembership(actor) && actor?.isOwner === true && !actor?.handOverOnly
  return hasPermission(actor, permission as ClubPermission)
}
export const INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS = ["interviews.import", "applicants.identify"] as const satisfies readonly ClubPermission[]
/** Upload a filled-in decision sheet: the president-granted upload permission plus recording decisions (actions/decision-sheet.ts). */
export const DECISION_SHEET_IMPORT_PERMISSIONS = ["decisions.import", "decisions.manage", "applicants.identify"] as const satisfies readonly ClubPermission[]
/** Upload a sign-in sheet: the president-granted upload permission plus meeting attendance (actions/attendance-sheet.ts). */
export const ATTENDANCE_SHEET_IMPORT_PERMISSIONS = ["attendance.import", "meetings.attendance"] as const satisfies readonly ClubPermission[]
/** Upload RSVPs from another sign-up list: the president-granted upload permission plus seeing the RSVP list (actions/rsvp-sheet.ts). */
export const RSVP_SHEET_IMPORT_PERMISSIONS = ["rsvps.import", "meetings.attendance"] as const satisfies readonly ClubPermission[]
/** Upload reviewer scores or interview results (actions/score-import.ts): the president-granted upload permission
 * plus identified applicants. The action also requires reading other reviewers' scores (interview leadership). */
export const SCORE_IMPORT_PERMISSIONS = ["scores.import", "applicants.identify"] as const satisfies readonly ClubPermission[]
/**
 * Take a mistaken record off a meeting's attendance (actions/meeting-attendance.ts): members with attendance
 * access who also run the club's meetings or may upload its sign-in sheets, so whoever can add someone by
 * mistake can undo it. "View meeting attendance" alone stays view-only here.
 */
export function canRemoveAttendance(member: ClubAccess | null | undefined) {
  return hasPermission(member, "meetings.attendance") && (hasPermission(member, "meetings.manage") || hasPermission(member, "attendance.import"))
}
/** Upload a member roster: the president-granted upload permission plus member management (actions/roster-import.ts). */
export const ROSTER_IMPORT_PERMISSIONS = ["members.import", "members.manage"] as const satisfies readonly ClubPermission[]
/** On the roster (ACTIVE), current member or alumni. Clubs can still remove alumni. */
export function isRosterMembership(member: ClubAccess | null | undefined) {
  return !!member && (!member.status || member.status === "ACTIVE")
}
export function isAlumniMembership(member: ClubAccess | null | undefined) {
  return isRosterMembership(member) && !!member?.alumniSince
}
/** A current member: on the roster and not alumni. Alumni hold no club capabilities (lib/graduation.ts). */
export function isActiveMembership(member: ClubAccess | null | undefined) {
  return isRosterMembership(member) && !member?.alumniSince
}
/** Prisma filter for current (non-alumni) members: counts, audiences, exports and member-only reads. */
export const activeMemberWhere = { status: "ACTIVE", alumniSince: null } as const
export function hasPermission(member: ClubAccess | null | undefined, permission: ClubPermission) {
  if (member?.handOverOnly && !HAND_OVER_PERMISSIONS.includes(permission)) return false
  return isActiveMembership(member) && (member?.isOwner === true || member?.permissions?.includes(permission) === true)
}
export function hasWorkspace(member: ClubAccess) {
  return (
    isActiveMembership(member) && (
      member.isOwner === true ||
      member.interviewOffices?.some(office => ["PRESIDENT", "VICE_PRESIDENT", "BOARD"].includes(office)) === true ||
      clubPermissions.some((permission) => hasPermission(member, permission))
    )
  )
}
/** Suspended by an administrator: the club's workspace is closed, though the membership and its roles remain. */
export function isClubSuspended(member: { club?: { suspendedAt?: Date | string | null } | null } | null | undefined) {
  return !!member?.club?.suspendedAt
}
/**
 * A workspace that can be opened now. Use this, not hasWorkspace, wherever the app picks or offers a club
 * (default club, workspace pill, club menu, search): one suspended club must never stand in for the others.
 */
export function hasOpenWorkspace(member: ClubAccess & { club?: { suspendedAt?: Date | string | null } | null }) {
  return hasWorkspace(member) && !isClubSuspended(member)
}
export const permissionTemplates = {
  manager: clubPermissions.filter(p => !isOwnerDelegatedPermission(p)),
  recruiter: [
    "application.manage",
  "recruitment.manage",
    "applications.review",
    "applicants.identify",
    "interviews.manage",
    "meetings.manage",
    "meetings.attendance",
  ] as ClubPermission[],
  reviewer: ["applications.review"] as ClubPermission[],
  member: [] as ClubPermission[],
}
export const permissionLabels: Record<ClubPermission, string> = {
  "club.settings": "Manage club profile and settings",
  "members.manage": "Manage members",
  "meetings.manage": "Manage meetings",
  "meetings.attendance": "View meeting attendance",
  "data.export": "Export club data to CSV",
  "tasks.manage": "Manage tasks",
  "application.manage": "Manage application questions and availability",
  "recruitment.manage": "Manage recruitment rounds",
  "applications.review": "Review applications",
  "applicants.identify": "View identified applicants",
  "interviews.manage": "Manage interview slots",
  "applicants.import": "Import applicants from another form",
  "interviews.import": "Upload and approve interview schedules",
  "decisions.import": "Upload decision sheets",
  "attendance.import": "Upload sign-in sheets",
  "rsvps.import": "Upload RSVP lists",
  "scores.import": "Upload reviewer scores and interview results",
  "members.import": "Upload member rosters",
  "decisions.vote": "Participate in recruitment voting",
  "decisions.manage": "Manage voting sessions and application decisions",
  "decisions.publish": "Publish voting outcomes",
  "decisions.view": "View recruitment voting sessions",
  "decisions.start": "Start, pause and complete voting passes",
  "decisions.reopen": "Reopen completed voting sessions",
  "decisions.finish": "Finish recruitment voting sessions",
  "leaders.manage": "Invite and manage workspace access",
}
