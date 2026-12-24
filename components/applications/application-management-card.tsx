"use client"
import { useTimeZone } from "@/contexts/time-zone"
import { ArrowRight } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { StatusPill } from "@/components/ui/status-pill"
import { Progress } from "@/components/ui/progress"
import { applicationResponseProgress } from "@/lib/student-applications"
import { recruitmentDeadline } from "@/lib/recruitment-presentation"
import { deadlinePassed, serverClock } from "@/lib/server-clock"
import { ClubLogo } from "@/components/club-logo"
import type { StudentApplication } from "./application-form"
import { applicantDate } from "./application-status-card"
import { DEFAULT_CLUB_COLOR } from "@/lib/club-colors"
import { clubMonogram } from "@/lib/club-assets"

export function ApplicationManagementCard({ application: app, deadline, sample = false, now, onOpen }: { application: StudentApplication; deadline?: Date | string; sample?: boolean; /** Server time (ms) from the list's server-anchored clock. */ now?: number; onOpen: () => void }) {
  const timeZone = useTimeZone()
  const draft = app.status === "DRAFTING"
  const progress = applicationResponseProgress(app.club.questions, app.answers)
  const due = recruitmentDeadline(deadline || app.club.applicationDeadline)
  // Closed by the server's clock (lib/server-clock.ts), never this device's own.
  const closed = app.club.applicationOpen === false || deadlinePassed(due, now ?? serverClock.now())
  return <article className="oc-application-management-row">
    <ClubLogo clubId={app.clubId} logoUrl={app.club.logoUrl} marketing={app.club.marketing} text={clubMonogram(app.club.name)} color={app.club.color || DEFAULT_CLUB_COLOR} />
    <div className="oc-management-body min-w-0 flex-1"><h2>{app.club.name}</h2><p>{draft ? progress.total ? `${progress.completed} of ${progress.total} required responses ready` : "No required club questions" : app.submittedAt ? `Submitted ${applicantDate(app.submittedAt, timeZone)}` : "Submitted application"}</p>
      {/* One plain line: the deadline if there is one, and whether applications are closed; no "not published" line beside a closed notice. */}
      {draft && <><p data-deadline-line>{due ? <>{`${sample ? "Sample deadline" : "Deadline"} · ${applicantDate(due, timeZone)}`}{closed && <strong className="font-medium"> · Applications closed</strong>}</> : closed ? <strong className="font-medium">Applications closed</strong> : "No deadline yet"}</p><Progress value={progress.percent} className="oc-draft-progress" aria-label={`Required responses ready for ${app.club.name}`} /><p>{closed ? "Applications are closed, so this draft can’t be submitted. You can still view or save it." : progress.ready ? "Required responses ready. Review your profile before submitting." : "Your draft is saved; nothing has been submitted."}</p></>}</div>
    <StatusPill status={app.status} className="oc-management-state" />
    {/* A closed club cannot take a submission, so continuing is not the primary action. */}
    <Button variant={draft && !closed ? "default" : "outline"} data-application-id={app.id} onClick={onOpen}>{draft ? closed ? "View draft" : "Continue draft" : "View responses"}<ArrowRight size={16} aria-hidden="true" /></Button>
  </article>
}
