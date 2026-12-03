"use client"
import { UserFacingError } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { useEditorDraft } from "@/hooks/use-editor-draft"
import { ActionWorkflow } from "@/components/product/action-workflow";
import { AutosaveStatus } from "@/components/ui/autosave-status"

import { useEffect, useState } from "react"
import { ArrowLeft, ArrowRight, Plus, Trash2 } from "@/components/icons"
import { taskAudienceSchema, taskInputSchema, type TaskAudience, type TaskInput } from "@/lib/tasks"
import { taskAudienceMode, taskDate, type TaskWorkspace, type ClubTask, type TaskRun, type TaskMember } from "@/lib/task-presentation"
import { saveTask, previewTaskAudience } from "@/lib/workspace-api"
import { useTimeZone } from "@/contexts/time-zone"
import { instantToWallTime, wallTimeToInstant, wallTimeZoneName } from "@/lib/wall-time"
import { TaskAudienceBuilder, TaskRecipientPreview } from "./task-audience-builder"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { NativeSelect } from "@/components/ui/native-select"
import { pluralize } from "@/lib/copy/terms"
import { taskRequirementsLabel } from "@/lib/task-requirements"
/** The typed due time as the reader will see it, or a plain note while it is not a real time. */
function typedDue(due:string,zone:string){try{return taskDate(wallTimeToInstant(due,zone),zone)}catch{return "time not valid"}}
export function TaskAssignmentBuilder({workspace,source,editing=false,kind:initialKind="TASK",projectId,run,busy,onSaved,onDirty}:{workspace:TaskWorkspace;source?:ClubTask;editing?:boolean;kind?:"TASK"|"PROJECT";projectId?:string;run:TaskRun;busy:boolean;onSaved:()=>void;onDirty:(dirty:boolean)=>void}) {
  const fixed=!!source && editing && source.status!=="DRAFT"
  // The due time is typed in the editor's saved time zone, fixed for the life of the form, and stored in UTC.
  const timeZone=useTimeZone(),[zone]=useState(timeZone)
  const [title,setTitle]=useState(source?.title??""),[description,setDescription]=useState(source?.description??""),[kind,setKind]=useState(source?.kind??initialKind),[project,setProject]=useState(source?.projectId??projectId??""),[due,setDue]=useState(editing?instantToWallTime(source?.dueAt??null,zone):""),[status,setStatus]=useState(source?.status==="DRAFT"?"OPEN":editing?source?.status??"OPEN":"OPEN"),[requirements,setRequirements]=useState(source?.requirements??["TEXT"]),[resources,setResources]=useState(taskInputSchema.shape.resources.safeParse(source?.resources).data??[])
  const [audience,setAudience]=useState<TaskAudience>(editing && source?taskAudienceSchema.parse(source.audience):taskAudienceSchema.parse({everyone:true})),[audienceMode,setAudienceMode]=useState(editing&&source?taskAudienceMode(taskAudienceSchema.parse(source.audience)):"everyone")
  const [stage,setStage]=useState("edit"),[recipients,setRecipients]=useState<{member:TaskMember;groupLabel:string|null}[]>([]),[checking,setChecking]=useState(false),[error,setError]=useState("")
  const draftSave = useEditorDraft({
    scope: { kind: "task", clubId: workspace.clubId, resourceId: editing ? source!.id : `new:${initialKind}:${projectId ?? ""}:${source?.id ?? ""}` },
    value: { title, description, kind, project, due, status, requirements, resources, audience, audienceMode },
    restore: d => { setTitle(d.title); setDescription(d.description); setKind(d.kind); setProject(d.project); setDue(d.due); setStatus(d.status); setRequirements(d.requirements); setResources(d.resources); setAudience(d.audience); setAudienceMode(d.audienceMode) },
    base: editing ? String(source?.revision) : "new",
  })
  useEffect(() => { onDirty(draftSave.dirty) }, [draftSave.dirty, onDirty])
  const projects=workspace.tasks.filter(task=>task.kind==="PROJECT" && task.status!=="DRAFT")
  function payload(saveStatus=status):TaskInput { return {clubId:workspace.clubId,id:editing?source?.id:undefined,revision:editing?source?.revision??0:0,title,description,kind:kind as "TASK"|"PROJECT",projectId:kind==="TASK"?project||null:null,dueAt:due?wallTimeToInstant(due,zone).toISOString():null,timezone:due?zone:undefined,status:saveStatus as "OPEN",requirements:kind==="TASK"?requirements as ("TEXT"|"LINK"|"FILE")[]:[],resources,audience,expectedRecipients:fixed?undefined:recipients.map(recipient=>recipient.member.id)} }
  async function review(){if(busy||checking)return;setError("");try{taskInputSchema.parse(payload());if(!fixed && audienceMode==="random"&&!audience.random)throw new UserFacingError("Preview a random selection first.");setChecking(true);const selected=fixed?source!.assignments.map(assignment=>({member:assignment.member,groupLabel:assignment.groupLabel})):await previewTaskAudience({clubId:workspace.clubId,audience});if(!selected.length && !fixed)throw new UserFacingError("Choose at least one recipient.");setRecipients(selected);setStage("review")}catch(error){setError(userMessage(error, "Could not preview recipients."))}finally{setChecking(false)}}
  async function save(saveStatus=status){if(busy||checking)return;setError("");try{await draftSave.flush();const input=taskInputSchema.parse(payload(saveStatus));if(await run(()=>saveTask(input))){await draftSave.clear();onSaved()}}catch(error){setError(userMessage(error, "Check the task details."))}}
  return <form className="oc-assignment-builder space-y-5" data-saving={busy||checking} data-autosave-editor="true" onBlur={draftSave.onBlur} onSubmit={event=>{event.preventDefault();stage==="review"?void save():stage==="edit"?setStage("assign"):void review()}}>
    <div role="group" aria-label="Task setup progress" className="flex flex-wrap gap-2 text-sm">{[["edit", "1. Details"], ["assign", "2. Recipients"], ["review", "3. Review"]].map(([id, label]) => <span key={id} aria-current={stage === id ? "step" : undefined} className={stage === id ? "font-semibold text-foreground" : "text-muted-foreground"}>{label}</span>)}</div>
    <AutosaveStatus save={draftSave} />
    <fieldset disabled={busy || !draftSave.ready || draftSave.recovery != null} className="contents">
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {stage==="review"?<>
      <Button type="button" variant="ghost" onClick={()=>setStage("edit")}><ArrowLeft size={16}/>Edit details</Button>
      <section className="oc-builder-section"><p className="oc-eyebrow">Review & {fixed?"save":"assign"}</p><h3 className="oc-section-heading">{title}</h3><p className="whitespace-pre-wrap text-sm leading-6">{description || "No additional instructions."}</p><div className="oc-task-inline-meta"><span>{kind==="PROJECT"?"Project":"Task"}{project?` · ${projects.find(item=>item.id===project)?.title??"Related project"}`:""}</span><span>Due {due?typedDue(due,zone):"date not set"}</span><span>{taskRequirementsLabel(requirements) || (kind==="PROJECT"?"Progress tracked through related tasks":"Any submission format")}</span></div></section>
      <TaskRecipientPreview recipients={recipients}/>
      <p className="text-xs text-muted-foreground">{fixed?"Editing details preserves every recipient and all submitted work.":"These recipients will be saved when you assign. New roster changes will require you to review the list again."}</p>
      <Button disabled={busy||checking} className="w-full sm:w-auto">{busy?"Saving…":fixed?"Save changes":`Assign to ${pluralize(recipients.length, "member")}`}<ArrowRight size={16}/></Button>
    </>:<>
      <div hidden={stage !== "edit"} className="space-y-5"><section className="oc-builder-section"><h3>Task details</h3><label className="oc-task-field-label">Title<Input  required maxLength={200} placeholder={kind==="PROJECT"?"e.g. New member education":"e.g. Company research memo"} value={title} onChange={event=>setTitle(event.target.value)}/></label><label className="oc-task-field-label">Instructions<Textarea rows={3} maxLength={10000} placeholder="What should members do?" value={description} onChange={event=>setDescription(event.target.value)}/></label>

      </section>
      <section className="oc-builder-section"><h3>Due date</h3><label className="oc-task-field-label">Due date & time ({wallTimeZoneName(due,zone)})<Input type="datetime-local" value={due} onChange={event=>setDue(event.target.value)}/></label>{fixed && <label className="oc-task-field-label">Availability<NativeSelect className="oc-task-select" value={status} onChange={event=>setStatus(event.target.value)}><option value="OPEN">Open</option><option value="IN_PROGRESS">In progress</option><option value="DONE">Closed</option></NativeSelect></label>}</section>
      <ActionWorkflow title="Task options" description="Organize this work, choose required submission formats, or attach resources." trigger="Task options & resources" presentation="sheet"><div className="space-y-5">        <div className="grid gap-3 sm:grid-cols-2"><label className="oc-task-field-label">Organize as<NativeSelect className="oc-task-select" value={kind} disabled={editing} onChange={event=>setKind(event.target.value)}><option value="TASK">Task</option><option value="PROJECT">Project / collection</option></NativeSelect></label>{kind==="TASK" && <label className="oc-task-field-label">Project<NativeSelect className="oc-task-select" value={project} onChange={event=>setProject(event.target.value)}><option value="">Standalone task</option>{projects.map(item=><option key={item.id} value={item.id}>{item.title}</option>)}</NativeSelect></label>}</div>      {kind==="TASK" && <section className="oc-builder-section"><h3>Submission formats</h3><p className="text-xs text-muted-foreground">Select the formats members must provide. Leave unchecked to accept any format.</p><div className="oc-audience-checks">{[{id:"TEXT",label:"Written response"},{id:"LINK",label:"Link"},{id:"FILE",label:"File"}].map(format=><label key={format.id}><input type="checkbox" checked={requirements.includes(format.id)} onChange={event=>setRequirements(event.target.checked?[...requirements,format.id]:requirements.filter(value=>value!==format.id))}/>{format.label}</label>)}</div></section>}      <section><h3 className="text-sm font-medium">Resources (optional)</h3><div className="mt-3 space-y-3">{resources.map((resource,index)=><div className="flex flex-wrap items-center gap-2" key={index}><Input aria-label={`Resource ${index+1} label`} placeholder="Resource name" value={resource.label} maxLength={150} onChange={event=>setResources(resources.map((item,i)=>i===index?{...item,label:event.target.value}:item))}/><Input aria-label={`Resource ${index+1} URL`} type="url" placeholder="https://…" value={resource.url} onChange={event=>setResources(resources.map((item,i)=>i===index?{...item,url:event.target.value}:item))}/><Button type="button" variant="ghost" aria-label={`Remove resource ${index+1}`} onClick={()=>setResources(resources.filter((_,i)=>i!==index))}><Trash2 size={16}/></Button></div>)}<Button type="button" variant="ghost" disabled={resources.length>=20} onClick={()=>{setResources([...resources,{label:"",url:""}]);onDirty(true)}}><Plus size={16}/>Add resource</Button></div></section></div></ActionWorkflow>
      <div className="flex justify-end"><Button disabled={busy || !title.trim()}>Continue to recipients<ArrowRight size={16}/></Button></div></div>
      <div hidden={stage !== "assign"} className="space-y-5"><Button type="button" variant="ghost" onClick={() => setStage("edit")}><ArrowLeft size={16}/>Back to details</Button>
      <section className="oc-builder-section"><h3>Who is this for?</h3>{fixed?<><p className="text-sm text-muted-foreground">{source!.assignments.length} assigned members. Add recipients from the task’s progress view.</p><TaskRecipientPreview recipients={source!.assignments.map(assignment=>({member:assignment.member,groupLabel:assignment.groupLabel}))}/></>:<TaskAudienceBuilder workspace={workspace} value={audience} mode={audienceMode} onModeChange={setAudienceMode} onChange={next=>{setAudience(next);onDirty(true)}}/>}</section>



      <div className="oc-builder-actions"><Button disabled={busy||checking||!title.trim()||!fixed&&audienceMode==="random"&&!audience.random}>{checking?"Checking recipients…":fixed?"Review changes":"Preview recipients"}<ArrowRight size={16}/></Button></div></div>
    </>}
    </fieldset>
  </form>
}
