"use client"
import { useTimeZone } from "@/contexts/time-zone"
import { LoadingState } from "@/components/ui/loading-state"
import { ArrowRight } from "@/components/icons"
import { useEffect, useState } from "react"
import Link from "next/link"
import { getAssignedInterviewRooms, getInterviewBookingPublication, type getClubWorkspaceOverview } from "@/lib/workspace-api"
import { interviewEntryAction, interviewEntryHref, interviewTimingContext } from "@/lib/interview-entry"
import { interviewCapabilities } from "@/lib/interview-access"
import { memberDate } from "@/components/member-overview"
import { Button } from "@/components/ui/button"
type Overview = Awaited<ReturnType<typeof getClubWorkspaceOverview>>
export function DashboardPreparation({ clubId, booking, member }: { clubId: string; booking: Overview["operations"]["bookings"][number]; member: Overview["membership"] }) {
  const timeZone = useTimeZone()
  const [result, setResult] = useState<{ coverage: Awaited<ReturnType<typeof getInterviewBookingPublication>>; entries: Awaited<ReturnType<typeof getAssignedInterviewRooms>> } | null>(null), [error, setError] = useState(""), [retry, setRetry] = useState(0)
  useEffect(() => { let current = true; setResult(null); setError(""); if (!booking.roundId) { setError("This booking has no active round."); return } Promise.all([getInterviewBookingPublication({ clubId, roundId: booking.roundId }), interviewCapabilities(member).participate ? getAssignedInterviewRooms(clubId) : Promise.resolve([])]).then(([coverage, entries]) => { if (current) setResult({ coverage, entries }) }).catch(() => { if (current) setError("Current panel validation could not load. Retry before preparing this session.") }); return () => { current = false } }, [clubId, booking.roundId, retry, member])
  const coverage = result?.coverage.slots.find(s => s.slotId === booking.slot.id), entry = result?.entries.find(e => e.bookingId === booking.id && e.canOpen)
  return <div className="oc-dashboard-detail space-y-5 py-5"><div className="oc-preparation-context"><p>{memberDate(booking.slot.startTime, timeZone)} · {booking.slot.location}</p><p>{booking.candidate} · {booking.round?.name}</p></div><p>{booking.kitQuestions ? `${booking.kitQuestions} interview questions ready.` : "No interview questions yet."}</p>{error && <p role="alert">{error} <Button variant="outline" onClick={() => setRetry(n => n + 1)}>Retry validation</Button></p>}{!result && !error && <LoadingState label="Checking official panel, availability and conflicts…" layout="schedule" rows={3} />}{result && <><section className="oc-panel-validation space-y-3" data-ready={coverage?.bookable ?? false}><h3 className="oc-card-heading">Official panel</h3><p>{coverage?.bookable ? "Schedule and interviewers look good." : "Fix this so applicants can book."}</p>{coverage?.reasons.length ? <ul className="list-disc space-y-2 pl-5">{coverage.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul> : !coverage && <p>Booking is closed for this time. Check the schedule.</p>}</section>{entry ? <><p>{entry.candidate} · {entry.interviewers.length ? `With ${entry.interviewers.join(", ")}` : "Your assigned panel"}</p><p className="text-sm text-muted-foreground">{interviewTimingContext(entry)}</p><Link className="oc-command-link" href={interviewEntryHref(entry)}>{interviewEntryAction(entry)} <ArrowRight aria-hidden="true" size={14} /></Link></> : <p className="text-sm text-muted-foreground">Only assigned interviewers can open this interview.</p>}<Link className="oc-command-link" href={`/club/${clubId}/workspace?section=recruitment&tool=interviews&interviewTab=schedule&roundId=${booking.roundId}&slotId=${booking.slot.id}`}>Review scheduling & staffing <ArrowRight aria-hidden="true" size={14} /></Link></>}</div>
}
