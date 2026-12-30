"use client"
import { useRef, useState } from "react"
import { decodeCsv } from "@/lib/csv"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { previewScoreSheet as previewAction, confirmScoreSheet as confirmAction, undoScoreSheet as undoAction } from "@/actions/score-import"
import { SCORE_SCALES, SCORE_SHEET_MAX_BYTES, looksOutOfFive, readScoreSheet, reviewerNameKey, scoreKindForRound, scoreStatusLabels, type ScoreScale } from "@/lib/score-sheet"
import { formatScore } from "@/lib/interview-review-summary"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { Button } from "@/components/ui/button"
import { useConfirm } from "@/components/ui/confirm-dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"

const previewScoreSheet = unwrapped(previewAction), confirmScoreSheet = unwrapped(confirmAction), undoScoreSheet = unwrapped(undoAction)
type Preview = Awaited<ReturnType<typeof previewScoreSheet>>
type Round = { id: string; name: string; type: string; anonymousReview: boolean; archivedAt?: string | Date | null }
/** Who the leader says each reviewer written by name only is, by reviewerNameKey: a member's token, or null for someone else. */
type Answers = ReadonlyMap<string, string | null>
const NO_ANSWERS: Answers = new Map()
const SOMEONE_ELSE = "someone-else"
const PAGE = 50
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`
const rowList = (numbers: number[]) => `${numbers.length === 1 ? "row" : "rows"} ${numbers.slice(0, 10).join(", ")}${numbers.length > 10 ? ` and ${numbers.length - 10} more` : ""}`

/** Pick the round and the sheet's scale → upload → check → add, in one place. Only imported scores are
 * added, or replaced when the leader asks: they count in the round average, labelled imported, and never stand in for a
 * member's own review. Nothing here is
 * ever unsaved (the sheet stays on the leader's computer). A whole upload can be undone here, right after adding it
 * or later by choosing the same file again. */
export function ScoreSheetImporter({ clubId, rounds, filterRoundId, onAdded }: { clubId: string; rounds: readonly Round[]; filterRoundId?: string | null; onAdded?: () => void }) {
  const open = rounds.filter(r => !r.archivedAt)
  // Only the round the list is filtered to, or the club's only round, is picked for the leader: any other guess would
  // put a sheet into the wrong round without anyone noticing.
  const [roundId, setRoundId] = useState(open.some(r => r.id === filterRoundId) ? filterRoundId! : open.length === 1 ? open[0].id : "")
  const [scale, setScale] = useState<ScoreScale>(10)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [added, setAdded] = useState<{ added: number; replaced?: number } | null>(null)
  const [removed, setRemoved] = useState<number | null>(null), [undoing, setUndoing] = useState(false)
  const [answers, setAnswers] = useState<Answers>(NO_ANSWERS), [scaleChecked, setScaleChecked] = useState(false)
  /** Whether corrected scores take the earlier ones' place, and what the browser noticed about the file itself. */
  const [replace, setReplace] = useState(false), [file, setFile] = useState<{ unused: string[]; legacy: boolean; interviewHeadings: string[] }>({ unused: [], legacy: false, interviewHeadings: [] })
  /** The written-review round the leader says this sheet belongs in, though it has interview columns. */
  const [checkedRound, setCheckedRound] = useState("")
  const confirmDialog = useConfirm()
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [page, setPage] = useState(0)
  const working = useRef(false), upload = useRef<{ file: File; csv: string } | null>(null)
  const round = open.find(r => r.id === roundId), interview = round ? scoreKindForRound(round.type) === "INTERVIEW" : false
  const misplaced = !!round && !interview && file.interviewHeadings.length > 0 && open.some(r => scoreKindForRound(r.type) === "INTERVIEW")

  const reviewers = (said: Answers) => [...said].map(([name, member]) => ({ name, member }))
  async function load(file?: File, next: { roundId: string; scale: ScoreScale } = { roundId, scale }, said: Answers = answers, checked = scaleChecked, replacing = false) {
    if (working.current || !file || !next.roundId) return
    working.current = true; setBusy(true); setError(""); setPreview(null); setAdded(null); setRemoved(null); setPage(0)
    setAnswers(said); setScaleChecked(checked); setReplace(replacing)
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Sheets: File › Download › Comma-separated values.")
      if (file.size > SCORE_SHEET_MAX_BYTES) throw new UserFacingError("The sheet must be 1 MB or smaller.")
      const { text: csv, legacy } = decodeCsv(await file.arrayBuffer())
      try { const { unused, interviewHeadings } = readScoreSheet(csv); setFile({ unused, legacy, interviewHeadings }) } catch (e) { throw browserRefusal(e) }
      upload.current = { file, csv }
      setPreview(await previewScoreSheet({ clubId, roundId: next.roundId, scale: next.scale, filename: file.name, csv, scaleChecked: checked, replaceChanged: replacing, reviewers: reviewers(said) }))
    } catch (e) { setError(userMessage(e, "Couldn't read the sheet. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }
  // Changing the round or scale checks the same file again, so the preview always matches what will be added.
  const change = (next: { roundId: string; scale: ScoreScale }) => { if (next.roundId !== roundId) setCheckedRound(""); setRoundId(next.roundId); setScale(next.scale); if (upload.current) void load(upload.current.file, next, answers, scaleChecked && next.scale === scale) }
  // Answers count once the sheet is checked again with them, so the leader sees what each one changes before approving.
  const questions = preview?.askReviewers ?? [], answered = questions.every(q => answers.has(reviewerNameKey(q.name)))
  const named = answered && questions.every(q => answers.get(reviewerNameKey(q.name)) === q.answer), settled = named && (!misplaced || checkedRound === roundId)
  async function confirm() {
    if (working.current || !preview || !upload.current || added !== null) return
    working.current = true; setBusy(true); setError("")
    try {
      setAdded((await confirmScoreSheet({ clubId, roundId, scale, filename: upload.current.file.name, csv: upload.current.csv, scaleChecked, replaceChanged: replace, reviewers: reviewers(answers), planKey: preview.planKey })))
      onAdded?.()
    } catch (e) {
      const message = userMessage(e, "Couldn't add the scores. Try again.")
      working.current = false
      if (upload.current) await load(upload.current.file, { roundId, scale }, answers, scaleChecked, replace)
      setError(message)
    } finally { working.current = false; setBusy(false) }
  }

  async function undo() {
    if (working.current || !upload.current || !round) return
    if (!(await confirmDialog({ title: "Undo this upload?", description: `Every score that came from ${upload.current.file.name} is taken off ${round.name}. Members’ own reviews stay. If it replaced earlier scores, those don’t come back; upload the earlier sheet again for them.`, confirmLabel: "Undo upload", tone: "danger" }))) return
    if (working.current || !upload.current) return
    working.current = true; setBusy(true); setUndoing(true); setError("")
    try {
      const taken = (await undoScoreSheet({ clubId, roundId, csv: upload.current.csv })).removed
      onAdded?.()
      working.current = false; setUndoing(false)
      await load(upload.current.file)
      setRemoved(taken)
    } catch (e) { setError(userMessage(e, "Couldn't undo the upload. Try again.")) }
    finally { working.current = false; setBusy(false); setUndoing(false) }
  }

  const rows = preview?.rows ?? [], corrected = rows.filter(r => r.status === "CHANGED" || r.status === "REPLACE"), replacing = rows.filter(r => r.status === "REPLACE").length, pages = Math.ceil(rows.length / PAGE)
  if (!open.length) return <p className="text-sm">There are no rounds to add scores to yet.</p>
  return <section className="space-y-4" aria-label="Upload scores" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {added === null && <>
      <p className="text-sm text-muted-foreground">Upload reviewer scores or interview results kept in another spreadsheet, one row per applicant and reviewer. The Reviewer scores and Interview results exports have the right columns. Imported scores count in the round’s average and are marked imported; members who review in OutClass still review as usual.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-sm"><span>Round</span>
          <NativeSelect value={roundId} disabled={busy} onChange={e => change({ roundId: e.target.value, scale })}>
            <option value="" disabled>Choose…</option>
            {open.map(r => <option key={r.id} value={r.id}>{r.name}{r.anonymousReview ? " (blind)" : ""}</option>)}</NativeSelect></label>
        <label className="space-y-1 text-sm"><span>The sheet scores out of</span>
          <NativeSelect value={String(scale)} disabled={busy} onChange={e => change({ roundId, scale: Number(e.target.value) as ScoreScale })}>{SCORE_SCALES.map(s => <option key={s} value={s}>{s}</option>)}</NativeSelect></label>
      </div>
      {!round && <p className="text-sm">Choose the round these scores are from first, then the sheet.</p>}
      {round && <p className="text-xs text-muted-foreground">{interview ? "An interview round: Final thoughts, Applicant’s questions and Additional notes columns come in too, seen only by those who see other interviewers’ notes." : "A written-review round: only the score comes in; notes columns are ignored."}{round.anonymousReview ? " This round is blind, so applicants are matched by OutClass ID only." : ""}{scale !== 10 ? ` Scores are converted to /10 (for example, ${scale === 5 ? "4 of 5 becomes 8" : "80 of 100 becomes 8"}).` : ""}</p>}
      <label className="block space-y-2"><span className="text-sm">Choose the sheet (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy || !roundId} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; setCheckedRound(""); void load(file, { roundId, scale }, NO_ANSWERS, false) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{undoing ? "Removing scores…" : preview ? "Adding scores…" : "Checking the sheet…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && added === null && <>
      <p role="status" className="text-sm">{preview.summary.ready} to add to {preview.round}{preview.summary.unmatched ? ` (${preview.summary.unmatched} with a reviewer not matched to a member)` : ""} · {preview.summary.already} already in OutClass · {preview.summary.problems} need attention{preview.summary.checkReviewers ? ` · ${preview.summary.checkReviewers} waiting for an answer` : ""}{corrected.length ? ` · ${corrected.length} ${replacing ? "to replace" : "different from before"}` : ""}</p>
      {misplaced && (checkedRound === roundId
        ? <p role="status" className="text-sm">Only the scores go into {preview.round}; the sheet’s notes are left out.</p>
        : <div role="status" className="space-y-2 text-sm text-destructive">
          <p>This looks like interview results ({file.interviewHeadings.slice(0, 3).map(h => `“${h}”`).join(", ")}), but {preview.round} is a written-review round, where notes are left out. If the scores are from an interview, change “Round” first.</p>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setCheckedRound(roundId)}>They belong in {preview.round}</Button>
        </div>)}
      {file.legacy && <p className="text-sm">This file isn’t saved as UTF-8, so check that names with accents look right. If they don’t, save it in Excel as “CSV UTF-8” and choose it again.</p>}
      {preview.email?.use === "reviewer" && <p className="text-sm">“{preview.email.heading}” is read as the reviewer’s email: these are members’ emails, and another column says who the applicant is.</p>}
      {preview.email?.use === "neither" && <p className="text-sm">“{preview.email.heading}” isn’t used: these are members’ emails, but not of the people named as reviewers.</p>}
      {preview.email?.use === "only" && <p role="status" className="text-sm text-destructive">“{preview.email.heading}” looks like the reviewers’ own email, which Google Forms adds by itself. Add a column with each applicant’s computing ID or email, then choose the sheet again.</p>}
      {file.unused.length > 0 && <p className="break-words text-sm text-muted-foreground">Not used: {file.unused.map(h => `“${h}”`).join(", ")}. If one of these should count, change its heading and choose the sheet again.</p>}
      {removed !== null && <p role="status" className="text-sm">{removed ? `${plural(removed, "score")} from this sheet taken off ${preview.round}.` : `Nothing from this sheet is in ${preview.round}.`}</p>}
      {preview.fromThisSheet > 0 && <p className="text-sm">{plural(preview.fromThisSheet, "score")} from this same sheet {preview.fromThisSheet === 1 ? "is" : "are"} already in {preview.round}. <Button type="button" variant="link" size="sm" className="h-auto p-0" disabled={busy} onClick={() => void undo()}>Undo that upload</Button></p>}
      {preview.aboveScale.length > 0 && (scaleChecked
        ? <p role="status" className="text-sm">{preview.aboveScale.length === 1 ? "The score" : "The scores"} on {rowList(preview.aboveScale)} {preview.aboveScale.length === 1 ? "is" : "are"} above {preview.scale} and left out.</p>
        : <div role="status" className="space-y-2 text-sm text-destructive">
          <p>{preview.aboveScale.length === 1 ? "The score" : "The scores"} on {rowList(preview.aboveScale)} {preview.aboveScale.length === 1 ? "is" : "are"} above {preview.scale}. If the sheet isn’t out of {preview.scale}, change “The sheet scores out of” first, or its lower scores will come out too high.</p>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void load(upload.current?.file, { roundId, scale }, answers, true)}>It is out of {preview.scale}. Leave {preview.aboveScale.length === 1 ? "that row" : "those rows"} out</Button>
        </div>)}
      {!preview.aboveScale.length && looksOutOfFive(preview.scale, preview.summary.highest) && <p role="status" className="text-sm text-destructive">No score on this sheet is above 5. If it scores out of 5, change “The sheet scores out of” to 5 first, or every score will be halved.</p>}
      {preview.summary.checkNames > 0 && <p role="status" className="text-sm text-destructive">Check {rowList(rows.filter(r => r.checkName).map(r => r.rowNumber))} before you add them. The applicant’s name doesn’t match the person with that ID or email, so the score may go to someone else. If it’s a nickname, go ahead.</p>}
      {corrected.length > 0 && <div role="status" className="space-y-2 rounded-xl border p-4 text-sm">
        <p>{corrected.length === 1 ? "1 score on this sheet is" : `${corrected.length} scores on this sheet are`} different from the one already imported for the same reviewer and applicant ({rowList(corrected.map(r => r.rowNumber))}). {replacing ? "This sheet’s will replace the earlier ones when you approve." : "The earlier ones stay unless you replace them."}</p>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void load(upload.current?.file, { roundId, scale }, answers, scaleChecked, !replacing)}>{replacing ? "Keep the earlier scores" : corrected.length === 1 ? "Use this sheet’s score instead" : "Use this sheet’s scores instead"}</Button>
      </div>}
      {questions.length > 0 && <fieldset disabled={busy} className="space-y-3 rounded-xl border p-4">
        <legend className="px-1 text-sm font-medium">Who are these reviewers?</legend>
        <p className="text-sm text-muted-foreground">These names could be club members. If a member also reviews in OutClass, only their own review counts, so say who each one is.</p>
        {questions.map(q => { const key = reviewerNameKey(q.name), said = answers.get(key); return <label key={key} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
          <span className="min-w-0 break-words"><span className="font-medium">{q.name}</span> <span className="text-xs text-muted-foreground">on {rowList(q.rows)}</span></span>
          <NativeSelect value={said === undefined ? "" : said ?? SOMEONE_ELSE} onChange={e => setAnswers(new Map(answers).set(key, e.target.value === SOMEONE_ELSE ? null : e.target.value))}>
            <option value="" disabled>Choose…</option>
            {q.options.map(o => <option key={o.member} value={o.member}>{o.label}</option>)}
            <option value={SOMEONE_ELSE}>Someone else, not a member</option>
          </NativeSelect></label> })}
        {!named && <Button type="button" variant="outline" size="sm" disabled={!answered} onClick={() => void load(upload.current?.file, { roundId, scale }, answers, scaleChecked, replace)}>Check the sheet again</Button>}
      </fieldset>}
      <div className="min-w-0 overflow-hidden rounded-xl border"><table className={onboardingTable.table}>
        <caption className="sr-only">Score sheet preview</caption>
        <thead className={onboardingTable.head}><tr>{["Row", "Applicant", "Reviewer", "Score", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
        <tbody className={onboardingTable.body}>{rows.slice(page * PAGE, (page + 1) * PAGE).map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
          <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
          <td data-label="Applicant" className={`${onboardingTable.cell} break-words`}>{row.applicant}</td>
          <td data-label="Reviewer" className={`${onboardingTable.cell} break-words`}>{row.reviewer || "—"}{row.reviewer && <span className="block text-xs text-muted-foreground">{row.reviewerMatched ? "Club member" : "As written"}</span>}</td>
          <td data-label="Score" className={onboardingTable.cell}>{row.score === null ? "—" : `${formatScore(row.score)} / 10`}{row.original !== null && preview.scale !== 10 && <span className="block text-xs text-muted-foreground">{formatScore(row.original)} of {preview.scale}</span>}{row.earlierScore !== null && <span className="block text-xs text-muted-foreground">Earlier: {formatScore(row.earlierScore)} / 10</span>}{row.hasNotes && <span className="block text-xs text-muted-foreground">With notes</span>}</td>
          <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{scoreStatusLabels[row.status]}</span>{row.message && <span className="block text-xs text-muted-foreground">{row.message}</span>}</td>
        </tr>)}</tbody>
      </table></div>
      {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</Button><span className="text-sm">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next</Button></div>}
      {replacing
        ? <Button disabled={busy || !settled} onClick={() => void confirm()}>Approve and {preview.summary.ready ? `add ${plural(preview.summary.ready, "score")}, ` : ""}replace {preview.summary.ready ? replacing : plural(replacing, "score")}</Button>
        : <Button disabled={busy || !preview.summary.ready || !settled} onClick={() => void confirm()}>Approve and add {plural(preview.summary.ready, "score")}</Button>}
    </>}
    {added !== null && <div role="status" className="space-y-1 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{added.replaced ? `${added.added ? `${plural(added.added, "score")} added and ${added.replaced}` : plural(added.replaced, "score")} replaced in` : `${plural(added.added, "score")} added to`} {preview?.round ?? "the round"}</p>
      <p className="text-sm text-muted-foreground">They count in each applicant’s round average, marked imported. To take one off, open the applicant’s review and look under Imported scores.</p>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void undo()}>Undo this upload</Button>
    </div>}
  </section>
}
