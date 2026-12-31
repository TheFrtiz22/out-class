"use client"
import { useTimeZone } from "@/contexts/time-zone"
import { timeZoneName } from "@/lib/time-format"
import { useState } from "react"
import { useRevalidate } from "@/hooks/use-revalidate"
import { getMyInterviewPanelSchedule } from "@/actions/official-panel-schedule"
import { Button } from "@/components/ui/button"
import { generateGoogleCalendarLink } from "@/utils/calendar"
import { calendarFile } from "@/lib/calendar"
import type { OwnPanelAssignment } from "@/utils/official-panel-schedule"
import { DEFAULT_CLUB_COLOR } from "@/lib/club-colors"
import { roomPlaceLabel } from "@/lib/interview-entry"
export function MyInterviewPanelSchedule({assignments}:{assignments:OwnPanelAssignment[]}){
 const timeZone=useTimeZone()
 const [data,setData]=useState(assignments),[busy,setBusy]=useState(false),[error,setError]=useState("")
 const [past,setPast]=useState(false),visible=data.filter(s=>past||+new Date(s.endTime)>Date.now())
 const reload=async()=>{setBusy(true);try{setData(await getMyInterviewPanelSchedule());setError("")}catch{setError("Could not load your latest schedule.")}finally{setBusy(false)}}
 // Published panels change on the server; reload when the person returns or a panel publish is announced.
 useRevalidate(reload,{enabled:!busy,events:["outclass:panels-changed"],scopes:["interviews"]})
 return <section aria-label="Official interview assignments" className="space-y-4">{error&&<p role="alert">{error} <Button size="sm" variant="outline" disabled={busy} onClick={()=>void reload()}>Try again</Button></p>}<label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={past} onChange={e=>setPast(e.target.checked)}/>Include past interviews</label>{!visible.length?<p className="rounded-xl border p-6 text-sm text-muted-foreground">No upcoming interviews.</p>:<ul className="space-y-4">{visible.map(s=><li key={s.id} className="oc-content-panel"><div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="oc-card-heading">{s.clubName} · {s.roundName}</h2><p className="mt-2 font-medium">{roomPlaceLabel(s.roomName,s.location)}</p><p className="mt-2 text-sm">{new Intl.DateTimeFormat("en-US",{timeZone,weekday:"long",month:"long",day:"numeric",year:"numeric"}).format(new Date(s.startTime))} · {new Date(s.startTime).toLocaleTimeString("en-US",{timeZone,hour:"numeric",minute:"2-digit",hour12:true})}–{new Date(s.endTime).toLocaleTimeString("en-US",{timeZone,hour:"numeric",minute:"2-digit",hour12:true})}</p><p className="mt-1 text-xs text-muted-foreground">{timeZoneName(timeZone,s.startTime)}{s.buffer?` · ${s.buffer} minute buffer`:""} · Official assignment{s.availabilityOverridden?" · Availability overridden":""}{s.version?` · Published version ${s.version}`:""}</p></div>{+new Date(s.endTime)<=Date.now()?<span className="oc-status-label bg-muted px-3 py-1 text-xs text-muted-foreground">Past</span>:<span className="oc-status-label bg-emerald-50 px-3 py-1 text-xs text-emerald-800">Published</span>}</div><div className="mt-4 flex flex-wrap gap-3"><a className="inline-flex min-h-11 items-center text-sm underline" href={generateGoogleCalendarLink(`${s.clubName} interview panel`,new Date(s.startTime),new Date(s.endTime),s.location,`${s.roundName} · ${s.roomName}`)} target="_blank" rel="noopener noreferrer">Add to Google Calendar</a><Button variant="outline" onClick={()=>{const date=new Date(s.startTime),data=calendarFile({id:`panel-${s.id}`,title:`${s.clubName} interview panel`,clubId:s.clubId,club:s.clubName,startTime:s.startTime,date:`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,"0")}-${String(date.getDate()).padStart(2,"0")}`,time:`${String(date.getHours()).padStart(2,"0")}:${String(date.getMinutes()).padStart(2,"0")}`,day:date.getDate(),type:"Interview",location:s.location,color:DEFAULT_CLUB_COLOR,durationMinutes:(+new Date(s.endTime)-+date)/60000});const url=URL.createObjectURL(new Blob([data],{type:"text/calendar;charset=utf-8"})),a=document.createElement("a");a.href=url;a.download="interview-panel.ics";a.click();URL.revokeObjectURL(url)}}>Download calendar event</Button></div></li>)}</ul>}</section>
}
