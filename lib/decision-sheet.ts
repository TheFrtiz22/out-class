import { ActionError } from "@/lib/action-result"
import { parseCsvRecords } from "@/lib/csv"
import { applicationStatusLabel } from "@/lib/application-status"
import { canStage, resolveStagedTarget, stagedLabel, type StageRound, type StagedOutcome, type StagedTarget } from "@/lib/staged-decisions"
import { wordCount } from "@/lib/student-applications"
import { userMessage } from "@/lib/user-message"

/**
 * Decision sheet: a round-trip CSV for clubs that decide part of their process outside OutClass
 * (a show-of-hands vote, a shared spreadsheet). A leader downloads the sheet, fills in Outcome
 * (and an optional Note), and uploads it. Valid rows become staged decisions, exactly as if each
 * one had been marked on the review board: nothing reaches applicants until Decide › Send.
 * Pure rules shared by the export, the server actions and the tests.
 */
export const DECISION_SHEET_MAX_BYTES = 1024 * 1024
export const DECISION_SHEET_MAX_ROWS = 1000
/** Same limits as an additional observation, where an imported note is saved. */
export const DECISION_NOTE_MAX_WORDS = 50
export const DECISION_NOTE_MAX_CHARS = 3000
/** interactionContext of an additional observation created from a sheet's Note column. */
export const DECISION_NOTE_CONTEXT = "Decision sheet"

export const DECISION_SHEET_HEADER = ["OutClass ID", "Computing ID", "First name", "Last name", "Round", "Status", "Outcome", "Note"] as const
/** The words a club writes in the Outcome column. Round moves stay on the review board. */
export const decisionSheetOutcomes: Record<string, Exclude<StagedOutcome, "ROUND">> = {
  advance: "ADVANCE", hold: "HOLD", reject: "REJECT", waitlist: "WAITLIST", accept: "ACCEPT",
}
export const decisionSheetOutcomeWords = "Advance, Hold, Reject, Waitlist or Accept"
/** The row under the header of a downloaded sheet: what to write in Outcome, and that Note is optional.
 * It has no applicant, and an upload leaves it out (isHintRow). */
const hintCells: Partial<Record<(typeof DECISION_SHEET_HEADER)[number], string>> = {
  Outcome: `Write one of: ${Object.keys(decisionSheetOutcomes).map(word => word[0].toUpperCase() + word.slice(1)).join(", ")}`,
  Note: "Optional",
}
export const DECISION_SHEET_HINT: readonly string[] = DECISION_SHEET_HEADER.map(column => hintCells[column] ?? "")

/** Edits (insert, delete, replace, or swap two neighbouring letters) to turn one word into the other. */
function editDistance(a: string, b: string) {
  let beforePrevious: number[] = [], previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) current[j] = Math.min(current[j], beforePrevious[j - 2] + 1)
    }
    beforePrevious = previous; previous = current
  }
  return previous[b.length]
}

/**
 * The allowed outcome word a mistyped value most likely stands for ("Acept" gives "Accept"), or null
 * when it isn't close to exactly one. Only ever shown as a hint: a mistyped row is never staged.
 */
export function suggestDecisionSheetOutcome(value: string): string | null {
  const typed = value.trim().toLowerCase()
  // One edit for short values, two for longer ones ("Rejected"); very short values are guesses.
  const allowed = typed.length >= 5 ? 2 : typed.length >= 3 ? 1 : 0
  if (!allowed || Object.hasOwn(decisionSheetOutcomes, typed)) return null
  const scored = Object.keys(decisionSheetOutcomes).map(word => ({ word, distance: editDistance(typed, word) })).sort((x, y) => x.distance - y.distance)
  const [best, next] = scored
  if (best.distance > allowed || next.distance === best.distance) return null
  return best.word[0].toUpperCase() + best.word.slice(1)
}

export type DecisionSheetInputRow = {
  rowNumber: number; outclassId: string; computingId: string
  round: string; status: string; outcome: string; note: string
}
type Column = Exclude<keyof DecisionSheetInputRow, "rowNumber">
const aliases: Record<string, Column> = {
  outclassid: "outclassId", applicationid: "outclassId",
  computingid: "computingId",
  round: "round", currentround: "round",
  status: "status", currentstatus: "status",
  outcome: "outcome", decision: "outcome",
  note: "note", notes: "note",
}

/** Undoes csvCell's formula protection (an apostrophe before = + - @), so a downloaded cell reads back as written. */
const unprotect = (value: string) => /^'[=+\-@]/.test(value) ? value.slice(1) : value

/** Letters only, so a spreadsheet's re-save (quoting, spacing, capitals, punctuation) doesn't change the answer. */
const letters = (value: string) => value.toLowerCase().replace(/[^a-z]/g, "")
/** The downloaded hint row, wherever a sort left it: no applicant ID, and nothing in Outcome and Note
 * but the hint's own words. An applicant's row is never a hint row, whatever its Outcome says. */
function isHintRow(row: DecisionSheetInputRow) {
  if (row.outclassId || row.computingId) return false
  const outcomeHint = letters(row.outcome) === letters(hintCells.Outcome!), noteHint = letters(row.note) === letters(hintCells.Note!)
  return (outcomeHint && (noteHint || !row.note)) || (noteHint && !row.outcome)
}

/** Reads a decision sheet. Columns it doesn't know (names, a club's own tally columns) are ignored. */
export function parseDecisionSheet(text: string): DecisionSheetInputRow[] {
  // One row over the limit is read so the hint row doesn't count against the applicants.
  const tooManyRows = `CSV cannot exceed ${DECISION_SHEET_MAX_ROWS} data rows.`
  const records = parseCsvRecords(text, { maxBytes: DECISION_SHEET_MAX_BYTES, maxRows: DECISION_SHEET_MAX_ROWS + 1, maxColumns: 40, tooManyRows,
    tooManyColumns: "The sheet has too many columns. Keep the columns from the downloaded decision sheet." })
  const headers = records.shift()
  if (!headers) throw new ActionError("The sheet is empty.")
  const columns = headers.map(header => aliases[header.trim().toLowerCase().replace(/[ _-]/g, "")] ?? null)
  const known = columns.filter((column): column is Column => column !== null)
  if (new Set(known).size !== known.length) throw new ActionError("The sheet has the same column twice. Keep one of each.")
  if (!known.includes("outcome")) throw new ActionError("The sheet needs an Outcome column. Download the decision sheet to start from the right columns.")
  if (!known.includes("outclassId") && !known.includes("computingId")) throw new ActionError("The sheet needs an OutClass ID or Computing ID column to match applicants.")
  // Row numbers stay the file's own, so with the hint in place the first applicant is row 3.
  const rows = records.map((values, index) => {
    const row: DecisionSheetInputRow = { rowNumber: index + 2, outclassId: "", computingId: "", round: "", status: "", outcome: "", note: "" }
    columns.forEach((column, i) => { if (column) row[column] = unprotect((values[i] ?? "").trim()) })
    return row
  }).filter(row => !isHintRow(row))
  if (!rows.length) throw new ActionError("The sheet has no applicant rows.")
  if (rows.length > DECISION_SHEET_MAX_ROWS) throw new ActionError(tooManyRows)
  return rows
}

export type DecisionSheetCandidate = {
  id: string; status: string; roundId: string; roundName: string
  /** Blind round: matched by OutClass ID only, and shown by its anonymous label. */
  anonymous: boolean; label: string
  computingId: string | null; studentId: string; hasCycle: boolean
}
export type DecisionSheetContext = {
  candidates: readonly DecisionSheetCandidate[]
  /** Active rounds, as resolveStagedTarget expects. */
  rounds: readonly StageRound[]
  importerUserId: string
  /** Applications the importer has stepped out of reviewing. */
  recused: ReadonlySet<string>
  /** Applications that already have a staged decision (it will be replaced). */
  staged: ReadonlySet<string>
  /** Saving a note needs the additional-observation permissions (review + identified access). */
  canSaveNotes: boolean
  /** The club has a blind round, so an unmatched computing ID may belong to an applicant there. A club-level fact: it never depends on the row. */
  hasBlindRound: boolean
}
export type DecisionSheetRowStatus = "READY" | "SKIPPED" | "INVALID" | "NOT_FOUND" | "DUPLICATE" | "CHANGED" | "FINAL" | "NOT_ALLOWED"
export type DecisionSheetPreviewRow = {
  rowNumber: number; status: DecisionSheetRowStatus; message: string; warnings: string[]
  applicationId: string | null; applicant: string
  outcome: Exclude<StagedOutcome, "ROUND"> | null; decision: string
  target: StagedTarget | null; expectedStatus: string | null; expectedRoundId: string | null
  /** Saved as an additional observation; null when there is none or it can't be saved. */
  note: string | null
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** Rounds after the applicant's current one that a final outcome (Accept or Waitlist) jumps over. Shown, never blocking. */
export function skippedRounds(app: { roundId: string }, rounds: readonly StageRound[], target: StagedTarget) {
  if (target.targetStatus !== "ACCEPTED" && target.targetStatus !== "WAITLISTED") return []
  const current = rounds.find(round => round.id === app.roundId)
  return current ? [...rounds].filter(round => round.order > current.order).sort((a, b) => a.order - b.order) : []
}

/** Matches each row to one application and decides what the upload would stage. Nothing is written. */
export function classifyDecisionSheet(rows: readonly DecisionSheetInputRow[], ctx: DecisionSheetContext): DecisionSheetPreviewRow[] {
  const byId = new Map(ctx.candidates.map(candidate => [candidate.id.toLowerCase(), candidate]))
  const byComputingId = new Map<string, DecisionSheetCandidate[]>()
  // Applicants in blind rounds are never matched by identity, so a computing ID can't reveal them.
  for (const candidate of ctx.candidates) if (!candidate.anonymous && candidate.computingId) {
    const key = candidate.computingId.toLowerCase()
    byComputingId.set(key, [...(byComputingId.get(key) ?? []), candidate])
  }
  const result = rows.map((row): DecisionSheetPreviewRow => {
    const out: DecisionSheetPreviewRow = { rowNumber: row.rowNumber, status: "READY", message: "", warnings: [], applicationId: null,
      applicant: row.outclassId || row.computingId || `Row ${row.rowNumber}`, outcome: null, decision: "", target: null, expectedStatus: null, expectedRoundId: null, note: null }
    const fail = (status: DecisionSheetRowStatus, message: string) => ({ ...out, status, message })
    let candidate: DecisionSheetCandidate | undefined
    if (row.outclassId) {
      if (!uuidPattern.test(row.outclassId)) return fail("NOT_FOUND", "This OutClass ID isn't one of this club's applicants.")
      candidate = byId.get(row.outclassId.toLowerCase())
      if (!candidate) return fail("NOT_FOUND", "This OutClass ID isn't one of this club's applicants.")
      if (row.computingId && (candidate.anonymous || !candidate.computingId || !same(candidate.computingId, row.computingId)))
        return fail("INVALID", "The OutClass ID and Computing ID point to different applicants.")
    } else if (row.computingId) {
      const matches = byComputingId.get(row.computingId.trim().toLowerCase()) ?? []
      if (!matches.length) return fail("NOT_FOUND", ctx.hasBlindRound
        ? "No applicant with this computing ID. Applicants in blind rounds can only be matched by OutClass ID."
        : "No applicant with this computing ID.")
      if (matches.length > 1) return fail("INVALID", "This computing ID has more than one application here. Use the OutClass ID column.")
      candidate = matches[0]
    } else return fail("INVALID", "Add an OutClass ID or Computing ID.")
    out.applicationId = candidate.id
    out.applicant = candidate.label
    if (!row.outcome) return fail("SKIPPED", "No outcome")
    // Own keys only: "constructor" or "__proto__" in a cell must not read as an outcome.
    const typedOutcome = row.outcome.toLowerCase()
    const outcome = Object.hasOwn(decisionSheetOutcomes, typedOutcome) ? decisionSheetOutcomes[typedOutcome] : undefined
    if (!outcome) {
      const suggestion = suggestDecisionSheetOutcome(row.outcome)
      return fail("INVALID", `Outcome must be ${decisionSheetOutcomeWords}.${suggestion ? ` Did you mean ${suggestion}?` : ""}`)
    }
    out.outcome = outcome
    if (candidate.studentId === ctx.importerUserId) return fail("NOT_ALLOWED", "You can't decide your own application.")
    if (ctx.recused.has(candidate.id)) return fail("NOT_ALLOWED", "You've stepped out of reviewing this applicant.")
    if (!canStage(candidate.status)) return fail("FINAL", `Already ${applicationStatusLabel(candidate.status).toLowerCase()}. Final decisions are corrected from the applicant menu.`)
    // The sheet's Round and Status columns record where the applicant stood at download.
    if ((row.round && !same(row.round, candidate.roundName)) || (row.status && !same(row.status, applicationStatusLabel(candidate.status))))
      return fail("CHANGED", `Moved since the sheet was downloaded: now ${candidate.roundName} · ${applicationStatusLabel(candidate.status)}.`)
    try { out.target = resolveStagedTarget(candidate, ctx.rounds, outcome) }
    catch (error) { return fail("INVALID", userMessage(error, "This outcome can't be staged.")) }
    out.decision = stagedLabel({ outcome, ...out.target }, ctx.rounds)
    const skipped = skippedRounds(candidate, ctx.rounds, out.target)
    if (skipped.length) out.warnings.push(`Skips ${skipped.length === 1 ? "1 later round" : `${skipped.length} later rounds`}: ${skipped.map(round => round.name).join(", ")}.`)
    out.expectedStatus = candidate.status
    out.expectedRoundId = candidate.roundId
    if (row.note) {
      if (wordCount(row.note) > DECISION_NOTE_MAX_WORDS || row.note.length > DECISION_NOTE_MAX_CHARS) return fail("INVALID", `Keep the note to ${DECISION_NOTE_MAX_WORDS} words or fewer.`)
      if (candidate.anonymous) out.warnings.push("Note not saved: notes can't be added in a blind round.")
      else if (!candidate.hasCycle) out.warnings.push("Note not saved: this application isn't in a recruitment cycle.")
      else if (!ctx.canSaveNotes) out.warnings.push("Note not saved: saving notes needs “Review applications”.")
      else out.note = row.note
    }
    if (ctx.staged.has(candidate.id)) out.warnings.push("Replaces the decision already staged for this applicant.")
    return out
  })
  // An applicant listed twice is ambiguous: neither row is staged.
  const counts = new Map<string, number>()
  for (const row of result) if (row.applicationId && row.status !== "NOT_FOUND") counts.set(row.applicationId, (counts.get(row.applicationId) ?? 0) + 1)
  return result.map(row => row.applicationId && (counts.get(row.applicationId) ?? 0) > 1 && row.status !== "NOT_FOUND"
    ? { ...row, status: "DUPLICATE", message: "This applicant is on the sheet more than once. Keep one row.", target: null, note: null } : row)
}

const isReady = (row: DecisionSheetPreviewRow) => row.status === "READY"
/** A matched applicant whose Outcome cell is empty: nothing to stage, nothing to fix. */
const isBlank = (row: DecisionSheetPreviewRow) => row.status === "SKIPPED"
const needsFix = (row: DecisionSheetPreviewRow) => !isReady(row) && !isBlank(row)

export type DecisionSheetSummary = { ready: number; skipped: number; problems: number; notes: number }
export function decisionSheetSummary(rows: readonly DecisionSheetPreviewRow[]): DecisionSheetSummary {
  return {
    ready: rows.filter(isReady).length,
    skipped: rows.filter(isBlank).length,
    problems: rows.filter(needsFix).length,
    notes: rows.filter(row => isReady(row) && row.note).length,
  }
}

/** The preview as a leader reads it: rows that need a fix first, then the ready rows, each group in
 * sheet order. Rows left blank aren't listed one by one; they are a single count. */
export function decisionSheetPreviewList(rows: readonly DecisionSheetPreviewRow[]): { rows: DecisionSheetPreviewRow[]; blank: number } {
  return { rows: [...rows.filter(needsFix), ...rows.filter(isReady)], blank: rows.filter(isBlank).length }
}

/** What confirm must find again: the staged rows and their notes, in row order. A different result
 * means the club's applicants changed after the preview, and the leader reviews it again. */
export function decisionSheetPlanKey(rows: readonly DecisionSheetPreviewRow[]) {
  // The state each decision is made against is part of the plan: a move or status change after the
  // preview must send the leader back to it, even for a sheet without Round and Status columns.
  return JSON.stringify(rows.filter(row => row.status === "READY").map(row => [row.rowNumber, row.applicationId, row.outcome, row.target?.targetStatus, row.target?.targetRoundId, row.expectedStatus, row.expectedRoundId, row.note]))
}
