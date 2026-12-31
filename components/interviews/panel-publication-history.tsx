"use client"
import { schedulingDateTime } from "@/lib/scheduling-config"
import { useTimeZone } from "@/contexts/time-zone"
import { Button } from "@/components/ui/button"
import type { PanelPublishedView, PanelScheduleChange } from "@/lib/panel-proposals"
export function PanelChangeList({changes,name}:{changes:PanelScheduleChange[];name:(id:string)=>string}){
 const timeZone=useTimeZone()
 return changes.length?<ul className="space-y-2 text-sm">{changes.map((c,i)=><li key={i} className="rounded-lg bg-muted/40 p-3"><strong>{c.kind==="REQUIREMENT_CHANGED"?"Staffing requirement":c.memberId?name(c.memberId):"Panel"}</strong> · {({ADDED:"Added",REMOVED:"Removed",REASSIGNED:"Reassigned",ROOM_CHANGED:"Room changed",TIME_CHANGED:"Time changed",REQUIREMENT_CHANGED:"Requirement changed",AVAILABILITY_OVERRIDDEN:"Availability override changed"})[c.kind]}{c.before&&<span className="mt-1 block text-xs text-muted-foreground">Currently published: {c.before.roomName} · {schedulingDateTime(c.before.startTime,timeZone)} · {c.before.required} required</span>}{c.after&&<span className="mt-1 block text-xs">Proposed: {c.after.roomName} · {schedulingDateTime(c.after.startTime,timeZone)} · {c.after.required} required</span>}</li>)}</ul>:<p className="text-sm text-muted-foreground">No assignments changed.</p>
}
export function PanelPublicationHistory({published,history,name,busy,hasDraft,onRestore}:{published:PanelPublishedView|null|undefined;history:PanelPublishedView[];name:(id:string)=>string;busy:boolean;hasDraft:boolean;onRestore:(version:number)=>void}){
 const timeZone=useTimeZone()
 if(!published)return <p className="text-sm text-muted-foreground">No published versions yet.</p>
 const versions = history.some(v => v.id === published.id) ? history : [published, ...history]
 return <section aria-label="Published version history" className="space-y-3"><ol className="space-y-3">{versions.map(v=><li key={v.id} className="space-y-2 border-b pb-3 text-sm"><p className="font-medium">Version {v.version} · {v.status==="PUBLISHED"?"Published":"Superseded"}{v.previousVersion?` · replaces version ${v.previousVersion}`:""}</p><p className="text-xs text-muted-foreground">{v.author} · {schedulingDateTime(v.publishedAt,timeZone)} · {Object.entries(v.notifications).map(([status,n])=>`${n} ${status.toLowerCase()}`).join(", ")||"No schedule-change email notices needed"}</p>{v.understaffedOverride&&<p className="text-xs text-amber-800">Understaffing explicitly approved: {v.overrideReason}</p>}<details><summary className="min-h-9 cursor-pointer text-control">View assignment changes</summary><div className="mt-2"><PanelChangeList changes={v.changes} name={name}/></div></details><Button size="sm" variant="outline" disabled={busy||hasDraft} onClick={()=>onRestore(v.version)}>Use version {v.version} as a draft</Button></li>)}</ol>{hasDraft&&<p className="text-xs text-muted-foreground">Finish or discard your draft to restore a version.</p>}</section>
}
