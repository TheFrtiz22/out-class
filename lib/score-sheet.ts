import { ActionError } from "@/lib/action-result"
import { parseCsvRecords } from "@/lib/csv"
import { signInNameDiffers } from "@/lib/attendance-sheet"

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
/** The name kept with an imported score: as written on the sheet, never an email address. */
export function writtenReviewerName(written: string): string {
  const name = written.trim()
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
}
type Column = Exclude<keyof ScoreInputRow, "rowNumber"> | "firstName" | "lastName"
const key = (header: string) => header.toLowerCase().replace(/[’']/g, "").replace(/\(.*\)/g, "").replace(/[^a-z0-9]/g, "")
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

/** Reads the sheet. Names are shown back for checking, never used to match an applicant. */
export function parseScoreSheet(text: string): ScoreInputRow[] {
  const records = parseCsvRecords(text, { maxBytes: SCORE_SHEET_MAX_BYTES, maxRows: SCORE_SHEET_MAX_ROWS, maxColumns: 40,
    tooManyColumns: "The sheet has too many columns. Keep the applicant, reviewer, score and notes columns.",
    longCells: { max: SCORE_SHEET_NOTE_MAX, message: row => `Row ${row} has a cell longer than ${SCORE_SHEET_NOTE_MAX.toLocaleString("en-US")} characters. Shorten it and upload again.` } })
  if (!records.length) throw new ActionError("The sheet is empty.")
  const header = records[0].map(h => columns[key(h)] ?? null)
  const named = header.filter((c): c is Column => !!c)
  if (new Set(named).size !== named.length) throw new ActionError("The sheet has the same column twice. Keep one of each.")
  if (!header.some(c => c === "outclassId" || c === "computingId" || c === "email")) throw new ActionError("The sheet needs an OutClass ID, Computing ID or Email column for the applicant.")
  if (!header.includes("reviewer") && !header.includes("reviewerEmail") && !header.includes("reviewerComputingId")) throw new ActionError("The sheet needs a Reviewer (or Interviewer) column saying who gave each score.")
  if (!header.includes("score")) throw new ActionError("The sheet needs a Score column.")
  if (records.length < 2) throw new ActionError("The sheet has no rows.")
  return records.slice(1).map((values, index) => {
    const row: ScoreInputRow = { rowNumber: index + 2, outclassId: "", computingId: "", email: "", applicant: "", reviewer: "", reviewerEmail: "", reviewerComputingId: "", round: "", score: "", finalThoughts: "", applicantQuestions: "", notes: "" }
    let first = "", last = ""
    header.forEach((column, i) => {
      const value = (values[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "")
      if (column === "firstName") first = value
      else if (column === "lastName") last = value
      else if (column) row[column] = value
    })
    if (!row.applicant) row.applicant = [first, last].filter(Boolean).join(" ")
    // An email typed under Computing ID is read as what it is.
    if (row.computingId.includes("@") && !row.email) [row.computingId, row.email] = ["", row.computingId]
    if (row.reviewerComputingId.includes("@") && !row.reviewerEmail) [row.reviewerComputingId, row.reviewerEmail] = ["", row.reviewerComputingId]
    return row
  })
}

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

export type ScoreRowStatus = "READY" | "SKIPPED" | "NOT_FOUND" | "NOT_IN_ROUND" | "WRONG_ROUND" | "BAD_SCORE" | "DUPLICATE" | "ALREADY_IMPORTED" | "ALREADY_REVIEWED" | "NO_REVIEWER" | "EARLIER_SEASON" | "ASK_REVIEWER" | "CHECK_SCALE"
export const scoreStatusLabels: Record<ScoreRowStatus, string> = {
  READY: "Will be added", SKIPPED: "Blank row", NOT_FOUND: "Applicant not found", NOT_IN_ROUND: "Not in this round", WRONG_ROUND: "Another round",
  BAD_SCORE: "Score can’t be read", DUPLICATE: "Listed twice", ALREADY_IMPORTED: "Already imported", ALREADY_REVIEWED: "Reviewed in OutClass", NO_REVIEWER: "No reviewer", EARLIER_SEASON: "Earlier season", ASK_REVIEWER: "Who is this?", CHECK_SCALE: "Check the scale first",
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
/** OutClass's own exports mark imported scores this way (lib/club-exports.ts). */
const EXPORTED_IMPORT = /\(imported\)\s*$/i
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
  /** `${applicationId}:${memberId}` with a submitted OutClass review in this round. */
  reviewed: ReadonlySet<string>
}
/** A row as the server classifies it. Only `ScoreSheetRow` (no IDs or note text) goes to the browser. */
export type ScorePreviewRow = {
  rowNumber: number; status: ScoreRowStatus; message: string
  applicant: string; reviewer: string; reviewerMatched: boolean
  original: number | null; score: number | null; hasNotes: boolean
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
export type ScoreSheetRow = Omit<ScorePreviewRow, "couldBe" | "reviewerById" | "applicationId" | "reviewerMemberId" | "reviewerKey" | "finalThoughts" | "applicantQuestions" | "notes">
export const scoreSheetRows = (rows: readonly ScorePreviewRow[]): ScoreSheetRow[] =>
  rows.map(({ couldBe: _c, reviewerById: _b, applicationId: _a, reviewerMemberId: _m, reviewerKey: _k, finalThoughts: _f, applicantQuestions: _q, notes: _n, ...row }) => row)

const clean = (text: string) => text.trim() || null
export function classifyScoreSheet(rows: readonly ScoreInputRow[], ctx: ScoreContext): ScorePreviewRow[] {
  const seen = new Map<string, number>()
  return rows.map(row => {
    const applicant = row.applicant || row.outclassId || row.computingId || row.email || `Row ${row.rowNumber}`
    const reviewer = row.reviewer || row.reviewerEmail || row.reviewerComputingId
    const interview = ctx.kind === "INTERVIEW"
    const notes = interview ? { finalThoughts: clean(row.finalThoughts), applicantQuestions: clean(row.applicantQuestions), notes: clean(row.notes) } : { finalThoughts: null, applicantQuestions: null, notes: null }
    const base = { rowNumber: row.rowNumber, applicant, reviewer, reviewerMatched: false, original: null as number | null, score: null as number | null, checkName: false, checkReviewer: false, couldBe: [] as readonly string[], reviewerById: false,
      hasNotes: !!(notes.finalThoughts || notes.applicantQuestions || notes.notes), applicationId: null as string | null, reviewerMemberId: null as string | null, reviewerKey: null as string | null, ...notes }
    const out = (status: ScoreRowStatus, message: string, extra: Partial<ScorePreviewRow> = {}): ScorePreviewRow => ({ ...base, status, message, ...extra })
    const ids = [row.outclassId, row.computingId, row.email].filter(Boolean)
    if (!ids.length && !row.score && !reviewer) return out("SKIPPED", "")
    if (row.round && row.round.trim().toLowerCase() !== ctx.roundName.trim().toLowerCase()) return out("WRONG_ROUND", `This row is for “${row.round}”. Upload it for that round.`)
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
    if (EXPORTED_IMPORT.test(row.reviewer)) return out("ALREADY_IMPORTED", "An OutClass export marks this score as already imported. To add it again, take “(imported)” off the name.", { applicationId: app.applicationId })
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
    if (pairs.some(pair => ctx.imported.has(pair))) return out("ALREADY_IMPORTED", "A score from this reviewer was already imported for this applicant. To change it, remove the old one on the applicant’s review screen first.", scored)
    const checkName = !ctx.blind && signInNameDiffers(row.applicant, app.name)
    // Added as written, this score would count beside the member's own review; matched by a guess, it could drop a real
    // outside reviewer's. So the leader says who it is.
    if (unanswered) return out("ASK_REVIEWER", "This could be a club member. Say who it is above the list, then check the sheet again.", { ...scored, checkName, checkReviewer: true })
    return out("READY", [
      checkName ? `Check this row. The name doesn’t match the applicant with this ${byId ? "OutClass ID" : byComputing ? "computing ID" : "email"}.` : "",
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
 * would come out too high. None is ready to add until the leader changes the scale or says it is right. */
export const holdForScale = (preview: readonly ScorePreviewRow[], aboveScale: readonly number[]): ScorePreviewRow[] =>
  preview.map(r => aboveScale.length && r.status === "READY" ? { ...r, status: "CHECK_SCALE", message: "Nothing is added until you say what the sheet scores out of." } : r)
/** A sheet read as out of 10 with nothing above 5 was probably scored out of 5. */
export const looksOutOfFive = (scale: ScoreScale, highest: number | null) => scale === 10 && highest !== null && highest <= 5
/** What approve must find unchanged: exactly what it will add, notes included (hashed by the action before it reaches the browser). */
export const scoreSheetPlanKey = (rows: readonly ScorePreviewRow[]) =>
  JSON.stringify(rows.filter(r => r.status === "READY").map(r => [r.rowNumber, r.applicationId, r.reviewerKey, r.reviewerMemberId, r.score, r.finalThoughts, r.applicantQuestions, r.notes]))
