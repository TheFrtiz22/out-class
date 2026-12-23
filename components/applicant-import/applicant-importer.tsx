"use client"
import { useRef, useState } from "react"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { previewApplicantImport as previewAction, confirmApplicantImport as confirmAction } from "@/actions/applicant-import"
import { APPLICANT_SHEET_MAX_BYTES, applicantRowLabels } from "@/lib/applicant-import-sheet"
import { parseCsvRecords } from "@/lib/csv"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

const previewApplicantImport = unwrapped(previewAction), confirmApplicantImport = unwrapped(confirmAction)
type Preview = Awaited<ReturnType<typeof previewApplicantImport>>
const PAGE = 50
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** Upload → check → import. Imports wait in "Imported applicants" and nobody is emailed until Send.
 * The sheet stays on the leader's computer until Import, so closing never asks. */
export function ApplicantImporter({ clubId, onImported, onOpenList }: { clubId: string; onImported?: () => void; onOpenList?: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [imported, setImported] = useState<number | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [page, setPage] = useState(0)
  const working = useRef(false), upload = useRef<{ file: File; csv: string } | null>(null)

  async function load(file?: File) {
    if (working.current || !file) return
    working.current = true; setBusy(true); setError(""); setPreview(null); setImported(null); setPage(0)
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Forms: Responses › View in Sheets, then File › Download › Comma-separated values.")
      if (file.size > APPLICANT_SHEET_MAX_BYTES) throw new UserFacingError("The sheet must be 1 MB or smaller.")
      const csv = await file.text()
      try { parseCsvRecords(csv, { maxBytes: APPLICANT_SHEET_MAX_BYTES, maxRows: 1001, maxColumns: 121, tooManyColumns: "The sheet has too many columns." }) } catch (e) { throw browserRefusal(e) }
      upload.current = { file, csv }
      setPreview(await previewApplicantImport({ clubId, filename: file.name, csv }))
    } catch (e) { setError(userMessage(e, "Couldn't read the sheet. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }
  async function confirm() {
    if (working.current || !preview || !upload.current || imported !== null) return
    working.current = true; setBusy(true); setError("")
    try {
      setImported((await confirmApplicantImport({ clubId, filename: upload.current.file.name, csv: upload.current.csv, planKey: preview.planKey })).imported)
      onImported?.()
    } catch (e) {
      const message = userMessage(e, "Couldn't import the applicants. Try again.")
      working.current = false
      if (upload.current) await load(upload.current.file)
      setError(message)
    } finally { working.current = false; setBusy(false) }
  }

  const rows = preview?.rows ?? [], pages = Math.ceil(rows.length / PAGE)
  return <section className="space-y-4" aria-label="Import applicants" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {imported === null && <>
      <p className="text-sm text-muted-foreground">Upload the responses from your other form as a CSV. It needs the applicant’s school email (or computing ID); columns whose heading matches one of your questions fill that answer. Nobody is emailed until you press Send.</p>
      <label className="block space-y-2"><span className="text-sm">Choose the responses sheet (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; void load(file) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{preview ? "Importing…" : "Checking the sheet…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && imported === null && <>
      <p role="status" className="text-sm">{preview.summary.ready} to import into {preview.round} · {preview.summary.skipped} skipped · {preview.summary.problems} need attention</p>
      <details className="rounded-xl border p-3 text-sm">
        <summary className="cursor-pointer font-medium">How columns were matched</summary>
        <div className="mt-3 space-y-3">
          {preview.matched.length > 0 && <div><p className="font-medium">Filled from the sheet</p><ul className="mt-1 list-disc space-y-0.5 pl-5">{preview.matched.map(m => <li key={m.prompt}>{m.prompt}</li>)}</ul></div>}
          {preview.unanswered.length > 0 && <div><p className="font-medium">No matching column (they answer when claiming)</p><ul className="mt-1 list-disc space-y-0.5 pl-5">{preview.unanswered.map(p => <li key={p}>{p}</li>)}</ul></div>}
          {preview.extraHeaders.length > 0 && <div><p className="font-medium">Kept as written (not one of your questions)</p><ul className="mt-1 list-disc space-y-0.5 pl-5">{preview.extraHeaders.map(h => <li key={h}>{h}</li>)}</ul></div>}
        </div>
      </details>
      <div className="min-w-0 overflow-hidden rounded-xl border"><table className={onboardingTable.table}>
        <caption className="sr-only">Applicant sheet preview</caption>
        <thead className={onboardingTable.head}><tr>{["Row", "Applicant", "Answers", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
        <tbody className={onboardingTable.body}>{rows.slice(page * PAGE, (page + 1) * PAGE).map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
          <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
          <td data-label="Applicant" className={onboardingTable.cell}><span className="block">{row.name || "—"}</span><span className="block text-xs text-muted-foreground">{row.email || "No email"}</span></td>
          <td data-label="Answers" className={onboardingTable.cell}>{row.answered}</td>
          <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{applicantRowLabels[row.status]}</span>
            {row.message && <span className="block text-xs text-muted-foreground">{row.message}</span>}</td>
        </tr>)}</tbody>
      </table></div>
      {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</Button><span className="text-sm">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next</Button></div>}
      <Button disabled={busy || !preview.summary.ready} onClick={() => void confirm()}>Import {plural(preview.summary.ready, "applicant")}</Button>
    </>}
    {imported !== null && <div role="status" className="space-y-2 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{plural(imported, "applicant")} imported</p>
      <p className="text-sm text-muted-foreground">They’re waiting in Imported applicants. You can review and score them there; send them their claim emails when you’re ready.</p>
      {onOpenList && <Button variant="outline" onClick={onOpenList}>Open imported applicants</Button>}
    </div>}
  </section>
}
