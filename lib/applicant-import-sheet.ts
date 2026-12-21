import { ActionError } from "@/lib/action-result"
import { parseCsvRecords } from "@/lib/csv"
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
  timestamp: "timestamp", submittedat: "timestamp", submissiontime: "timestamp", submitted: "timestamp",
}
const specialKey = (header: string) => header.trim().toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]/g, "")
/** How a header and a question prompt are compared: case, spacing, punctuation and a trailing "*" ignored. */
export const promptKey = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s*\*\s*$/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()

export type SheetQuestion = Pick<ApplicationQuestion, "id" | "prompt" | "type" | "options">
export type ColumnPlan = {
  /** Column index → role. Question columns name the question; "extra" columns are kept as written. */
  columns: ({ kind: Special } | { kind: "question"; questionId: string } | { kind: "extra"; label: string } | { kind: "ignored" })[]
  matched: { questionId: string; prompt: string; header: string }[]
  /** Questions no column matched: the student answers them when claiming. */
  unanswered: { questionId: string; prompt: string }[]
  extraHeaders: string[]
}

/** Reads the sheet and decides what each column is. Refuses a sheet with no way to tell who applied. */
export function planApplicantSheet(text: string, questions: readonly SheetQuestion[]): { plan: ColumnPlan; records: string[][] } {
  const records = parseCsvRecords(text, { maxBytes: APPLICANT_SHEET_MAX_BYTES, maxRows: APPLICANT_SHEET_MAX_ROWS, maxColumns: APPLICANT_SHEET_MAX_COLUMNS,
    tooManyColumns: `The sheet has more than ${APPLICANT_SHEET_MAX_COLUMNS} columns.` })
  const headers = records.shift()
  if (!headers) throw new ActionError("The sheet is empty.")
  if (!records.length) throw new ActionError("The sheet has no rows.")
  const byPrompt = new Map(questions.map(q => [promptKey(q.prompt), q]))
  const used = new Set<string>(), seenSpecial = new Set<Special>()
  const plan: ColumnPlan = { columns: [], matched: [], unanswered: [], extraHeaders: [] }
  headers.forEach(raw => {
    const header = raw.trim()
    const question = byPrompt.get(promptKey(header))
    // A question's own wording wins over a special name: a club may ask "Name of your nominator".
    if (question && !used.has(question.id)) {
      used.add(question.id); plan.columns.push({ kind: "question", questionId: question.id }); plan.matched.push({ questionId: question.id, prompt: question.prompt, header }); return
    }
    const role = special[specialKey(header)]
    if (role && !seenSpecial.has(role)) { seenSpecial.add(role); plan.columns.push({ kind: role }); return }
    if (!header) { plan.columns.push({ kind: "ignored" }); return }
    plan.columns.push({ kind: "extra", label: header.slice(0, 500) }); plan.extraHeaders.push(header)
  })
  if (!seenSpecial.has("email") && !seenSpecial.has("computingId"))
    throw new ActionError("The sheet needs an Email column (in Google Forms, turn on Collect email addresses) or a Computing ID column.")
  plan.unanswered = questions.filter(q => !used.has(q.id)).map(q => ({ questionId: q.id, prompt: q.prompt }))
  return { plan, records }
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

export type ApplicantRowStatus = "READY" | "SKIPPED" | "INVALID_EMAIL" | "DUPLICATE" | "ALREADY_IMPORTED" | "ALREADY_APPLIED"
export const applicantRowLabels: Record<ApplicantRowStatus, string> = {
  READY: "Will be imported", SKIPPED: "Blank row", INVALID_EMAIL: "Can’t be claimed", DUPLICATE: "Listed twice",
  ALREADY_IMPORTED: "Already imported", ALREADY_APPLIED: "Applied in OutClass",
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
  /** Lower-cased emails of students with an open OutClass application to this club. */
  appliedEmails: ReadonlySet<string>
}

const MAX_ANSWER = 30000
/** Google Forms writes "12/1/2026 14:03:22"; anything Date can read without guessing a zone is kept. */
function readTimestamp(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text)
  const iso = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(text)
  // A zone-less time is read as UTC and labelled "as written on the form"; the order of rows is what matters.
  const when = us ? Date.UTC(+us[3], +us[1] - 1, +us[2], +us[4], +us[5], +(us[6] ?? 0)) : iso ? Date.parse(text.length === 10 ? `${text}T00:00:00Z` : text) : NaN
  return Number.isFinite(when) && when > Date.UTC(2000, 0, 1) && when < Date.now() + 86_400_000 ? new Date(when).toISOString() : null
}

export function classifyApplicantSheet(records: readonly string[][], plan: ColumnPlan, questions: readonly SheetQuestion[], ctx: ApplicantSheetContext): ApplicantSheetRow[] {
  const byId = new Map(questions.map(q => [q.id, q]))
  const seen = new Map<string, number>()
  return records.map((values, index) => {
    const rowNumber = index + 2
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
    const row = (status: ApplicantRowStatus, message = ""): ApplicantSheetRow =>
      ({ rowNumber, status, message, email, name: fullName, submittedAt: readTimestamp(stamp), answers, extraAnswers, unconverted })
    if (!email && !answers.length && !extraAnswers.length && !fullName) return row("SKIPPED")
    if (!email) return row("INVALID_EMAIL", "No email or computing ID on this row.")
    if (!SCHOOL_EMAIL.test(email)) return row("INVALID_EMAIL", `Use ${schoolEmailWords}: students sign in to OutClass with their school email.`)
    const first_ = seen.get(email)
    if (first_) return row("DUPLICATE", `Same email as row ${first_}. The first row is used.`)
    seen.set(email, rowNumber)
    if (ctx.appliedEmails.has(email)) return row("ALREADY_APPLIED", "They already applied in OutClass; that application stays.")
    if (ctx.pendingEmails.has(email)) return row("ALREADY_IMPORTED", "Already waiting to be claimed; the earlier import stays.")
    return row("READY", unconverted ? `${unconverted} answer${unconverted === 1 ? "" : "s"} didn’t fit the form (a file or an unknown choice); they’ll answer ${unconverted === 1 ? "it" : "them"} when claiming.` : "")
  })
}

export function applicantSheetSummary(rows: readonly ApplicantSheetRow[]) {
  const count = (...s: ApplicantRowStatus[]) => rows.filter(r => s.includes(r.status)).length
  return { ready: count("READY"), skipped: count("SKIPPED", "DUPLICATE", "ALREADY_IMPORTED", "ALREADY_APPLIED"), problems: count("INVALID_EMAIL") }
}
/** What confirm must find unchanged: the emails it will import, in order (hashed by the action). */
export const applicantSheetPlanKey = (rows: readonly ApplicantSheetRow[]) => JSON.stringify(rows.filter(r => r.status === "READY").map(r => [r.rowNumber, r.email]))
