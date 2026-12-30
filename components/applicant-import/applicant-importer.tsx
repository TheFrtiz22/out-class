"use client"
import { useRef, useState } from "react"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { previewApplicantImport as previewAction, confirmApplicantImport as confirmAction } from "@/actions/applicant-import"
import { APPLICANT_SHEET_MAX_BYTES, NEEDS_EMAIL_COLUMN, applicantDetailLabels, applicantRowLabels, closedApplicationsWarning, readApplicantSheet } from "@/lib/applicant-import-sheet"
import { useTimeZone } from "@/contexts/time-zone"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"

const previewApplicantImport = unwrapped(previewAction), confirmApplicantImport = unwrapped(confirmAction)
type Preview = Awaited<ReturnType<typeof previewApplicantImport>>
const PAGE = 50
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** Upload → check → import. Imports wait in "Imported applicants" and nobody is emailed until Send.
 * The sheet stays on the leader's computer until Import, so closing never asks. */
export function ApplicantImporter({ clubId, onImported, onOpenList }: { clubId: string; onImported?: () => void; onOpenList?: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [imported, setImported] = useState<number | null>(null)
  // What each column is used for, as chosen on screen; it takes effect with "Update preview".
  const [uses, setUses] = useState<string[]>([]), [matching, setMatching] = useState(false)
  const timeZone = useTimeZone()
  const [activity, setWorking] = useState<"checking" | "importing" | null>(null), [error, setError] = useState(""), [page, setPage] = useState(0)
  const busy = activity !== null
  const working = useRef(false), upload = useRef<{ file: File; csv: string; columns?: string[] } | null>(null)

  /** Checks a sheet, with the leader's own column choices when they made any. */
  async function load(file?: File, columns?: string[]) {
    if (working.current || !file) return
    working.current = true; setWorking("checking"); setError(""); setImported(null); setPage(0)
    if (!columns) setPreview(null) // a refused change keeps the sheet and the choices on screen
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Forms: Responses › View in Sheets, then File › Download › Comma-separated values.")
      if (file.size > APPLICANT_SHEET_MAX_BYTES) throw new UserFacingError("The sheet must be 1 MB or smaller.")
      const csv = await file.text()
      try { readApplicantSheet(csv) } catch (e) { throw browserRefusal(e) }
      const next = await previewApplicantImport({ clubId, filename: file.name, csv, ...(columns ? { columns } : {}) })
      upload.current = { file, csv, columns } // only what the preview shows can be imported
      setPreview(next); setUses(next.columns.map(c => c.use))
      // Open while there is something to check; after the leader updates it, leave it as they had it.
      if (!columns) setMatching(next.needsEmail || !!next.emailHint || next.unanswered.length > 0)
    } catch (e) { setError(userMessage(e, "Couldn't read the sheet. Try again.")) }
    finally { working.current = false; setWorking(null) }
  }
  async function confirm() {
    if (working.current || !preview || !upload.current || imported !== null) return
    working.current = true; setWorking("importing"); setError("")
    try {
      setImported((await confirmApplicantImport({ clubId, filename: upload.current.file.name, csv: upload.current.csv, planKey: preview.planKey, ...(upload.current.columns ? { columns: upload.current.columns } : {}) })).imported)
      onImported?.()
    } catch (e) {
      const message = userMessage(e, "Couldn't import the applicants. Try again.")
      working.current = false
      if (upload.current) await load(upload.current.file, upload.current.columns)
      setError(message)
    } finally { working.current = false; setWorking(null) }
  }

  /** One column per question or detail: choosing it here frees the column that had it. */
  function choose(index: number, use: string) {
    setUses(all => all.map((u, i) => i === index ? use : u === use && use !== "extra" && use !== "ignored" ? "extra" : u))
  }
  const changed = !!preview && uses.some((use, i) => use !== preview.columns[i]?.use)
  const closed = preview && closedApplicationsWarning(preview.applications, timeZone)
  const rows = preview?.rows ?? [], rejected = rows.filter(r => r.status === "ALREADY_REJECTED"), pages = Math.ceil(rows.length / PAGE)
  return <section className="space-y-4" aria-label="Import applicants" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {imported === null && <>
      <p className="text-sm text-muted-foreground">Upload the responses from your other form as a CSV. It needs the applicant’s school email (or computing ID); columns whose heading matches one of your questions fill that answer, and you can change what each column is used for before importing. Nobody is emailed until you press Send.</p>
      <label className="block space-y-2"><span className="text-sm">Choose the responses sheet (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; void load(file) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{activity === "importing" ? "Importing…" : "Checking the sheet…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && imported === null && <>
      {preview.needsEmail
        ? <p role="alert" className="rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm">{preview.emailHint ? "No column headed Email has a school email." : NEEDS_EMAIL_COLUMN} If a column has the applicant’s own under another heading, choose it below as “{applicantDetailLabels.email}” or “{applicantDetailLabels.computingId}”.</p>
        : <p role="status" className="text-sm">{preview.summary.ready} to import into {preview.round} · {preview.summary.skipped} skipped · {preview.summary.problems} need attention</p>}
      {rejected.length > 0 && <p role="note" className="rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm">{rejected.length === 1 ? "1 person on this sheet was" : `${rejected.length} people on this sheet were`} already rejected by your club and can’t apply again until its next recruitment cycle. They’re left out: {rejected.length === 1 ? "row" : "rows"} {rejected.slice(0, 10).map(r => r.rowNumber).join(", ")}{rejected.length > 10 ? ` and ${rejected.length - 10} more` : ""}.</p>}
      {closed && <p role="note" className="rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm">{closed}</p>}
      {!preview.needsEmail && preview.questions.length > 0 && !preview.matched.length && <p role="note" className="rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm">No column matches one of your questions, so students would answer your whole form again. Choose a question for each column below.</p>}
      <details className="rounded-xl border p-3 text-sm" open={matching} onToggle={e => setMatching(e.currentTarget.open)}>
        <summary className="cursor-pointer font-medium">How columns were matched</summary>
        <div className="mt-3 space-y-4">
          {preview.emailHint && <p className="font-medium">“{preview.emailHint}” has the most school emails. If it’s the applicant’s own email, choose “{applicantDetailLabels.email}” for it.</p>}
          <ul className="divide-y border-y">{preview.columns.map((column, i) => (column.header || column.sample) && <li key={i} className="grid gap-2 py-3 sm:grid-cols-2 sm:items-center">
            <span className="min-w-0"><span className="block break-words font-medium">{column.header || `Column ${i + 1}`}</span>
              {column.sample && <span className="block truncate text-xs text-muted-foreground">{column.sample}</span>}</span>
            <NativeSelect className="w-full min-w-0" aria-label={`Use “${column.header || `Column ${i + 1}`}” for`} disabled={busy} value={uses[i]} onChange={e => choose(i, e.target.value)}>
              <option value="extra">Keep as written</option>
              <option value="ignored">Leave out</option>
              <optgroup label="About the applicant">{Object.entries(applicantDetailLabels).map(([use, label]) => <option key={use} value={use}>{label}</option>)}</optgroup>
              {preview.questions.length > 0 && <optgroup label="Your questions">{preview.questions.map(q => <option key={q.id} value={`question:${q.id}`}>{q.prompt}</option>)}</optgroup>}
            </NativeSelect>
          </li>)}</ul>
          {changed && <div className="flex flex-wrap items-center gap-3"><Button size="sm" disabled={busy} onClick={() => void load(upload.current?.file, uses)}>Update preview</Button><span className="text-xs text-muted-foreground">Update the preview before importing.</span></div>}
          {preview.unanswered.length > 0 && <div><p className="font-medium">No matching column (they answer when claiming)</p><ul className="mt-1 list-disc space-y-0.5 pl-5">{preview.unanswered.map(p => <li key={p}>{p}</li>)}</ul></div>}
        </div>
      </details>
      {rows.length > 0 && <div className="min-w-0 overflow-hidden rounded-xl border"><table className={onboardingTable.table}>
        <caption className="sr-only">Applicant sheet preview</caption>
        <thead className={onboardingTable.head}><tr>{["Row", "Applicant", "Answers", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
        <tbody className={onboardingTable.body}>{rows.slice(page * PAGE, (page + 1) * PAGE).map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
          <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
          <td data-label="Applicant" className={onboardingTable.cell}><span className="block">{row.name || "—"}</span><span className="block text-xs text-muted-foreground">{row.email || "No email"}</span></td>
          <td data-label="Answers" className={onboardingTable.cell}>{row.answered}</td>
          <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{applicantRowLabels[row.status]}</span>
            {row.message && <span className="block text-xs text-muted-foreground">{row.message}</span>}</td>
        </tr>)}</tbody>
      </table></div>}
      {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</Button><span className="text-sm">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next</Button></div>}
      <Button disabled={busy || changed || !preview.summary.ready} onClick={() => void confirm()}>Import {plural(preview.summary.ready, "applicant")}</Button>
    </>}
    {imported !== null && <div role="status" className="space-y-2 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{plural(imported, "applicant")} imported</p>
      <p className="text-sm text-muted-foreground">They’re waiting in Imported applicants. You can review and score them there; send them their claim emails when you’re ready.</p>
      {onOpenList && <Button variant="outline" onClick={onOpenList}>Open imported applicants</Button>}
    </div>}
  </section>
}
