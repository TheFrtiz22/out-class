"use server"
import { claimImportedApplications } from "@/utils/imported-application-claim"
import { hasConfirmedUniversityEmail } from "@/utils/verified-email-policy"
import type { Prisma } from "@prisma/client"
import { ownPanelAssignments } from "@/utils/official-panel-schedule"

import { assertClubNotSuspended, assertClubOperational } from "@/lib/club-suspension";
import { activeRecruitmentCycle, applicationRecency, currentApplication, reapplicationUnavailable } from "@/lib/recruitment-cycle";
import { publicMeetingVisibility, schoolPublicMeetingVisibility } from "@/lib/campus-events";
import { resolveAccountSchool, resolveViewerSchool } from "@/utils/school-scope";

import { applicationAvailability } from "@/lib/club-settings"
import { meetsTestRequirement } from "@/lib/test-scores"
import { ALUMNI_REFUSALS, ALUMNI_REFUSED, isAlumniProfile } from "@/lib/graduation"
import { TRANSACTION_CONFLICT_MESSAGE, WRITE_TIMEOUT_MESSAGE } from "@/lib/write-contention"
import { activeMemberWhere, hasPermission, type ClubAccess } from "@/lib/permissions"
import { prisma, type AppTransactionClient } from "@/utils/prisma"
import { StatementTimeoutError, applicationStatementEnabled, runApplicationStatement, type ApplicationStatementInput } from "@/utils/application-statement"
import { requireAuth } from "@/utils/auth"
import { createHash } from "node:crypto"
import { applicationFormVersion } from "@/lib/application-form-version"
import { ANSWER_TOO_LONG_MESSAGE, APPLICATIONS_CLOSED_MESSAGE, APPLICATION_ALREADY_SUBMITTED_MESSAGE, FORM_CHANGED_CODE, FORM_CHANGED_MESSAGE, MAX_ANSWER_CHARACTERS, applicationInputSchema, applicationAnswersKey, answerErrors, normalizeApplicationAttachments, assertApplicationAttachmentOwnership } from "@/lib/student-applications"
import type { z } from "zod"
import { boundedParse } from "@/lib/bounded-input"
import { ActionError, actionResult } from "@/lib/action-result"
import { PHONE_REQUIRED_MESSAGE, validPhone } from "@/lib/phone"
import { applicationReceipt } from "@/lib/application-receipt"

/**
 * The save contract's compare token: the saved answers' key itself (the web form), or
 * `sha256:` and the key's SHA-256 in hex (the mobile app), which keeps a long draft's
 * request small enough to send.
 */
function answersKeyMatches(key: string, expected: string) {
  if (expected.startsWith("sha256:")) return expected.slice(7).toLowerCase() === createHash("sha256").update(key, "utf8").digest("hex")
  return key === expected
}

const OTHER_SCHOOL_APPLICATION_MESSAGE = "This club isn't open to students at your school."

/** An over-long answer is the one schema failure a student can cause by typing, so it gets its own message. */
function answersWithinLimit(input: unknown) {
  const answers = (input as { answers?: unknown } | null)?.answers
  return !Array.isArray(answers) || answers.every(answer => typeof (answer as { response?: unknown } | null)?.response !== "string" || (answer as { response: string }).response.length <= MAX_ANSWER_CHARACTERS)
}

/** Exact stored form of a set of answers, empty responses included (unlike applicationAnswersKey). */
function storedAnswersKey(answers: { questionId: string; response: string }[]) {
  return JSON.stringify(answers.map(a => [a.questionId, a.response]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
}

type ApplicationInput = z.infer<typeof applicationInputSchema>
type ApplicationReader = Pick<AppTransactionClient, "studentProfile" | "club" | "applicationQuestion" | "pipelineRound" | "application" | "applicationAnswer" | "recruitmentCycle">

/**
 * Everything a save reads and checks, in the order a student sees refusals. The interactive path
 * runs it under the club and student locks; the one-statement path runs it before them, and
 * public.outclass_save_application re-checks under those locks every input it used
 * (utils/application-statement.ts), handing back to the interactive path when one changed.
 */
async function prepareApplication(db: ApplicationReader, userId: string, schoolId: string, parsed: ApplicationInput, submit: boolean, now: Date) {
  // One profile read serves both the alumni gate and, on submit, the profile checks.
  const profile = submit ? await db.studentProfile.findUnique({ where: { userId } }) : null
  const graduation = submit ? profile : await db.studentProfile.findUnique({ where: { userId }, select: { graduatedAt: true } })
  // Alumni keep their history but cannot apply: no new drafts, edits or submissions (lib/graduation.ts).
  if (isAlumniProfile(graduation)) throw new ActionError(ALUMNI_REFUSALS.apply, ALUMNI_REFUSED)
  const configuration = await db.club.findUnique({ where: { id: parsed.clubId }, select: { schoolId: true, applicationOpen: true, applicationDeadline: true, testRequirement: true } })
  if (configuration && configuration.schoolId !== schoolId) throw new ActionError(OTHER_SCHOOL_APPLICATION_MESSAGE)
  if (!configuration || submit && !applicationAvailability(configuration, now)) throw new ActionError(APPLICATIONS_CLOSED_MESSAGE)
  if (submit) {
    if (!profile) throw new ActionError("You must complete your unified profile before applying.")
    if (!validPhone(profile.phone)) throw new ActionError(PHONE_REQUIRED_MESSAGE)
    if (!meetsTestRequirement(configuration.testRequirement, profile)) throw new ActionError("Update your profile to meet this club's SAT/ACT requirement before submitting.")
  }
  // In the form's own order: a follow-up is visible only after its parent (lib/student-applications.ts visibleQuestionIds).
  const questions = await db.applicationQuestion.findMany({ where: { clubId: parsed.clubId, archivedAt: null }, orderBy: [{ order: "asc" }, { id: "asc" }] })
  // The form the student's screen showed must still be the club's form: an answer typed under one
  // wording is never stored under another. Checked before the answers, which may name a question
  // that was replaced since. A save that names no version (older clients) is checked as before.
  const formVersion = applicationFormVersion(questions)
  if (parsed.formVersion !== undefined && parsed.formVersion !== formVersion) throw new ActionError(FORM_CHANGED_MESSAGE, FORM_CHANGED_CODE)
  // Normalized into a local, so a retried attempt starts from the student's own input.
  const answers = normalizeApplicationAttachments(questions, parsed.answers)
  assertApplicationAttachmentOwnership(questions, answers, userId)
  const errors = answerErrors(questions, answers, submit)
  if (Object.keys(errors).length) throw new ActionError(Object.values(errors)[0])
  const firstRound = await db.pipelineRound.findFirst({
    where: { clubId: parsed.clubId, archivedAt: null },
    orderBy: { order: "asc" },
  })
  if (!firstRound) throw new ActionError("This club has not set up their application pipeline yet.")
  const existing = await currentApplication(db, userId, parsed.clubId)
  // Submissions join the club's single active recruitment cycle; a new
  // application after a rejection is only allowed in a different cycle.
  const activeCycle = submit || !existing ? await activeRecruitmentCycle(db, parsed.clubId) : null
  if (!existing) {
    const unavailable = await reapplicationUnavailable(db, userId, parsed.clubId, activeCycle)
    if (unavailable) throw new ActionError(unavailable)
  }
  // The stored answers to the current questions, and whether the draft also keeps answers to
  // questions the club has since replaced (shown in formChanges; a submission removes them).
  const rows = existing && parsed.expectedAnswers !== undefined
    ? await db.applicationAnswer.findMany({ where: { applicationId: existing.id }, select: { questionId: true, response: true, question: { select: { archivedAt: true } } } })
    : null
  const current: { questionId: string; response: string }[] | null = rows && rows.filter(row => !row.question.archivedAt).map(({ questionId, response }) => ({ questionId, response }))
  const keptAnswers = !!rows?.some(row => row.question.archivedAt)
  if (current && parsed.expectedAnswers !== undefined) {
    const key = applicationAnswersKey(current)
    if (!answersKeyMatches(key, parsed.expectedAnswers) && key !== applicationAnswersKey(answers))
      throw new ActionError("This application changed in another tab. Your responses are retained. Reopen it to compare before saving.")
  }
  return { profile, graduation, configuration, questions, formVersion, answers, firstRound, existing, activeCycle, current, keptAnswers }
}

/**
 * The save in one database round trip (utils/application-statement.ts): reads and checks first,
 * outside any transaction, then one statement takes the locks, re-checks and writes. Null when the
 * interactive path must decide instead: an input changed between the read and the locks, or the
 * function is not installed yet (code may deploy before migration 20261130120000).
 */
async function saveInOneStatement(userId: string, schoolId: string, parsed: ApplicationInput, submit: boolean): Promise<{ applicationId: string; answers: { questionId: string; response: string }[]; formVersion: string } | null> {
  const { retryTransactionConflict } = await import("@/utils/club-write-transaction")
  const now = new Date()
  await assertClubNotSuspended(prisma, parsed.clubId)
  const plan = await prepareApplication(prisma, userId, schoolId, parsed, submit, now)
  const { profile, graduation, configuration, existing, activeCycle } = plan
  const input: ApplicationStatementInput = {
    studentId: userId, clubId: parsed.clubId, schoolId, submit, now,
    testRequirement: submit ? configuration.testRequirement : null,
    profile: graduation ? { alumni: false, phone: submit ? profile?.phone ?? null : null, sat: submit ? profile?.satScore ?? null : null, act: submit ? profile?.actScore ?? null : null } : null,
    questions: plan.questions.map(q => ({ id: q.id, prompt: q.prompt, type: q.type, required: q.required, options: q.options, wordLimit: q.wordLimit, characterLimit: q.characterLimit ?? null, showIf: q.showIf ?? null })),
    roundId: plan.firstRound.id,
    applicationId: existing?.id ?? null,
    checkCycle: submit || !existing,
    cycleId: activeCycle?.id ?? null,
    expectedAnswers: plan.current,
    answers: plan.answers,
    formVersion: plan.formVersion,
  }
  // A deadlock victim was rolled back whole, so one re-run is safe, as on the interactive path.
  const outcome = await retryTransactionConflict(() => runApplicationStatement(prisma, input), { attempts: 2 })
  return outcome.kind === "written" ? { applicationId: outcome.applicationId, answers: plan.answers, formVersion: plan.formVersion } : null
}

async function persistApplication(input: ApplicationInput, submit: boolean) {
  const { clubWriteTransaction, retryTransactionConflict, singleStatementWriteAllowed, isWriteContention, isConnectionPressure, logContentionExhausted, TransactionConflictError } = await import("@/utils/club-write-transaction")
  try {
    // Inside the try: under a surge the session check's own database reads (auth.sessions, the User
    // row) are the first to meet a full pooler (EMAXCONN) or pool wait (P2024). They return the same
    // busy result as the save, so the browser retries (lib/busy-retry.ts) instead of seeing a thrown
    // 500. The maintenance check is not one of them: getSiteNotices fails open (no maintenance) when
    // its read fails. Redirects and every other error are rethrown unchanged below.
    const account = await requireAuth(), { user } = account
    if (!answersWithinLimit(input)) throw new ActionError(ANSWER_TOO_LONG_MESSAGE, "TOO_LONG")
    const parsed = boundedParse(applicationInputSchema, input)
    // The school whose clubs this account may list (utils/school-scope.ts): a student applies only there.
    const school = await resolveAccountSchool(user.id)
    // One round trip when possible; support impersonation keeps the audited interactive transaction.
    const saved = applicationStatementEnabled() && await singleStatementWriteAllowed()
      ? await saveInOneStatement(user.id, school.id, parsed, submit)
      : null
    // The answers this call stored, for the receipt; set by whichever path wrote them.
    let written: { questionId: string; response: string }[] = saved?.answers ?? []
    let writtenVersion: string | null = saved?.formVersion ?? null
    // PostgreSQL rolls a deadlock or serialization victim back whole, so one short jittered
    // re-run is safe: it re-takes the student lock and finds any application a racing tab
    // committed, so it never creates a second one. Timeouts are not retried (see below).
    const applicationId = saved?.applicationId ?? await retryTransactionConflict(() => clubWriteTransaction(async (tx) => {
      // FOR SHARE (not FOR UPDATE) on the club: leader configuration changes,
      // decisions and suspension still serialize against this save, but different
      // students' autosaves no longer queue behind one club-wide lock. The student
      // row lock keeps one student's concurrent tabs ordered for the unique
      // (studentId, clubId) application.
      await assertClubOperational(tx, parsed.clubId)
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`
      // Under both locks: profile, alumni gate, club, answers, round, cycle and the other-tab check.
      const { answers, formVersion, firstRound, existing, activeCycle, current, keptAnswers } = await prepareApplication(tx, user.id, school.id, parsed, submit, new Date())
      written = answers
      writtenVersion = formVersion
      const cycle = submit && !existing?.recruitmentCycleId && activeCycle ? { recruitmentCycleId: activeCycle.id } : {}
      const transition = submit
        ? { status: "SUBMITTED" as const, roundId: firstRound.id, submittedAt: new Date(), formVersion, ...cycle }
        : { status: "DRAFTING" as const, formVersion }
      if (existing) {
        // The status predicate also protects against a save racing with submission.
        const result = await tx.application.updateMany({
          where: { id: existing.id, studentId: user.id, status: "DRAFTING" },
          data: transition,
        })
        if (result.count !== 1)
          throw new ActionError(APPLICATION_ALREADY_SUBMITTED_MESSAGE)
        // A submit right after autosave usually carries exactly the stored rows (ApplicationAnswer
        // has no triggers and nothing references its ids), so the rewrite is skipped then.
        // A draft keeps its answers to questions the club has since replaced, so the student can
        // compare them (formChanges); the submission holds only the answers to the current form.
        if (current && storedAnswersKey(current) === storedAnswersKey(answers) && !(submit && keptAnswers)) return existing.id
        await tx.applicationAnswer.deleteMany({ where: submit ? { applicationId: existing.id } : { applicationId: existing.id, question: { archivedAt: null } } })
        if (answers.length)
          await tx.applicationAnswer.createMany({
            data: answers.map((answer) => ({ ...answer, applicationId: existing.id })),
          })
        return existing.id
      }
      const application = await tx.application.create({
        data: {
          studentId: user.id,
          clubId: parsed.clubId,
          roundId: firstRound.id,
          ...transition,
          answers: { create: answers },
        },
      })
      return application.id
    }), { attempts: 2 })
    // No revalidatePath: every reader of applications (Home, Applications, the club pipeline,
    // the mobile API) is a dynamic per-request read and no unstable_cache entry holds application
    // data. Revalidating would only re-render the calling page inside this response and, with
    // "/" + "layout", expire every shared cache (directory, site notices, launch clubs) app-wide.
    // The receipt is computed from the rows this call wrote (or found already equal), so the
    // browser can compare it with the answers on its screen before it reports success.
    // A submission claims the student's imported application to this club, if one waits
    // (utils/imported-application-claim.ts). Never fails the submission: it has already committed.
    // Only for a school email proven by mailbox confirmation, as for invitations; a failure is logged and
    // repaired when the student next opens the import ("Review and submit" claims it then).
    if (submit && account.supabaseUser && hasConfirmedUniversityEmail(account)) await claimImportedApplications(user.id, parsed.clubId, applicationId)
      .catch(error => console.error(JSON.stringify({ event: "applicant-import.claim.failed", clubId: parsed.clubId, applicationId, code: (error as { code?: string })?.code ?? null })))
    return { success: true, applicationId, receipt: await applicationReceipt(applicationId, written, writtenVersion) }
  } catch (error) {
    // Contention is returned with the shared write-contention wording (lib/write-contention.ts),
    // not thrown, so production keeps the message and the draft stays in the form.
    // Lock/statement/transaction timeouts and pool exhaustion are not retried: they signal
    // sustained load, and a P2028 may follow a commit whose outcome is unknown.
    const path = submit ? "applications.submit" : "applications.save"
    if (error instanceof TransactionConflictError) {
      logContentionExhausted(path, error, "conflict")
      throw new ActionError(TRANSACTION_CONFLICT_MESSAGE, "WRITE_CONFLICT")
    }
    // StatementTimeoutError: the role's statement_timeout cancelled the one-statement save (57014).
    if (isWriteContention(error) || isConnectionPressure(error) || error instanceof StatementTimeoutError) {
      logContentionExhausted(path, error, "timeout")
      throw new ActionError(WRITE_TIMEOUT_MESSAGE, "WRITE_TIMEOUT")
    }
    throw error
  }
}

export async function submitApplication(data: z.infer<typeof applicationInputSchema>) {
  return actionResult(() => persistApplication(data, true), "submitApplication")
}
export async function saveApplicationDraft(data: z.infer<typeof applicationInputSchema>) {
  return actionResult(() => persistApplication(data, false), "saveApplicationDraft")
}

const receiptInputSchema = applicationInputSchema.pick({ clubId: true })
/**
 * The receipt of the signed-in student's current application to a club, read from what is stored now:
 * how the form confirms a save or submit whose own answer it never received. Only the caller's own
 * application is read; no application gives null.
 */
export async function getApplicationReceipt(data: z.infer<typeof receiptInputSchema>) {
  return actionResult(async () => {
    const { user } = await requireAuth()
    const { clubId } = boundedParse(receiptInputSchema, data)
    const application = await currentApplication(prisma, user.id, clubId)
    if (!application) return { status: null, receipt: null }
    // A draft's receipt covers the answers to the current form (kept answers to replaced questions
    // are not part of what the form shows); a submission's covers everything it stored.
    const stored = await prisma.applicationAnswer.findMany({
      where: { applicationId: application.id, ...(application.status === "DRAFTING" ? { question: { archivedAt: null } } : {}) },
      select: { questionId: true, response: true },
    })
    return { status: application.status, receipt: await applicationReceipt(application.id, stored, application.formVersion) }
  }, "getApplicationReceipt")
}

export async function getStudentApplications() {
  const { user } = await requireAuth()
  const applications = await prisma.application.findMany({
    where: { studentId: user.id },
    select: {
      id: true,
      clubId: true,
      status: true,
      submittedAt: true,
      formVersion: true,
      recruitmentOffer: { select: { status: true, expiresAt: true } },
      decisionLetters: { orderBy: { version: "desc" }, take: 1, select: { id: true } },
      club: {
        select: {
          applicationOpen: true,
          applicationDeadline: true,
          testRequirement: true,
          name: true,
          logoUrl: true,
          marketing: true,
          color: true,
          pipelineRounds: { where: { archivedAt: null }, select: { id: true, name: true, order: true }, orderBy: { order: "asc" } },
          questions: {
            select: { id: true, prompt: true, type: true, required: true, wordLimit: true, characterLimit: true, options: true, showIf: true, archivedAt: true, replacesId: true, replaces: { select: { id: true, prompt: true } } },
            orderBy: [{ order: "asc" }, { id: "asc" }],
          },
        },
      },
      round: { select: { id: true, name: true, order: true } },
      answers: { select: { questionId: true, response: true } },
      bookings: {
        select: { id: true, roundId: true, slot: { select: { startTime: true, endTime: true, location: true } } },
        orderBy: { slot: { startTime: "asc" } },
      },
    },
    orderBy: applicationRecency,
  })
  return applications.map(app => {
    const active = app.club.questions.filter(q => !q.archivedAt)
    const activeIds = new Set(active.map(q => q.id))
    return {
      ...app,
      // A draft's form holds the answers to the current questions; its kept answers to replaced
      // questions appear in formChanges instead.
      answers: app.status === "DRAFTING" ? app.answers.filter(a => activeIds.has(a.questionId)) : app.answers,
      // A draft saved against another form version lists what changed, so the student compares
      // before saving again; a submitted application keeps the questions it answered.
      formChanges: app.status === "DRAFTING" ? formChanges(app.club.questions, app.answers) : [],
      club: {
        ...app.club,
        formVersion: applicationFormVersion(active),
        questions: app.status === "DRAFTING" ? active : submittedQuestions(app.club.questions, app.answers),
      },
    }
  })
}

/** What a submitted application lists under its responses: each question it answered, with the
 * prompt it was answered under, and the current questions it left blank. A replacement of a question
 * it answered is not listed, because the student never saw it (following replacements in turn). */
function submittedQuestions<Q extends { id: string; archivedAt: Date | null; replacesId: string | null }>(questions: Q[], answers: { questionId: string }[]): Q[] {
  const answered = new Set(answers.map(a => a.questionId))
  const byId = new Map(questions.map(q => [q.id, q]))
  const replacesAnswered = (q: Q) => {
    let previous = q.replacesId ? byId.get(q.replacesId) : undefined
    for (let hops = 0; previous && hops < questions.length; hops++) {
      if (answered.has(previous.id)) return true
      previous = previous.replacesId ? byId.get(previous.replacesId) : undefined
    }
    return false
  }
  return questions.filter(q => answered.has(q.id) || !q.archivedAt && !replacesAnswered(q))
}

export type FormChange = {
  kind: "replaced"
  previous: { questionId: string; prompt: string; response: string }
  current: { questionId: string; prompt: string }
}
/** Each stored answer to a question that was since replaced, with the question that now asks in its
 * place (following replacements in turn: a replacement may itself have been replaced). */
function formChanges(questions: { id: string; prompt: string; archivedAt: Date | null; replacesId: string | null }[], answers: { questionId: string; response: string }[]): FormChange[] {
  const byId = new Map(questions.map(q => [q.id, q]))
  const replacement = new Map(questions.filter(q => q.replacesId).map(q => [q.replacesId as string, q]))
  const changes: FormChange[] = []
  for (const q of questions) {
    const answer = answers.find(a => a.questionId === q.id)
    if (!q.archivedAt || !answer) continue
    let next = replacement.get(q.id)
    for (let hops = 0; next?.archivedAt && hops < questions.length; hops++) next = replacement.get(next.id)
    if (!next || next.archivedAt || !byId.has(next.id)) continue
    changes.push({ kind: "replaced", previous: { questionId: q.id, prompt: q.prompt, response: answer.response }, current: { questionId: next.id, prompt: next.prompt } })
  }
  return changes
}

// The student calendar shows upcoming meetings plus one semester of history.
// Older meetings the student attended still appear through `attendances`.
const STUDENT_CALENDAR_HISTORY_MS = 180 * 24 * 3600000
function studentCalendarWindow() {
  const since = new Date(Date.now() - STUDENT_CALENDAR_HISTORY_MS)
  return { OR: [{ date: { gte: since } }, { endDate: { gte: since } }] }
}

/**
 * The student's own calendar: every meeting of a club they belong to, the public meetings of clubs they
 * applied to, and public events they RSVP'd to or saved. Check-ins come separately through their attendances. Every other
 * public meeting at the school stays on the events board; at 200 clubs that is about 14,000 meetings a Home load.
 */
function studentCalendarMeetings(userId: string, schoolId: string) {
  return { AND: [studentCalendarWindow(), { OR: [
    { club: { members: { some: { userId, ...activeMemberWhere } } } },
    { AND: [schoolPublicMeetingVisibility(schoolId), { OR: [{ club: { applications: { some: { studentId: userId } } } }, { rsvps: { some: { userId } } }, { saves: { some: { userId } } }] }] },
  ] }] } satisfies Prisma.MeetingWhereInput
}

/** Members-only meetings of a club the student helps run are leader work: Calendar keeps them, student Home does not. */
function studentMeeting<M extends { audience: string; club: { name: string; members: ClubAccess[] } }>({ club: { members, ...club }, ...meeting }: M) {
  return { ...meeting, club, forLeaders: meeting.audience !== "RECRUITMENT" && hasPermission(members[0], "meetings.manage") }
}

export async function getStudentDashboardData() {
  const { user } = await requireAuth()
  // Other clubs' public meetings come from the student's own school only.
  const school = await resolveViewerSchool()

  const [applications, attendances, meetings, panelAssignments] = await Promise.all([
prisma.application.findMany({
    where: { studentId: user.id },
    omit: { anonymousReviewText: true },
    include: {
      club: {
        select: { name: true, logoUrl: true, marketing: true, color: true, _count: { select: { questions: true } } },
      },
      round: {
        select: { name: true },
      },
      answers: { select: { questionId: true, response: true } },
      bookings: {
        // Students see when and where; the slot's panel and staffing fields are the club's own.
        select: { id: true, roundId: true, applicationId: true, slotId: true, slot: { select: { id: true, startTime: true, endTime: true, location: true } } },
      },
    },
    orderBy: applicationRecency,
  }),

prisma.eventAttendance.findMany({
    where: { studentId: user.id, event: { OR: [publicMeetingVisibility, { club: { members: { some: { userId: user.id, ...activeMemberWhere } } } }] } },
    include: {
      // Agenda, recap and resources stay on the meeting page; the calendar needs only these.
      event: {
        select: { id: true, clubId: true, title: true, date: true, endDate: true, allDay: true, location: true, description: true, club: { select: { name: true } } },
      },
    },
  }),

prisma.meeting.findMany({ where: studentCalendarMeetings(user.id, school.id), select: { id: true, clubId: true, title: true, date: true, endDate: true, allDay: true, location: true, description: true, audience: true, club: { select: { name: true, members: { where: { userId: user.id, ...activeMemberWhere }, select: { isOwner: true, permissions: true, status: true, alumniSince: true }, take: 1 } } } }, orderBy: { date: "asc" } }),
prisma.$transaction(tx=>ownPanelAssignments(tx,user.id))
  ])
  return { applications: applications.map(dashboardApplication), attendances, meetings: meetings.map(studentMeeting), panelAssignments }
}

/** Home draws each club's logo, so it keeps only the logo settings of the club's public page content. */
function dashboardApplication<A extends { club: { marketing: unknown } }>(app: A): A {
  const { logoBackground, logoOnBrand } = (app.club.marketing ?? {}) as { logoBackground?: unknown; logoOnBrand?: unknown }
  return { ...app, club: { ...app.club, marketing: { logoBackground, logoOnBrand } } }
}
