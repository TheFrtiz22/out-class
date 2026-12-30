"use client";
import { TERMS } from "@/lib/copy/terms";
import { UserFacingError } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { useTimeZone } from "@/contexts/time-zone"
import { formatDateTime } from "@/lib/time-format"
import { instantToWallTime, wallTimeToInstant, wallTimeZoneName } from "@/lib/wall-time"
import { MeetingGroupInvitation } from "@/components/meeting-group-invitation"
import { useEditorDraft } from "@/hooks/use-editor-draft"
import { AutosaveStatus } from "@/components/ui/autosave-status"

import { LoadingState } from "@/components/ui/loading-state"
import { EmptyState } from "@/components/ui/empty-state"
import { NativeSelect } from "@/components/ui/native-select"
import "@/components/shell/responsive-workspace.css"
import Link from "next/link";
import dynamic from "next/dynamic";
import { ActionWorkflow } from "@/components/product/action-workflow";
import { Sheet, SheetContent, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { flushEditors } from "@/lib/autosave-navigation";
import { meetingIsUpcoming } from "@/lib/meeting-presentation";
import { CalendarClock, CalendarDays, MapPin, ArrowRight, Plus } from "@/components/icons";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRevalidate } from "@/hooks/use-revalidate";
import { useDemoMode } from "@/contexts/demo-context";
import { useAuth } from "@/contexts/auth-context";
import { useConfirmOnce } from "@/components/ui/confirm-dialog";
import { ATTENDANCE_SHEET_IMPORT_PERMISSIONS, canRemoveAttendance, hasPermission } from "@/lib/permissions";
import {
  listMeetings,
  saveMeeting,
  getMeeting,
  issueMeetingCheckIn,
  closeMeetingCheckIn,
  meetingAttendance,
  removeMeetingAttendance,
} from "@/lib/workspace-api";
import { meetingInputSchema, resourceSchema } from "@/lib/meetings";
import { OutClassQRCode } from "@/components/qr/outclass-qr-code";
import { QrPresentButton, QrPresenterDialog } from "@/components/qr/qr-presenter-dialog";
import { Button } from "@/components/ui/button";
import { ClubExportLink } from "@/components/club-export-link";
import { clubFeatureOn } from "@/lib/club-features";
const AttendanceSheetImporter = dynamic(() => import("@/components/attendance-sheet-importer").then(m => m.AttendanceSheetImporter), { ssr: false });
import { SegmentedControl } from "@/components/ui/segmented-control";
import { PillSelect } from "@/components/ui/pill-select";
import { Toggle } from "@/components/ui/toggle";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { PageHeader } from "@/components/ui/page-header";
// The planner (heatmap and its reads) loads only when a leader opens it.
const MeetingTimePlanner = dynamic(() => import("@/components/availability/meeting-time-planner").then(module => module.MeetingTimePlanner), { loading: () => <LoadingState label="Loading member availability…" layout="calendar" calendarView="week" /> });
type Meeting = Awaited<ReturnType<typeof getMeeting>>;
/**
 * `clubIds` keeps an all-clubs list (no `clubId`) to those clubs, e.g. only clubs the person belongs to.
 * `filters` adds controls at the start of the filter row, so a page with its own club filter keeps one toolbar.
 */
export function MeetingList({ clubId, clubIds, filters, embedded = false, initialAudience = "ALL", personalOnly = false, openCreate = false }: { clubId?: string; clubIds?: string[]; filters?: ReactNode; embedded?: boolean; initialAudience?: string; personalOnly?: boolean; openCreate?: boolean }) {
  const timeZone = useTimeZone();
  const [meetings, setMeetings] = useState<Meeting[]>([]),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [period, setPeriod] = useState<"upcoming" | "past">("upcoming"),
    [audience, setAudience] = useState(initialAudience),
    [refresh, setRefresh] = useState(0), [activeId, setActiveId] = useState<string | null>(null), [notice, setNotice] = useState(""), [pollingId, setPollingId] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setMeetings([]);
    setError("");
    listMeetings(clubId)
      .then((value) => {
        if (current) setMeetings(value);
      })
      .catch(() => {
        if (current)
          setError("Could not load meetings. Please sign in and try again.");
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [clubId, refresh]);
  const { user } = useAuth(),
    member = user?.memberships.find((m) => m.clubId === clubId);
  const visible = meetings.filter(m => (clubId || !clubIds || clubIds.includes(m.clubId)) && (audience === "ALL" || m.audience === audience) && meetingIsUpcoming(m) === (period === "upcoming")).sort((a, b) => (period === "upcoming" ? 1 : -1) * (+new Date(a.date) - +new Date(b.date)));
  return <section className="oc-workspace-stack max-w-[var(--oc-content-width)]">
    {!embedded && <PageHeader title="Club meetings" action={clubId ? <Link className="text-sm underline" href="/meetings">All available meetings</Link> : undefined} />}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    <div className="oc-meeting-toolbar flex flex-wrap items-center gap-3 border-b pb-4">
      <div role="toolbar" aria-label="Meeting filters" className="flex flex-wrap items-center gap-3">
        {filters}
        <Toggle label="Show past" checked={period === "past"} onCheckedChange={past => setPeriod(past ? "past" : "upcoming")} />
        <PillSelect label="Audience" prefix="Audience" size="compact" active={audience !== "ALL"} value={audience} onChange={value => setAudience(value as typeof audience)} options={[{ value: "ALL", label: "All" }, { value: "RECRUITMENT", label: "Recruitment / Interest" }, { value: "MEMBERS", label: "Members" }]} />
      </div>
      {!personalOnly && clubId && hasPermission(member, "meetings.manage") && <div className="ms-auto flex flex-wrap items-center gap-2"><ActionWorkflow presentation="sheet" title="Find a meeting time" description="See when your active members are free, from the weekly availability they’ve saved." trigger={<><CalendarClock size={16} aria-hidden="true" />Find a meeting time</>}><MeetingTimePlanner clubId={clubId} /></ActionWorkflow><MeetingCreateAction clubId={clubId} initialOpen={openCreate} onSaved={() => { setPeriod("upcoming"); setAudience("ALL"); setNotice("Meeting created."); setRefresh(v => v + 1) }} /></div>}
    </div>

    {loading && <LoadingState label="Loading meetings…" layout="schedule" rows={3} />}
    {error && <div role="alert" className="oc-feedback"><p>{error}</p><Button variant="outline" onClick={() => setRefresh(v => v + 1)}>Retry</Button></div>}
    {!loading && !error && !visible.length && (audience === "ALL"
      // Unfiltered: no audience to blame, so the empty state doesn't name one.
      ? <EmptyState tone="outlined" density="compact" align="start" title={`No ${period} meetings`} description={period === "upcoming" ? "Nothing is scheduled yet." : "No meetings have happened yet."} />
      : <EmptyState tone="outlined" density="compact" align="start" title={`No ${period} meetings for this audience`} description={period === "upcoming" ? "Nothing is scheduled for this audience yet." : "No meetings for this audience have happened yet."} />)}
    <ul className="oc-meeting-list grid gap-2">{visible.map(meeting => <li key={meeting.id} className="min-w-0">
      <button type="button" onClick={() => setActiveId(meeting.id)} className="oc-content-panel group flex w-full text-left gap-3 hover:border-primary focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring sm:px-5 sm:py-4"><CalendarDays aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-primary" /><div className="min-w-0 flex-1"><p className="text-xs text-muted-foreground">{!clubId && `${meeting.club.name} · `}{meeting.audience === "MEMBERS" ? "Members" : "Recruitment / Interest"}{meeting.recap?.trim() ? " · Recap available" : ""}</p><h3 className="oc-card-heading mt-1 break-words">{meeting.title}</h3><p className="mt-1.5 flex flex-wrap items-start gap-x-4 gap-y-1 text-sm"><span>{formatDateTime(meeting.date, timeZone, { day: "weekday", zone: "short" })}{meeting.endDate && ` – ${formatDateTime(meeting.endDate, timeZone, { day: "weekday", zone: "short" })}`}</span><span className="flex min-w-0 items-start gap-1.5 break-words text-muted-foreground"><MapPin aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />{meeting.location}</span></p><span className="sr-only">Open agenda, resources and attendance</span></div><ArrowRight aria-hidden="true" className="mt-1 size-4 shrink-0" /></button>
      {!personalOnly && hasPermission(user?.memberships.find(m => m.clubId === meeting.clubId), "meetings.attendance") && <MeetingAttendanceState key={`${meeting.id}:${refresh}`} meeting={meeting} polling={pollingId === meeting.id} onOpen={setPollingId} />}
    </li>)}</ul>
    <Sheet open={!!activeId} onOpenChange={open => { if (!open && !document.querySelector('[data-saving="true"]')) void flushEditors().then(() => setActiveId(null)).catch(() => {}) }}><SheetContent className="oc-workspace-drawer w-full overflow-y-auto sm:max-w-[var(--oc-reading-width)]"><SheetTitle className="sr-only">Meeting details</SheetTitle><SheetDescription className="sr-only">Agenda, resources, and attendance.</SheetDescription>{activeId && <MeetingDetail id={activeId} onUpdated={() => { setRefresh(value => value + 1); setNotice("Meeting updated.") }} />}</SheetContent></Sheet>
  </section>;
}
export function MeetingCreateAction({ clubId, onSaved, initialOpen = false }: { clubId: string; onSaved?: () => void; initialOpen?: boolean }) {
  const [notice, setNotice] = useState("");
  // `?new=1` (Club home "New meeting") opens the form directly.
  const [open, setOpen] = useState(initialOpen);
  return <div className="space-y-2"><ActionWorkflow showCloseAction={false} title={TERMS.newMeeting} description="Choose a time, place, and audience. Add an agenda or resources when you’re ready." trigger={<><Plus size={16} aria-hidden="true" />{TERMS.newMeeting}</>} variant="default" open={open} onOpenChange={setOpen}>{done => <MeetingEditor clubId={clubId} onCancel={done} onSaved={() => { done(); setNotice("Meeting created."); onSaved?.() }} />}</ActionWorkflow>{!onSaved && notice && <p role="status" className="text-xs">{notice}</p>}</div>;
}

/** Fetch the existing permission-checked roster only on request; list browsing does not fan out roster queries.
 * Once opened, the count reloads when the person returns; only the most recently opened row follows a live
 * meeting (every 20s while this tab is visible). A failed update keeps the last good count and polling continues. */
function MeetingAttendanceState({ meeting, polling, onOpen }: { meeting: Meeting; polling: boolean; onOpen: (id: string) => void }) {
  const [count, setCount] = useState<number | null>(null), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), [opened, setOpened] = useState(false);
  const inFlight = useRef(false), sequence = useRef(0);
  useEffect(() => () => { sequence.current++ }, []);
  const load = useCallback(async () => {
    // Ticks never overlap, and a response from an older request never overwrites a newer one.
    if (inFlight.current) return;
    inFlight.current = true;
    const request = ++sequence.current;
    setOpened(true); setBusy(true);
    try { const rows = await meetingAttendance(meeting.clubId, meeting.id); if (request === sequence.current) { setCount(rows.length); setFailed(false) } }
    catch { if (request === sequence.current) setFailed(true) }
    finally { inFlight.current = false; if (request === sequence.current) setBusy(false) }
  }, [meeting.clubId, meeting.id]);
  const start = +new Date(meeting.date), end = meeting.endDate ? +new Date(meeting.endDate) : start + 2 * 3_600_000;
  const live = (now = Date.now()) => now >= start - 15 * 60_000 && now <= end;
  useEffect(() => {
    if (!opened || !polling) return;
    const timer = setInterval(() => { const now = Date.now(); if (document.visibilityState === "visible" && now >= start - 15 * 60_000 && now <= end) void load() }, 20_000);
    return () => clearInterval(timer);
  }, [opened, polling, load, start, end]);
  useRevalidate(load, { enabled: opened, scopes: ["meetings"] });
  const check = () => { onOpen(meeting.id); void load() };
  return <div className="mt-2 flex flex-wrap items-center gap-3 px-1 text-xs text-muted-foreground"><span role="status">{count === null ? failed ? "Attendance unavailable." : opened ? "Loading attendance…" : "" : `${count} recorded check-in${count === 1 ? "" : "s"}${failed ? " · Couldn’t update" : polling && live() ? " · updating live" : ""}`}</span>{(!opened || failed && count === null) && <Button size="sm" variant="ghost" disabled={busy} onClick={check}>{busy ? "Loading…" : failed ? "Try again" : "Check attendance"}</Button>}</div>;
}

function MeetingEditor({
  clubId,
  meeting,
  onSaved,
  onCancel,
}: {
  clubId: string;
  meeting?: Meeting;
  onSaved: (result: { returnedForApproval: boolean }) => void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""), [failed, setFailed] = useState(false);
  // Times are typed in the editor's saved time zone, fixed for the life of the form, and stored in UTC.
  const timeZone = useTimeZone(), [zone] = useState(timeZone);
  const initial = resourceSchema.array().safeParse(meeting?.resources || []);
  const [resources, setResources] = useState(
    initial.success ? initial.data : [],
  );
  const [fields,setFields] = useState(() => ({ title: meeting?.title ?? "", description: meeting?.description ?? "", date: instantToWallTime(meeting ? new Date(meeting.date) : new Date(), zone), endDate: instantToWallTime(meeting?.endDate, zone), location: meeting?.location ?? "", audience: meeting?.audience ?? "RECRUITMENT", agenda: meeting?.agenda ?? "", recap: meeting?.recap ?? "" }));
  const draftSave = useEditorDraft({ scope: { kind: "meeting", clubId, resourceId: meeting?.id ?? "new" }, value: { fields,resources }, restore: d=>{setFields(d.fields);setResources(d.resources)}, base: meeting ? String(meeting.revision) : "new" });
  const [tab, setTab] = useState("details");
  // An edit answers the last refusal ("End time must follow the start."), so the stale message goes with it.
  const change = (key: keyof typeof fields, value: string) => { setFields(current=>({...current,[key]:value})); if (failed) { setFailed(false); setMessage("") } };
  return (
    <form data-saving={busy} data-autosave-editor="true" onBlur={draftSave.onBlur} data-unsaved={draftSave.dirty}
      className="space-y-4"
      onInvalidCapture={event => { const field = event.target as HTMLElement; if (field.closest('section[hidden]')) setTab("resources"); else if (field.closest('div[hidden]')) setTab("details") }}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMessage(""); setFailed(false);
        try {
          const input = meetingInputSchema.safeParse({ ...fields, id: meeting?.id, clubId, resources, revision: meeting?.revision ?? 0, endDate: fields.endDate || null });
          if (!input.success) throw new UserFacingError(input.error.issues[0].message);
          await draftSave.flush();
          const saved = await saveMeeting({
            id: meeting?.id,
            clubId,
            title: fields.title,
            description: fields.description,
            date: wallTimeToInstant(fields.date, zone),
            endDate: fields.endDate
              ? wallTimeToInstant(fields.endDate, zone)
              : null,
            location: fields.location,
            audience: fields.audience,
            agenda: fields.agenda,
            recap: fields.recap,
            resources,
            revision: meeting?.revision || 0,
            timezone: zone,
          });
          await draftSave.clear();
          setMessage("Meeting published.");
          if (!meeting) {
            setFields(current=>({...current,title:"",description:"",location:"",agenda:"",recap:""}));
            setResources([]);
          }
          onSaved({ returnedForApproval: !!saved?.returnedForApproval });
        } catch (error) {
          setFailed(true);
          setMessage(
            userMessage(error, "Could not save."),
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <AutosaveStatus save={draftSave} />
      <SegmentedControl label="Meeting editor sections" size="compact" value={tab} onChange={setTab} options={[{ value: "details", label: "Details" }, { value: "content", label: "Description & agenda" }, { value: "resources", label: "Resources" }]} />
      <fieldset disabled={busy || !draftSave.ready || draftSave.recovery != null} className="space-y-4">
        <div hidden={tab !== "details"} className="space-y-4">
        <label className="block">
          Title
          <Input
            name="title"
            required
            maxLength={200}
            value={fields.title} onChange={e=>change("title",e.target.value)}
          />
        </label>
        <label className="block">
          Audience
          <NativeSelect
            name="audience"
            value={fields.audience} onChange={e=>change("audience",e.target.value)}
            className="mt-1 w-full"
          >
            <option value="RECRUITMENT">Recruitment / Interest</option>
            <option value="MEMBERS">Members</option>
          </NativeSelect>
        </label>
        <div className="grid gap-4 sm:grid-cols-2">
          <label>
            Starts ({wallTimeZoneName(fields.date, zone)})
            <Input
              name="date"
              type="datetime-local"
              required
              value={fields.date} onChange={e=>change("date",e.target.value)}
            />
          </label>
          <label>
            Ends (optional)
            <Input
              name="endDate"
              type="datetime-local"
              value={fields.endDate} onChange={e=>change("endDate",e.target.value)}
            />
          </label>
        </div>
        <label className="block">
          Location
          <Input
            name="location"
            required
            maxLength={500}
            value={fields.location} onChange={e=>change("location",e.target.value)}
          />
        </label>
        </div>
        <div hidden={tab !== "content"} className="space-y-4">
        {(["description", "agenda", ...(meeting ? ["recap" as const] : [])] as const).map((key) => (
          <label className="block capitalize" key={key}>
            {key.charAt(0).toUpperCase() + key.slice(1)}
            <Textarea
              name={key}
              rows={4}
              maxLength={key === "description" ? 10000 : 20000}
              value={fields[key]} onChange={e=>change(key,e.target.value)}
            />
          </label>
        ))}
        </div>
        <section hidden={tab !== "resources"} className="space-y-3">
          <h3 className="oc-card-heading ">Slides, files, and links</h3>
          <p className="text-xs text-muted-foreground">
            For member-only files, also restrict sharing with your file provider.
          </p>
          {resources.map((r, i) => (
            <div key={r.id} className="space-y-2 border-l pl-3">
              <label className="block text-sm">
                Resource label
                <Input
                  required
                  value={r.label}
                  onChange={(e) =>
                    setResources(
                      resources.map((v) =>
                        v.id === r.id ? { ...v, label: e.target.value } : v,
                      ),
                    )
                  }
                />
              </label>
              <label className="block text-sm">
                Resource / file URL
                <Input
                  required
                  type="url"
                  value={r.url}
                  onChange={(e) =>
                    setResources(
                      resources.map((v) =>
                        v.id === r.id ? { ...v, url: e.target.value } : v,
                      ),
                    )
                  }
                />
              </label>
              <label className="block text-sm">
                Type
                <NativeSelect
                  className="mt-1 w-full"
                  value={r.kind}
                  onChange={(e) =>
                    setResources(
                      resources.map((v) =>
                        v.id === r.id
                          ? { ...v, kind: e.target.value as typeof r.kind }
                          : v,
                      ),
                    )
                  }
                >
                  <option value="LINK">Link</option>
                  <option value="FILE">File</option>
                  <option value="SLIDES">Slides</option>
                </NativeSelect>
              </label>
              <Button
                type="button"
                variant="ghost"
                onClick={() =>
                  setResources(resources.filter((v) => v.id !== r.id))
                }
              >
                Remove resource {i + 1}
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            disabled={resources.length >= 30}
            onClick={() =>
              setResources([
                ...resources,
                { id: crypto.randomUUID(), label: "", url: "", kind: "LINK" },
              ])
            }
          >
            Add resource
          </Button>
        </section>
        <div className="flex justify-end gap-2 border-t pt-4"><Button type="button" variant="outline" onClick={async () => { try { await draftSave.flush(); onCancel() } catch { /* Inline recovery keeps the draft open. */ } }}>Cancel</Button><Button type="submit">{busy ? "Saving…" : meeting ? "Save changes" : "Create meeting"}</Button></div>
      </fieldset>
      <p role={failed ? "alert" : "status"} className={failed ? "text-sm text-destructive" : "text-sm"}>{message}</p>
    </form>
  );
}
/** `headerAction` is the page's own link (All meetings), placed in the title row rather than above it. */
export const MEETING_APPROVAL_NOTICE = "Saved. Changes go to OutClass for approval before they show on Events on Grounds.";
export function MeetingDetail({ id, onUpdated, headerAction }: { id: string; onUpdated?: () => void; headerAction?: ReactNode }) {
  const timeZone = useTimeZone();
  const [meeting, setMeeting] = useState<Meeting | null>(null),
    [approvalNotice, setApprovalNotice] = useState(""),
    [error, setError] = useState(""),
    [refresh, setRefresh] = useState(0);
  const { user } = useAuth();
  useEffect(() => {
    let current = true;
    setMeeting(null);
    setError("");
    getMeeting(id)
      .then((value) => {
        if (current) setMeeting(value);
      })
      .catch((e) => {
        if (current)
          setError(userMessage(e, "Meeting unavailable."));
      });
    return () => {
      current = false;
    };
  }, [id, refresh]);
  if (error)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
        {error}
        <Button variant="outline" size="sm" onClick={() => setRefresh((v) => v + 1)}>
          Retry
        </Button>
      </div>
    );
  if (!meeting) return <LoadingState label="Loading meeting…" layout="form" rows={3} />;
  const member = user?.memberships.find((m) => m.clubId === meeting.clubId),
    resources = resourceSchema.array().safeParse(meeting.resources),
    canManage = hasPermission(member, "meetings.manage");
  return (
    <article className="max-w-[var(--oc-content-width)] space-y-6">
      <header className="space-y-3 border-b pb-5">
        {approvalNotice && <p role="status" className="text-sm">{approvalNotice}</p>}
        <p className="text-sm text-muted-foreground">
          {meeting.club.name} ·{" "}
          {meeting.audience === "MEMBERS"
            ? "Member meeting"
            : "Recruitment / Interest"}
        </p>
        {/* Managers edit from the title row, not from the bottom of a long page. */}
        <PageHeader title={meeting.title} action={headerAction || canManage ? <div className="flex flex-wrap items-center gap-3">{headerAction}{canManage && <ActionWorkflow showCloseAction={false} title="Edit meeting" description="Update the meeting details, agenda, recap, or shared resources." trigger="Edit meeting">{done => <MeetingEditor key={meeting.revision} clubId={meeting.clubId} meeting={meeting} onCancel={done} onSaved={result => { done(); setApprovalNotice(result.returnedForApproval ? MEETING_APPROVAL_NOTICE : ""); setRefresh(v => v + 1); onUpdated?.() }} />}</ActionWorkflow>}</div> : undefined} />
        <p className="text-sm font-medium">
          {formatDateTime(meeting.date, timeZone, { day: "weekday", zone: "short" })}
          {meeting.endDate &&
            ` – ${formatDateTime(meeting.endDate, timeZone, { day: "weekday", zone: "short" })}`}{" "}
          · {meeting.location}
        </p>
        {meeting.description && <p className="whitespace-pre-wrap text-sm leading-6">{meeting.description}</p>}
      </header>
      {canManage && <MeetingGroupInvitation meeting={meeting} />}
      {(["agenda", "recap"] as const).map((key) => (
        <section key={key} className="space-y-2 border-t pt-4">
          <h2 className="oc-section-heading capitalize">{key}</h2>
          <p className="whitespace-pre-wrap text-sm leading-7">
            {meeting[key] || `No ${key} has been added yet.`}
          </p>
        </section>
      ))}
      <section className="space-y-2 border-t pt-4">
        <h2 className="oc-section-heading">Resources</h2>
        {resources.success && resources.data.length ? (
          resources.data.map((r) => (
            <a
              key={r.id}
              className="flex min-h-11 items-center break-words text-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
              href={r.url}
              target="_blank"
              rel="noreferrer"
            >
              {r.label} · {r.kind.toLowerCase()}<span className="sr-only"> (opens in a new tab)</span>
            </a>
          ))
        ) : (
          <p className="text-sm text-muted-foreground">
            No resources added yet.
          </p>
        )}
      </section>
      {hasPermission(member, "meetings.attendance") && (
        <MeetingAttendance meeting={meeting} member={member} />
      )}
    </article>
  );
}
function MeetingAttendance({ meeting, member }: { meeting: Meeting; member: Parameters<typeof hasPermission>[0] }) {
  const demo = useDemoMode(), timeZone = useTimeZone();
  // A paper sign-in sheet, typed up: the president-granted "Upload sign-in sheets" permission with attendance
  // access (ATTENDANCE_SHEET_IMPORT_PERMISSIONS), behind the club's CSV switch; only once the meeting has begun.
  const { user: account } = useAuth();
  const sheetUpload = !demo.isDemoEnabled && ATTENDANCE_SHEET_IMPORT_PERMISSIONS.every(permission => hasPermission(member, permission))
    && clubFeatureOn(account?.memberships.find(m => m.clubId === meeting.clubId)?.club, "csvExport")
    && new Date(meeting.date).getTime() <= Date.now();
  const [sheetOpen, setSheetOpen] = useState(false);
  const confirm = useConfirmOnce(), canRemove = canRemoveAttendance(member);
  const [removingId, setRemovingId] = useState<string | null>(null), [removal, setRemoval] = useState<{ text: string; failedId?: string } | null>(null);
  const historyList = useRef<HTMLUListElement>(null);
  const [attendanceLoading, setAttendanceLoading] = useState(true);
  const [open, setOpen] = useState(false),
    [code, setCode] = useState<{ token: string; expiresAt: string; shortUrl?: string; shortCode?: string } | null>(
      null,
    ),
    [error, setError] = useState(""),
    [rows, setRows] = useState<Awaited<ReturnType<typeof meetingAttendance>>>(
      [],
    ),
    [now, setNow] = useState(Date.now()),
    [refresh, setRefresh] = useState(0),
    [presenting, setPresenting] = useState(false),
    [issueError, setIssueError] = useState(""),
    [issueAttempt, setIssueAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setRows([]);
    setAttendanceLoading(true);
    setError("");
    setRemoval(null);
    meetingAttendance(meeting.clubId, meeting.id)
      .then((value) => {
        if (current) setRows(value);
      })
      .catch(() => {
        if (current) setError("Could not load attendance.");
      }).finally(() => { if (current) setAttendanceLoading(false) });
    return () => {
      current = false;
    };
  }, [meeting.clubId, meeting.id, refresh]);
  async function remove(row: (typeof rows)[number]) {
    if (removingId || !(await confirm({ title: `Remove ${row.name} from attendance?`, confirmLabel: "Remove", tone: "danger", key: `attendance-${row.id}`,
      description: `${row.email} will no longer count as present at ${meeting.title}. You can add them back only while check-in or sign-in sheet uploads are open for this meeting.` }))) return;
    setRemovingId(row.id); setRemoval(null);
    try {
      await removeMeetingAttendance({ clubId: meeting.clubId, meetingId: meeting.id, attendanceId: row.id });
      setRows(current => current.filter(r => r.id !== row.id));
      setRemoval({ text: `${row.name} was removed from attendance.` });
    } catch (e) {
      setRemoval({ text: userMessage(e, "Couldn’t remove them. Try again."), failedId: row.id });
    } finally {
      setRemovingId(null);
      // The pressed button is gone or was disabled, so keep keyboard focus at the list.
      historyList.current?.focus({ preventScroll: true });
    }
  }
  useEffect(() => {
    if (!open) return;
    let current = true, retry: ReturnType<typeof setTimeout> | undefined;
    const issue = async () => {
      clearTimeout(retry);
      try {
        const value = await issueMeetingCheckIn(meeting.clubId, meeting.id);
        if (current) {
          setCode(value);
          setError("");
          setIssueError("");
        }
      } catch (e) {
        if (current) {
          const message = userMessage(e, "Could not refresh QR code.");
          setError(message);
          setIssueError(message);
          // A code lasts 90 s and the next refresh is 60 s away: try again soon, as the app does, so the
          // screen never sits without a working code.
          retry = setTimeout(() => void issue(), 5_000);
        }
      }
    };
    void issue();
    const timer = setInterval(() => void issue(), 60000),
      clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      current = false;
      clearTimeout(retry);
      clearInterval(timer);
      clearInterval(clock);
    };
  }, [open, meeting.clubId, meeting.id, issueAttempt]);
  const valid = code && new Date(code.expiresAt).getTime() > now;
  // Same link as before the presenter dialog: the rotating /q short link, or the direct fallback.
  const checkInUrl = valid ? (code.shortUrl ? `${window.location.origin}${code.shortUrl}` : `${window.location.origin}/check-in?meetingId=${meeting.id}#token=${code.token}`) : "";
  const checkInFilename = open ? `check-in-${meeting.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` : "";
  return (
    <section className="space-y-4 border-t pt-5">
      <h2 className="oc-section-heading ">Attendance</h2>
      {demo.isDemoEnabled && (
        <p className="text-sm text-muted-foreground">
          Demo check-in works in this browser only.
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        Attendees must sign in. Closing revokes all current codes.
      </p>
      <Button
        variant="outline"
        onClick={async () => {
          if (open) {
            setOpen(false);
            setPresenting(false);
            setCode(null);
            try {
              await closeMeetingCheckIn(meeting.clubId, meeting.id);
            } catch {
              setError(
                "Could not close check-in. Existing codes will expire within 90 seconds.",
              );
            }
          } else {
            setNow(Date.now());
            setOpen(true);
          }
        }}
      >
        {open ? "Close check-in" : "Open attendance QR"}
      </Button>
      {open && valid && (
        <div className="space-y-4">
          <OutClassQRCode
            value={checkInUrl}
            size={220}
            variant="default"
            showLogo={true}
            downloadable={true}
            title={meeting.title}
            description="Scan with your phone camera to check in."
            filename={checkInFilename}
            ariaLabel={`Check in to ${meeting.title}`}
            actions={<QrPresentButton onClick={() => setPresenting(true)} />}
          />
          <p role="status" className="text-sm text-muted-foreground">
            Current code expires in{" "}
            <span className="font-semibold text-foreground">
              {Math.max(
                0,
                Math.ceil((new Date(code.expiresAt).getTime() - now) / 1000),
              )}{" "}
              seconds
            </span>
            . Codes refresh every minute.
          </p>
        </div>
      )}
      {open && !valid && <p role="status">Waiting for a current code…</p>}
      {/* Stays mounted while check-in is open, so a projector keeps its dialog
          through a failed refresh or an expired code and recovers on the next one. */}
      {open && (
        <QrPresenterDialog
          value={checkInUrl}
          title={meeting.title}
          description="Scan with your phone camera to check in."
          filename={checkInFilename}
          ariaLabel={`Check in to ${meeting.title}`}
          trigger={false}
          open={presenting}
          onOpenChange={setPresenting}
          refreshing={!valid}
          error={issueError}
          onRetry={() => { setNow(Date.now()); setIssueAttempt((v) => v + 1); }}
        />
      )}
      {error && <p role="alert">{error}</p>}
      {/* On a phone the buttons take their own line; they fit beside the heading on a wider screen. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <h3 className="oc-card-heading ">Attendance history{!attendanceLoading && !error ? ` · ${rows.length}` : ""}</h3>
        <Button variant="ghost" disabled={removingId !== null} onClick={() => setRefresh((v) => v + 1)}>
          Refresh
        </Button>
        <ClubExportLink clubId={meeting.clubId} kind="attendance" membership={member} filter={meeting.id} label="Export CSV" />
        {sheetUpload && <Button variant="ghost" size="sm" onClick={() => setSheetOpen(true)}>Upload sign-in sheet</Button>}
      </div>
      {sheetUpload && <ActionWorkflow title="Upload sign-in sheet" description={`Mark people present at ${meeting.title} from a sign-in sheet.`} open={sheetOpen} onOpenChange={setSheetOpen} presentation="sheet">
        <AttendanceSheetImporter clubId={meeting.clubId} meetingId={meeting.id} onMarked={() => setRefresh((v) => v + 1)} />
      </ActionWorkflow>}
      {removal && !removal.failedId && <p role="status" className="text-sm">{removal.text}</p>}
      <ul ref={historyList} tabIndex={-1} aria-label="Attendance history" className="divide-y outline-none">
        {rows.map((row) => (
          <li key={row.id} className="flex items-start justify-between gap-4 py-3 text-sm">
            <div className="min-w-0">
              <p className="break-words font-medium">{row.name}</p>
              {row.email && <p className="break-words">{row.email}</p>}
              <p className="text-muted-foreground">
                {formatDateTime(row.checkedInAt, timeZone, { zone: "short" })}
              </p>
              {removal?.failedId === row.id && <p role="alert" className="text-destructive">{removal.text}</p>}
            </div>
            {/* Without an email a row doesn't say who it is, so a leader couldn't tell it's the mistake. */}
            {canRemove && row.email && <Button variant="ghost" size="sm" className="shrink-0" disabled={removingId !== null} onClick={() => void remove(row)}>{removingId === row.id ? "Removing…" : "Remove"}<span className="sr-only"> {row.name}</span></Button>}
          </li>
        ))}
      </ul>
      {attendanceLoading && <LoadingState label="Loading attendance…" layout="inline" />}
      {!attendanceLoading && !error && !rows.length && (
        <p className="text-sm text-muted-foreground">No check-ins yet.</p>
      )}
    </section>
  );
}
