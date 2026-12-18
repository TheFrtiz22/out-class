"use client"
import { useRef, useState } from "react"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { previewInterviewSchedule as previewAction, confirmInterviewSchedule as confirmAction } from "@/actions/interview-schedule"
import { SCHEDULE_SHEET_MAX_BYTES, parseScheduleSheet, scheduleStatusLabels } from "@/lib/interview-schedule-sheet"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

const previewInterviewSchedule = unwrapped(previewAction), confirmInterviewSchedule = unwrapped(confirmAction)
type Preview = Awaited<ReturnType<typeof previewInterviewSchedule>>
type Result = Awaited<ReturnType<typeof confirmInterviewSchedule>>
const PAGE = 50

/** Upload → preview → book. Owners only: booking approves each row's panel. Applicants aren't emailed.
 * Nothing here is ever unsaved (the sheet stays on the leader's computer), so closing never asks. */
export function InterviewScheduleImporter({ clubId, onImported }: { clubId: string; onImported?: () => Promise<void> | void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [page, setPage] = useState(0)
  const working = useRef(false)
  const upload = useRef<{ file: File; csv: string } | null>(null)

  async function load(file?: File) {
    if (working.current || !file) return
    working.current = true; setBusy(true); setError(""); setPreview(null); setResult(null); setPage(0)
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Sheets: File › Download › Comma-separated values.")
      if (file.size > SCHEDULE_SHEET_MAX_BYTES) throw new UserFacingError("The sheet must be 1 MB or smaller.")
      const csv = await file.text()
      try { parseScheduleSheet(csv) } catch (e) { throw browserRefusal(e) }
      upload.current = { file, csv }
      setPreview(await previewInterviewSchedule({ clubId, filename: file.name, csv }))
    } catch (e) { setError(userMessage(e, "Couldn't read the sheet. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }
  async function confirm() {
    if (working.current || !preview || !upload.current || result) return
    working.current = true; setBusy(true); setError("")
    try {
      setResult(await confirmInterviewSchedule({ clubId, filename: upload.current.file.name, csv: upload.current.csv, planKey: preview.planKey }))
      try { await onImported?.() } catch { /* the schedule refreshes on its next read */ }
    } catch (e) {
      const message = userMessage(e, "Couldn't book the interviews. Try again.")
      working.current = false
      if (upload.current) await load(upload.current.file)
      setError(message)
    }
    finally { working.current = false; setBusy(false) }
  }

  const rows = preview?.rows ?? []
  const pages = Math.ceil(rows.length / PAGE)
  const writes = preview ? preview.summary.ready + preview.summary.moves : 0
  return <section className="space-y-4" aria-label="Upload interview schedule" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {!result && <>
      <p className="text-sm text-muted-foreground">Fill in each applicant’s date, start, end, room and interviewers’ emails on the downloaded sheet, then upload it. You’ll see every row before anything is booked.</p>
      <label className="block space-y-2"><span className="text-sm">Choose the filled-in sheet (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; void load(file) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{preview ? "Booking interviews…" : "Checking the sheet…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && !result && <>
      <p role="status" className="text-sm">{preview.summary.ready} to book · {preview.summary.moves} new time{preview.summary.moves === 1 ? "" : "s"} · {preview.summary.unchanged} unchanged · {preview.summary.problems} need attention</p>
      <p className="text-xs text-muted-foreground">Times are shown in {preview.timezone.replace(/_/g, " ")}.</p>
      <div className="min-w-0 overflow-hidden rounded-xl border"><table className={onboardingTable.table}>
        <caption className="sr-only">Interview schedule preview</caption>
        <thead className={onboardingTable.head}><tr>{["Row", "Applicant", "Interview", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
        <tbody className={onboardingTable.body}>{rows.slice(page * PAGE, (page + 1) * PAGE).map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
          <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
          <td data-label="Applicant" className={`${onboardingTable.cell} sm:min-w-36`}>{row.applicant}</td>
          <td data-label="Interview" className={onboardingTable.cell}>{row.when || "—"}
            {row.plan && <span className="block text-xs text-muted-foreground">{row.room}{row.interviewers.length ? ` · ${row.interviewers.join(", ")}` : ""}</span>}</td>
          <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{scheduleStatusLabels[row.status]}</span>
            {row.message && row.status !== "SKIPPED" && <span className="block text-xs text-muted-foreground">{row.message}</span>}
            {row.warnings.map(w => <span key={w} className="block text-xs text-muted-foreground">{w}</span>)}</td>
        </tr>)}</tbody>
      </table></div>
      {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</Button><span className="text-sm">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next</Button></div>}
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy || !writes} onClick={() => void confirm()}>Book {writes} interview{writes === 1 ? "" : "s"}</Button>
        <span className="text-sm text-muted-foreground">Booking approves these panels. Applicants aren’t emailed; interviewers are told as usual.</span>
      </div>
    </>}
    {result && <div role="status" className="space-y-2 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{result.booked} booked{result.moved ? ` · ${result.moved} moved` : ""}{result.rooms ? ` · ${result.rooms} new room${result.rooms === 1 ? "" : "s"}` : ""}</p>
      <p className="text-sm text-muted-foreground">Interviewers can open these interviews now. Applicants weren’t emailed.</p>
    </div>}
  </section>
}
