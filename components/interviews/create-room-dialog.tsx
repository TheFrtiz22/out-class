"use client"
import { userMessage } from "@/lib/user-message"
import { NativeSelect } from "@/components/ui/native-select"
import { roundConfigurationSchema } from "@/lib/club-settings"
import { useMemo, useState } from "react"
import { X } from "@/components/icons"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { pluralize } from "@/lib/copy/terms"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Input } from "@/components/ui/input"
import { ROOM_NAME_MAX_LENGTH, roomSlots, slotTime, roomInputSchema, roomTimesInputSchema, latestRoomTimesDate, dayKey, type RoomInput, type RoomWorkspace, type InterviewRoom } from "@/lib/interview-rooms"
import { addInterviewRoomTimes, createInterviewRoom } from "@/lib/workspace-api"
import { useTimeZone } from "@/contexts/time-zone"
import { timeZoneName } from "@/lib/time-format"
export function CreateRoomDialog({ clubId, workspace, source, initialDate, onClose, onCreated }: { clubId: string; workspace: RoomWorkspace; source?: InterviewRoom; initialDate?: string; onClose: () => void; onCreated: (room: RoomInput, noLongerOffered?: number) => void }) {
  // Interview times are typed in the leader's saved time zone, fixed for the life of the dialog, and stored in UTC.
  const timeZone=useTimeZone(),[zone]=useState(timeZone)
  const [input,setInput]=useState<RoomInput>({clubId,roundId:source?.roundId ?? workspace.rounds[0]?.id ?? "",name:source?.name ?? "",location:source?.location ?? "",kind:source?.kind === "VIRTUAL" ? "VIRTUAL" : "IN_PERSON",timezone:zone,dates:[initialDate || dayKey(new Date(Date.now()+86400000),zone)],start:"10:00",end:"12:00",duration:source?.duration ?? roundConfigurationSchema.parse(workspace.rounds[0]?.configuration || {}).duration,buffer:source?.buffer ?? 0,capacity:source?.slots[0]?.capacity ?? 1,interviewersNeeded:source?.interviewersNeeded ?? 2,panelMemberIds:source?.panelMemberIds ?? []})
  const [optionsOpen,setOptionsOpen]=useState(false);
  // Tomorrow is only a suggestion: the first date the leader picks replaces it instead of joining it.
  const [suggestedDate,setSuggestedDate]=useState(!initialDate);
  const [date,setDate]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState("")
  function set<K extends keyof RoomInput>(k:K,v:RoomInput[K]){setInput(p=>({...p,[k]:v}));setError("")}
  const preview=useMemo(()=>{try{return {slots:input.dates.length ? roomSlots(input) : [],error:""}}catch(e){return {slots:[],error:e instanceof Error ? e.message : "Check the schedule."}}},[input])
  // The actual start times on one date, so nobody has to work out what "6 interview times" means.
  const previewTimes=useMemo(()=>{const first=preview.slots[0]&&dayKey(new Date(preview.slots[0].startTime),zone);return preview.slots.filter(slot=>dayKey(new Date(slot.startTime),zone)===first).map(slot=>slotTime(slot.startTime,zone))},[preview.slots,zone])
  const formatDate = (value: string) => new Date(`${value}T12:00:00`).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })
  const total = preview.slots.length, capacityField = <label className="ir-field">Applicants per slot<NativeSelect value={input.capacity} onChange={e=>set("capacity",Number(e.target.value))}>{[...new Set([input.capacity,1,2,3,4,5,10,20])].sort((a,b)=>a-b).map(v=><option key={v} value={v}>{v}</option>)}</NativeSelect></label>
  return <Dialog open onOpenChange={v=>{if(!v&&!busy)onClose()}}><DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-xl" aria-describedby={undefined} onOpenAutoFocus={event=>{event.preventDefault();(event.currentTarget as HTMLElement).focus({preventScroll:true})}}><DialogHeader><DialogTitle>{source ? "Add dates" : "Add a room"}</DialogTitle></DialogHeader><form onSubmit={async e=>{e.preventDefault();setError("");setBusy(true);try{if(source){const parsed=roomTimesInputSchema.safeParse({clubId,roomId:source.id,dates:input.dates,start:input.start,end:input.end,capacity:input.capacity,timezone:zone});if(!parsed.success){setError(parsed.error.issues[0].message);return}onCreated(input,(await addInterviewRoomTimes(parsed.data)).noLongerOffered)}else{const parsed=roomInputSchema.safeParse(input);if(!parsed.success){setError(parsed.error.issues[0].message);return}await createInterviewRoom(parsed.data);onCreated(input)}}catch(e){setError(userMessage(e, source ? "Could not add interview times." : "Could not create room."))}finally{setBusy(false)}}}>
    <fieldset disabled={busy} className="grid grid-cols-2 gap-x-3 gap-y-4">
      {source ? <p className="col-span-2 text-sm"><span className="font-medium">{source.name}</span><span className="text-muted-foreground"> · {source.location} · {source.duration} min{source.buffer ? ` + ${source.buffer} min buffer` : ""}</span></p> : <>
        {workspace.rounds.length > 1 && <label className="ir-field col-span-2">Recruitment round<NativeSelect value={input.roundId} onChange={e=>{set("roundId",e.target.value);set("duration",roundConfigurationSchema.parse(workspace.rounds.find(r=>r.id===e.target.value)?.configuration || {}).duration)}}>{workspace.rounds.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</NativeSelect></label>}
        <div className="col-span-2 flex flex-wrap items-end gap-3">
          {input.kind==="VIRTUAL"
            ? <label className="ir-field min-w-48 flex-1">Meeting link<Input required type="url" value={input.location} onChange={e=>set("location",e.target.value)} placeholder="https://zoom.us/j/…" /></label>
            : <label className="ir-field min-w-48 flex-1">Where<Input required value={input.location} onChange={e=>{const where=e.target.value;setInput(previous=>({...previous,location:where,name:where.trim().slice(0,ROOM_NAME_MAX_LENGTH)}));setError("")}} placeholder="e.g. Shannon 318C" /></label>}
          <SegmentedControl label="Meeting format" value={input.kind} onChange={kind=>set("kind",kind)} options={[{ value: "IN_PERSON", label: "In person" }, { value: "VIRTUAL", label: "Video call" }]} />
        </div>
        {input.kind==="VIRTUAL" && <label className="ir-field col-span-2">Name<Input required maxLength={ROOM_NAME_MAX_LENGTH} value={input.name} onChange={e=>set("name",e.target.value)} placeholder="e.g. Zoom room A" /></label>}
      </>}
      <div className="col-span-2 grid gap-3 sm:grid-cols-[1.4fr_1fr_1fr]">
        <label className="ir-field">Dates<Input aria-label="Add a date" type="date" disabled={input.dates.length>=14} min={dayKey(new Date(),input.timezone)} max={source ? latestRoomTimesDate() : undefined} value={date} onChange={e=>{const picked=e.target.value;/* A complete, new date is added as soon as it is picked. */if(picked&&suggestedDate){set("dates",[picked]);setSuggestedDate(false);setDate("")}else if(picked&&!input.dates.includes(picked)&&input.dates.length<14){set("dates",[...input.dates,picked].sort());setDate("")}else setDate(picked)}} /></label>
        <label className="ir-field">Start time<Input type="time" required value={input.start} onChange={e=>set("start",e.target.value)} /></label>
        <label className="ir-field">End time<Input type="time" required value={input.end} onChange={e=>set("end",e.target.value)} /></label>
        <div className="flex flex-wrap items-center gap-1.5 sm:col-span-3">{input.dates.map(d=><span key={d} className="ir-date-chip">{formatDate(d)}<button type="button" aria-label={`Remove ${d}`} onClick={()=>{setSuggestedDate(false);set("dates",input.dates.filter(v=>v!==d))}}><X size={14} aria-hidden="true" /></button></span>)}<span className="text-xs text-muted-foreground">{timeZoneName(zone, preview.slots[0]?.startTime ?? Date.now())}</span></div>
      </div>
      {!source && <><label className="ir-field">Interview length<NativeSelect aria-label="Interview duration" value={input.duration} onChange={e=>set("duration",Number(e.target.value))}>{[...new Set([input.duration,15,20,30,45,60,90])].sort((a,b)=>a-b).map(v=><option key={v} value={v}>{v} minutes</option>)}</NativeSelect></label>
        <label className="ir-field">Interviewers per slot<NativeSelect value={input.interviewersNeeded??2} onChange={e=>set("interviewersNeeded",Number(e.target.value))}>{[1,2,3,4,5,6,7,8].map(n=><option key={n} value={n}>{n}</option>)}</NativeSelect></label>
        {optionsOpen ? <><label className="ir-field">Break between interviews<NativeSelect value={input.buffer} onChange={e=>set("buffer",Number(e.target.value))}>{[...new Set([input.buffer,0,5,10,15,30])].sort((a,b)=>a-b).map(v=><option key={v} value={v}>{v ? `${v} minutes` : "None"}</option>)}</NativeSelect></label>{capacityField}</> : <Button type="button" variant="link" size="sm" className="col-span-2 justify-self-start px-0" aria-expanded={false} onClick={() => setOptionsOpen(true)}>More options</Button>}</>}
      {source && capacityField}
    </fieldset>
    {(error || preview.error) && <p role="alert" className="mt-4 text-sm text-destructive">{error || preview.error}</p>}
    <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t pt-4">
      <p aria-label="Schedule preview" role="status" className="min-w-0 flex-1 text-sm text-muted-foreground" title={previewTimes.join(", ")}>{total ? <><span className="font-medium text-foreground">{pluralize(total, "time slot")}</span>{previewTimes.length > 1 ? ` · first ${previewTimes[0]}, last ${previewTimes.at(-1)}` : ` · ${previewTimes[0]}`}{input.dates.length > 1 ? ` on ${input.dates.length} dates` : ""}{input.capacity > 1 ? ` · ${pluralize(total*input.capacity, "applicant")}` : ""}</> : "Pick a date and time."}</p>
      <div className="flex gap-2"><Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button><Button disabled={busy||!total}>{busy?"Saving…":source ? "Add dates" : "Add room"}</Button></div>
    </div>
  </form></DialogContent></Dialog>
}
