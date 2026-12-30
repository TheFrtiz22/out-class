import { ActionError } from "@/lib/action-result"
import { parseCsvRecords } from "@/lib/csv"
import { signInNameDiffers } from "@/lib/attendance-sheet"
import { formatScore } from "@/lib/interview-review-summary"

/**
 * Reviewer scores and interview results from a spreadsheet (actions/score-import.ts). A leader picks the round
 * and the sheet's scale; each row names an applicant and a reviewer and gives a score. The columns are the ones
 * the Reviewer scores and Interview results exports write (lib/club-exports.ts), so an exported sheet filled in
 * elsewhere comes back as is. Owner decisions (Dec 29): imported scores count in the round average, labelled
 * imported; the reviewer is matched to a club member by email or computing ID, otherwise kept as written; an
 * interview result keeps its notes; scores are converted to /10 from the picked scale.
 * Pure rules for the action and the tests.
 */
export const SCORE_SHEET_MAX_BYTES = 1024 * 1024
export const SCORE_SHEET_MAX_ROWS = 2000
export const SCORE_SHEET_NOTE_MAX = 10000
/** OutClass's own exports mark imported scores this way (lib/club-exports.ts). */
const EXPORTED_IMPORT = /\(imported\)\s*$/i
/** The name kept with an imported score: as written on the sheet, never an email address. */
export function writtenReviewerName(written: string): string {
  const name = written.replace(EXPORTED_IMPORT, "").trim()
  return (name && !name.includes("@") ? name : "Club member").slice(0, 200)
}
export const SCORE_SCALES = [5, 10, 100] as const
export type ScoreScale = typeof SCORE_SCALES[number]
export type ScoreKind = "REVIEW" | "INTERVIEW"
export const scoreKindForRound = (type: string): ScoreKind => type === "INTERVIEW" || type === "GROUP_INTERVIEW" ? "INTERVIEW" : "REVIEW"

export type ScoreInputRow = {
  rowNumber: number
  outclassId: string; computingId: string; email: string; applicant: string
  reviewer: string; reviewerEmail: string; reviewerComputingId: string
  round: string; score: string
  finalThoughts: string; applicantQuestions: string; notes: string
  /** An email the heading doesn't say whose it is, when another column names the applicant: a form's own "Email
   * Address" is whoever filled it in (unclearEmailUse). */
  unclearEmail: string
  /** The sheet has no reviewer column, so the unclear email has to be the reviewer's. */
  needsReviewer?: true
  /** A plain "Email Address" is all that says who the applicant is (looksLikeReviewersOwnEmail). */
  onlyPlainEmail?: true
}
type Column = Exclude<keyof ScoreInputRow, "rowNumber" | "needsReviewer" | "onlyPlainEmail"> | "firstName" | "lastName"
/** Only a heading's start is read: a cell can hold thousands of characters. */
const key = (header: string) => header.slice(0, 200).toLowerCase().replace(/[’']/g, "").replace(/\(.*\)/g, "").replace(/[^a-z0-9]/g, "")
/** Headings by key. The exports' own headings come first; common variants follow. */
const columns: Record<string, Column> = {
  outclassid: "outclassId", applicationid: "outclassId",
  computingid: "computingId", applicantcomputingid: "computingId", uvaid: "computingId", netid: "computingId",
  email: "email", applicantemail: "email", emailaddress: "email",
  firstname: "firstName", lastname: "lastName", name: "applicant", applicant: "applicant", applicantname: "applicant", fullname: "applicant",
  reviewer: "reviewer", interviewer: "reviewer", reviewername: "reviewer", interviewername: "reviewer", scoredby: "reviewer",
  revieweremail: "reviewerEmail", intervieweremail: "reviewerEmail",
  reviewercomputingid: "reviewerComputingId", interviewercomputingid: "reviewerComputingId",
  round: "round",
  score: "score", overallscore: "score", rating: "score", overall: "score", totalscore: "score",
  finalthoughts: "finalThoughts", applicantsquestions: "applicantQuestions", applicantquestions: "applicantQuestions",
  additionalnotes: "notes", notes: "notes", comments: "notes",
}

/** Other ways people write a heading: "UVA Email", "Applicant’s computing ID", "Panelist", "Final score". A question's opening
 * words and the scale don't matter. */
const PERSON = "(?:applicant|candidate|interviewee|student)s?", REVIEWER = "(?:reviewer|interviewer|panelist|scorer|grader|evaluator)s?"
const ID = "(?:uva|student)?(?:computing|comp|net)id|uvaid", EMAIL = "(?:uva|school|virginia|university)?email(?:address)?"
const loose: readonly [RegExp, Column][] = ([
  [`${PERSON}(?:${ID})|(?:${ID})ofthe${PERSON}|(?:${ID})`, "computingId"], [`${REVIEWER}(?:${ID})|(?:${ID})ofthe${REVIEWER}`, "reviewerComputingId"],
  [`${PERSON}${EMAIL}|${EMAIL}ofthe${PERSON}`, "email"], [`${REVIEWER}${EMAIL}|${EMAIL}ofthe${REVIEWER}`, "reviewerEmail"], [`(?:(?:the|your|my)?${EMAIL})`, "unclearEmail"],
  [`${PERSON}(?:full)?(?:name)?|nameofthe${PERSON}`, "applicant"], [`${REVIEWER}(?:full)?(?:name)?|(?:reviewed|interviewed|graded|evaluated)by|your(?:full)?name`, "reviewer"],
  ["(?:final|overall|total|interview|review|application|applicant|candidate)?(?:score|rating|grade)", "score"],
] as [string, Column][]).map(([pattern, column]) => [new RegExp(`^(?:${pattern})$`), column])
const SCALE = /\(?(?:\bout of|(?<!\d\s*)\/|\b[01]\s*(?:-|–|—|to))\s*(\d+)\b\)?/i
const looseKey = (header: string) => key(header.slice(0, 200).replace(SCALE, "")).replace(/^(?:please)?(?:enter|provide|whatis|whats|whois)?(?:the)?/, "")
const looseColumn = (words: string): Column | null => loose.find(([pattern]) => pattern.test(words))?.[1] ?? null
const NAMES_APPLICANT = new RegExp(PERSON)
const columnNames: Record<Column, string> = {
  outclassId: "OutClass ID", computingId: "applicant’s computing ID", email: "applicant’s email", unclearEmail: "email", applicant: "applicant’s name", firstName: "applicant’s first name", lastName: "applicant’s last name",
  reviewer: "reviewer’s name", reviewerEmail: "reviewer’s email", reviewerComputingId: "reviewer’s computing ID", round: "round", score: "score", finalThoughts: "final thoughts", applicantQuestions: "applicant’s questions", notes: "notes",
}
/** Columns forms and OutClass's exports add that say nothing about a score: not worth pointing out as unused. */
const KNOWN_EXTRA = /^(timestamp|submitted|starttime|completiontime)$/
const PLAIN_EMAIL = new Set(["email", "emailaddress"]), PLAIN_ID = new Set(["computingid", "uvaid", "netid"])

/** What each heading is. The headings above come first; a looser one only fills in a kind the sheet has no such heading
 * for, so a sheet they can already read is read the same way. Of two looser ones the first is used, except for the
 * score: which one counts is the leader's to say. Only a heading that names the applicant ("Candidate email") goes
 * before a plain one ("Email Address"), which could be anybody's. */
function headingColumns(headers: readonly string[]): (Column | null)[] {
  const read: (Column | null)[] = headers.map(h => columns[key(h)] ?? null), exact = new Set(read), words = headers.map(looseKey)
  const plainIds = headers.flatMap((h, i) => PLAIN_ID.has(key(h)) ? [i] : []), plain = headers.flatMap((h, i) => PLAIN_EMAIL.has(key(h)) ? [i] : [])
  const taken = (column: Column, except: readonly number[] = []) => read.some((c, i) => c === column && !except.includes(i))
  headers.forEach((_, i) => {
    const column = read[i] ? null : looseColumn(words[i]), named = NAMES_APPLICANT.test(words[i])
    if (column === "email") { if (!taken("email", plain)) read[i] = column }
    else if (column === "computingId" && named) { if (!taken("computingId", plainIds)) { for (const j of plainIds) read[j] = null; read[i] = column } }
    else if (column && !exact.has(column) && (column === "score" || column === "unclearEmail" || !read.includes(column))) read[i] = column
  })
  // An email the heading doesn't say whose it is: "Email Address", which forms add themselves, or "UVA Email", which
  // somebody asked for. Either is the applicant's when nothing else names them, but "Your email" is whoever filled in
  // the form. When something does name them, only the rows can tell (unclearEmailUse), unless another column has the
  // reviewer's.
  const asked = headers.flatMap((_, i) => read[i] === "unclearEmail" ? [i] : [])
  for (const i of asked) read[i] = null
  if (plain.length > 1) return read
  const applicantEmail = taken("email", plain), reviewerKnown = taken("reviewerEmail") || taken("reviewerComputingId")
  const others = asked.filter(i => !/^(your|my)/.test(words[i]))
  if (plain.length && others.length === 1) {
    if (!applicantEmail) read[others[0]] = "email"
    read[plain[0]] = reviewerKnown ? null : "unclearEmail"
    return read
  }
  const named = applicantEmail || taken("outclassId") || taken("computingId"), only = plain[0] ?? (named ? asked[0] : others[0])
  if (only !== undefined) read[only] = !named ? "email" : !reviewerKnown ? "unclearEmail" : applicantEmail ? null : "email"
  return read
}
const quoted = (headers: readonly string[]) => headers.map(h => `“${h.length > 40 ? `${h.slice(0, 40)}…` : h}”`).join(", ")
/** A title or date may sit above the headings; they must start within this many lines. */
const HEADING_ROWS = 10
const identifies = (c: Column | null) => c === "outclassId" || c === "computingId" || c === "email"

export type ScoreSheet = {
  rows: ScoreInputRow[]
  /** Headings nothing was read from, so the leader notices a column that should have counted. */
  unused: string[]
  /** The heading of the email that could be the applicant's or the reviewer's, if there is one. */
  unclearEmail: string | null
  /** The heading of the only thing that says who the applicant is, when it is a plain "Email Address". */
  onlyEmail: string | null
  /** Headings only interview results have ("Interviewer", "Final thoughts"), to notice a sheet going into a
   * written-review round, where its notes are left out. */
  interviewHeadings: string[]
}
/** Reads the sheet. Names are shown back for checking, never used to match an applicant. */
export function readScoreSheet(text: string): ScoreSheet {
  const records = parseCsvRecords(text, { maxBytes: SCORE_SHEET_MAX_BYTES, maxRows: SCORE_SHEET_MAX_ROWS, maxColumns: 40,
    tooManyColumns: "The sheet has too many columns. Keep the applicant, reviewer, score and notes columns.",
    longCells: { max: SCORE_SHEET_NOTE_MAX, message: row => `Row ${row} has a cell longer than ${SCORE_SHEET_NOTE_MAX.toLocaleString("en-US")} characters. Shorten it and upload again.` } })
  if (!records.length) throw new ActionError("The sheet is empty.")
  const top = records.slice(0, HEADING_ROWS).map(headingColumns), at = Math.max(0, top.findIndex(c => c.includes("score") && c.some(identifies)))
  const headers = records[at].map(h => h.trim()), header = top[at], seen = headers.filter(Boolean)
  const missing = (message: string) => new ActionError(/^[^,]*[;\t]/.test(headers[0]) && headers.length === 1
    ? "The sheet’s columns aren’t separated by commas. Save it as comma-separated values (in Google Sheets: File › Download › Comma-separated values), then upload it again."
    : `${message}${seen.length ? ` Its headings are ${quoted(seen.slice(0, 8))}${seen.length > 8 ? ` and ${seen.length - 8} more` : ""}.` : ""}`)
  for (const column of new Set(header)) {
    const same = column ? headers.filter((_, i) => header[i] === column) : []
    if (same.length > 1) throw new ActionError(`The sheet has the same column twice: ${quoted(same.slice(0, 2)).replace(", ", " and ")} are both the ${columnNames[column!]}. Keep one of each.`)
  }
  if (!header.some(identifies)) throw missing("The sheet needs an OutClass ID, Computing ID or Email column for the applicant.")
  const onlyId = header.flatMap((c, i) => identifies(c) ? [i] : []), onlyEmail = onlyId.length === 1 && PLAIN_EMAIL.has(key(headers[onlyId[0]])) ? headers[onlyId[0]] : null
  const noReviewer = !header.includes("reviewer") && !header.includes("reviewerEmail") && !header.includes("reviewerComputingId")
  if (noReviewer && !header.includes("unclearEmail")) throw missing(`${NEEDS_REVIEWER}${onlyEmail && header.includes("applicant") ? ` If “${onlyEmail}” is the reviewer’s own, add a column with each applicant’s computing ID or email: names alone aren’t matched.` : ""}`)
  if (!header.includes("score")) throw missing("The sheet needs a Score column.")
  if (records.length < at + 2) throw new ActionError("The sheet has no rows.")
  // "Score out of 5" says what a plain number under it is out of, unless it says more than that or the numbers disagree.
  const scoreAt = header.indexOf("score"), scales = [...headers[scoreAt].slice(0, 200).matchAll(new RegExp(SCALE, "gi"))].map(m => Number(m[1]))
  const headingScale = scales.length === 1 && !records.slice(at + 1).some(r => Number(r[scoreAt]) > scales[0]) ? SCORE_SCALES.find(s => s === scales[0]) : undefined
  const rows = records.slice(at + 1).map((values, index) => {
    const row: ScoreInputRow = { rowNumber: at + index + 2, outclassId: "", computingId: "", email: "", applicant: "", reviewer: "", reviewerEmail: "", reviewerComputingId: "", round: "", score: "", finalThoughts: "", applicantQuestions: "", notes: "", unclearEmail: "", ...(noReviewer ? { needsReviewer: true as const } : {}), ...(onlyEmail ? { onlyPlainEmail: true as const } : {}) }
    let first = "", last = ""
    header.forEach((column, i) => {
      const value = (values[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "")
      if (column === "firstName") first = value
      else if (column === "lastName") last = value
      else if (column) row[column] = value
    })
    if (!row.applicant) row.applicant = [first, last].filter(Boolean).join(" ")
    if (headingScale && /^\d+(\.\d+)?$/.test(row.score)) row.score = `${row.score}/${headingScale}`
    // An email typed under Computing ID is read as what it is.
    if (row.computingId.includes("@") && !row.email) [row.computingId, row.email] = ["", row.computingId]
    if (row.reviewerComputingId.includes("@") && !row.reviewerEmail) [row.reviewerComputingId, row.reviewerEmail] = ["", row.reviewerComputingId]
    return row
  })
  return { rows, unused: headers.filter((h, i) => h && !header[i] && !KNOWN_EXTRA.test(key(h))), unclearEmail: headers[header.indexOf("unclearEmail")] ?? null, onlyEmail,
    interviewHeadings: headers.filter((h, i) => header[i] && (header[i] === "finalThoughts" || header[i] === "applicantQuestions" || /interview/i.test(h))) }
}
const NEEDS_REVIEWER = "The sheet needs a Reviewer (or Interviewer) column saying who gave each score."
export const parseScoreSheet = (text: string): ScoreInputRow[] => readScoreSheet(text).rows

/** What a score written "4/5" says it is out of; null when the cell doesn't say. */
export function writtenScale(text: string): number | null {
  const match = text.match(/\/\s*(\d+(?:\.\d+)?)\s*$/)
  return match ? Number(match[1]) : null
}
/** A number on the sheet's scale, converted to /10. Null when it isn't a plain number 0..scale, says it is out of
 * something else ("4/5" on a sheet read as out of 10), or lands outside 1–10. */
export function convertScore(text: string, scale: ScoreScale): { original: number; score: number } | null {
  if ((writtenScale(text) ?? scale) !== scale) return null
  const cleaned = text.replace(/\s*\/\s*\d+(\.\d+)?\s*$/, "").replace(/%$/, "").trim()
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null
  const original = Number(cleaned)
  if (!Number.isFinite(original) || original < 0 || original > scale) return null
  const score = Math.round(original * 10 / scale * 10000) / 10000
  return score >= 1 && score <= 10 ? { original, score } : null
}

export type ScoreRowStatus = "READY" | "SKIPPED" | "NOT_FOUND" | "NOT_IN_ROUND" | "WRONG_ROUND" | "BAD_SCORE" | "DUPLICATE" | "ALREADY_IMPORTED" | "ALREADY_REVIEWED" | "NO_REVIEWER" | "EARLIER_SEASON" | "ASK_REVIEWER" | "CHECK_SCALE" | "CHANGED" | "REPLACE"
export const scoreStatusLabels: Record<ScoreRowStatus, string> = {
  READY: "Will be added", SKIPPED: "Blank row", NOT_FOUND: "Applicant not found", NOT_IN_ROUND: "Not in this round", WRONG_ROUND: "Another round",
  BAD_SCORE: "Score can’t be read", DUPLICATE: "Listed twice", ALREADY_IMPORTED: "Already imported", ALREADY_REVIEWED: "Reviewed in OutClass", NO_REVIEWER: "No reviewer", EARLIER_SEASON: "Earlier season", ASK_REVIEWER: "Who is this?", CHECK_SCALE: "Check the scale first",
  CHANGED: "Score changed", REPLACE: "Will be replaced",
}
export type ScoreApplicant = {
  applicationId: string; inRound: boolean
  /** The same person's applications from different seasons share this. */
  personId?: string
  /** Their only application here is from an archived season: reached by its OutClass ID, never by email or computing ID. */
  earlierSeason?: boolean
  /** The account's name, for signInNameDiffers only; null when either round hides names. It never leaves the server. */
  name?: { first: string; last: string } | null
}
type PersonApplication = { id: string; status: string; submittedAt: Date | null; recruitmentCycle: { archivedAt: Date | null } | null }
/** Sorts one person's applications so the current one comes first: this season before an archived one, open before
 * rejected (a student may apply again after a rejection), then the newest. An email or computing ID means that one. */
export const currentApplicationFirst = (a: PersonApplication, b: PersonApplication) =>
  +!!a.recruitmentCycle?.archivedAt - +!!b.recruitmentCycle?.archivedAt || +(a.status === "REJECTED") - +(b.status === "REJECTED")
  || (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0) || (a.id < b.id ? -1 : 1)
/** A score already imported for this round, to tell a corrected one from the same one again. */
export type EarlierScore = { id: string; score: number; reviewerKey: string; reviewerMemberId: string | null; finalThoughts: string | null; applicantQuestions: string | null; notes: string | null }
export type ScoreReviewer = { memberId: string; name?: string }
export type ScoreMember = { memberId: string; first: string; last: string }
/** Who the leader says a reviewer written by name only is: a member's ID, or null for someone else. By reviewerNameKey. */
export type ReviewerAnswers = ReadonlyMap<string, string | null>
/** How two written names are compared: case and spacing don't matter. */
export const reviewerNameKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 190)
/** Members a reviewer written by name only could be: the same full name, a nickname with the same last name, "Ravi",
 * "Ravi S." or "Shah, Ravi". Somebody with exactly that name is offered alone. Only a question for the leader, never a match by itself: an outside reviewer can share a name. */
export function likelyMembers(written: string, members: readonly ScoreMember[]): ScoreMember[] {
  const words = written.split(/[^\p{L}\p{M}'’]+/u).filter(Boolean)
  if (written.includes("@") || !words.some(word => word.length > 1) || words.length > 8) return []
  const exact = members.filter(m => reviewerNameKey(`${m.first} ${m.last}`) === reviewerNameKey(written))
  return exact.length ? exact : members.filter(m => (m.first || m.last) && !signInNameDiffers(written, m))
}
/** A computing ID has a digit; a name doesn't. One typed under Reviewer is read as what it is when a member has it. */
const typedComputingId = (reviewer: string) => /^[a-z]+\d[a-z0-9]*$/i.test(reviewer.trim()) ? reviewer.trim().toLowerCase() : null
export type ScoreContext = {
  roundName: string
  scale: ScoreScale
  kind: ScoreKind
  /** Blind rounds match by OutClass ID only, so an upload never ties an anonymous applicant to a name. */
  blind: boolean
  byOutclassId: ReadonlyMap<string, ScoreApplicant>
  byComputingId: ReadonlyMap<string, ScoreApplicant>
  byEmail: ReadonlyMap<string, ScoreApplicant>
  reviewerByEmail: ReadonlyMap<string, ScoreReviewer>
  reviewerByComputingId: ReadonlyMap<string, ScoreReviewer>
  /** Member IDs by reviewerNameKey, to notice a member written by name only. */
  membersByName?: ReadonlyMap<string, readonly string[]>
  /** The club's members, to ask about a reviewer written by name only (likelyMembers). */
  members?: readonly ScoreMember[]
  answers?: ReviewerAnswers
  /** `${applicationId}:${reviewerKey}` already imported for this round. */
  imported: ReadonlySet<string>
  /** The imported scores themselves, by the same key. */
  earlier?: ReadonlyMap<string, EarlierScore>
  /** The leader chose to replace earlier scores that differ from the sheet's. */
  replace?: boolean
  /** `${applicationId}:${memberId}` with a submitted OutClass review in this round. */
  reviewed: ReadonlySet<string>
}
/** A row as the server classifies it. Only `ScoreSheetRow` (no IDs or note text) goes to the browser. */
export type ScorePreviewRow = {
  rowNumber: number; status: ScoreRowStatus; message: string
  applicant: string; reviewer: string; reviewerMatched: boolean
  original: number | null; score: number | null; hasNotes: boolean
  /** The score this reviewer has now, on a row whose score or notes differ from it. */
  earlierScore: number | null
  /** The imported score this row replaces. Never sent to the browser. */
  replaces: string | null
  /** The applicant's name on the sheet doesn't fit the person its ID or email found. */
  checkName: boolean
  /** This reviewer could be a club member, but the row has no email or computing ID to match them by and the leader
   * hasn't said. Not added until they do. */
  checkReviewer: boolean
  /** Whom to offer for this reviewer; empty when there is nothing to ask. Member IDs: never sent to the browser. */
  couldBe: readonly string[]
  /** The Reviewer cell held a computing ID: never kept as the reviewer's name. */
  reviewerById: boolean
  applicationId: string | null; reviewerMemberId: string | null; reviewerKey: string | null
  finalThoughts: string | null; applicantQuestions: string | null; notes: string | null
}
export type ScoreSheetRow = Omit<ScorePreviewRow, "couldBe" | "reviewerById" | "replaces" | "applicationId" | "reviewerMemberId" | "reviewerKey" | "finalThoughts" | "applicantQuestions" | "notes">
export const scoreSheetRows = (rows: readonly ScorePreviewRow[]): ScoreSheetRow[] =>
  rows.map(({ couldBe: _c, reviewerById: _b, replaces: _r, applicationId: _a, reviewerMemberId: _m, reviewerKey: _k, finalThoughts: _f, applicantQuestions: _q, notes: _n, ...row }) => row)

const clean = (text: string) => text.trim() || null

/** Whose the email is when its heading doesn't say (ScoreInputRow.unclearEmail), from the whole sheet: the applicant's if
 * any row shows it is theirs, if it finds applicants who aren't members, or if nobody's is a member's; the reviewer's if
 * they are members' and fit the names under Reviewer; neither's if they don't fit, as when one person typed up
 * everyone's scores. In a blind round every one has to be a member's: comparing them with applicants could give one away. */
export function unclearEmailUse(rows: readonly ScoreInputRow[], ctx: Pick<ScoreContext, "blind" | "byOutclassId" | "byComputingId" | "byEmail" | "reviewerByEmail" | "members">): "applicant" | "reviewer" | "neither" | null {
  const filled = rows.filter(r => r.unclearEmail)
  if (!filled.length) return null
  const person = (a: ScoreApplicant | undefined) => a && (a.personId ?? a.applicationId), isMember = (r: ScoreInputRow) => ctx.reviewerByEmail.has(r.unclearEmail.toLowerCase())
  if (ctx.blind ? !filled.every(isMember) : filled.some(r => {
    const theirs = person(ctx.byEmail.get(r.unclearEmail.toLowerCase()))
    return theirs && (!isMember(r) || [ctx.byOutclassId.get(r.outclassId.toLowerCase()), ctx.byComputingId.get(r.computingId.toLowerCase()), ctx.byEmail.get(r.email.toLowerCase())].some(a => person(a) === theirs))
  }) || !filled.some(isMember)) return "applicant"
  return filled.some(r => isMember(r) && r.reviewer && signInNameDiffers(r.reviewer, memberOf(r.unclearEmail, ctx))) ? "neither" : "reviewer"
}
const memberOf = (email: string, ctx: Pick<ScoreContext, "reviewerByEmail" | "members">) => ctx.members?.find(m => m.memberId === ctx.reviewerByEmail.get(email.toLowerCase())?.memberId)
/** A plain "Email Address" is all the sheet says about the applicant, but every one is a member's and none fits the
 * applicant's name beside it: most likely a form's own column, saying which reviewer filled it in. Those scores would go
 * to the reviewers' own applications, so none is added. */
export const looksLikeReviewersOwnEmail = (rows: readonly ScoreInputRow[], ctx: Pick<ScoreContext, "blind" | "byEmail" | "reviewerByEmail">): boolean => {
  const filled = rows.filter(r => r.email)
  return !ctx.blind && filled.length > 0 && filled.every(r => {
    const applicant = ctx.byEmail.get(r.email.toLowerCase())
    return r.onlyPlainEmail && ctx.reviewerByEmail.has(r.email.toLowerCase()) && !(applicant && r.applicant && !signInNameDiffers(r.applicant, applicant.name))
  })
}
function withEmailUse(rows: readonly ScoreInputRow[], ctx: ScoreContext): readonly ScoreInputRow[] {
  const use = unclearEmailUse(rows, ctx), known = (email: string) => ctx.byEmail.has(email.toLowerCase())
  if (use !== "reviewer" && rows.some(r => r.needsReviewer)) throw new ActionError(NEEDS_REVIEWER)
  // With no reviewer column, a "Name" that is always that member's is the reviewer's too, not the applicant's.
  const ownName = use === "reviewer" && rows.every(r => r.needsReviewer && (!r.applicant || !!memberOf(r.unclearEmail, ctx) && !signInNameDiffers(r.applicant, memberOf(r.unclearEmail, ctx))))
  if (use === "reviewer") return rows.map(r => ({ ...r, reviewerEmail: r.unclearEmail, ...(ownName ? { reviewer: r.applicant, applicant: "" } : {}) }))
  return use === "applicant" ? rows.map(r => ({ ...r, email: r.email && (known(r.email) || !known(r.unclearEmail)) ? r.email : r.unclearEmail })) : rows
}
/** What the sheet would change about a score already imported: the score itself, or a note it gives differently. An
 * empty note cell changes nothing. Exports round to two decimals, so that much isn't a change. */
const scoreChange = (before: EarlierScore, score: number, notes: Pick<EarlierScore, "finalThoughts" | "applicantQuestions" | "notes">): "score" | "notes" | null =>
  Math.abs(before.score - score) > 0.0051 ? "score"
    : (["finalThoughts", "applicantQuestions", "notes"] as const).some(k => notes[k] && notes[k] !== before[k]) ? "notes" : null

export function classifyScoreSheet(sheet: readonly ScoreInputRow[], ctx: ScoreContext): ScorePreviewRow[] {
  const rows = withEmailUse(sheet, ctx), reviewersOwn = looksLikeReviewersOwnEmail(rows, ctx)
  const seen = new Map<string, number>()
  return rows.map(row => {
    const applicant = row.applicant || row.outclassId || row.computingId || row.email || `Row ${row.rowNumber}`
    const reviewer = row.reviewer || row.reviewerEmail || row.reviewerComputingId
    const interview = ctx.kind === "INTERVIEW"
    const notes = interview ? { finalThoughts: clean(row.finalThoughts), applicantQuestions: clean(row.applicantQuestions), notes: clean(row.notes) } : { finalThoughts: null, applicantQuestions: null, notes: null }
    const base = { rowNumber: row.rowNumber, applicant, reviewer, reviewerMatched: false, original: null as number | null, score: null as number | null, checkName: false, checkReviewer: false, couldBe: [] as readonly string[], reviewerById: false,
      hasNotes: !!(notes.finalThoughts || notes.applicantQuestions || notes.notes), earlierScore: null as number | null, replaces: null as string | null, applicationId: null as string | null, reviewerMemberId: null as string | null, reviewerKey: null as string | null, ...notes }
    const out = (status: ScoreRowStatus, message: string, extra: Partial<ScorePreviewRow> = {}): ScorePreviewRow => ({ ...base, status, message, ...extra })
    const ids = [row.outclassId, row.computingId, row.email].filter(Boolean)
    if (!ids.length && !row.score && !reviewer) return out("SKIPPED", "")
    if (row.round && row.round.trim().toLowerCase() !== ctx.roundName.trim().toLowerCase()) return out("WRONG_ROUND", `This row is for “${row.round}”. Upload it for that round.`)
    if (reviewersOwn && ids.length) return out("NOT_FOUND", "This email looks like the reviewer’s own. Add the applicant’s computing ID or email in another column.")
    // Applicant: OutClass ID, then computing ID, then email; never by name. Blind rounds: OutClass ID only.
    const byId = row.outclassId ? ctx.byOutclassId.get(row.outclassId.trim().toLowerCase()) : undefined
    const byComputing = !ctx.blind && row.computingId ? ctx.byComputingId.get(row.computingId.toLowerCase()) : undefined
    const byEmail = !ctx.blind && row.email ? ctx.byEmail.get(row.email.toLowerCase()) : undefined
    const found = [byId, byComputing, byEmail].filter(Boolean) as ScoreApplicant[]
    if (new Set(found.map(f => f.personId ?? f.applicationId)).size > 1) return out("NOT_FOUND", "The IDs on this row belong to different applicants. Check this row.")
    const app = found[0]
    if (!app) return out("NOT_FOUND", ctx.blind && !row.outclassId ? "This round is blind: use the OutClass ID from the Reviewer scores export." : "No application in this club has this OutClass ID, computing ID or email.")
    if (app.earlierSeason && !byId) return out("EARLIER_SEASON", "This person’s application here is from an earlier season. To add a score to it anyway, use its OutClass ID.")
    if (!app.inRound) return out("NOT_IN_ROUND", "This applicant hasn’t reached this round.", { applicationId: app.applicationId })
    const checkName = !ctx.blind && signInNameDiffers(row.applicant, app.name), nameNote = checkName ? `Check this row. The name doesn’t match the applicant with this ${byId ? "OutClass ID" : byComputing ? "computing ID" : "email"}.` : ""
    /** A corrected score: offered beside the earlier one, and replacing it only when the leader chooses that. */
    const corrected = (before: EarlierScore, change: "score" | "notes", scored: Partial<ScorePreviewRow>) => {
      const was = change === "score" ? `score, ${formatScore(before.score)} / 10` : "notes; the score is the same"
      return out(ctx.replace ? "REPLACE" : "CHANGED", [nameNote, ctx.replace ? `Replaces this reviewer’s earlier ${was}.` : `This reviewer’s earlier ${was}, ${change === "score" ? "stays" : "and both stay"} unless you replace it above the list.`].filter(Boolean).join(" "),
        { ...scored, checkName, earlierScore: before.score, replaces: before.id, ...(interview ? { finalThoughts: notes.finalThoughts ?? before.finalThoughts, applicantQuestions: notes.applicantQuestions ?? before.applicantQuestions, notes: notes.notes ?? before.notes } : {}) })
    }
    if (EXPORTED_IMPORT.test(row.reviewer)) {
      // An export corrected and uploaded again: the earlier score is the one it was exported from.
      // Exports give a member's email; without one the score was kept as written.
      const byMail = row.reviewerEmail ? ctx.reviewerByEmail.get(row.reviewerEmail.toLowerCase())?.memberId : undefined
      const before = ctx.earlier?.get(`${app.applicationId}:${byMail ? `member:${byMail}` : `name:${reviewerNameKey(row.reviewer.replace(EXPORTED_IMPORT, ""))}`}`)
      const converted = convertScore(row.score, ctx.scale), change = before && converted ? scoreChange(before, converted.score, notes) : null
      if (!before || !change) return out("ALREADY_IMPORTED", "An OutClass export marks this score as already imported. To add it again, take “(imported)” off the name.", { applicationId: app.applicationId })
      const { reviewerKey, reviewerMemberId } = before, pair = `${app.applicationId}:${reviewerKey}`, first = seen.get(pair)
      const scored = { applicationId: app.applicationId, reviewerKey, reviewerMemberId, reviewerMatched: !!reviewerMemberId, original: converted!.original, score: converted!.score }
      if (first) return out("DUPLICATE", `Same applicant and reviewer as row ${first}.`, scored)
      seen.set(pair, row.rowNumber)
      if (reviewerMemberId && ctx.reviewed.has(`${app.applicationId}:${reviewerMemberId}`)) return out("ALREADY_REVIEWED", "This member already reviewed this applicant in OutClass; their own review counts.", scored)
      return corrected(before, change, scored)
    }
    // Reviewer: a club member by email or computing ID, or the one the leader says a name is; otherwise the name as written.
    const typedId = row.reviewerEmail || row.reviewerComputingId ? null : typedComputingId(row.reviewer), byTypedId = typedId ? ctx.reviewerByComputingId.get(typedId) : undefined
    const matched = byTypedId ?? (row.reviewerEmail ? ctx.reviewerByEmail.get(row.reviewerEmail.toLowerCase()) : undefined) ?? (row.reviewerComputingId ? ctx.reviewerByComputingId.get(row.reviewerComputingId.toLowerCase()) : undefined)
      ?? (row.reviewer.includes("@") ? ctx.reviewerByEmail.get(row.reviewer.toLowerCase()) : undefined)
    const couldBe = matched ? [] : likelyMembers(row.reviewer, ctx.members ?? []), writtenKey = reviewerNameKey(row.reviewer)
    const given = couldBe.length ? ctx.answers?.get(writtenKey) : undefined, picked = given ? couldBe.find(m => m.memberId === given) : undefined
    // An answer that no longer fits (that member left) is asked again.
    const someoneElse = given === null, unanswered = couldBe.length > 0 && !someoneElse && !picked
    const member: ScoreReviewer | undefined = matched ?? (picked ? { memberId: picked.memberId, name: `${picked.first} ${picked.last}`.trim() } : undefined)
    if (!member && !row.reviewer.trim()) return out("NO_REVIEWER", "Add who gave this score.", { applicationId: app.applicationId })
    // An email that isn't a member's is not kept: the score keeps a name only (a member's account can be deleted later).
    if (!member && row.reviewer.includes("@")) return out("NO_REVIEWER", "That email isn’t a club member’s. Write the reviewer’s name instead.", { applicationId: app.applicationId })
    const reviewerKey = member ? `member:${member.memberId}` : `name:${writtenKey}`
    const who = { applicationId: app.applicationId, reviewerMemberId: member?.memberId ?? null, reviewerKey, reviewerMatched: !!member, reviewerById: !!byTypedId, couldBe: couldBe.map(m => m.memberId) }
    const converted = convertScore(row.score, ctx.scale)
    const outOf = writtenScale(row.score)
    if (!converted && outOf !== null && outOf !== ctx.scale) return out("BAD_SCORE", `“${row.score}” is out of ${outOf}, but the sheet is set to out of ${ctx.scale}. Change what the sheet scores out of, or fix this score.`, who)
    if (!converted) return out("BAD_SCORE", row.score ? `“${row.score}” isn’t a score out of ${ctx.scale} that comes to 1–10 out of 10.` : "Add a score.", who)
    const scored = { ...who, original: converted.original, score: converted.score }
    // One reviewer, however this sheet or an earlier one wrote them: by email on one row, by name only on another.
    const named = member || someoneElse ? [] : ctx.membersByName?.get(writtenKey) ?? []
    const sameName = named.length === 1 ? named[0] : null
    // Two members can share a name: matched by email or computing ID they stay two reviewers. So do a member and the
    // outside reviewer the leader says shares their name.
    const ownName = member?.name && (ctx.membersByName?.get(reviewerNameKey(member.name)) ?? []).length < 2 && ctx.answers?.get(reviewerNameKey(member.name)) !== null ? reviewerNameKey(member.name) : null
    const pairs = [reviewerKey, ...(ownName ? [`name:${ownName}`] : []), ...(picked && writtenKey !== ownName ? [`name:${writtenKey}`] : []), ...(sameName ? [`member:${sameName}`] : [])].map(key => `${app.applicationId}:${key}`)
    const first = pairs.map(pair => seen.get(pair)).find(Boolean)
    if (first) return out("DUPLICATE", `Same applicant and reviewer as row ${first}.`, scored)
    for (const pair of pairs) seen.set(pair, row.rowNumber)
    if (sameName && ctx.reviewed.has(`${app.applicationId}:${sameName}`)) return out("ALREADY_REVIEWED", "A member with this name already reviewed this applicant in OutClass; their own review counts. If this is someone else, write their name differently.", scored)
    if (member && ctx.reviewed.has(`${app.applicationId}:${member.memberId}`)) return out("ALREADY_REVIEWED", "This member already reviewed this applicant in OutClass; their own review counts.", scored)
    const clash = pairs.filter(pair => ctx.imported.has(pair))
    if (clash.length) {
      // Only a score kept under the same reviewer is offered for replacing: one kept by name could be an outside
      // reviewer's who shares a member's name, so that one is the leader's to remove.
      const before = clash.length === 1 ? ctx.earlier?.get(clash[0]) : undefined, change = before ? scoreChange(before, converted.score, notes) : null
      if (!before || !change || !(clash[0] === pairs[0] || unanswered)) return out("ALREADY_IMPORTED", before && !change ? "The same score from this reviewer is already in OutClass."
        : "A score from this reviewer was already imported for this applicant. To change it, remove the old one on the applicant’s review screen first.", scored)
      if (!unanswered) return corrected(before, change, scored)
    }
    // Added as written, this score would count beside the member's own review; matched by a guess, it could drop a real
    // outside reviewer's. So the leader says who it is.
    if (unanswered) return out("ASK_REVIEWER", "This could be a club member. Say who it is above the list, then check the sheet again.", { ...scored, checkName, checkReviewer: true })
    return out("READY", [
      nameNote,
      picked ? `Counts as ${member!.name}’s score.` : member ? "" : "Not matched to a member: the name is kept as written.",
    ].filter(Boolean).join(" "), { ...scored, checkName })
  })
}

export type ReviewerQuestion = { name: string; key: string; couldBe: readonly string[]; rows: number[] }
/** One question per name on the sheet, answered or not, in the sheet's order. A name with no row left to add asks nothing. */
export function reviewerQuestions(rows: readonly ScorePreviewRow[], answers: ReviewerAnswers = new Map()): ReviewerQuestion[] {
  const byKey = new Map<string, ReviewerQuestion>()
  for (const row of rows) {
    const key = reviewerNameKey(row.reviewer)
    if (!row.couldBe.length || !(row.checkReviewer || answers.has(key))) continue
    const known = byKey.get(key)
    if (known) known.rows.push(row.rowNumber)
    else byKey.set(key, { name: row.reviewer, key, couldBe: row.couldBe, rows: [row.rowNumber] })
  }
  return [...byKey.values()]
}

export function scoreSheetSummary(rows: readonly ScorePreviewRow[]) {
  const count = (...statuses: ScoreRowStatus[]) => rows.filter(r => statuses.includes(r.status)).length
  const originals = rows.flatMap(r => r.original === null ? [] : [r.original])
  return { ready: count("READY"), unmatched: rows.filter(r => r.status === "READY" && !r.reviewerMatched).length, already: count("ALREADY_IMPORTED", "ALREADY_REVIEWED"),
    skipped: count("SKIPPED"), problems: count("NOT_FOUND", "NOT_IN_ROUND", "WRONG_ROUND", "BAD_SCORE", "DUPLICATE", "NO_REVIEWER", "EARLIER_SEASON"),
    checkNames: rows.filter(r => r.checkName).length, checkReviewers: rows.filter(r => r.checkReviewer).length,
    highest: originals.length ? Math.max(...originals) : null }
}
/** Rows with a plain number above the picked scale, whatever else is wrong with them. A score that says what it is out of
 * ("8/10") is explained on its own row instead. */
export const rowsAboveScale = (rows: readonly ScoreInputRow[], scale: ScoreScale): number[] =>
  rows.filter(r => { const text = r.score.replace(/%$/, "").trim(); return /^\d+(\.\d+)?$/.test(text) && Number(text) > scale }).map(r => r.rowNumber)
/** A sheet with scores above the picked scale was probably scored out of something else, and then its lower scores
 * would come out too high. None is ready to add, or to replace an earlier score, until the leader changes the scale or says it is right. */
export const holdForScale = (preview: readonly ScorePreviewRow[], aboveScale: readonly number[]): ScorePreviewRow[] =>
  preview.map(r => aboveScale.length && ["READY", "CHANGED", "REPLACE"].includes(r.status) ? { ...r, status: "CHECK_SCALE", message: "Nothing is added until you say what the sheet scores out of." } : r)
/** A sheet read as out of 10 with nothing above 5 was probably scored out of 5. */
export const looksOutOfFive = (scale: ScoreScale, highest: number | null) => scale === 10 && highest !== null && highest <= 5
/** What approve must find unchanged: exactly what it will add, notes included (hashed by the action before it reaches the browser). */
export const scoreSheetPlanKey = (rows: readonly ScorePreviewRow[]) =>
  JSON.stringify(rows.filter(r => r.status === "READY" || r.status === "REPLACE").map(r => [r.rowNumber, r.applicationId, r.reviewerKey, r.reviewerMemberId, r.score, r.finalThoughts, r.applicantQuestions, r.notes, r.replaces, r.earlierScore]))
