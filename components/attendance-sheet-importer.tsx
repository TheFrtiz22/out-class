"use client"
import { useRef, useState } from "react"
import { UserFacingError, browserRefusal, unwrapped } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { previewAttendanceSheet as previewAction, confirmAttendanceSheet as confirmAction } from "@/actions/attendance-sheet"
import { ATTENDANCE_SHEET_MAX_BYTES, attendanceStatusLabels, parseAttendanceSheet } from "@/lib/attendance-sheet"
import { onboardingTable } from "@/lib/onboarding-presentation"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

const previewAttendanceSheet = unwrapped(previewAction), confirmAttendanceSheet = unwrapped(confirmAction)
type Preview = Awaited<ReturnType<typeof previewAttendanceSheet>>
const PAGE = 50
/** Names the rows, since a warning can be on another page of the preview. */
const checkNamesNotice = (numbers: number[]) => `Check ${numbers.length === 1 ? "row" : "rows"} ${numbers.slice(0, 10).join(", ")}${numbers.length > 10 ? ` and ${numbers.length - 10} more` : ""} before you mark anyone present. The name doesn’t match the account, so the ID may be mistyped. If it’s a nickname, go ahead.`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** Upload → check → mark present. Only adds attendance. Nothing here is ever unsaved (the sheet stays
 * on the leader's computer), so closing never asks. */
export function AttendanceSheetImporter({ clubId, meetingId, onMarked }: { clubId: string; meetingId: string; onMarked?: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null)
  const [marked, setMarked] = useState<number | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [page, setPage] = useState(0)
  const working = useRef(false), upload = useRef<{ file: File; csv: string } | null>(null)

  async function load(file?: File) {
    if (working.current || !file) return
    working.current = true; setBusy(true); setError(""); setPreview(null); setMarked(null); setPage(0)
    try {
      if (!/\.csv$/i.test(file.name)) throw new UserFacingError("Choose a CSV file. In Google Sheets: File › Download › Comma-separated values.")
      if (file.size > ATTENDANCE_SHEET_MAX_BYTES) throw new UserFacingError("The sheet must be 512 KB or smaller.")
      const csv = await file.text()
      try { parseAttendanceSheet(csv) } catch (e) { throw browserRefusal(e) }
      upload.current = { file, csv }
      setPreview(await previewAttendanceSheet({ clubId, meetingId, filename: file.name, csv }))
    } catch (e) { setError(userMessage(e, "Couldn't read the sheet. Try again.")) }
    finally { working.current = false; setBusy(false) }
  }
  async function confirm() {
    if (working.current || !preview || !upload.current || marked !== null) return
    working.current = true; setBusy(true); setError("")
    try {
      setMarked((await confirmAttendanceSheet({ clubId, meetingId, filename: upload.current.file.name, csv: upload.current.csv, planKey: preview.planKey })).marked)
      onMarked?.()
    } catch (e) {
      const message = userMessage(e, "Couldn't mark attendance. Try again.")
      working.current = false
      if (upload.current) await load(upload.current.file)
      setError(message)
    } finally { working.current = false; setBusy(false) }
  }

  const rows = preview?.rows ?? [], pages = Math.ceil(rows.length / PAGE)
  return <section className="space-y-4" aria-label="Upload sign-in sheet" aria-busy={busy} data-saving={busy} data-unsaved="false">
    {marked === null && <>
      <p className="text-sm text-muted-foreground">Type up the sign-in sheet with a Computing ID or Email column, then upload it as a CSV. Names are optional: they aren’t used to match, but they help catch a mistyped ID.</p>
      <label className="block space-y-2"><span className="text-sm">Choose the sign-in sheet (CSV)</span>
        <Input type="file" accept=".csv,text/csv" disabled={busy} aria-invalid={!!error} onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; void load(file) }} /></label>
    </>}
    {busy && <p role="status" className="text-sm">{preview ? "Marking attendance…" : "Checking the sheet…"}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {preview && marked === null && <>
      <p role="status" className="text-sm">{preview.summary.ready} to mark present · {preview.summary.already} already checked in · {preview.summary.problems} need attention</p>
      <div className="min-w-0 overflow-hidden rounded-xl border"><table className={onboardingTable.table}>
        <caption className="sr-only">Sign-in sheet preview</caption>
        <thead className={onboardingTable.head}><tr>{["Row", "On the sheet", "Status"].map(label => <th key={label} scope="col" className={label === "Row" ? "w-14 whitespace-nowrap p-2" : "p-2"}>{label}</th>)}</tr></thead>
        <tbody className={onboardingTable.body}>{rows.slice(page * PAGE, (page + 1) * PAGE).map(row => <tr key={row.rowNumber} className={onboardingTable.row}>
          <td data-label="Row" className={onboardingTable.cell}>{row.rowNumber}</td>
          <td data-label="On the sheet" className={onboardingTable.cell}>{row.written}{row.typedId && <span className="block break-all text-xs text-muted-foreground">{row.typedId}</span>}</td>
          <td data-label="Status" className={onboardingTable.cell}><span className="font-medium">{attendanceStatusLabels[row.status]}</span>
            {row.message && <span className={`block text-xs ${row.checkName ? "text-destructive" : "text-muted-foreground"}`}>{row.message}</span>}</td>
        </tr>)}</tbody>
      </table></div>
      {pages > 1 && <div className="flex flex-wrap items-center justify-between gap-3"><Button variant="outline" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Previous</Button><span className="text-sm">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next</Button></div>}
      {preview.summary.checkNames > 0 && <p role="status" className="text-sm text-destructive">{checkNamesNotice(rows.filter(row => row.checkName).map(row => row.rowNumber))}</p>}
      <Button disabled={busy || !preview.summary.ready} onClick={() => void confirm()}>Mark {plural(preview.summary.ready, "person")} present</Button>
    </>}
    {marked !== null && <div role="status" className="space-y-1 rounded-xl border bg-muted/30 p-4">
      <p className="font-medium">{plural(marked, "person")} marked present</p>
      <p className="text-sm text-muted-foreground">They now appear in this meeting’s attendance, as if they had scanned the QR code.</p>
    </div>}
  </section>
}
