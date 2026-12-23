"use client"
import { useState } from "react"
import dynamic from "next/dynamic"
import { ActionWorkflow } from "@/components/product/action-workflow"
import { SchedulingOverflowMenu, type SchedulingTool } from "@/components/interviews/scheduling-tools"
import { useAuth } from "@/contexts/auth-context"
import { useDemoMode } from "@/contexts/demo-context"
import { clubExportHref } from "@/lib/club-exports-access"
import { interviewScheduleSheetAccess } from "@/lib/interview-schedule-access"
const InterviewScheduleImporter = dynamic(() => import("@/components/interview-schedule-importer").then(m => m.InterviewScheduleImporter), { ssr: false })
const PendingInterviewSchedule = dynamic(() => import("@/components/interview-schedule-importer").then(m => m.PendingInterviewSchedule), { ssr: false })

/**
 * Schedules made outside OutClass, for the Interview schedule page: the ⋯ items (Download schedule
 * sheet, Upload schedule sheet…), the upload sheet and the pending-approval review. Who sees each is
 * lib/interview-schedule-access.ts, the rules the server enforces. Used by the full scheduler
 * (room-manager.tsx) and by the page a member without "Manage interview slots" gets (below).
 * roundId narrows the download to one round; without it the sheet lists every interview round.
 */
export function useScheduleSheetTools(clubId: string, options: { roundId?: string; downloadDisabled?: boolean; refresh?: number; onChanged?: () => void; visible?: boolean } = {}) {
  const demo = useDemoMode(), { user } = useAuth()
  const access = interviewScheduleSheetAccess(user?.memberships.find(m => m.clubId === clubId))
  const upload = !demo.isDemoEnabled && access.upload, download = !demo.isDemoEnabled && access.download
  const [open, setOpen] = useState(false)
  function downloadSheet() {
    const link = document.createElement("a")
    link.href = clubExportHref(clubId, "interview-schedule", options.roundId); link.download = ""; link.rel = "noopener"
    document.body.append(link); link.click(); link.remove()
  }
  const items: SchedulingTool[] = [
    ...(download ? [{ id: "schedule-download", label: "Download schedule sheet", disabled: options.downloadDisabled, onSelect: downloadSheet }] : []),
    ...(upload ? [{ id: "schedule-upload", label: "Upload schedule sheet…", onSelect: () => { requestAnimationFrame(() => setOpen(true)) } }] : []),
  ]
  const dialog = upload ? <ActionWorkflow title="Upload schedule sheet" description="Interviews you scheduled outside OutClass, saved for approval." open={open} onOpenChange={setOpen} presentation="sheet">
    <InterviewScheduleImporter clubId={clubId} onSaved={options.onChanged} />
  </ActionWorkflow> : null
  // Mounted even while hidden, so an open approval result survives the reload approving causes.
  const pending = upload ? <PendingInterviewSchedule clubId={clubId} refresh={options.refresh} visible={options.visible ?? true} onChanged={options.onChanged} /> : null
  return { upload, download, items, dialog, pending }
}

/** The Interview schedule page for a member who uploads and approves schedules but doesn't manage interview slots: the sheet, and nothing else of the scheduler. */
export function InterviewScheduleSheetPanel({ clubId }: { clubId: string }) {
  const [refresh, setRefresh] = useState(0)
  const sheet = useScheduleSheetTools(clubId, { refresh, onChanged: () => setRefresh(value => value + 1) })
  return <div className="space-y-4">
    {sheet.dialog}
    <header className="flex flex-wrap items-center justify-between gap-3"><h2 className="oc-section-heading">Interview schedule</h2><SchedulingOverflowMenu items={sheet.items} /></header>
    {sheet.pending}
    <p className="text-sm text-muted-foreground">{sheet.download ? "Download the schedule sheet, fill in the interview times, then upload it for approval." : "Upload a schedule sheet of interview times for approval."}</p>
  </div>
}
