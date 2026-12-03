"use client"
import { useTimeZone } from "@/contexts/time-zone"
import Link from "next/link"
import { RecruitmentOffer } from "./recruitment-offer"
import { ArrowLeft, ArrowRight, CalendarDays } from "@/components/icons"
import { ApplicantBooking } from "@/components/interviews/applicant-booking"
import { ClubLogo } from "@/components/club-logo"
import { Button } from "@/components/ui/button"
import { applicationStatusLabels, applicationNextStep } from "@/lib/student-applications"
import { isApplicationDecision } from "@/lib/application-presentation"
import { ApplicationStatusProgress, InstructionsText, applicantDate, decisionLetterHref } from "./application-status-card"
import type { StudentApplication } from "./application-form"
import { DEFAULT_CLUB_COLOR } from "@/lib/club-colors"
import { PageHeader } from "@/components/ui/page-header"
import { clubMonogram } from "@/lib/club-assets"

export function ApplicationStatusDetail({ application: app, notice, onBack, onResponses, onCalendar, onRefresh, onBookingChanged, onMyClubs }: {
  application: StudentApplication; notice: string; onBack: () => void; onResponses: () => void; onCalendar: () => void; onRefresh: () => void; onBookingChanged: () => void; onMyClubs: () => void;
}) {
  const timeZone = useTimeZone()
  const decision = isApplicationDecision(app.status)
  const history = app.status === "INTERVIEWING" ? app.bookings.filter(booking => booking.roundId && booking.roundId !== app.round?.id) : app.bookings
  return <>
    <Button variant="ghost" size="sm" className="-ml-3" onClick={onBack}><ArrowLeft size={16} />Status</Button>
    <header className="flex items-start gap-4">
      <ClubLogo clubId={app.clubId} logoUrl={app.club.logoUrl} marketing={app.club.marketing} text={clubMonogram(app.club.name)} color={app.club.color || DEFAULT_CLUB_COLOR} />
      <div className="min-w-0"><p className="oc-eyebrow">{decision ? "Decision received" : "Application progress"}</p><PageHeader title={app.club.name} focusable />
        {app.submittedAt && <p className="mt-2 text-xs text-muted-foreground">Submitted {applicantDate(app.submittedAt, timeZone)}</p>}</div>
    </header>
    <p role="status" className={notice ? "text-sm text-muted-foreground" : "sr-only"}>{notice}</p>
    <section className="oc-status-detail-update" data-status={app.status} aria-label="Current application status">
      <h2 className="oc-section-heading">{applicationStatusLabels[app.status]}</h2>
      {!decision && app.round?.name && <p className="mt-2 text-sm text-muted-foreground">Current club round · {app.round.name}</p>}
      <p className="mt-3 text-sm leading-6 text-muted-foreground"><InstructionsText text={applicationNextStep(app.status)} href={decisionLetterHref(app)} /></p>
      {!!app.decisionLetters?.length && <Button asChild className="mt-4"><Link href={`/applications/${encodeURIComponent(app.id)}/decision`}>View Decision</Link></Button>}
      {!app.decisionLetters?.length && decision && <p className="mt-2 text-xs text-muted-foreground">Formal letter unavailable for this historical decision.</p>}
      {!app.decisionLetters?.length && (app.status === "ACCEPTED" || app.recruitmentOffer) && <RecruitmentOffer application={app} onChanged={onRefresh} onMyClubs={onMyClubs} />}
      {app.status === "WAITLISTED" && !app.decisionLetters?.length && <p className="mt-2 text-sm text-muted-foreground">No decision date has been provided on OutClass.</p>}
      <div className="mt-5"><ApplicationStatusProgress application={app} /></div>
    </section>
    {app.status === "INTERVIEWING" && <section aria-label="Interview scheduling"><ApplicantBooking key={app.id} applicationId={app.id} onChanged={onBookingChanged} heading /></section>}
    {history.length > 0 && <details className="rounded-lg border px-4"><summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">Recorded interviews · {history.length}</summary><ul className="divide-y pb-3">{history.map(booking => <li key={booking.id} className="flex gap-3 py-3 text-sm"><CalendarDays size={16} className="mt-1 shrink-0" aria-hidden="true" /><div><p>{applicantDate(booking.slot.startTime, timeZone)}</p><p className="mt-1 text-xs text-muted-foreground">Ends {applicantDate(booking.slot.endTime, timeZone)} · {booking.slot.location || "Location not provided"}</p></div></li>)}</ul></details>}
    <div className="flex flex-wrap gap-2 border-t pt-4">
      <Button variant="outline" onClick={onResponses}>View submitted responses<ArrowRight size={16} /></Button>
      <Button variant="ghost" onClick={onCalendar}><CalendarDays size={16} />Open calendar</Button>
    </div>
  </>
}
