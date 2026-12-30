import type { AppTransactionClient } from "@/utils/prisma"
import type { ClubAccess } from "@/lib/permissions"
import { activeMemberWhere } from "@/lib/permissions"
import { stagedLabel, type StagedDecisionView } from "@/lib/staged-decisions"
import { pipelineSummarySelect, pipelineSummaryProjection } from "@/lib/pipeline-summary"
import { applicationStatusLabel } from "@/lib/application-status"
import type { CsvCell } from "@/lib/csv"
import { membershipRoleLabel } from "@/lib/copy/terms"
import { defaultProfileFieldVisibility, restrictApplicationProfile, type ProfileFieldVisibility } from "@/lib/profile-field-visibility"
import { DECISION_SHEET_HEADER, DECISION_SHEET_HINT } from "@/lib/decision-sheet"
import { compareApplicants } from "@/lib/live-applicant-sorting"
import { SCHEDULE_SHEET_HEADER } from "@/lib/interview-schedule-sheet"
import { interviewCapabilities, type InterviewAccess } from "@/lib/interview-access"
import { interviewDraftSchema } from "@/lib/interview-kits"
import { formatScore } from "@/lib/interview-review-summary"
import { anonymousApplicantLabel } from "@/lib/anonymous-review"
import { resolveTimeZone } from "@/lib/time-format"
import { pendingDecisionStatuses } from "@/lib/staged-decisions"
import { answerText, visibleQuestionIds, type ApplicationQuestion } from "@/lib/student-applications"
import { publicChoice } from "@/lib/voting-room"
import { ballotOutcome } from "@/lib/voting-engine"
import { hasPermission } from "@/lib/permissions"
import { applicationDecisionGroup, decisionGroups } from "@/lib/application-decisions"
import { formatPhone, validPhone } from "@/lib/phone"

type Member = ClubAccess & { id: string; userId: string }
/** Excel workbook only (lib/club-export-workbook.ts): the columns every applicant tab starts with, one
 * entry per row, taken from the same privacy projection as the row itself (a blind round has no
 * computing ID or email here either). `id` (the application) and `group` (the Applicants screen's decision group) are for the Summary's counts; the id is never written. */
export type ApplicantCells = { id: string; lastName: string; firstName: string; computingId: string; email: string; round: string; status: string; outcome: string; group: string }
/** `applicants` and `shared` (the CSV columns the workbook's leading columns replace) are read by the
 * workbook alone. `hint` is a row of guidance a CSV writes under its header; it is not data, is not
 * counted, and is left out of the workbook. */
export type ExportTable = { header: string[]; rows: CsvCell[][]; hint?: string[]; applicants?: ApplicantCells[]; shared?: number[] }

/** `status` is the stored status, or "" where the row may not show it. Without `outcome`, Outcome is the decision group. */
function applicantCells(id: string, name: { firstName?: string | null; lastName?: string | null } | null | undefined, computingId: string, email: string, round: string, status: string, outcome?: string): ApplicantCells {
  const group = decisionGroups.find(g => g.id === applicationDecisionGroup(status))?.label ?? ""
  return { id, lastName: name?.lastName ?? "", firstName: name?.firstName ?? "", computingId, email, round, status: status ? applicationStatusLabel(status) : "", outcome: outcome ?? group, group }
}

/** Pilot-club column set (owner decision 2026-11-10), shared by the roster and
 * the leading applicant columns, then Email and Computing ID (StudentProfile.computingId).
 * No schema field holds "exec" or a member's cycle, so both are derived
 * (see memberRoleCells and memberCycleSelect). */
const personHeader = (profileFields: ProfileFieldVisibility) =>
  ["First name", "Last name", ...(profileFields.academicYear ? ["Grad year"] : []), "Role within org", "Exec", "Recruitment cycle", "Email", "Computing ID"]

const execAccessRoles = new Set(["OWNER", "ADMIN", "RECRUITING_ADMIN"])
const execClubRoles = new Set(["PRESIDENT", "RECRUITMENT_LEAD"])
const execOffices = new Set(["PRESIDENT", "VICE_PRESIDENT", "BOARD"])
export type RoleFields = { title: string | null; isOwner: boolean; accessRole: string; role: string; interviewOffices: string[] }
export const memberRoleSelect = { title: true, isOwner: true, accessRole: true, role: true, interviewOffices: true } as const

/** Role = the member's own title, else the access-role label shown on the members screen.
 * Exec = owner, an Owner/Admin/Recruiting-lead access role, a President/Recruitment-lead
 * club role, or an explicit President/Vice-president/Board office. Interviewer and
 * Member access alone are not exec. */
export function memberRoleCells(member: RoleFields | null | undefined): CsvCell[] {
  // Not a member of this club (an applicant only): no role, and Exec is left blank.
  if (!member) return ["", ""]
  const exec = member.isOwner || execAccessRoles.has(member.accessRole) || execClubRoles.has(member.role)
    || member.interviewOffices.some(office => execOffices.has(office))
  return [member.title?.trim() || membershipRoleLabel(member), exec ? "true" : "false"]
}

/** A member's cycle: the newest accepted application to this club with a cycle, else the
 * recorded membership cohort. Nothing is inferred beyond those two stored values. */
const memberCycleSelect = (clubId: string) => ({
  where: { clubId, status: "ACCEPTED" as const, recruitmentCycleId: { not: null } },
  select: { recruitmentCycle: { select: { name: true } } },
  orderBy: [{ submittedAt: "desc" as const }, { id: "desc" as const }], take: 1,
})

/** Applicants through the same privacy projection the pipeline uses: anonymous
 * rounds stay anonymous (no name, grad year, role, exec, email or computing ID) and only scores this
 * member may already see are included. No email, GPA, test score, LinkedIn,
 * resumé, note or vote columns. */
export async function applicantExport(tx: AppTransactionClient, clubId: string, member: Member, profileFields: ProfileFieldVisibility = defaultProfileFieldVisibility(), roundId?: string | null): Promise<ExportTable> {
  const [apps, rounds] = await Promise.all([
    tx.application.findMany({
      // A round filter only narrows: the club id stays in the where clause, so another club's round returns nothing.
      where: { clubId, status: { not: "DRAFTING" }, ...(roundId ? { roundId } : {}) },
      select: { ...pipelineSummarySelect, submittedAt: true, recruitmentCycle: { select: { name: true } },
        // computingId is read here only; it is written to identified rows alone.
        student: { select: { ...pipelineSummarySelect.student.select, studentProfile: { select: { ...pipelineSummarySelect.student.select.studentProfile.select, computingId: true } } } } },
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    }),
    tx.pipelineRound.findMany({ where: { clubId }, select: { id: true, name: true } }),
  ])
  const roundName = new Map(rounds.map(round => [round.id, round.name]))
  // A staged decision (from review or a finalized voting room) is not released: the applicant still sees Status
  // and Round. The export says so instead of presenting it as sent; the outcome itself needs decision access.
  const staged = new Map((apps.length ? await tx.stagedDecision.findMany({
    where: { clubId, applicationId: { in: apps.map(app => app.id) } }, select: { applicationId: true, outcome: true, targetStatus: true, targetRoundId: true } }) : []).map(row => [row.applicationId, row]))
  const showStagedOutcome = hasPermission(member, "decisions.manage")
  const stagedCell = (applicationId: string) => {
    const row = staged.get(applicationId)
    if (!row) return ""
    if (!showStagedOutcome) return "Staged, not sent"
    return `${stagedLabel({ ...row, outcome: row.outcome as StagedDecisionView["outcome"], targetStatus: row.targetStatus as StagedDecisionView["targetStatus"] }, rounds)} (staged, not sent)`
  }
  // Same rule as the pipeline (actions/crm.ts loadPipelineDetails): a member recused from an
  // applicant stops seeing that applicant's scores; the row and name stay.
  const recused = new Set((apps.length ? await tx.applicantRecusal.findMany({
    where: { clubId, memberId: member.id, liftedAt: null, applicationId: { in: apps.map(app => app.id) } }, select: { applicationId: true } }) : []).map(r => r.applicationId))
  const views = apps.map(app => {
    const view = restrictApplicationProfile(pipelineSummaryProjection(app, member), profileFields)
    return { app, view: recused.has(app.id) ? { ...view, roundScore: null } : view }
  })
  // Only identified applicants are looked up as members of this club.
  const identifiedIds = [...new Set(views.filter(({ app, view }) => view.studentId === app.studentId).map(({ app }) => app.studentId))]
  const memberships = identifiedIds.length ? await tx.clubMember.findMany({ where: { clubId, userId: { in: identifiedIds } }, select: { userId: true, ...memberRoleSelect } }) : []
  const memberOf = new Map(memberships.map(m => [m.userId, m]))
  const header = [...personHeader(profileFields), "Status", "Round", "Decision not sent", "Submitted", "Average score", "Reviews submitted"]
  const rows = views.map(({ app, view }) => {
    const identified = view.studentId === app.studentId
    const profile = view.student.studentProfile
    return [
      profile?.firstName ?? "", profile?.lastName ?? "",
      ...(profileFields.academicYear ? [identified ? app.student.studentProfile?.gradYear ?? "" : ""] : []),
      ...(identified ? memberRoleCells(memberOf.get(app.studentId)) : ["", ""]),
      app.recruitmentCycle?.name ?? "",
      identified ? view.student.email : "", identified ? app.student.studentProfile?.computingId ?? "" : "",
      applicationStatusLabel(view.status), roundName.get(view.roundId) ?? "", stagedCell(app.id),
      app.submittedAt ? app.submittedAt.toISOString().slice(0, 10) : "",
      view.roundScore?.average == null ? "" : Math.round(view.roundScore.average * 10) / 10,
      view.roundScore ? view.roundScore.submitted : "",
    ]
  })
  const applicants = views.map(({ app, view }) => {
    const identified = view.studentId === app.studentId
    return applicantCells(app.id, view.student.studentProfile, identified ? app.student.studentProfile?.computingId ?? "" : "", identified ? view.student.email : "", roundName.get(view.roundId) ?? "", view.status)
  })
  // First name, Last name, then (after the pilot person columns) Email, Computing ID, Status, Round.
  const person = personHeader(profileFields).length
  return { header, rows, applicants, shared: [0, 1, person - 2, person - 1, person, person + 1] }
}

/** Decision sheet (lib/decision-sheet.ts): applicants still waiting for a decision, through the same
 * privacy projection as the pipeline. A blind round shows only the OutClass ID and the anonymous
 * label; Outcome and Note are left for the club to fill in. No scores, notes or votes. */
export async function decisionSheetExport(tx: AppTransactionClient, clubId: string, member: Member, roundId?: string | null): Promise<ExportTable> {
  const [apps, rounds] = await Promise.all([
    tx.application.findMany({
      where: { clubId, status: { in: [...pendingDecisionStatuses, "WAITLISTED"] }, ...(roundId ? { roundId } : {}) },
      select: { ...pipelineSummarySelect,
        student: { select: { ...pipelineSummarySelect.student.select, studentProfile: { select: { ...pipelineSummarySelect.student.select.studentProfile.select, computingId: true } } } } },
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    }),
    tx.pipelineRound.findMany({ where: { clubId }, select: { id: true, name: true } }),
  ])
  const roundName = new Map(rounds.map(round => [round.id, round.name]))
  // Rows follow the Applicants list's name order (lib/live-applicant-sorting.ts). The order is taken
  // from the projected rows, so a blind round is ordered by its anonymous labels, never by real names.
  // `applicants` is filled in that same order, one entry per row.
  const applicants: ApplicantCells[] = []
  const rows = apps.map(app => ({ app, view: pipelineSummaryProjection(app, member) }))
    .sort((a, b) => compareApplicants(a.view, b.view, "name", false)).map(({ app, view }) => {
    const identified = view.studentId === app.studentId
    const profile = view.student.studentProfile
    const computingId = identified ? app.student.studentProfile?.computingId ?? "" : ""
    // Outcome stays blank: the club fills it in.
    applicants.push({ ...applicantCells(app.id, profile, computingId, view.student.email, roundName.get(app.roundId) ?? "", app.status), outcome: "" })
    return [app.id, computingId, profile?.firstName ?? "", profile?.lastName ?? "",
      roundName.get(app.roundId) ?? "", applicationStatusLabel(app.status), "", ""]
  })
  // Everything but OutClass ID and Note.
  return { header: [...DECISION_SHEET_HEADER], hint: [...DECISION_SHEET_HINT], rows, applicants, shared: [1, 2, 3, 4, 5, 6] }
}

/**
 * Imported reviewer scores or interview results (actions/score-import.ts) as export rows, under the same rules as the
 * reviews beside them: never the reader's own application, nothing for an applicant they're recused from, and while the
 * reader owes their own review in an applicant's current round, none of that applicant's. Blind rounds give the
 * anonymous label and score only. The reviewer is marked "(imported)" and the time is when it was imported. A score
 * whose matched member has submitted their own review of that round is left out: their review is already a row.
 */
async function importedScoreRows(tx: AppTransactionClient, clubId: string, member: Member, kind: "REVIEW" | "INTERVIEW", roundId?: string | null) {
  const imported = await tx.importedScore.findMany({
    where: { clubId, kind, ...(roundId ? { roundId } : {}), round: { clubId }, application: { clubId, studentId: { not: member.userId }, status: { not: "DRAFTING" } } },
    select: { applicationId: true, roundId: true, score: true, reviewerName: true, reviewerMemberId: true, importedAt: true, finalThoughts: true, applicantQuestions: true, notes: true,
      round: { select: { name: true, order: true, anonymousReview: true } },
      reviewerMember: { select: { clubId: true, user: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } },
      application: { select: { roundId: true, round: { select: { anonymousReview: true } }, student: { select: { studentProfile: { select: { firstName: true, lastName: true, computingId: true } } } } } } },
    orderBy: [{ round: { order: "asc" } }, { applicationId: "asc" }, { importedAt: "asc" }, { id: "asc" }],
  })
  if (!imported.length) return []
  const applicationIds = [...new Set(imported.map(r => r.applicationId))]
  const matched = [...new Set(imported.flatMap(r => r.reviewerMemberId ? [r.reviewerMemberId] : []))]
  const [recusals, panels, own, theirs] = await Promise.all([
    tx.applicantRecusal.findMany({ where: { applicationId: { in: applicationIds }, memberId: member.id, liftedAt: null }, select: { applicationId: true } }),
    tx.interviewPanelAssignment.findMany({ where: { applicationId: { in: applicationIds }, memberId: member.id, revokedAt: null }, select: { applicationId: true, roundId: true } }),
    tx.evaluation.findMany({ where: { applicationId: { in: applicationIds }, interviewerId: member.id, submittedAt: { not: null } }, select: { applicationId: true, roundId: true } }),
    matched.length ? tx.evaluation.findMany({ where: { applicationId: { in: applicationIds }, interviewerId: { in: matched }, submittedAt: { not: null } }, select: { applicationId: true, roundId: true, interviewerId: true } }) : [],
  ])
  const recused = new Set(recusals.map(r => r.applicationId)), key = (a: string, r: string | null) => `${a}:${r}`
  const assigned = new Set(panels.map(a => key(a.applicationId, a.roundId))), submitted = new Set(own.map(e => key(e.applicationId, e.roundId)))
  const reviewed = new Set(theirs.map(e => `${key(e.applicationId, e.roundId)}:${e.interviewerId}`))
  return imported.filter(r => !reviewed.has(`${key(r.applicationId, r.roundId)}:${r.reviewerMemberId}`) && !recused.has(r.applicationId) && !(assigned.has(key(r.applicationId, r.application.roundId)) && !submitted.has(key(r.applicationId, r.application.roundId)))).map(r => {
    const hidden = r.round.anonymousReview || r.application.round.anonymousReview
    const profile = r.application.student.studentProfile, p = r.reviewerMember?.clubId === clubId ? r.reviewerMember.user.studentProfile : null
    return { hidden, cells: [r.applicationId, hidden ? "" : profile?.computingId ?? "", hidden ? anonymousApplicantLabel(r.applicationId) : profile?.firstName ?? "", hidden ? "" : profile?.lastName ?? "",
      hidden && kind === "INTERVIEW" ? "Interview review" : r.round.name, `${p ? `${p.firstName} ${p.lastName}`.trim() : r.reviewerName} (imported)`, hidden ? "" : r.importedAt.toISOString(), formatScore(r.score)] as CsvCell[],
      notes: [hidden ? "" : r.finalThoughts ?? "", hidden ? "" : r.applicantQuestions ?? "", hidden ? "" : r.notes ?? ""] as CsvCell[], email: r.reviewerMember?.clubId === clubId ? r.reviewerMember.user.email : "" }
  })
}

export const INTERVIEW_RESULTS_HEADER = ["OutClass ID", "Computing ID", "First name", "Last name", "Round", "Interviewer", "Submitted", "Score", "Final thoughts", "Applicant’s questions", "Additional notes", "Interviewer email"] as const

/**
 * Interview results: one row per submitted interview review, under the review screen's rules
 * (actions/interview-kits.ts getSubmittedInterviewReview and listRoundScores):
 * - interview leadership only (an interview office: President, Vice President or Board);
 * - never the reader's own application, and nothing for an applicant they're recused from;
 * - while the reader is on an applicant's current-round panel and hasn't submitted their own
 *   review, other interviewers' reviews of that applicant stay hidden (independent scoring);
 * - anonymous reviews give the score only: no names, round, time or text.
 * Drafts never leave OutClass; neither do résumé annotations or per-question notes.
 */
export async function interviewResultsExport(tx: AppTransactionClient, clubId: string, member: Member & InterviewAccess, roundId?: string | null): Promise<ExportTable> {
  if (!interviewCapabilities(member).readClosing) throw new Error("Interview results need interview leadership access")
  const records = await tx.interviewRecord.findMany({
    where: { completedAt: { not: null }, round: { clubId }, ...(roundId ? { roundId } : {}), interviewer: { clubId },
      application: { clubId, studentId: { not: member.userId }, status: { not: "DRAFTING" } } },
    select: { applicationId: true, roundId: true, interviewerId: true, anonymousReview: true, completedAt: true, draft: true,
      evaluation: { select: { score: true, applicantQuestions: true, notes: true } },
      round: { select: { name: true, order: true, anonymousReview: true } },
      interviewer: { select: { user: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } },
      application: { select: { roundId: true, round: { select: { anonymousReview: true } }, student: { select: { studentProfile: { select: { firstName: true, lastName: true, computingId: true } } } } } } },
    orderBy: [{ round: { order: "asc" } }, { applicationId: "asc" }, { completedAt: "asc" }, { id: "asc" }],
  })
  const applicationIds = [...new Set(records.map(r => r.applicationId))]
  const [recusals, panels, own] = applicationIds.length ? await Promise.all([
    tx.applicantRecusal.findMany({ where: { applicationId: { in: applicationIds }, memberId: member.id, liftedAt: null }, select: { applicationId: true } }),
    tx.interviewPanelAssignment.findMany({ where: { applicationId: { in: applicationIds }, memberId: member.id, revokedAt: null }, select: { applicationId: true, roundId: true } }),
    tx.evaluation.findMany({ where: { applicationId: { in: applicationIds }, interviewerId: member.id, submittedAt: { not: null } }, select: { applicationId: true, roundId: true } }),
  ]) : [[], [], []]
  const recused = new Set(recusals.map(r => r.applicationId))
  const key = (applicationId: string, round: string | null) => `${applicationId}:${round}`
  const assigned = new Set(panels.map(a => key(a.applicationId, a.roundId))), submitted = new Set(own.map(e => key(e.applicationId, e.roundId)))
  const rows: CsvCell[][] = records.flatMap(r => {
    if (recused.has(r.applicationId)) return []
    // As on screen: owing their own review in the applicant's current round hides every peer's, from every round.
    const k = key(r.applicationId, r.application.roundId)
    if (r.interviewerId !== member.id && assigned.has(k) && !submitted.has(k)) return []
    const anonymous = r.anonymousReview || r.round.anonymousReview || r.application.round.anonymousReview
    const parsed = interviewDraftSchema.safeParse(r.draft), draft = parsed.success ? parsed.data : null
    const profile = r.application.student.studentProfile, interviewer = r.interviewer.user.studentProfile
    const score = r.evaluation?.score ?? draft?.score ?? null
    return [[r.applicationId, anonymous ? "" : profile?.computingId ?? "", anonymous ? anonymousApplicantLabel(r.applicationId) : profile?.firstName ?? "", anonymous ? "" : profile?.lastName ?? "",
      anonymous ? "Interview review" : r.round.name, interviewer ? `${interviewer.firstName} ${interviewer.lastName}` : r.interviewer.user.email,
      anonymous || !r.completedAt ? "" : r.completedAt.toISOString(), score === null ? "" : formatScore(score),
      anonymous ? "" : draft?.finalInterviewThoughts ?? "", anonymous ? "" : r.evaluation?.applicantQuestions ?? draft?.applicantQuestions ?? "",
      anonymous ? "" : r.evaluation?.notes ?? draft?.additionalNotes ?? draft?.overallReview ?? "", r.interviewer.user.email]]
  })
  for (const r of await importedScoreRows(tx, clubId, member, "INTERVIEW", roundId)) rows.push([...r.cells, ...r.notes, r.email])
  return { header: [...INTERVIEW_RESULTS_HEADER], rows }
}

/**
 * Interview schedule sheet (lib/interview-schedule-sheet.ts): everyone invited to interview in a named
 * interview round, with their current booking filled in (in the downloader's zone), so the sheet
 * uploads back unchanged. Anonymous rounds are left out: their interviews can't be booked by name.
 */
export async function interviewScheduleExport(tx: AppTransactionClient, clubId: string, member: Member, roundId?: string | null): Promise<ExportTable> {
  const [apps, reader] = await Promise.all([
    tx.application.findMany({
      where: { clubId, status: "INTERVIEWING", round: { type: { in: ["INTERVIEW", "GROUP_INTERVIEW"] }, anonymousReview: false, archivedAt: null }, ...(roundId ? { roundId } : {}) },
      select: { ...pipelineSummarySelect, round: { select: { ...pipelineSummarySelect.round.select, name: true } },
        student: { select: { ...pipelineSummarySelect.student.select, studentProfile: { select: { ...pipelineSummarySelect.student.select.studentProfile.select, computingId: true } } } },
        bookings: { select: { roundId: true, slot: { select: { startTime: true, endTime: true, publishedPanelMemberIds: true, panelScheduleVersionId: true,
          room: { select: { name: true, location: true, panelMemberIds: true } } } } } } },
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    }),
    tx.user.findUnique({ where: { id: member.userId }, select: { timezone: true } }),
  ])
  const zone = resolveTimeZone(reader?.timezone)
  const panelOf = (slot: (typeof apps)[number]["bookings"][number]["slot"]) => slot.panelScheduleVersionId ? slot.publishedPanelMemberIds
    : slot.room ? slot.room.panelMemberIds : [] // the designated panel, approved or still waiting for an owner
  const panelIds = [...new Set(apps.flatMap(app => app.bookings.filter(b => b.roundId === app.roundId).flatMap(b => panelOf(b.slot))))]
  const emails = new Map((panelIds.length ? await tx.clubMember.findMany({ where: { id: { in: panelIds }, clubId, ...activeMemberWhere }, select: { id: true, user: { select: { email: true } } } }) : [])
    .map(m => [m.id, m.user.email]))
  const part = (d: Date, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, ...options }).format(d)
  const day = (d: Date) => part(d, { year: "numeric", month: "2-digit", day: "2-digit" })
  const time = (d: Date) => part(d, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
  const rows = apps.map(app => {
    const view = pipelineSummaryProjection(app, member)
    const identified = view.studentId === app.studentId
    const profile = view.student.studentProfile
    const booking = app.bookings.find(b => b.roundId === app.roundId)
    const slot = booking?.slot
    return [app.id, identified ? app.student.studentProfile?.computingId ?? "" : "", profile?.firstName ?? "", profile?.lastName ?? "", app.round.name,
      slot ? day(slot.startTime) : "", slot ? time(slot.startTime) : "", slot ? time(slot.endTime) : "", zone,
      slot?.room?.name ?? "", slot?.room && slot.room.location !== slot.room.name ? slot.room.location : "",
      slot ? panelOf(slot).map(id => emails.get(id)).filter(Boolean).join("; ") : ""]
  })
  return { header: [...SCHEDULE_SHEET_HEADER], rows }
}

/** Header text for a question: its prompt on one line, shortened, labelled when removed, never repeated. */
function questionHeaders(questions: { prompt: string; archivedAt: Date | null }[]) {
  const seen = new Map<string, number>()
  return questions.map(q => {
    const prompt = q.prompt.replace(/\s+/g, " ").trim() || "Question"
    let label = (prompt.length > 100 ? `${prompt.slice(0, 99)}…` : prompt) + (q.archivedAt ? " (removed question)" : "")
    const n = (seen.get(label) ?? 0) + 1; seen.set(label, n)
    if (n > 1) label = `${label} (${n})`
    return label
  })
}
const isWebLink = (value: string) => { try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:" } catch { return false } }

/** Written answers, one column per question, under the same rules as the review screen
 * (lib/pipeline-detail.ts): a blind round shows no answers (only the manager-reviewed anonymous
 * summary), a member recused from an applicant sees none of that applicant's answers, and an
 * answer to a follow-up the applicant can no longer see is left out. An uploaded document is
 * noted, never linked (private storage); a link the applicant typed is written as typed. */
export async function answersExport(tx: AppTransactionClient, clubId: string, member: Member, roundId?: string | null): Promise<ExportTable> {
  const [apps, rounds, questions] = await Promise.all([
    tx.application.findMany({
      where: { clubId, status: { not: "DRAFTING" }, ...(roundId ? { roundId } : {}) },
      select: { ...pipelineSummarySelect, anonymousReviewText: true, answers: { select: { questionId: true, response: true } },
        student: { select: { ...pipelineSummarySelect.student.select, studentProfile: { select: { ...pipelineSummarySelect.student.select.studentProfile.select, computingId: true } } } } },
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    }),
    tx.pipelineRound.findMany({ where: { clubId }, select: { id: true, name: true } }),
    tx.applicationQuestion.findMany({ where: { clubId }, orderBy: [{ order: "asc" }, { id: "asc" }],
      select: { id: true, prompt: true, type: true, required: true, options: true, wordLimit: true, characterLimit: true, showIf: true, archivedAt: true } }),
  ])
  const roundName = new Map(rounds.map(round => [round.id, round.name]))
  const recused = new Set((apps.length ? await tx.applicantRecusal.findMany({
    where: { clubId, memberId: member.id, liftedAt: null, applicationId: { in: apps.map(app => app.id) } }, select: { applicationId: true } }) : []).map(r => r.applicationId))
  // Current questions always get a column; a removed one only when an exported applicant answered it.
  const answered = new Set(apps.flatMap(app => app.answers.filter(a => a.response.trim()).map(a => a.questionId)))
  const columns = questions.filter(q => !q.archivedAt || answered.has(q.id))
  const asQuestion = (q: typeof questions[number]): ApplicationQuestion => ({ ...q, options: q.options ?? undefined })
  const anyBlind = apps.some(app => pipelineSummaryProjection(app, member).studentId !== app.studentId)
  const applicants: ApplicantCells[] = []
  const rows = apps.map(app => {
    const view = pipelineSummaryProjection(app, member)
    const identified = view.studentId === app.studentId
    const profile = view.student.studentProfile
    const computingId = identified ? app.student.studentProfile?.computingId ?? "" : ""
    applicants.push(applicantCells(app.id, profile, computingId, view.student.email, roundName.get(app.roundId) ?? "", app.status))
    const lead: CsvCell[] = [app.id, profile?.firstName ?? "", profile?.lastName ?? "", computingId,
      roundName.get(app.roundId) ?? "", applicationStatusLabel(app.status)]
    const visible = visibleQuestionIds(questions.map(asQuestion), app.answers)
    const byQuestion = new Map(app.answers.map(a => [a.questionId, a.response]))
    const cells = columns.map(q => {
      if (!identified || recused.has(app.id) || !visible.has(q.id)) return ""
      const response = byQuestion.get(q.id) ?? ""
      if (!response.trim()) return ""
      if (q.type === "FILE_UPLOAD") return isWebLink(response) ? response : "Uploaded file (open in OutClass)"
      return answerText(asQuestion(q), response)
    })
    return [...lead, ...cells, ...(anyBlind ? [!identified && !recused.has(app.id) ? app.anonymousReviewText ?? "" : ""] : [])]
  })
  return { header: ["OutClass ID", "First name", "Last name", "Computing ID", "Round", "Status", ...questionHeaders(columns), ...(anyBlind ? ["Anonymous review summary"] : [])], rows,
    // First name, Last name, Computing ID, Round, Status: by position, since a question may carry any of those names.
    applicants, shared: [1, 2, 3, 4, 5] }
}

const votingChoiceLabel: Record<ReturnType<typeof publicChoice>, string> = { ACCEPT: "Pass", HOLD: "Hold", REJECT: "Not pass", UNREVIEWED: "" }
const easternDate = (value: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(value)

/** Voting results: for each applicant in a session, the Pass / Not pass / Hold counts of every
 * pass and the outcome recorded for it, under the same rules as the screens:
 * - Live sessions (lib/voting-room-projection.ts): counts only once that applicant's ballot closed
 *   (or the session ended); the outcome is the one the room confirmed.
 * - Board (legacy) sessions (lib/voting-engine.ts): their screens never show per-choice counts, so
 *   none are written; the outcome is the leader's override, else the result of the session's rule,
 *   and only once the pass completed or the session ended (projectLegacyVoting).
 * - The exporter's own application (actions/voting-room.ts getLiveVotingRoom): never counts, and no
 *   outcome unless they lead the session.
 * Never who voted, never how one person voted. Names follow the pipeline's privacy projection. */
export async function votingResultsExport(tx: AppTransactionClient, clubId: string, member: Member, sessionId?: string | null): Promise<ExportTable> {
  const sessions = await tx.votingSession.findMany({
    where: { clubId, ...(sessionId ? { id: sessionId } : {}) },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, mode: true, autoAdvance: true, threshold: true, leaderMemberIds: true, startedAt: true, createdAt: true, endedAt: true, finalizedAt: true,
      round: { select: { name: true } }, _count: { select: { participants: true } },
      candidates: { select: { applicationId: true, position: true }, orderBy: [{ position: "asc" }, { applicationId: "asc" }] },
      passes: { orderBy: { number: "asc" }, select: { number: true, state: true,
        candidates: { select: { applicationId: true, ballotState: true, confirmedDecision: true, withoutVote: true, override: true,
          ballots: { select: { decision: true } } } } } } },
  })
  const appIds = [...new Set(sessions.flatMap(s => s.candidates.map(c => c.applicationId)))]
  // The round name and computing ID are read for the workbook's leading columns only.
  const apps = appIds.length ? await tx.application.findMany({ where: { clubId, id: { in: appIds } }, select: { ...pipelineSummarySelect,
    round: { select: { anonymousReview: true, name: true } },
    student: { select: { ...pipelineSummarySelect.student.select, studentProfile: { select: { ...pipelineSummarySelect.student.select.studentProfile.select, computingId: true } } } } } }) : []
  const appById = new Map(apps.map(app => [app.id, app]))
  const maxPass = Math.max(1, ...sessions.map(s => s.passes.length ? Math.max(...s.passes.map(p => p.number)) : 1))
  const header = ["Session", "OutClass ID", "First name", "Last name",
    ...Array.from({ length: maxPass }, (_, i) => [`Pass ${i + 1}: Pass`, `Pass ${i + 1}: Not pass`, `Pass ${i + 1}: Hold`, `Pass ${i + 1}: Outcome`]).flat(),
    "Final outcome", "Decided without a vote"]
  const applicants: ApplicantCells[] = []
  const rows = sessions.flatMap(session => {
    const label = `${session.round.name} · ${easternDate(session.startedAt ?? session.createdAt)}`
    const ended = !!(session.endedAt || session.finalizedAt)
    const legacy = session.mode !== "LIVE"
    const leads = session.leaderMemberIds.includes(member.id) && hasPermission(member, "decisions.start")
    return session.candidates.flatMap(candidate => {
      const app = appById.get(candidate.applicationId)
      if (!app) return []
      const own = app.studentId === member.userId
      const view = pipelineSummaryProjection(app, member)
      const profile = view.student.studentProfile
      const identified = view.studentId === app.studentId
      let final = "", withoutVote = false
      const passCells = Array.from({ length: maxPass }, (_, i) => {
        const pass = session.passes.find(p => p.number === i + 1)
        const entry = pass?.candidates.find(c => c.applicationId === candidate.applicationId)
        if (!pass || !entry) return ["", "", "", ""]
        let outcome: string, counted: boolean
        if (legacy) {
          const settled = ended || pass.state !== "OPEN" || !!entry.override
          const result = entry.override ?? ballotOutcome(entry.ballots, session._count.participants, session.autoAdvance, session.threshold).outcome
          outcome = settled ? votingChoiceLabel[publicChoice(result === "UNRESOLVED" ? null : result)] : ""
          counted = false
        } else {
          outcome = votingChoiceLabel[publicChoice(entry.confirmedDecision)]
          counted = ended || entry.ballotState === "CLOSED" || entry.ballotState === "CONFIRMED"
        }
        if (own) { counted = false; if (!leads) outcome = "" }
        if (outcome) final = outcome
        if (outcome && (entry.withoutVote || (!!entry.override && entry.override === (legacy ? entry.override : entry.confirmedDecision)))) withoutVote = true
        const count = (decision: string) => counted ? entry.ballots.filter(b => b.decision === decision).length : ""
        return [count("PASS"), count("NOT_PASS"), count("HOLD"), outcome]
      }).flat()
      // The exporter's own application: like its outcome, its status is shown only to someone leading the session.
      applicants.push(applicantCells(app.id, profile, identified ? app.student.studentProfile?.computingId ?? "" : "", view.student.email, app.round.name ?? "",
        own && !leads ? "" : app.status, final))
      return [[label, app.id, profile?.firstName ?? "", profile?.lastName ?? "", ...passCells, final, final && withoutVote ? "Yes" : final ? "No" : ""]]
    })
  })
  // First name, Last name and Final outcome (written as Outcome).
  return { header, rows, applicants, shared: [2, 3, header.length - 2] }
}

/** Active members only: the pilot column set has no status column. */
export async function rosterExport(tx: AppTransactionClient, clubId: string, profileFields: ProfileFieldVisibility = defaultProfileFieldVisibility()): Promise<ExportTable> {
  const members = await tx.clubMember.findMany({
    where: { clubId, ...activeMemberWhere },
    select: { ...memberRoleSelect, cohort: true,
      user: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true, gradYear: true, computingId: true } }, applications: memberCycleSelect(clubId) } } },
    orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
  })
  return {
    // Graduation year is the class-year profile field; it follows the club setting.
    header: personHeader(profileFields),
    rows: members.map(m => [
      m.user.studentProfile?.firstName ?? "", m.user.studentProfile?.lastName ?? "",
      ...(profileFields.academicYear ? [m.user.studentProfile?.gradYear ?? ""] : []),
      ...memberRoleCells(m), m.user.applications[0]?.recruitmentCycle?.name ?? m.cohort ?? "",
      m.user.email, m.user.studentProfile?.computingId ?? "",
    ]),
  }
}

/** Same rule as the attendance and RSVP screens (`meetingAttendance`,
 * `getCampusEventRsvpDashboard`): a person with a submitted application in an
 * anonymous-review round of this club is listed without name or email. */
function anonymousApplicantWhere(clubId: string) {
  return { where: { clubId, status: { not: "DRAFTING" as const }, round: { anonymousReview: true } }, select: { id: true }, take: 1 }
}
type PersonRow = { email: string; studentProfile: { firstName: string; lastName: string } | null; applications: { id: string }[] }
function personCells(person: PersonRow): CsvCell[] {
  if (person.applications.length) return ["Anonymous applicant", "", ""]
  return [person.studentProfile?.firstName ?? "", person.studentProfile?.lastName ?? "", person.email]
}

export async function attendanceExport(tx: AppTransactionClient, clubId: string, eventId?: string | null): Promise<ExportTable> {
  const records = await tx.eventAttendance.findMany({
    where: { event: { clubId }, ...(eventId ? { eventId } : {}) },
    select: { checkedInAt: true, event: { select: { title: true, date: true } },
      student: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } }, applications: anonymousApplicantWhere(clubId) } } },
    orderBy: [{ event: { date: "asc" } }, { checkedInAt: "asc" }],
  })
  return {
    header: ["Meeting", "Meeting date", "First name", "Last name", "Email", "Checked in"],
    rows: records.map(r => [r.event.title, r.event.date.toISOString().slice(0, 10), ...personCells(r.student), r.checkedInAt.toISOString()]),
  }
}

/** RSVPs to the club's published campus events. RSVP intent is separate from check-in attendance.
 * Imported RSVPs (actions/rsvp-sheet.ts) are included, with Source "Imported" and their import time. */
export async function rsvpExport(tx: AppTransactionClient, clubId: string, eventId?: string | null): Promise<ExportTable> {
  const where = { event: { clubId, publication: { isNot: null } }, ...(eventId ? { eventId } : {}) }
  const person = { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } }, applications: anonymousApplicantWhere(clubId) } }
  const [records, imported] = await Promise.all([
    tx.eventRsvp.findMany({ where, select: { createdAt: true, event: { select: { title: true, date: true } }, user: person } }),
    tx.importedEventRsvp.findMany({ where, select: { importedAt: true, event: { select: { title: true, date: true } }, user: person } }),
  ])
  const rows = [
    ...records.map(r => ({ event: r.event, at: r.createdAt, user: r.user, source: "OutClass" })),
    ...imported.map(r => ({ event: r.event, at: r.importedAt, user: r.user, source: "Imported" })),
  ].sort((a, b) => +a.event.date - +b.event.date || a.event.title.localeCompare(b.event.title) || +a.at - +b.at)
  return {
    header: ["Event", "Event date", "First name", "Last name", "Email", "RSVP at", "Source"],
    rows: rows.map(r => [r.event.title, r.event.date.toISOString().slice(0, 10), ...personCells(r.user), r.at.toISOString(), r.source]),
  }
}


export const REVIEWER_SCORES_HEADER = ["OutClass ID", "Computing ID", "First name", "Last name", "Round", "Reviewer", "Submitted", "Overall score", "Reviewer email"] as const

/**
 * Written reviews, one row per submitted review: the reviewer and their overall score. Exactly what the
 * applicant drawer shows of other reviewers (owner decision, Dec 23): no category breakdown (shown only
 * for one's own review) and no notes (never shown). Same people and rules as interview results:
 * interview leadership (an interview office) only, which on screen is who sees other reviewers' scores
 * (lib/application-review-visibility.ts). A member who owes their own review in an applicant's current
 * round sees only their own reviews of that applicant; a recused member sees none of that applicant's;
 * no one gets their own application. Blind (anonymous-review) rounds give the anonymous label, reviewer
 * and score only. Interview-round reviews are in Interview results, not here. The reviewer's email comes last, so
 * the sheet uploads back (lib/score-sheet.ts) without counting anyone twice.
 */
export async function reviewerScoresExport(tx: AppTransactionClient, clubId: string, member: Member & InterviewAccess, roundId?: string | null): Promise<ExportTable> {
  if (!interviewCapabilities(member).readClosing) throw new Error("Reviewer scores need interview leadership access")
  const reviews = await tx.evaluation.findMany({
    // Written reviews: reviews in any round that isn't an interview round. (A written review in an
    // identified round is saved through the interview session, so it has an interview record too.)
    // Only the overall score is read: no category breakdown and no notes.
    where: { submittedAt: { not: null }, roundId: roundId ? roundId : { not: null }, stableRound: { clubId, type: { notIn: ["INTERVIEW", "GROUP_INTERVIEW"] } },
      interviewer: { clubId }, application: { clubId, studentId: { not: member.userId }, status: { not: "DRAFTING" } } },
    select: { applicationId: true, roundId: true, interviewerId: true, submittedAt: true, score: true,
      stableRound: { select: { name: true, order: true, anonymousReview: true } },
      interviewer: { select: { user: { select: { email: true, studentProfile: { select: { firstName: true, lastName: true } } } } } },
      application: { select: { roundId: true, round: { select: { anonymousReview: true } }, student: { select: { studentProfile: { select: { firstName: true, lastName: true, computingId: true } } } } } } },
    orderBy: [{ stableRound: { order: "asc" } }, { applicationId: "asc" }, { submittedAt: "asc" }, { id: "asc" }],
  })
  const applicationIds = [...new Set(reviews.map(r => r.applicationId))]
  const [recusals, panels, own] = applicationIds.length ? await Promise.all([
    tx.applicantRecusal.findMany({ where: { applicationId: { in: applicationIds }, memberId: member.id, liftedAt: null }, select: { applicationId: true } }),
    tx.interviewPanelAssignment.findMany({ where: { applicationId: { in: applicationIds }, memberId: member.id, revokedAt: null }, select: { applicationId: true, roundId: true } }),
    tx.evaluation.findMany({ where: { applicationId: { in: applicationIds }, interviewerId: member.id, submittedAt: { not: null } }, select: { applicationId: true, roundId: true } }),
  ]) : [[], [], []]
  const recused = new Set(recusals.map(r => r.applicationId))
  const key = (applicationId: string, round: string | null) => `${applicationId}:${round}`
  const assigned = new Set(panels.map(a => key(a.applicationId, a.roundId))), submitted = new Set(own.map(e => key(e.applicationId, e.roundId)))
  // As on screen (lib/application-review-visibility.ts): a reader assigned to the applicant's current round who
  // hasn't submitted their own review there sees only their own reviews, from every round.
  const owesReview = (r: (typeof reviews)[number]) => assigned.has(key(r.applicationId, r.application.roundId)) && !submitted.has(key(r.applicationId, r.application.roundId))
  const rows: CsvCell[][] = reviews.filter(r => !recused.has(r.applicationId) && !(r.interviewerId !== member.id && owesReview(r))).map(r => {
    const hidden = !!r.stableRound?.anonymousReview || r.application.round.anonymousReview
    const profile = r.application.student.studentProfile, reviewer = r.interviewer.user.studentProfile
    return [r.applicationId, hidden ? "" : profile?.computingId ?? "", hidden ? anonymousApplicantLabel(r.applicationId) : profile?.firstName ?? "", hidden ? "" : profile?.lastName ?? "",
      r.stableRound?.name ?? "", reviewer ? `${reviewer.firstName} ${reviewer.lastName}` : r.interviewer.user.email,
      hidden || !r.submittedAt ? "" : r.submittedAt.toISOString(), formatScore(r.score), r.interviewer.user.email]
  })
  for (const r of await importedScoreRows(tx, clubId, member, "REVIEW", roundId)) rows.push([...r.cells, r.email])
  return { header: [...REVIEWER_SCORES_HEADER], rows }
}

export const DECISIONS_HEADER = ["OutClass ID", "Computing ID", "First name", "Last name", "Round", "Decision", "Sent", "Sent by", "Decision version", "Formal letter", "Offer", "Phone"] as const
const offerLabels: Record<string, string> = { PENDING: "Waiting for a reply", ACCEPTED: "Accepted", DECLINED: "Declined", REVOKED: "Withdrawn", EXPIRED: "Expired" }

/**
 * Sent decisions: every applicant whose current decision is Accepted, Waitlisted or Rejected. Same
 * people as the decision sheet (decisions.manage with applicants.identify, plus data.export). Sent is
 * when the student's decision notice was created (the marker every send writes, lib/decide.ts
 * decisionEventKey); a decision recorded but still scheduled shows "Not sent yet". Sent by is the
 * actor on that send's own audit row, not whoever finalized the decision. The phone number follows the applicant drawer's offer-call rule
 * (lib/pipeline-detail.ts offerPhone): accepted, identified, not the exporter's own application and
 * not one they're recused from. Blind rounds give the anonymous label only.
 */
export async function decisionsExport(tx: AppTransactionClient, clubId: string, member: Member, roundId?: string | null): Promise<ExportTable> {
  const [apps, rounds] = await Promise.all([
    tx.application.findMany({
      where: { clubId, status: { in: ["ACCEPTED", "WAITLISTED", "REJECTED"] }, decisionVersion: { gt: 0 }, ...(roundId ? { roundId } : {}) },
      select: { ...pipelineSummarySelect, decisionVersion: true, recruitmentOffer: { select: { status: true } },
        student: { select: { ...pipelineSummarySelect.student.select, studentProfile: { select: { ...pipelineSummarySelect.student.select.studentProfile.select, computingId: true, phone: true } } } } },
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
    }),
    tx.pipelineRound.findMany({ where: { clubId }, select: { id: true, name: true } }),
  ])
  const roundName = new Map(rounds.map(round => [round.id, round.name]))
  const ids = apps.map(app => app.id)
  const [notices, letters, recusals] = ids.length ? await Promise.all([
    tx.userNotification.findMany({ where: { clubId, eventKey: { in: apps.map(app => `decision:${app.id}:${app.decisionVersion}`) } }, select: { eventKey: true, createdAt: true } }),
    tx.decisionLetter.findMany({ where: { clubId, applicationId: { in: ids } }, select: { id: true, applicationId: true, version: true } }),
    tx.applicantRecusal.findMany({ where: { clubId, memberId: member.id, liftedAt: null, applicationId: { in: ids } }, select: { applicationId: true } }),
  ]) : [[], [], []]
  const sentAt = new Map(notices.map(n => [n.eventKey, n.createdAt]))
  const letter = new Set(letters.map(l => `${l.applicationId}:${l.version}`))
  const recused = new Set(recusals.map(r => r.applicationId))
  // utils/decision-communications.ts writes one audit row per send, on the letter when there is one and otherwise
  // on the application, with the decision version it sent. Only the current version's row names the sender.
  const letterId = new Map(letters.map(l => [`${l.applicationId}:${l.version}`, l.id]))
  const sentTarget = new Map(apps.map(app => [letterId.get(`${app.id}:${app.decisionVersion}`) ?? app.id, app]))
  const sends = apps.length ? await tx.auditLog.findMany({ where: { clubId, action: "recruitment.notification.created", targetId: { in: [...sentTarget.keys()] } },
    select: { targetId: true, details: true, actorId: true } }) : []
  const senderId = new Map<string, string>()
  for (const row of sends) {
    const app = sentTarget.get(row.targetId), details = row.details as { applicationId?: string; version?: number } | null
    if (app && details?.applicationId === app.id && details.version === app.decisionVersion) senderId.set(app.id, row.actorId)
  }
  // Named only when the sender is a member of this club: a decision sent by OutClass support names no one.
  const actors = senderId.size ? await tx.user.findMany({ where: { id: { in: [...new Set(senderId.values())] }, memberships: { some: { clubId } } }, select: { id: true, email: true, studentProfile: { select: { firstName: true, lastName: true } } } }) : []
  const actorName = new Map(actors.map(a => [a.id, a.studentProfile ? `${a.studentProfile.firstName} ${a.studentProfile.lastName}` : a.email]))
  const sender = new Map([...senderId].map(([appId, actorId]) => [appId, actorName.get(actorId) ?? ""]))
  const applicants: ApplicantCells[] = []
  const rows = apps.map(app => ({ app, view: pipelineSummaryProjection(app, member) }))
    .sort((a, b) => compareApplicants(a.view, b.view, "name", false)).map(({ app, view }) => {
      const identified = view.studentId === app.studentId
      const profile = view.student.studentProfile, computingId = identified ? app.student.studentProfile?.computingId ?? "" : ""
      const sent = sentAt.get(`decision:${app.id}:${app.decisionVersion}`)
      const phone = identified && app.status === "ACCEPTED" && app.studentId !== member.userId && !recused.has(app.id)
        && hasPermission(member, "decisions.manage") && validPhone(app.student.studentProfile?.phone) ? formatPhone(app.student.studentProfile?.phone) : ""
      applicants.push(applicantCells(app.id, profile, computingId, view.student.email, roundName.get(app.roundId) ?? "", app.status))
      return [app.id, computingId, profile?.firstName ?? "", profile?.lastName ?? "", roundName.get(app.roundId) ?? "", applicationStatusLabel(app.status),
        sent ? sent.toISOString() : "Not sent yet", identified ? sender.get(app.id) ?? "" : "", app.decisionVersion,
        letter.has(`${app.id}:${app.decisionVersion}`) ? "Yes" : "No",
        app.status === "ACCEPTED" && app.recruitmentOffer ? offerLabels[app.recruitmentOffer.status] ?? "" : "", phone]
    })
  return { header: [...DECISIONS_HEADER], rows, applicants, shared: [1, 2, 3, 4, 5] }
}
