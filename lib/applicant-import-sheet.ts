import { ActionError } from "@/lib/action-result"
import { parseCsvRecords } from "@/lib/csv"
import { applicationAvailability } from "@/lib/club-settings"
import { formatDateTime } from "@/lib/time-format"
import { encodeSelections, type ApplicationQuestion } from "@/lib/student-applications"

/**
 * Applicants from another form (Google Forms, Typeform…): the club downloads the responses as CSV and
 * uploads them. Each row becomes an ImportedApplication waiting for the student to claim it
 * (actions/applicant-import.ts). Columns are matched to the club's questions by their wording; columns
 * that match no question are kept and shown as "Also on their form". Pure rules shared by the actions,
 * the upload screen and the tests.
 */
export const APPLICANT_SHEET_MAX_BYTES = 1024 * 1024
export const APPLICANT_SHEET_MAX_ROWS = 1000
export const APPLICANT_SHEET_MAX_COLUMNS = 120
/** Same limits as an additional observation, which the note becomes when the student claims. */
export { DECISION_NOTE_MAX_WORDS as IMPORT_NOTE_MAX_WORDS, DECISION_NOTE_MAX_CHARS as IMPORT_NOTE_MAX_CHARS } from "@/lib/decision-sheet"
export const IMPORT_NOTE_CONTEXT = "Imported application"
/** The reviewer note an import's score and note become when the student claims it. The prefix's words
 * count toward the observation's limit, so a note may use IMPORT_NOTE_WORDS (DECISION_NOTE_MAX_WORDS
 * less the prefix) and the carried note always fits. */
export const importedNoteBody = (score: number | null, note: string | null) => [score !== null ? `Score before claim: ${score}/10.` : "", note ?? ""].filter(Boolean).join(" ")
export const IMPORT_SCORE_PREFIX_WORDS = 4
export const IMPORT_NOTE_WORDS = 50 - IMPORT_SCORE_PREFIX_WORDS
/** Room for the prefix inside the observation's 3000-character limit. */
export const IMPORT_NOTE_CHARS = 3000 - 30

/** OutClass sign-in uses the school's own email, so only those emails can ever be claimed. UVA is the
 * only school at launch; a second school adds its domain here (as lib/onboarding-schemas.ts does). */
const SCHOOL_EMAIL = /^[a-z0-9]+(?:[._+-][a-z0-9]+)*@virginia\.edu$/
export const schoolEmailWords = "an @virginia.edu email"

type Special = "email" | "computingId" | "name" | "firstName" | "lastName" | "timestamp"
const special: Record<string, Special> = {
  email: "email", emailaddress: "email", uvaemail: "email", schoolemail: "email", virginiaemail: "email",
  computingid: "computingId", uvaid: "computingId", netid: "computingId",
  name: "name", fullname: "name", yourname: "name",
  firstname: "firstName", lastname: "lastName",
  timestamp: "timestamp", submittedat: "timestamp", submissiontime: "timestamp", submitted: "timestamp", submitdate: "timestamp", completiontime: "timestamp",
}
const specialKey = (header: string) => header.trim().toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]/g, "")
/** How a header and a question prompt are compared: case, spacing, punctuation and a trailing "*" ignored. */
export const promptKey = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s*\*\s*$/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()

export type SheetQuestion = Pick<ApplicationQuestion, "id" | "prompt" | "type" | "options">
/** What a leader can use a column for: a detail about the applicant, a question, kept as written, or left out. */
export type ColumnUse = Special | "extra" | "ignored" | `question:${string}`
const specialUses: readonly Special[] = ["email", "computingId", "name", "firstName", "lastName", "timestamp"]
export const applicantDetailLabels: Record<Special, string> = {
  email: "School email", computingId: "Computing ID", name: "Full name", firstName: "First name", lastName: "Last name", timestamp: "When they applied",
}
export type ColumnPlan = {
  /** Column index → role. Question columns name the question; "extra" columns are kept as written. */
  columns: ({ kind: Special } | { kind: "question"; questionId: string } | { kind: "extra"; label: string } | { kind: "ignored" })[]
  matched: { questionId: string; prompt: string; header: string }[]
  /** Questions no column matched: the student answers them when claiming. */
  unanswered: { questionId: string; prompt: string }[]
  extraHeaders: string[]
  /** Each column's use, as the leader sees and can change it. */
  uses: ColumnUse[]
  /** No column says who applied: the leader has to choose one. */
  needsEmail: boolean
  /** Another column with more school emails: the leader is asked whether it is the applicant's own. */
  emailHint: string | null
}

/** Longest answer kept from another form (about 5,000 words); a longer one is refused with its row. */
export const APPLICANT_SHEET_MAX_ANSWER = 30000
export type ApplicantSheet = { headers: string[]; records: string[][] }

/** Reads the file. The upload screen and the actions share it, so both refuse the same sheets. */
export function readApplicantSheet(text: string): ApplicantSheet {
  const records = parseCsvRecords(text, { maxBytes: APPLICANT_SHEET_MAX_BYTES, maxRows: APPLICANT_SHEET_MAX_ROWS, maxColumns: APPLICANT_SHEET_MAX_COLUMNS,
    tooManyColumns: `The sheet has more than ${APPLICANT_SHEET_MAX_COLUMNS} columns.`,
    longCells: { max: APPLICANT_SHEET_MAX_ANSWER, message: row => `Row ${row} has an answer longer than ${APPLICANT_SHEET_MAX_ANSWER.toLocaleString("en-US")} characters. Shorten it in the sheet, then upload the sheet again.` } })
  const headers = records.shift()
  if (!headers) throw new ActionError("The sheet is empty.")
  if (!records.length) throw new ActionError("The sheet has no rows.")
  return { headers, records }
}

/** A heading that asks for the applicant's own email: "Email Address", "What is your UVA email?". */
const ownEmail = (header: string) => special[specialKey(header)] === "email" ||
  /^(please)?(enter|provide|whatis|whats)?(your|my)?(uva|school|virginia|university|student)?email(address)?$/.test(specialKey(header))

/** The column that says who applied: of the headings that ask for the applicant's own email, the one with
 * the most school emails (Google Forms' own "Email Address" is often a personal account). A computing ID
 * is used instead when none has any. Any other column with more school emails could be someone else's (a
 * reference, a roommate), and whoever holds that email could read the application, so it is only named in
 * `hint` for the leader to choose. */
function emailColumn({ headers, records }: ApplicantSheet, taken: ReadonlySet<number>): { index: number; hint: number | null } {
  const count = (i: number) => records.filter(r => SCHOOL_EMAIL.test((r[i] ?? "").trim().toLowerCase())).length
  const free = headers.map((_, i) => i).filter(i => !taken.has(i))
  const own = free.filter(i => ownEmail(headers[i])).sort((a, b) => count(b) - count(a) || a - b)
  const index = own[0] ?? -1, best = own.length ? count(index) : 0
  if (!best && free.some(i => special[specialKey(headers[i])] === "computingId")) return { index: -1, hint: null }
  const other = free.filter(i => !own.includes(i)).sort((a, b) => count(b) - count(a) || a - b)[0]
  const hint = other !== undefined && count(other) > best && count(other) * 2 >= records.length ? other : null
  return { index: !best && hint !== null ? -1 : index, hint }
}

/** Decides what each column is, by its heading or as the leader chose (`uses`, one per column). */
export function matchApplicantColumns(sheet: ApplicantSheet, questions: readonly SheetQuestion[], uses?: readonly string[]): ColumnPlan {
  const { headers } = sheet
  const byPrompt = new Map(questions.map(q => [promptKey(q.prompt), q])), byId = new Map(questions.map(q => [q.id, q]))
  const plan: ColumnPlan = { columns: [], uses: [], matched: [], unanswered: [], extraHeaders: [], needsEmail: false, emailHint: null }
  if (uses) {
    if (uses.length !== headers.length) throw new ActionError("The sheet's columns changed. Upload the sheet again.")
    plan.uses = uses.map(use => {
      if (use.startsWith("question:") ? byId.has(use.slice(9)) : use === "extra" || use === "ignored" || specialUses.includes(use as Special)) return use as ColumnUse
      throw new ActionError("Your form's questions changed. Upload the sheet again.")
    })
    const once = plan.uses.filter(use => use !== "extra" && use !== "ignored")
    if (new Set(once).size !== once.length) throw new ActionError("Use each question, and each detail about the applicant, for one column only.")
  } else {
    // A question's own wording wins over a special name: a club may ask "Name of your nominator".
    const used = new Set<string>()
    const matched = headers.map(header => { const q = byPrompt.get(promptKey(header)); if (!q || used.has(q.id)) return null; used.add(q.id); return q.id })
    const email = emailColumn(sheet, new Set(matched.flatMap((q, i) => q ? [i] : [])))
    plan.emailHint = email.hint === null ? null : headers[email.hint].trim() || `Column ${email.hint + 1}`
    const seen = new Set<Special>(["email"])
    plan.uses = headers.map((header, i): ColumnUse => {
      if (matched[i]) return `question:${matched[i]}`
      if (i === email.index) return "email"
      const role = special[specialKey(header)]
      if (role && !seen.has(role)) { seen.add(role); return role }
      return header.trim() ? "extra" : "ignored"
    })
  }
  plan.uses.forEach((use, i) => {
    const header = headers[i].trim()
    if (use.startsWith("question:")) {
      const question = byId.get(use.slice(9))!
      plan.columns.push({ kind: "question", questionId: question.id }); plan.matched.push({ questionId: question.id, prompt: question.prompt, header })
    } else if (use === "extra") {
      const label = header || `Column ${i + 1}`
      plan.columns.push({ kind: "extra", label: label.slice(0, 500) }); plan.extraHeaders.push(label)
    } else plan.columns.push({ kind: use as Special | "ignored" })
  })
  plan.needsEmail = !plan.uses.includes("email") && !plan.uses.includes("computingId")
  plan.unanswered = questions.filter(q => !plan.uses.includes(`question:${q.id}`)).map(q => ({ questionId: q.id, prompt: q.prompt }))
  return plan
}
export const NEEDS_EMAIL_COLUMN = "The sheet needs an Email column (in Google Forms, turn on Collect email addresses) or a Computing ID column."

/** Reads the sheet and decides what each column is. Refuses a sheet with no way to tell who applied. */
export function planApplicantSheet(text: string, questions: readonly SheetQuestion[], uses?: readonly string[]): { plan: ColumnPlan; records: string[][] } {
  const sheet = readApplicantSheet(text), plan = matchApplicantColumns(sheet, questions, uses)
  if (plan.needsEmail) throw new ActionError(NEEDS_EMAIL_COLUMN)
  return { plan, records: sheet.records }
}

/** One answer as the club's form stores it, or null when it can't be (kept as written instead). */
export function convertAnswer(question: SheetQuestion, raw: string): string | null {
  const text = raw.replace(/\r\n?/g, "\n").trim()
  if (!text) return ""
  // Files live in OutClass storage; a link to someone's Drive is shown, and they upload on claiming.
  if (question.type === "FILE_UPLOAD") return null
  const options = question.options ?? []
  const pick = (value: string) => options.find(o => o === value) ?? options.find(o => promptKey(o) === promptKey(value)) ?? null
  if (question.type === "MULTIPLE_CHOICE") return options.length ? pick(text) : text
  if (question.type === "MULTI_SELECT") {
    // Google Forms joins checkboxes with ", "; an option that itself contains ", " is matched whole first.
    const chosen: string[] = []
    let rest = text
    for (const option of [...options].sort((a, b) => b.length - a.length)) {
      const at = rest.toLowerCase().indexOf(option.toLowerCase())
      if (at >= 0 && (at === 0 || rest.slice(at - 2, at) === ", ") && (at + option.length === rest.length || rest.slice(at + option.length, at + option.length + 2) === ", ")) {
        chosen.push(option); rest = (rest.slice(0, at) + "\u0000".repeat(option.length) + rest.slice(at + option.length))
      }
    }
    if (rest.split(", ").some(part => part.replace(/\u0000/g, "").trim())) return null
    return encodeSelections(options.filter(o => chosen.includes(o)))
  }
  return text
}

export type ApplicantRowStatus = "READY" | "SKIPPED" | "INVALID_EMAIL" | "DUPLICATE" | "ALREADY_IMPORTED" | "ALREADY_APPLIED" | "ALREADY_REJECTED"
export const applicantRowLabels: Record<ApplicantRowStatus, string> = {
  READY: "Will be imported", SKIPPED: "Blank row", INVALID_EMAIL: "Can’t be claimed", DUPLICATE: "Listed twice",
  ALREADY_IMPORTED: "Already imported", ALREADY_APPLIED: "Applied in OutClass", ALREADY_REJECTED: "Already rejected",
}
export type ImportedAnswer = { questionId: string; response: string }
export type ExtraAnswer = { label: string; response: string }
export type ApplicantSheetRow = {
  rowNumber: number; status: ApplicantRowStatus; message: string
  email: string; name: string; submittedAt: string | null
  answers: ImportedAnswer[]; extraAnswers: ExtraAnswer[]
  /** Answers kept as written because they don't fit the question (shown to the student to re-answer). */
  unconverted: number
}
export type ApplicantSheetContext = {
  /** Lower-cased emails already waiting in this club. */
  pendingEmails: ReadonlySet<string>
  /** When each waiting response was sent on the other form, to notice a newer one. */
  pendingSubmitted?: ReadonlyMap<string, string | null>
  /** Lower-cased emails of students with an open OutClass application to this club. */
  appliedEmails: ReadonlySet<string>
  /** Lower-cased emails of students this club rejected, who can't apply again until its next cycle. */
  rejectedEmails?: ReadonlySet<string>
}

const MAX_ANSWER = APPLICANT_SHEET_MAX_ANSWER
/** Hours from UTC for the zones forms write after a time; another zone is read as if it were UTC. */
const ZONE_HOURS: Record<string, number> = { EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7 }
/** Google Sheets writes "12/1/2026 14:03:22", Google Forms' own download "2026/12/01 2:03:22 PM EST" and Microsoft
 * Forms "12/1/26 14:03:22"; anything Date can read without guessing a zone is kept. */
function readTimestamp(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  const slashed = /^(?:(\d{4})\/(\d{1,2})\/(\d{1,2})|(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2}))[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?: ?([AP])M)?(?: ([A-Z]{2,5}))?$/i.exec(text)
  const iso = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(text)
  let when = NaN
  if (slashed) {
    const [, y1, m1, d1, m2, d2, y2, hour, minute, second, half, zone] = slashed
    const year = +(y1 ?? (y2.length === 2 ? `20${y2}` : y2)), month = +(m1 ?? m2), day = +(d1 ?? d2)
    const hours = half ? +hour % 12 + (half.toUpperCase() === "P" ? 12 : 0) : +hour
    // A zone-less time is read as UTC and labelled "as written on the form"; the order of rows is what matters.
    const read = Date.UTC(year, month - 1, day, hours, +minute, +(second ?? 0))
    // No 13th month or 31st of June: that's another way of writing dates, so the time is unknown.
    if (new Date(read).getUTCMonth() === month - 1 && hours < 24) when = read - (ZONE_HOURS[zone?.toUpperCase() ?? ""] ?? 0) * 3_600_000
  } else if (iso) when = Date.parse(text.length === 10 ? `${text}T00:00:00Z` : text)
  return Number.isFinite(when) && when > Date.UTC(2000, 0, 1) && when < Date.now() + 86_400_000 ? new Date(when).toISOString() : null
}

/** Of one person's responses, the one they meant: the newest by the form's own time. Unless every one has a time, it
 * is the last on the sheet, since forms add new responses at the bottom. */
function newestResponse<T extends { submittedAt: string | null }>(responses: readonly T[]): { row: T; byTime: boolean } {
  const byTime = responses.every(r => r.submittedAt)
  return { byTime, row: responses.reduce((best, next) => byTime && next.submittedAt! < best.submittedAt! ? best : next) }
}

export function classifyApplicantSheet(records: readonly string[][], plan: ColumnPlan, questions: readonly SheetQuestion[], ctx: ApplicantSheetContext): ApplicantSheetRow[] {
  const byId = new Map(questions.map(q => [q.id, q]))
  const read = records.map((values, index) => {
    let email = "", computingId = "", name = "", first = "", last = "", stamp = "", unconverted = 0
    const answers: ImportedAnswer[] = [], extraAnswers: ExtraAnswer[] = []
    plan.columns.forEach((column, i) => {
      const value = (values[i] ?? "").replace(/^'(?=[=+\-@])/, "")
      switch (column.kind) {
        case "email": email = value.trim().toLowerCase(); break
        case "computingId": computingId = value.trim().toLowerCase(); break
        case "name": name = value.trim(); break
        case "firstName": first = value.trim(); break
        case "lastName": last = value.trim(); break
        case "timestamp": stamp = value; break
        case "extra": if (value.trim()) extraAnswers.push({ label: column.label, response: value.trim().slice(0, MAX_ANSWER) }); break
        case "question": {
          const question = byId.get(column.questionId)!
          const converted = convertAnswer(question, value.slice(0, MAX_ANSWER))
          if (converted === null) { unconverted++; extraAnswers.push({ label: question.prompt.slice(0, 500), response: value.trim().slice(0, MAX_ANSWER) }) }
          else if (converted) answers.push({ questionId: question.id, response: converted })
        }
      }
    })
    if (!email && computingId) email = `${computingId}@virginia.edu`
    const fullName = (name || [first, last].filter(Boolean).join(" ")).slice(0, 200)
    return { rowNumber: index + 2, email, name: fullName, submittedAt: readTimestamp(stamp), answers, extraAnswers, unconverted }
  })
  // Someone who sent the form again usually corrected something, so their newest response is the one used.
  const responses = new Map<string, typeof read>()
  for (const r of read) if (SCHOOL_EMAIL.test(r.email)) responses.set(r.email, [...(responses.get(r.email) ?? []), r])
  return read.map(r => {
    const { email, answers, extraAnswers, unconverted } = r
    const row = (status: ApplicantRowStatus, message = ""): ApplicantSheetRow => ({ ...r, status, message })
    if (!email && !answers.length && !extraAnswers.length && !r.name) return row("SKIPPED")
    if (!email) return row("INVALID_EMAIL", "No email or computing ID on this row.")
    if (!SCHOOL_EMAIL.test(email)) return row("INVALID_EMAIL", `Use ${schoolEmailWords}: students sign in to OutClass with their school email.`)
    const same = responses.get(email)!, used = newestResponse(same)
    if (used.row !== r) return row("DUPLICATE", `Same email as row ${used.row.rowNumber}, which ${used.byTime ? "is newer" : "comes later on the sheet"}, so that one is used.`)
    if (ctx.appliedEmails.has(email)) return row("ALREADY_APPLIED", "They already applied in OutClass; that application stays.")
    if (ctx.rejectedEmails?.has(email)) return row("ALREADY_REJECTED", "Your club already rejected them. They can’t apply again until your next recruitment cycle, so they aren’t imported or emailed.")
    const waiting = ctx.pendingSubmitted?.get(email)
    if (ctx.pendingEmails.has(email)) return row("ALREADY_IMPORTED", waiting && r.submittedAt && r.submittedAt > waiting
      ? "An earlier response is already waiting to be claimed, and it stays. To use this newer one, withdraw that one in Imported applicants, then upload this sheet again."
      : "Already waiting to be claimed; the earlier import stays.")
    return row("READY", [
      same.length > 1 ? `The ${used.byTime ? "newest" : "last"} of ${same.length} responses from this email.` : "",
      unconverted ? `${unconverted} answer${unconverted === 1 ? "" : "s"} didn’t fit the form (a file or an unknown choice); they’ll answer ${unconverted === 1 ? "it" : "them"} when claiming.` : "",
    ].filter(Boolean).join(" "))
  })
}

export function applicantSheetSummary(rows: readonly ApplicantSheetRow[]) {
  const count = (...s: ApplicantRowStatus[]) => rows.filter(r => s.includes(r.status)).length
  return { ready: count("READY"), skipped: count("SKIPPED", "DUPLICATE", "ALREADY_IMPORTED", "ALREADY_APPLIED", "ALREADY_REJECTED"), problems: count("INVALID_EMAIL") }
}
/**
 * Why a student who claims now couldn't submit, or null while applications are open. Imported applicants
 * follow the club's own opening and deadline (actions/applications.ts), like everyone else.
 */
export function closedApplicationsWarning(club: { applicationOpen: boolean; applicationDeadline: Date | string | null }, timeZone: string, now = new Date()): string | null {
  if (applicationAvailability(club, now)) return null
  const passed = !!club.applicationDeadline && new Date(club.applicationDeadline) <= now
  if (!club.applicationOpen && passed) return "Your club’s applications are closed and the deadline has passed. Imported applicants can check their answers, but can’t submit until you reopen applications and extend the deadline."
  if (!club.applicationOpen) return "Your club’s applications are closed. Imported applicants can check their answers, but can’t submit until you reopen applications."
  return `Your application deadline was ${formatDateTime(club.applicationDeadline!, timeZone, { zone: "short" })}. Imported applicants can check their answers, but can’t submit unless you extend it.`
}
/** What confirm must find unchanged: the emails it will import, in order (hashed by the action). */
export const applicantSheetPlanKey = (rows: readonly ApplicantSheetRow[]) => JSON.stringify(rows.filter(r => r.status === "READY").map(r => [r.rowNumber, r.email]))
