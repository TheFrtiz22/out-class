"use client"
import { userMessage } from "@/lib/user-message"
import { ActionWorkflow } from "@/components/product/action-workflow";
import { useConfirm } from "@/components/ui/confirm-dialog"
import { AvailabilityButton } from "@/components/availability/availability-button"
import { useTimeZone } from "@/contexts/time-zone"
import { timeZoneName } from "@/lib/time-format"
import { dayStartInstant } from "@/lib/wall-time"
import { LoadingState } from "@/components/ui/loading-state"
import { NativeSelect } from "@/components/ui/native-select"
import { RoundSelect } from "@/components/ui/round-select"
import { DateField } from "@/components/ui/date-picker"
import { Stepper, StepperNav } from "@/components/ui/stepper"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Copy, DoorOpen, MapPin, MoreHorizontal, Plus, Video } from "@/components/icons"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { pluralize } from "@/lib/copy/terms"
import { Button } from "@/components/ui/button"
import { getRoomWorkspace, removeInterviewRoomTime, renameInterviewRoom, setInterviewRoomExternallyBooked, setInterviewRoomOpen, setInterviewStaffingRequirement } from "@/lib/workspace-api"
import { EditableRoomName, ExternalBookingToggle, RoomBookingLink, RoomSavedReminder } from "./room-external-booking"
import { useDemoMode } from "@/contexts/demo-context"
import { type InterviewRoom, type RoomBooking, type RoomWorkspace, bookingsByTime, dayKey, slotHasInterviewers, slotInterviewerIds, slotTime } from "@/lib/interview-rooms"
import { InterviewBookingPublication } from "./booking-publication"
import { BookingPicker } from "./booking-picker"
import { CreateRoomDialog } from "./create-room-dialog"
import { PanelPreviewWorkspace } from "./panel-preview-workspace"
import { getRoundStaffingCoverage } from "@/lib/availability-workspace-read"
import { schedulingEntry, schedulingSections, bookingState, bookingProgress, sheetOnlyRound, sheetRoundSummary } from "@/lib/interview-scheduling-ui"
import { availabilityProgress, availabilityStepDone, availabilityWaitingLine, type AvailabilityProgress } from "@/lib/interview-availability-step"
import { AdminAvailabilityOverview } from "@/components/availability/admin-overview"
import { interviewSetupHref } from "@/lib/interview-setup"
import { addDays, localDateSchema, monday, today, type SessionCoverage } from "@/lib/availability"
import { staffingShortageSessionIds } from "@/lib/interview-staffing-capacity"
import { interviewRoundWeek } from "@/lib/interview-scheduling-context"
import { canLeaveWorkspace } from "@/lib/product-navigation"
import "./scheduling.css"
import Link from "next/link"
import { useAssignedInterviewRooms } from "./interview-read-scope"
import { SchedulingOverflowMenu, SchedulingToolsProvider } from "@/components/interviews/scheduling-tools"
import { useScheduleSheetTools } from "@/components/interviews/schedule-sheet-tools"
import { interviewEntryAction, interviewEntryHref, type InterviewRoomEntry } from "@/lib/interview-entry"
import { INTERVIEWER_ACCESS_ANCHOR, INTERVIEWER_ACCESS_PARAM, INTERVIEWER_ACCESS_SECTION, interviewerAccessHref, panelsWaitingSummary, roomsWaitingForPanelApproval } from "@/lib/interview-panel-approval"


export function RoomManager({ clubId, active = true, interviewerAccess }: { clubId: string; active?: boolean; interviewerAccess?: ReactNode }) {
  // The schedule reads on the leader's own clock; day filters are that zone's calendar days.
  const demo = useDemoMode(), zone = useTimeZone()
  const confirm = useConfirm()
  const assignedRooms = useAssignedInterviewRooms(clubId)
  // A retained draft is never authority to reveal a workspace on re-entry.
  // Advance synchronously so no frame exposes old content before the effect.
  const activation = useRef({ active, authority: assignedRooms, version: 0 })
  if (activation.current.active !== active || activation.current.authority !== assignedRooms) activation.current = { active, authority: assignedRooms, version: activation.current.version + 1 }
  const activationVersion = activation.current.version
  const [validatedVersion, setValidatedVersion] = useState(-1)
  const validated = validatedVersion === activationVersion
  const restoredActivation = useRef(-1)
  const [ownEntries, setOwnEntries] = useState<InterviewRoomEntry[]>([])

  const [data, setData] = useState<RoomWorkspace | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(true), [refresh, setRefresh] = useState(0)
  const [tab, setTab] = useState("rooms"), [round, setRound] = useState(""), [date, setDate] = useState(""), [week, setWeek] = useState(() => monday(today(zone)))
  const [create, setCreate] = useState(false), [source, setSource] = useState<InterviewRoom>(), [busy, setBusy] = useState(""), [notice, setNotice] = useState(""), [roomReminder, setRoomReminder] = useState(false)
  const [panelVisited, setPanelVisited] = useState(false), [autoStart, setAutoStart] = useState(false), [autoRequest, setAutoRequest] = useState(0), [autoFillPublished, setAutoFillPublished] = useState(false), [selectedSession, setSelectedSession] = useState("")
  const [coverage, setCoverage] = useState<Awaited<ReturnType<typeof getRoundStaffingCoverage>> | null>(null), [bookingSettingsOpen, setBookingSettingsOpen] = useState(false)
  // Interviewer replies for the selected round, read by the (always mounted) Availability step.
  const [replies, setReplies] = useState<{ roundId: string; progress: AvailabilityProgress } | null>(null)
  // Stable per round: the overview reloads whenever its onData changes.
  // Only an unfiltered read counts: with a Member role picked, the overview lists that role alone.
  const onAvailabilityData = useCallback((value: { members: { response: string }[] }, filter: { role: string }) => { if (!filter.role) setReplies({ roundId: round, progress: availabilityProgress(value.members) }) }, [round])
  // Schedules made outside OutClass: the sheet's ⋯ items, upload and pending review (schedule-sheet-tools.tsx).
  const sheet = useScheduleSheetTools(clubId, { roundId: round, downloadDisabled: !round, refresh, onChanged: () => setRefresh(v => v + 1), visible: active && validated })
  // The interviewer access section (INTERVIEWER_ACCESS_SECTION): opened by its own summary, the waiting notice, or a link (?access=open).
  const [accessOpen, setAccessOpen] = useState(false), [accessFocus, setAccessFocus] = useState(0)
  const accessSection = useRef<HTMLDetailsElement>(null), accessShown = useRef(0)
  const showAccess = useCallback(() => { setAccessOpen(true); setAccessFocus(v => v + 1) }, [])
  useEffect(() => {
    const section = accessSection.current
    // Once per request, as soon as the section is on the page (it mounts after the schedule loads).
    if (accessFocus === accessShown.current || !section || section.hidden) return
    accessShown.current = accessFocus
    section.scrollIntoView({ block: "start" }); section.querySelector("summary")?.focus({ preventScroll: true })
  })
  useEffect(() => { const changed = () => setRefresh(v => v + 1); window.addEventListener("outclass:interview-rounds-changed", changed); return () => window.removeEventListener("outclass:interview-rounds-changed", changed); }, []);
  const proposalGenerated = useCallback(() => { setTab("review"); const next = new URL(window.location.href); next.searchParams.set("schedule", "review"); next.searchParams.delete(INTERVIEWER_ACCESS_PARAM); window.history.replaceState(null, "", next.pathname + next.search) }, [])
  function url(section: string, roundId = round, filterDate = date, selectedWeek = week, sessionId = selectedSession) {
    const next = new URL(window.location.href)
    next.searchParams.set("schedule", section); next.searchParams.set("roundId", roundId); next.searchParams.delete(INTERVIEWER_ACCESS_PARAM)
    for (const [key, value] of [["date", filterDate], ["week", selectedWeek], ["sessionId", sessionId]]) { if (value) next.searchParams.set(key, value); else next.searchParams.delete(key) }
    return next.pathname + next.search
  }
  function navigateSection(section: string, auto = false, sessionId = selectedSession, fillPublished = false) {
    // Internal sections retain the same mounted draft; only changing round leaves it.
    setTab(section); setSelectedSession(sessionId); setNotice("")
    if (section === "fill" || section === "review") { setPanelVisited(true); if (auto) { setAutoFillPublished(fillPublished); setAutoStart(true); setAutoRequest(v => v + 1) } }
    window.history.pushState(null, "", url(section, round, date, week, sessionId))
  }
  useEffect(() => {
    if (!demo.ready || !active) return
    let current = true
    setLoading(true); setError("")
    getRoomWorkspace(clubId).then(value => { if (current) { setValidatedVersion(activationVersion); setData({ ...value, rounds: value.rounds.filter(r => r.type === "INTERVIEW" || r.type === "GROUP_INTERVIEW" || value.rooms.some(room => room.roundId === r.id)) }); setError("") } }).catch(() => { if (current) { setValidatedVersion(-1); setError("Could not load interview scheduling. Check your current access and retry.") } }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [clubId, refresh, demo.ready, active, activationVersion])
  useEffect(() => {
    if (!data || round) return
    const params = new URLSearchParams(window.location.search)
    const nextRound = data.rounds.find(r => r.id === params.get("roundId"))?.id ?? data.rounds[0]?.id ?? ""
    setRound(nextRound); setDate(localDateSchema.safeParse(params.get("date")).success ? params.get("date")! : ""); setSelectedSession(params.get("sessionId") ?? "")
    const nextWeek = (localDateSchema.safeParse(params.get("week")).success ? monday(params.get("week")!) : null) ?? interviewRoundWeek(data, nextRound)
    setWeek(nextWeek)
    const section = schedulingEntry(data, nextRound, params.get("schedule"))
    if (schedulingSections.includes(section as typeof schedulingSections[number])) { setTab(section); if (section === "fill" || section === "review") setPanelVisited(true) }
    if (params.get(INTERVIEWER_ACCESS_PARAM) === "open" && section === "review") showAccess()
  }, [data, round, week, showAccess])
  useEffect(() => {
    const back = () => {
      const params = new URLSearchParams(window.location.search)
      if (!active || params.get("interviewTab") && !["schedule", "availability"].includes(params.get("interviewTab")!)) return
      const nextRound = data?.rounds.find(r => r.id === params.get("roundId"))?.id ?? data?.rounds[0]?.id ?? round
      if (nextRound !== round && !canLeaveWorkspace()) { window.history.pushState(null, "", url(tab)); return }
      if (nextRound !== round) { setPanelVisited(false); setAutoStart(false) }
      setRound(nextRound); setDate(localDateSchema.safeParse(params.get("date")).success ? params.get("date")! : ""); setWeek(localDateSchema.safeParse(params.get("week")).success ? monday(params.get("week")!) : data ? interviewRoundWeek(data, nextRound) : week); setSelectedSession(params.get("sessionId") ?? "")
      const section = data ? schedulingEntry(data, nextRound, params.get("schedule")) : "rooms"; if (schedulingSections.includes(section as typeof schedulingSections[number])) { setTab(section); if (section === "fill" || section === "review") setPanelVisited(true) }
      if (data && params.get(INTERVIEWER_ACCESS_PARAM) === "open" && section === "review") showAccess()
    }
    if (active && validated && restoredActivation.current !== activationVersion) { restoredActivation.current = activationVersion; back() }
    const changed = () => setRefresh(v => v + 1)
    window.addEventListener("popstate", back); window.addEventListener("outclass:panels-changed", changed); window.addEventListener("outclass:availability-changed", changed)
    return () => { window.removeEventListener("popstate", back); window.removeEventListener("outclass:panels-changed", changed); window.removeEventListener("outclass:availability-changed", changed) }
  })
  useEffect(() => {
    if (!demo.ready) return
    let current = true
    assignedRooms().then(rows => { if (current) setOwnEntries(rows) }).catch(() => { if (current) setOwnEntries([]) })
    return () => { current = false }
  }, [clubId, demo.ready, refresh, assignedRooms])
  const roundTimezone = zone
  useEffect(() => {
    if (!round || !demo.ready || demo.isDemoEnabled) return
    let active = true
    getRoundStaffingCoverage({ clubId, roundId: round, ...(date ? { window: { start: dayStartInstant(date, roundTimezone).toISOString(), end: dayStartInstant(addDays(date, 1), roundTimezone).toISOString() } } : {}) }).then(value => { if (active) setCoverage(value) }).catch(() => { if (active) setError("Could not refresh session coverage. Retry before filling panels.") })
    return () => { active = false }
  }, [clubId, round, date, roundTimezone, refresh, demo.ready, demo.isDemoEnabled])
  const rooms = data?.rooms.filter(r => r.roundId === round && (!date || r.slots.some(s => dayKey(s.startTime, zone) === date))) ?? []
  const bookings = bookingsByTime(data?.bookings.filter(b => rooms.some(r => r.id === b.roomId) && (!date || dayKey(b.startTime, zone) === date)) ?? [])
  const shortageIds = useMemo(() => staffingShortageSessionIds(coverage?.slots ?? []), [coverage])
  const roundName = data?.rounds.find(r => r.id === round)?.name
  // The four ordered steps; "fill" is the auto-fill pass of Confirm interviewers.
  const step = tab === "fill" ? "review" : tab, stepIndex = schedulingSteps.findIndex(item => item.id === step)
  // A step shows a check only when it is actually done for this round, whichever step is open.
  const roundBooking = data?.rounds.find(r => r.id === round)?.booking
  const upcoming = (data?.rooms.filter(r => r.roundId === round) ?? []).flatMap(room => room.slots.filter(slot => +new Date(slot.startTime) > Date.now()).map(slot => ({ room, slot })))
  const assigned = upcoming.filter(({ room, slot }) => slotHasInterviewers(slot, room)).length
  const roundReplies = replies?.roundId === round ? replies.progress : null
  const stepDone: Record<string, boolean> = { availability: availabilityStepDone(roundReplies, upcoming.length), rooms: upcoming.length > 0, review: upcoming.length > 0 && assigned === upcoming.length, publish: !!roundBooking?.bookingPublishedAt && !roundBooking.bookingPaused }
  async function removeTime(roomId: string, slotId: string) {
    if (!(await confirm({ title: "Remove this time?", description: "It hasn't been booked.", confirmLabel: "Remove time", tone: "danger" }))) return
    setBusy(roomId); setError(""); setNotice("")
    try {
      await removeInterviewRoomTime({ clubId, roomId, slotId })
      setData(previous => previous ? { ...previous, rooms: previous.rooms.map(current => current.id === roomId ? { ...current, slots: current.slots.filter(slot => slot.id !== slotId) } : current) } : previous)
      setNotice("Time removed."); setRefresh(v => v + 1); window.dispatchEvent(new Event("outclass:staffing-changed"))
    } catch (error) { setError(userMessage(error, "Could not remove this time.")) } finally { setBusy("") }
  }
  // One rename path for the room card, the Manage room sheet and the bookings list.
  async function renameRoom(roomId: string, name: string) {
    await renameInterviewRoom({ clubId, roomId, name })
    setData(previous => previous ? { ...previous, rooms: previous.rooms.map(current => current.id === roomId ? { ...current, name } : current) } : previous)
    window.dispatchEvent(new Event("outclass:interview-room-renamed"))
  }
  // Optimistic: the box, check mark and amber tag flip on click; a failed save restores the previous state.
  async function markExternallyBooked(roomId: string, previousValue: string | null, booked: boolean) {
    const setValue = (externallyBookedAt: string | null) => setData(previous => previous ? { ...previous, rooms: previous.rooms.map(current => current.id === roomId ? { ...current, externallyBookedAt } : current) } : previous)
    setBusy(roomId); setError(""); setValue(booked ? previousValue ?? new Date().toISOString() : null)
    try { setValue((await setInterviewRoomExternallyBooked({ clubId, roomId, booked })).externallyBookedAt) }
    catch (error) { setValue(previousValue); setError(userMessage(error, "Could not update 25Live status.")) }
    finally { setBusy("") }
  }
  // Booked rooms nobody can open yet (any round). Owners get a link to the section; others learn who can act.
  // Not in Demo: its sample interviews open by assignment alone, so nothing there waits on an approval.
  const waitingRooms = data && !demo.isDemoEnabled ? roomsWaitingForPanelApproval(data.rooms, data.bookings) : []
  const waitingRound = (waitingRooms.find(room => room.roundId === round) ?? waitingRooms[0])?.roundId ?? round
  // A round booked only from approved schedule sheets has no OutClass times to collect availability for, assign or
  // publish: the page says what the sheets booked instead of showing those steps. Adding OutClass times brings them back.
  const sheetRound = !!data && !!round && sheetOnlyRound(data.rooms, round)
  const sheetFlow = sheetRound && !["rooms", "availability", "preview"].includes(tab)
  const sheetBooked = data?.bookings.filter(b => b.roundId === round).length ?? 0
  function openInterviewerAccess() {
    if (!data) return
    if (waitingRound !== round) {
      if (!canLeaveWorkspace()) return
      setWeek(interviewRoundWeek(data, waitingRound)); setDate(""); setRound(waitingRound); setAutoStart(false); setCoverage(null)
    }
    setTab("review"); setPanelVisited(true); setSelectedSession(""); setNotice(""); showAccess()
    const next = new URL(url("review", waitingRound, "", waitingRound === round ? week : interviewRoundWeek(data, waitingRound), ""), window.location.origin)
    next.searchParams.set(INTERVIEWER_ACCESS_PARAM, "open")
    window.history.pushState(null, "", next.pathname + next.search)
  }
  return <SchedulingToolsProvider>
    {sheet.dialog}
    {active && !validated && (error ? <div role="alert">{error} <Button variant="outline" onClick={() => setRefresh(v => v + 1)}>Retry</Button></div> : <LoadingState label="Loading interview scheduling…" layout="calendar" calendarView="week" rows={3} />)}
    <div hidden={!active || !validated}><div className="ir-manager space-y-4">
    <h2 className="sr-only">Interview schedule</h2>
    {sheet.pending}
    {validated && waitingRooms.length > 0 && <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/30 p-4">
      <div className="min-w-0"><p className="font-medium">Panels waiting for approval</p>
        <p className="text-sm text-muted-foreground">{panelsWaitingSummary(waitingRooms.length, !!interviewerAccess)}</p></div>
      {interviewerAccess && <Button asChild variant="outline"><a href={interviewerAccessHref(clubId, waitingRound)} onClick={event => { if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return; event.preventDefault(); openInterviewerAccess() }}>Review interviewers</a></Button>}
    </div>}
    {validated && error && <div role="alert" className="text-sm text-destructive">{error} <Button variant="outline" onClick={() => setRefresh(v => v + 1)}>Retry</Button></div>}{notice && <p role="status" className="text-sm">{notice}</p>}{roomReminder && <RoomSavedReminder onDismiss={() => setRoomReminder(false)} />}
    {!data && loading ? <LoadingState label="Loading interview scheduling…" layout="calendar" calendarView="week" rows={3} /> : data && <>
      <div className="flex flex-wrap items-center gap-2"><RoundSelect label="Recruitment round" includeAll={false} value={round} onChange={value => { if (!canLeaveWorkspace()) return; const nextWeek = interviewRoundWeek(data, value); setWeek(nextWeek); setDate(""); setRound(value); setPanelVisited(false); setAutoStart(false); setCoverage(null); setSelectedSession(""); const nextSection = schedulingEntry(data,value); setTab(nextSection); if (nextSection === "review") setPanelVisited(true); window.history.pushState(null, "", url(nextSection, value, "", nextWeek, "")) }} rounds={data.rounds} /><DateField label="Filter interview date" value={date} placeholder="All dates" clearLabel="All dates" onChange={value => { setDate(value); if (value) setWeek(monday(value)); window.history.pushState(null, "", url(tab, round, value, value ? monday(value) : week)) }} /><div className="ml-auto flex flex-wrap items-center gap-2">{coverage?.myEligible && <AvailabilityButton clubId={clubId} roundId={round} />}<SchedulingOverflowMenu items={[{ id: "preview", label: "Applicant preview", onSelect: () => navigateSection("preview") }, { id: "booking", label: "Booking settings", disabled: !roundBooking, onSelect: () => setBookingSettingsOpen(true) }, ...sheet.items]} /></div></div>
      {tab !== "bookings" && !sheetFlow && <Stepper label="Scheduling workflow" current={step} onSelect={navigateSection} steps={schedulingSteps.map(item => ({ ...item, complete: stepDone[item.id] }))} />}
      {!round ? <p className="rounded-xl border border-dashed p-4 text-sm">Add an interview round in Recruiting settings first.</p> : <>
        {sheetFlow && <div role="status" className="space-y-3 rounded-xl border bg-muted/30 p-4">
          <div><p className="font-medium">Booked from schedule sheets</p><p className="text-sm text-muted-foreground">{sheetRoundSummary(sheetBooked, waitingRooms.filter(room => room.roundId === round).length)}</p></div>
          <Button variant="outline" size="sm" onClick={() => navigateSection("rooms")}>Add OutClass interview times</Button>
        </div>}
        {roundReplies && !sheetRound && ["rooms", "review", "fill"].includes(tab) && (roundReplies.submitted === 0 && roundReplies.waiting > 0
          ? <div role="status" className="flex flex-col items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between"><p>No interviewer has shared availability yet. {availabilityWaitingLine(roundReplies)}</p><Button size="sm" variant="outline" onClick={() => navigateSection("availability")}>Collect availability</Button></div>
          : availabilityWaitingLine(roundReplies) && <p className="text-sm text-muted-foreground">{availabilityWaitingLine(roundReplies)}</p>)}
        <div hidden={tab !== "publish"}>{data.rounds.find(r=>r.id===round)?.booking && <InterviewBookingPublication key={`${round}:${data.rounds.find(r=>r.id===round)!.booking!.bookingRevision}`} clubId={clubId} roundId={round} settings={data.rounds.find(r=>r.id===round)!.booking!} cycles={data.cycles??[]} rooms={data.rooms.filter(r=>r.roundId===round)} onChanged={()=>setRefresh(v=>v+1)} onPublished={() => navigateSection("bookings")} onFixSlot={slotId => navigateSection("review", true, slotId)} onTimes={() => navigateSection("rooms")} settingsOpen={bookingSettingsOpen} onSettingsOpenChange={setBookingSettingsOpen} />}</div>
        <div hidden={tab !== "availability"}><AdminAvailabilityOverview key={round} clubId={clubId} roundId={round} week={week} onData={onAvailabilityData} onWeekChange={value => { setWeek(value); window.history.pushState(null, "", url(tab, round, date, value)) }} onOpenSession={(_roomId, slotId) => navigateSection("review", true, slotId)} /></div>
        <div hidden={!["rooms", "bookings", "preview"].includes(tab)} className="space-y-4"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-base font-medium">{tab === "bookings" ? "Bookings" : tab === "preview" ? "Applicant preview" : "Rooms and time slots"}</h3>{tab === "rooms" ? <Button variant={rooms.length ? "outline" : "default"} onClick={() => { setSource(undefined); setCreate(true) }}><Plus size={16}/>Add interview times</Button> : tab === "bookings" && (sheetRound ? interviewerAccess && <Button variant="outline" onClick={() => { navigateSection("review"); showAccess() }}>Interviewer access</Button> : <div className="flex items-center gap-3"><span className="text-sm text-muted-foreground">{data.rounds.find(r=>r.id===round)?.booking ? bookingState(data.rounds.find(r=>r.id===round)!.booking!,rooms) : "Draft"}</span><Button variant="outline" onClick={() => navigateSection("review")}>Edit schedule</Button></div>)}</div>
          <div hidden={tab !== "rooms"}><div className={rooms.length ? "ir-room-list" : ""}>{rooms.map(room => <RoomCard key={room.id} room={room} workspace={data} date={date} selectedSession={selectedSession} coverage={coverage?.slots ?? []} shortageIds={shortageIds} busy={busy === room.id || loading} onAutoFill={() => navigateSection("review", !!room.slots.some(s => s.panelScheduleVersionId), room.slots.find(s => +new Date(s.startTime) > Date.now())?.id ?? "")} onStaffing={async (needed, slotId) => { setBusy(room.id); setError(""); try { const saved = await setInterviewStaffingRequirement({ clubId, roomId: room.id, slotId, needed, revision: slotId ? room.slots.find(s => s.id === slotId)?.staffingRevision ?? 0 : room.staffingRevision ?? 0 }); setData(previous => previous ? { ...previous, rooms: previous.rooms.map(current => current.id !== room.id ? current : slotId ? { ...current, slots: current.slots.map(slot => slot.id === slotId ? { ...slot, interviewersNeeded: needed, staffingRevision: saved.revision } : slot) } : { ...current, interviewersNeeded: needed!, staffingRevision: saved.revision }) } : previous); setNotice("Saved. Check this room again under Confirm interviewers."); setRefresh(v => v + 1); window.dispatchEvent(new Event("outclass:staffing-changed")) } catch (error) { setError(userMessage(error, "Could not save staffing requirement.")) } finally { setBusy("") } }} onRename={name => renameRoom(room.id, name)} onRemoveTime={slotId => removeTime(room.id, slotId)} onExternalBooked={booked => markExternallyBooked(room.id, room.externallyBookedAt ?? null, booked)} onCopy={() => { setSource(room); setCreate(true) }} onToggle={async () => { if (room.isOpen && !(await confirm({ title: "Stop new bookings for this room?", description: "Booked interviews don’t change.", confirmLabel: "Stop bookings" }))) return; setBusy(room.id); try { const saved = await setInterviewRoomOpen({ roomId: room.id, open: !room.isOpen }); if (saved?.noLongerOffered) setNotice(offeredNotice(saved.noLongerOffered)); setRefresh(v => v + 1); window.dispatchEvent(new Event("outclass:staffing-changed")) } catch { setError("Could not update room.") } finally { setBusy("") } }} />)}</div>{!rooms.length && <div className="rounded-xl border border-dashed p-5"><h3 className="oc-card-heading">No rooms for {roundName}{date ? " on this date" : ""}</h3><p className="my-2 text-sm text-muted-foreground">Add a room and its times. You assign interviewers next.</p></div>}</div>
          {tab === "bookings" && (progress => progress ? <p className="text-sm text-muted-foreground">{bookingProgress(progress)}</p> : null)(data.rounds.find(r => r.id === round)?.progress)}
          {tab === "bookings" && <ul className="divide-y rounded-xl border">{bookings.map(b => <li key={b.id} className="flex flex-wrap justify-between gap-2 p-4"><div className="min-w-0"><span className="inline-flex min-w-0 flex-wrap items-center gap-x-1">{b.candidate} ·{(room => room ? <EditableRoomName room={room} disabled={busy === room.id} onRename={name => renameRoom(room.id, name)} className="" /> : null)(rooms.find(r => r.id === b.roomId))}</span><p className="text-xs text-muted-foreground">{bookingInterviewers(b, data)}</p></div>{ownEntries.filter(row => row.bookingId === b.id && row.canOpen).map(row => <Link key={row.id} className="inline-flex min-h-10 items-center text-sm underline" href={interviewEntryHref(row, typeof window === "undefined" ? undefined : window.location.href)}>{interviewEntryAction(row)}</Link>)}<span className="text-sm">{new Date(b.startTime).toLocaleDateString("en-US", { timeZone: zone, month: "short", day: "numeric" })} · {slotTime(b.startTime, zone)} · {timeZoneName(zone, b.startTime)}</span></li>)}{!bookings.length && <li className="p-4 text-sm text-muted-foreground">{date ? "No interviews on this date." : data.rounds.find(r => r.id === round)?.booking?.bookingPublishedAt ? "No one has booked yet." : "Publish the schedule to take bookings."}</li>}</ul>}
          {tab === "preview" && <BookingPicker key={round} rooms={data.rooms.filter(r => r.roundId === round)} clubName={data.clubName} roundName={roundName ?? "Interview"} preview />}
        </div>
        {panelVisited && !sheetRound && <div hidden={tab !== "fill" && tab !== "review"}>{<PanelPreviewWorkspace key={round} visible={tab === "fill" || tab === "review"} clubId={clubId} roundId={round} bookingSettings={data.rounds.find(r => r.id === round)?.booking} autoStart={autoStart} autoRequest={autoRequest} autoFillPublished={autoFillPublished} initialWindow={date && rooms[0] ? { start: dayStartInstant(date, zone).toISOString(), end: dayStartInstant(addDays(date, 1), zone).toISOString() } : undefined} initialSession={selectedSession} initialDate={date || undefined} onGenerated={proposalGenerated} onRooms={() => navigateSection("rooms")} onApproved={() => navigateSection("publish")} />}</div>}
        {tab === "publish" && data.rounds.find(r => r.id === round)?.questions === 0 && <p className="text-sm text-muted-foreground">Optional: this round has no interview questions yet, so interviewers start with an empty list. {data.canEditQuestions ? <Link href={interviewSetupHref(clubId, round)} className="underline underline-offset-4">Add questions</Link> : "A President, Vice-president or Board member can add them under Questions."}</p>}
        {interviewerAccess && <details ref={accessSection} id={INTERVIEWER_ACCESS_ANCHOR} open={accessOpen} onToggle={event => setAccessOpen(event.currentTarget.open)} hidden={tab !== "fill" && tab !== "review"} className="scroll-mt-24 border-t pt-2"><summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">{INTERVIEWER_ACCESS_SECTION}</summary>{interviewerAccess}</details>}
        {stepIndex >= 0 && !sheetFlow && <StepperNav onBack={stepIndex > 0 ? () => navigateSection(schedulingSteps[stepIndex - 1].id) : undefined} backLabel={stepIndex > 0 ? `Back: ${schedulingSteps[stepIndex - 1].label}` : undefined}
          onNext={stepIndex < schedulingSteps.length - 1 ? () => navigateSection(schedulingSteps[stepIndex + 1].id) : undefined} nextLabel={stepIndex < schedulingSteps.length - 1 ? `Next: ${schedulingSteps[stepIndex + 1].label}` : undefined}
          nextDisabled={step === "rooms" && !upcoming.length || step === "review" && !assigned} />}
      </>}
      {create && <CreateRoomDialog clubId={clubId} workspace={{ ...data, rounds: data.rounds.filter(r => r.id === round) }} source={source} initialDate={date || undefined} onClose={() => setCreate(false)} onCreated={(_created, noLongerOffered) => { setCreate(false); setNotice(`Interview times saved.${noLongerOffered ? ` ${offeredNotice(noLongerOffered)}` : ""}`); navigateSection("review"); setRoomReminder(true); setRefresh(v => v + 1); window.dispatchEvent(new Event("outclass:staffing-changed")) }} />}
    </>}
  </div></div></SchedulingToolsProvider>
}
/** The interviewers for one booking, shown on the row itself. */
function bookingInterviewers(booking: RoomBooking, workspace: RoomWorkspace) {
  const room = workspace.rooms.find(r => r.id === booking.roomId)
  const ids = slotInterviewerIds(room?.slots.find(s => s.id === booking.slotId), room)
  return ids.length ? `With ${ids.map(id => workspace.members.find(m => m.id === id)?.name ?? "Former member").join(", ")}` : "No interviewer assigned yet"
}
/** Retiring an outdated room approval can take published times out of booking. */
function offeredNotice(count: number) { return `${count} ${count === 1 ? "time slot is" : "time slots are"} no longer offered until interviewers are confirmed.` }
const schedulingSteps = [{ id: "availability", label: "Availability" }, { id: "rooms", label: "Set interview times" }, { id: "review", label: "Confirm interviewers" }, { id: "publish", label: "Publish schedule" }]

type RoomProps = { room: InterviewRoom; workspace: RoomWorkspace; date: string; coverage: SessionCoverage[]; shortageIds: Set<string>; selectedSession: string; busy: boolean; onCopy: () => void; onToggle: () => void; onAutoFill: () => void; onStaffing: (needed: number | null, slotId?: string) => void; onRename: (name: string) => Promise<void>; onRemoveTime: (slotId: string) => void }
const slotDay = (value: string, zone: string) => new Date(value).toLocaleDateString("en-US", { timeZone: zone, month: "short", day: "numeric" })
const hasConfirmed = (room: InterviewRoom) => room.slots.some(s => !!s.panelScheduleVersionId)

/** The Manage room sheet: this room's time slots and settings. Interviewers are assigned in one place, Confirm interviewers. */
function RoomOptions({ room, date, coverage, shortageIds, selectedSession, busy, onCopy, onToggle, onStaffing, onRename, onRemoveTime }: RoomProps) {
  const zone = useTimeZone()
  const [expanded, setExpanded] = useState(false), [copied, setCopied] = useState("")
  // The per-slot number stays out of the way unless a time slot already differs from the room.
  const [perSlot, setPerSlot] = useState(() => room.slots.some(s => s.interviewersNeeded != null))
  useEffect(() => { if (room.slots.some(s => s.id === selectedSession)) setExpanded(true) }, [room.slots, selectedSession])
  const slots = room.slots.filter(s => !date || dayKey(s.startTime, zone) === date)
  const places = slots.reduce((n, s) => n + (+new Date(s.startTime) > Date.now() && room.isOpen ? Math.max(0, s.capacity - s.booked) : 0), 0)
  const confirmed = hasConfirmed(room), needed = room.interviewersNeeded ?? 2
  return <article className="ir-room-card">
    <div className="flex items-start justify-between gap-3"><div className="ir-symbol">{room.kind === "VIRTUAL" ? <Video /> : <DoorOpen />}</div><span className={`oc-status-label px-3 py-1 text-xs font-medium ${room.isOpen ? "bg-emerald-50 text-emerald-700" : "bg-muted text-muted-foreground"}`}>{room.isOpen ? "Open for booking" : "Bookings stopped"}</span></div>
    <h3 className="oc-card-heading mt-4"><EditableRoomName room={room} disabled={busy} onRename={onRename} className="" /></h3>
    {room.location !== room.name && <p className="mt-1 flex items-start gap-2 break-all text-sm text-muted-foreground"><MapPin className="mt-0.5 size-4 shrink-0" />{room.location}</p>}
    <p className="mt-3 text-xs text-muted-foreground">{room.duration} min{room.buffer ? ` + ${room.buffer} min buffer` : ""} · {pluralize(places, "open place")} · {timeZoneName(zone, slots[0]?.startTime ?? Date.now())}</p>
    <div className="mt-3 flex flex-wrap items-end gap-3"><label className="ir-field">Interviewers per time slot<NativeSelect aria-label={`Interviewers per time slot for ${room.name}`} disabled={busy || confirmed} value={needed} onChange={e => onStaffing(Number(e.target.value))}>{[1, 2, 3, 4, 5, 6, 7, 8].map(n => <option key={n} value={n}>{n}</option>)}</NativeSelect></label>{!confirmed && !perSlot && <Button variant="ghost" size="sm" onClick={() => setPerSlot(true)}>Different for one time slot</Button>}</div>
    {confirmed && <p className="mt-2 text-xs text-muted-foreground">Change this under Confirm interviewers.</p>}
    <div className="ir-room-slots">{slots.slice(0, expanded ? slots.length : 8).map(s => { const available = coverage.find(c => c.id === s.id), past = +new Date(s.startTime) <= Date.now(); return <div key={s.id} className={`${s.booked >= s.capacity ? "is-full" : ""} ${selectedSession === s.id ? "ring-2 ring-primary" : ""}`}>
      <span>{slotDay(s.startTime, zone)}</span><strong>{slotTime(s.startTime, zone)}</strong>
      <small>{s.booked}/{s.capacity} booked · {s.panelScheduleVersionId ? s.publishedPanelMemberIds?.length ?? 0 : room.approvedPanelMemberIds?.length ?? 0} of {s.interviewersNeeded ?? needed} interviewers{past ? " · Past" : available ? ` · ${available.availableMemberIds.length} available` : ""}</small>
      {!past && available && shortageIds.has(s.id) && <small className="text-muted-foreground">Not enough interviewers available</small>}
      {perSlot && !s.panelScheduleVersionId && <NativeSelect density="compact" aria-label={`Interviewers for ${slotDay(s.startTime, zone)} ${slotTime(s.startTime, zone)}`} disabled={busy} value={s.interviewersNeeded ?? "inherit"} onChange={e => onStaffing(e.target.value === "inherit" ? null : Number(e.target.value), s.id)}><option value="inherit">Same as room ({needed})</option>{[1, 2, 3, 4, 5, 6, 7, 8].map(n => <option key={n} value={n}>{n} interviewers</option>)}</NativeSelect>}
      {s.booked === 0 && !slotHasInterviewers(s, room) && <Button variant="ghost" size="sm" disabled={busy} aria-label={`Remove time ${slotTime(s.startTime, zone)} ${slotDay(s.startTime, zone)}`} onClick={() => onRemoveTime(s.id)}>Remove</Button>}
    </div> })}</div>
    {slots.length > 8 && <Button variant="ghost" size="sm" onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : `Show all ${slots.length} time slots`}</Button>}
    <div className="mt-4 flex flex-wrap items-center gap-2 border-t pt-4"><Button variant="outline" size="sm" onClick={onCopy}><Copy size={14} />Add dates</Button><Button variant="outline" size="sm" onClick={async () => { try { await navigator.clipboard.writeText(`${window.location.origin}/interviews/book?clubId=${encodeURIComponent(room.clubId)}&roundId=${encodeURIComponent(room.roundId)}`); setCopied("Booking link copied.") } catch { setCopied("Could not copy. Your browser may require clipboard access.") } }}>Copy booking link</Button>
      <DropdownMenu><DropdownMenuTrigger asChild><IconButton variant="outline" className="ml-auto" aria-label={`More actions for ${room.name}`} disabled={busy}><MoreHorizontal aria-hidden="true" /></IconButton></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem className="min-h-11" disabled={busy} onSelect={onToggle}>{room.isOpen ? "Stop bookings" : "Reopen bookings"}</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div>
    {copied && <p role="status" className="mt-2 text-xs text-muted-foreground">{copied}</p>}
  </article>
}

/** One room: where it is, its time slots and who interviews there. */
function RoomCard({ onExternalBooked, ...props }: RoomProps & { onExternalBooked: (booked: boolean) => void }) {
  const { room, workspace } = props
  const zone = useTimeZone()
  const [manage, setManage] = useState(false)
  const confirmed = hasConfirmed(room)
  const ids = confirmed ? [...new Set(room.slots.flatMap(s => s.publishedPanelMemberIds ?? []))] : room.panelMemberIds
  const names = ids.map(id => workspace.members.find(m => m.id === id)?.name ?? "Former member")
  const upcoming = [...room.slots].sort((a, b) => +new Date(a.startTime) - +new Date(b.startTime)), first = upcoming[0], last = upcoming.at(-1)
  const days = new Set(upcoming.map(s => slotDay(s.startTime, zone))).size
  const when = !first ? "No times yet" : days > 1 ? `${slotDay(first.startTime, zone)} to ${slotDay(last!.startTime, zone)}` : `${slotDay(first.startTime, zone)}, ${slotTime(first.startTime, zone)} to ${slotTime(last!.endTime, zone)}`
  return <article className="ir-room-row">
    <div className="min-w-0"><h4 className="min-w-0 text-sm font-semibold"><EditableRoomName room={room} disabled={props.busy} onRename={props.onRename} className="text-sm font-semibold" /></h4>
      <p className="break-words text-xs text-muted-foreground">{room.location !== room.name && `${room.location} · `}{when} · {pluralize(room.slots.length, "time slot")}{room.isOpen ? "" : " · Bookings stopped"}</p></div>
    <p className="flex min-w-0 flex-wrap items-center gap-x-2 text-sm"><span className="sr-only">Interviewers: </span><span className={names.length ? "min-w-0 break-words" : "text-muted-foreground"}>{names.length ? `${names.join(", ")}${confirmed || room.approvedPanelMemberIds?.length ? "" : " · not confirmed yet"}` : `Needs ${pluralize(room.interviewersNeeded ?? 2, "interviewer")}`}</span><Button variant="link" size="sm" className="h-auto min-h-9 p-0" disabled={props.busy} onClick={props.onAutoFill} aria-label={`${names.length ? "Edit" : "Assign"} interviewers for ${room.name}`}>{names.length ? "Edit" : "Assign"}</Button></p>
    <div className="flex flex-wrap items-center gap-x-3"><ExternalBookingToggle room={room} disabled={props.busy} onChange={onExternalBooked} />{!room.externallyBookedAt && <RoomBookingLink variant="link" />}</div>
    <ActionWorkflow title="Manage room" trigger={<>Manage<span className="sr-only"> room {room.name}</span></>} presentation="sheet" open={manage} onOpenChange={setManage}><RoomOptions {...props} /></ActionWorkflow>
  </article>
}
