import { hasPermission, INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS, type ClubPermission } from "@/lib/permissions"
import { interviewCapabilities, type InterviewAccess } from "@/lib/interview-access"
import { INTERVIEWER_ACCESS_PATH } from "@/lib/interview-panel-approval"

export const clubExportKinds = ["applicants", "roster", "attendance", "rsvps", "decision-sheet", "answers", "voting-results", "interview-schedule", "interview-results", "reviewer-scores", "decisions"] as const
export type ClubExportKind = (typeof clubExportKinds)[number]

/** Every permission listed is required. Each export needs `data.export`, which a leader grants
 * member by member (owners hold it), plus the capability that shows the same data on screen:
 * identified applicant access (the pair that lets a leader move identified applicants between
 * rounds), member management, or attendance (`meetingAttendance`, `getCampusEventRsvpDashboard`).
 * So `data.export` alone never reveals data its holder could not already see. */
export const clubExportPermissions: Record<ClubExportKind, ClubPermission[]> = {
  applicants: ["data.export", "recruitment.manage", "applicants.identify"],
  roster: ["data.export", "members.manage"],
  attendance: ["data.export", "meetings.attendance"],
  rsvps: ["data.export", "meetings.attendance"],
  // The people who can record decisions (actions/review-decisions.ts decideCaps), with export granted.
  "decision-sheet": ["data.export", "decisions.manage", "applicants.identify"],
  // The sheet the "Upload and approve interview schedules" permission fills in and uploads.
  "interview-schedule": ["data.export", ...INTERVIEW_SCHEDULE_IMPORT_PERMISSIONS],
  // Also needs an interview office (interviewCapabilities().readClosing), checked by the builder and canExport.
  "interview-results": ["data.export", "applicants.identify"],
  // Written reviews by reviewer: same people as interview results (also needs readClosing, below).
  "reviewer-scores": ["data.export", "applicants.identify"],
  // Sent decisions (and offer-call phone numbers): the people who record decisions, as for the decision sheet.
  decisions: ["data.export", "decisions.manage", "applicants.identify"],
  // Same pair as the applicant export: answers belong to identified applicants.
  answers: ["data.export", "recruitment.manage", "applicants.identify"],
  // The people who can confirm outcomes in a voting room, with export granted.
  "voting-results": ["data.export", "decisions.manage", "applicants.identify"],
}

/** Optional narrowing filter each kind accepts: a recruiting round for applicants and answers,
 * one meeting or event for attendance and RSVPs, one session for voting results.
 * Always combined with the club id. */
export const clubExportFilter: Record<ClubExportKind, "roundId" | "eventId" | "sessionId" | null> = {
  applicants: "roundId",
  roster: null,
  attendance: "eventId",
  rsvps: "eventId",
  "decision-sheet": "roundId",
  "interview-schedule": "roundId",
  "interview-results": "roundId",
  "reviewer-scores": "roundId",
  decisions: "roundId",
  answers: "roundId",
  "voting-results": "sessionId",
}

export function canExport(member: InterviewAccess | null | undefined, kind: ClubExportKind) {
  return clubExportPermissions[kind].every(permission => hasPermission(member, permission))
    && (!(kind === "interview-results" || kind === "reviewer-scores") || interviewCapabilities(member).readClosing)
}

/** True for someone who holds every permission the interview results and reviewer scores exports list and lacks
 * only the interview office (owners included: ownership does not stand in for it). Explains the missing items on
 * screen; it opens nothing, since canExport and the export builders still decide. */
export function missesOnlyInterviewOffice(member: InterviewAccess | null | undefined) {
  return clubExportPermissions["interview-results"].every(permission => hasPermission(member, permission)) && !canExport(member, "interview-results")
}
/** Why those two exports are not listed, and where an owner changes it. */
export function interviewOfficeExportNote(member: InterviewAccess | null | undefined) {
  return `Interview results and reviewer scores need an interview office: President, Vice-president or Board member. ${member?.isOwner ? "Set yours" : "An owner can give you one"} under Interviews › ${INTERVIEWER_ACCESS_PATH}.`
}

export function clubExportHref(clubId: string, kind: ClubExportKind, filter?: string | null) {
  const query = new URLSearchParams({ clubId, kind })
  const key = clubExportFilter[kind]
  if (key && filter) query.set(key, filter)
  return `/api/club-exports?${query.toString()}`
}

/** What each export is called in the export picker and as a workbook tab. */
export const clubExportLabels: Record<ClubExportKind, string> = {
  applicants: "Applicants", answers: "Answers", "decision-sheet": "Decision sheet", "voting-results": "Voting results", "interview-schedule": "Interview schedule", "reviewer-scores": "Reviewer scores", decisions: "Decisions", "interview-results": "Interview results",
  roster: "Roster", attendance: "Attendance", rsvps: "RSVPs",
}

/** Link for one workbook holding several exports. The round filter narrows only the kinds that take one. */
export function clubWorkbookHref(clubId: string, kinds: readonly ClubExportKind[], roundId?: string | null) {
  const params = new URLSearchParams({ clubId, format: "xlsx", kinds: kinds.join(",") })
  if (roundId && kinds.some(kind => clubExportFilter[kind] === "roundId")) params.set("roundId", roundId)
  return `/api/club-exports?${params}`
}
