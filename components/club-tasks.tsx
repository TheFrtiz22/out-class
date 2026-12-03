"use client"
import { EmptyState } from "@/components/ui/empty-state"
import { UserFacingError } from "@/lib/action-result"
import { userMessage } from "@/lib/user-message"
import { useEditorDraft } from "@/hooks/use-editor-draft"
import { AutosaveStatus } from "@/components/ui/autosave-status"

import { useEffect, useRef, useState } from "react"
import { useRevalidate } from "@/hooks/use-revalidate"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { useTimeZone } from "@/contexts/time-zone"
import { dayKeyIn, formatTime } from "@/lib/time-format"
import { CalendarClock, FilePenLine, FileText, Link2, UploadCloud, CheckCircle2, ArrowUpRight } from "@/components/icons"
import "@/components/tasks.css"
import { TaskManagerWorkspace } from "@/components/tasks/task-manager-workspace"
import { Sheet, SheetContent, SheetTitle, SheetDescription } from "@/components/ui/sheet"
import { useAuth } from "@/contexts/auth-context"
import { useDemoMode } from "@/contexts/demo-context"
import { taskInputSchema, taskState } from "@/lib/tasks"
import { taskDate, taskDueLabel, type TaskWorkspace as Workspace, type ClubTask as Task, type TaskAssignment as Assignment, type TaskRun as Run } from "@/lib/task-presentation"
import { getTaskWorkspace, viewTask, submitTask, uploadTaskFile, downloadTaskFile } from "@/lib/workspace-api"
import { Button } from "@/components/ui/button"
import { LoadingState } from "@/components/ui/loading-state"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { PageHeader } from "@/components/ui/page-header"
import { SearchField } from "@/components/ui/search-field"
import { PillSelect } from "@/components/ui/pill-select"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { useConfirm } from "@/components/ui/confirm-dialog"
import { taskRequirementsLabel, taskRequirementsSentence } from "@/lib/task-requirements"
const dateLabel=taskDate
/** "Today 5:00 PM EST", "Tomorrow 5:00 PM EST" or the date, with days counted in the reader's time zone. */
function relativeDue(value:Date|string|null,now:number,timeZone:string) { if(!value)return "No due date";const day=dayKeyIn(value,timeZone),time=formatTime(value,timeZone,{zone:"short"});return day===dayKeyIn(now,timeZone)?`Today ${time}`:day===dayKeyIn(now+86400000,timeZone)?`Tomorrow ${time}`:taskDate(value,timeZone) }
function isMissing(task:Task,assignment:Assignment,now:number){return task.status!=="DONE"&&!assignment.reviewedAt&&(!assignment.submittedAt||!!assignment.revisionRequestedAt)&&!!task.dueAt&&+new Date(task.dueAt)<now}
function resources(task:Task){return taskInputSchema.shape.resources.safeParse(task.resources).data??[]}
const initialTaskFilter:Record<string,string>={week:"due",overdue:"overdue",all:"all"}

/**
 * `shared` lets a page that lists several clubs own one set of filters: this list then hides its own
 * filter row and empty state, follows `shared.filter` and `shared.query`, and reports how many tasks
 * it shows (-1 when it failed to load) through `shared.onCount`.
 */
export type SharedTaskFilters={filter:string;query:string;onCount?:(count:number)=>void}
export function ClubTasks({clubId,embedded=false,initialScope="team",personalOnly=false,initialData,shared}:{clubId:string;initialData?:Workspace;embedded?:boolean;personalOnly?:boolean;initialScope?:string;shared?:SharedTaskFilters}) {
  const {user,loading}=useAuth(),demo=useDemoMode(),membership=user?.memberships.find(member=>member.clubId===clubId)
  const timeZone=useTimeZone()
  const confirm=useConfirm()
  // Club home's count tiles open Tasks with `taskStatus=week|overdue|all` applied.
  const taskStatusParam=useSearchParams().get("taskStatus")
  const [workspaceData,setWorkspace]=useState<Workspace|null>(initialData??null),[error,setError]=useState(""),[busy,setBusy]=useState(false),[refresh,setRefresh]=useState(0),[loaded,setLoaded]=useState(!!initialData),[scope,setScope]=useState(initialScope),[ownFilter,setFilter]=useState(initialTaskFilter[taskStatusParam??""]??"open"),[ownQuery,setQuery]=useState(""),[activeId,setActive]=useState<string|null>(null),[dirty,setDirty]=useState(false),[savedAssignmentId,setSavedAssignment]=useState<string|null>(null)
  const firstRead=useRef(!!initialData)
  const filter=shared?.filter??ownFilter,query=shared?.query??ownQuery
  const taskTrigger=useRef<HTMLElement|null>(null),consumedFocus=useRef<string|null>(null),focusedTask=useSearchParams().get("taskId"),now=Date.now()
  const workspace=workspaceData?.clubId===clubId?workspaceData:null,manager=!personalOnly&&!!workspace?.manage&&scope==="team",active=workspace?.tasks.find(task=>task.id===activeId)
  // Every read takes a ticket; a response lands only if no newer read (including run()'s post-mutation read) started since.
  const readTicket=useRef(0),shown=useRef(workspace);shown.current=workspace
  const [stale,setStale]=useState(false)
  useEffect(()=>{if(!demo.ready||loading)return;if(firstRead.current){firstRead.current=false;return;}let current=true;const ticket=++readTicket.current,background=!!shown.current;if(!background)setError("");setLoaded(false);getTaskWorkspace(clubId).then(data=>{if(current&&ticket===readTicket.current){setWorkspace(data);setStale(false);setError("")}}).catch(error=>{if(!current||ticket!==readTicket.current)return;if(background)setStale(true);else{setWorkspace(null);setError(userMessage(error, "Could not load tasks."))}}).finally(()=>{if(current)setLoaded(true)});return()=>{current=false}},[clubId,refresh,demo.ready,demo.isDemoEnabled,loading])
  // No Refresh button: mutations here reload in run(); returning to the tab or a "tasks" change reloads too.
  useRevalidate(()=>setRefresh(value=>value+1),{scopes:["tasks"],enabled:!busy&&!dirty})
  useEffect(()=>{if(!dirty&&!busy)return;const warn=(event:BeforeUnloadEvent)=>{event.preventDefault();event.returnValue=""};window.addEventListener("beforeunload",warn);return()=>window.removeEventListener("beforeunload",warn)},[dirty,busy])
  useEffect(()=>{if(manager||!focusedTask||focusedTask===consumedFocus.current||!workspace)return;const task=workspace.tasks.find(task=>task.id===focusedTask),own=task?.assignments.find(assignment=>assignment.memberId===workspace.memberId);if(own){consumedFocus.current=focusedTask;setActive(task!.id);if(!own.viewedAt)void viewTask(own.id).catch(()=>{})}},[focusedTask,workspace,manager])
  async function run(fn:()=>Promise<unknown>,options?:{onError?:(message:string)=>void}){setBusy(true);setError("");readTicket.current++;try{await fn();setDirty(false);const ticket=++readTicket.current;try{const data=await getTaskWorkspace(clubId);if(ticket===readTicket.current){setWorkspace(data);setStale(false)}}catch{setError("Your changes were saved, but the updated list could not load. Try again to see them.")}window.dispatchEvent?.(new Event("outclass:tasks-changed"));return true}catch(error){const message=userMessage(error, "Could not save. Please try again.");if(options?.onError)options.onError(message);else setError(message);return false}finally{setBusy(false)}}
  async function closeTask(){if(busy||document.querySelector('[data-task-uploading="true"]'))return;if(dirty&&!(await confirm({title:"Close task?",description:"Unsaved changes will be lost.",confirmLabel:"Close task",cancelLabel:"Keep editing",tone:"danger"})))return;setActive(null);setDirty(false);setSavedAssignment(null)}
  async function open(task:Task,event?:React.MouseEvent<HTMLElement>){const trigger=event?.currentTarget??document.activeElement as HTMLElement;if(dirty&&!(await confirm({title:"Open another task?",description:"Unsaved changes will be lost.",confirmLabel:"Open task",cancelLabel:"Keep editing",tone:"danger"})))return;taskTrigger.current=trigger;setActive(task.id);setDirty(false);setSavedAssignment(null);const own=task.assignments.find(assignment=>assignment.memberId===workspace?.memberId);if(own&&!own.viewedAt)void viewTask(own.id).catch(()=>{})}
  const personal=workspace?.tasks.filter(task=>task.status!=="DRAFT"&&task.assignments.some(assignment=>assignment.memberId===workspace.memberId))??[]
  const counts=personal.filter(task=>task.kind==="TASK").reduce((totals,task)=>{const own=task.assignments.find(assignment=>assignment.memberId===workspace!.memberId)!;if(!own.revisionRequestedAt&&(own.submittedAt||own.reviewedAt))totals.submitted++;else if(task.status!=="DONE"){if(isMissing(task,own,now))totals.missing++;else totals.due++}return totals},{due:0,missing:0,submitted:0})
  const tasks=personal.filter(task=>`${task.title} ${task.description}`.toLowerCase().includes(query.trim().toLowerCase())).filter(task=>{
    const own=task.assignments.find(assignment=>assignment.memberId===workspace!.memberId)!,submitted=!own.revisionRequestedAt&&!!(own.submittedAt||own.reviewedAt),outstanding=task.status!=="DONE"&&!own.reviewedAt&&(!own.submittedAt||own.revisionRequestedAt)
    return filter==="all"||filter==="projects"&&task.kind==="PROJECT"||filter==="completed"&&(task.status==="DONE"||own.reviewedAt)||task.kind==="TASK"&&(filter==="submitted"&&submitted||filter==="overdue"&&isMissing(task,own,now)||filter==="due"&&outstanding&&!isMissing(task,own,now)||filter==="open"&&outstanding)
  })
  const reportCount=shared?.onCount,visibleCount=loaded&&workspace?tasks.length:error?-1:undefined
  useEffect(()=>{if(visibleCount!==undefined)reportCount?.(visibleCount)},[visibleCount,reportCount])
  const staleNote=stale&&loaded&&workspace&&!error?<p role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">Couldn’t update tasks. Showing the last loaded list.<Button variant="ghost" size="sm" disabled={busy} onClick={()=>setRefresh(value=>value+1)}>Try again</Button></p>:null
  if(manager&&workspace)return <div>{!embedded&&<PageHeader eyebrow={membership?.club.name??"Club workspace"} title="Tasks"/>}{demo.isDemoEnabled&&<p className="mb-4 text-xs text-muted-foreground">Fictional demo work · files stay on this device.</p>}{staleNote}<TaskManagerWorkspace initialStatus={taskStatusParam} workspace={workspace} run={run} busy={busy} error={error} onPersonal={()=>{setScope("mine");setFilter("open")}} onDirty={setDirty}/></div>
  return <div className="oc-personal-tasks space-y-4" data-unsaved={dirty} data-saving={busy}>
    {!embedded&&<><nav aria-label="Club workspace" className="mb-3 flex flex-wrap gap-3 text-sm"><Link className="underline" href={`/club/${clubId}/workspace`}>Club workspace</Link></nav><PageHeader eyebrow={membership?.club.name??"Your club"} title="Tasks"/></>}
    {demo.isDemoEnabled&&<p className="text-xs text-muted-foreground">Fictional demo work. File uploads are disabled in Demo Mode.</p>}
    {error&&<div role="alert" className="oc-task-error"><p>{error}</p><Button variant="outline" size="sm" disabled={busy} onClick={()=>setRefresh(value=>value+1)}>Try again</Button></div>}
    {!loaded && workspace && <LoadingState label="Refreshing tasks…" layout="inline" />}
    {staleNote}
    {!loaded&&!workspace?<LoadingState label="Loading tasks…" layout="rows" rows={4} />:workspace&&<>
      {!shared&&<div className="oc-task-controls">
        {!personalOnly&&workspace.manage&&<SegmentedControl label="Task workspace" value="mine" onChange={next=>{if(next==="manage"){setScope("team");setFilter("open")}}} options={[{value:"mine",label:"My tasks"},{value:"manage",label:"Manage",disabled:busy}]}/>}
        <div className="oc-task-filters">{/* Status and grouping are separate controls; counts live in the Status options. */}{filter!=="projects"&&<PillSelect label="Status" prefix="Status" className="oc-task-filter" value={filter} active={filter!=="open"} onChange={setFilter} options={[{value:"open",label:"Active"},{value:"due",label:`Due (${counts.due})`},{value:"overdue",label:`Overdue (${counts.missing})`},{value:"submitted",label:`Submitted (${counts.submitted})`},{value:"completed",label:"Completed"},{value:"all",label:"All tasks"}]}/>}<PillSelect label="Group by" prefix="Group by" size="compact" className="oc-task-group-by" active={filter==="projects"} value={filter==="projects"?"project":"none"} onChange={next=>setFilter(next==="project"?"projects":"open")} options={[{value:"none",label:"None"},{value:"project",label:"Project"}]}/><SearchField aria-label="Search tasks" value={query} onChange={event=>setQuery(event.target.value)} onClear={()=>setQuery("")} placeholder="Search tasks" containerClassName="oc-task-search-control"/></div>
      </div>}
      {!tasks.length&&!shared&&<EmptyState role="status" tone="outlined" density="compact" className="oc-task-empty" title={query.trim()||filter!=="open"?"No tasks match your filters.":"You're all caught up."} description={query.trim()||filter!=="open"?"Try another search or clear the filters.":personal.length?"No tasks need your attention. You can still view earlier work.":"New tasks will appear here."} action={(query.trim()||filter!=="open")?<Button type="button" variant="outline" size="sm" onClick={()=>{setQuery("");setFilter("open")}}>Clear filters</Button>:personal.length>0?<Button type="button" variant="outline" size="sm" onClick={()=>setFilter("all")}>View all tasks</Button>:undefined}/>}
      <ul className="oc-task-list">{tasks.map(task=>{const own=task.assignments.find(assignment=>assignment.memberId===workspace.memberId)!,status=task.status==="DONE"?"Closed":taskState(task,own,now),tone=!own.revisionRequestedAt&&(own.submittedAt||own.reviewedAt)?"submitted":isMissing(task,own,now)?"missing":"due";return <li key={task.id}><button type="button" className={`oc-task-row oc-task-${tone}`} onClick={event=>void open(task,event)}><span className="oc-task-icon"><FilePenLine aria-hidden="true"/></span><span className="oc-task-row-copy"><strong>{task.title}</strong><span>{membership?.club.name??"Your club"}{task.projectId?` · ${task.project?.title??workspace.tasks.find(project=>project.id===task.projectId)?.title??"Related project"}`:""}{own.groupLabel?` · ${own.groupLabel}`:""}</span><small>{task.kind==="PROJECT"?"Project":task.requirements?.length?taskRequirementsLabel(task.requirements):"Written response, link, or file"} · {status}</small></span><span className="oc-task-deadline"><CalendarClock aria-hidden="true"/>{relativeDue(task.dueAt,now,timeZone)}</span></button></li>})}</ul>
      <Sheet open={!!active} onOpenChange={open=>{if(!open)void closeTask()}}><SheetContent className="oc-workspace-drawer oc-task-drawer w-full overflow-y-auto sm:max-w-2xl" onCloseAutoFocus={event=>{event.preventDefault();if(taskTrigger.current?.isConnected)taskTrigger.current.focus();else document.getElementById("workspace-content")?.focus()}}><div className="oc-task-detail-icon"><FilePenLine aria-hidden="true"/></div><SheetTitle className="oc-task-detail-title">{active?.title||"Task details"}</SheetTitle><SheetDescription>{membership?.club.name??"Your club"} · {active?.kind==="PROJECT"?"Project":"Task"}</SheetDescription>{active&&<div className="oc-task-detail-meta"><span><CalendarClock size={16}/>{active.dueAt?`Due ${relativeDue(active.dueAt,now,timeZone)}`:"No due date"}</span><span>{taskState(active,active.assignments.find(assignment=>assignment.memberId===workspace.memberId)!,now)}</span></div>}{error&&<p role="alert" className="oc-task-error">{error}</p>}{active&&<div onChangeCapture={event=>{if((event.target as HTMLElement).closest("form"))setDirty(true)}} onClickCapture={event=>{if((event.target as HTMLElement).closest("[data-task-edit]"))setDirty(true)}}><TaskDetail key={`${active.id}-${active.revision}`} task={active} workspace={workspace} manager={false} run={run} busy={busy} onOpen={open} savedAssignmentId={savedAssignmentId} onSubmitted={setSavedAssignment}/></div>}</SheetContent></Sheet>
    </>}
  </div>
}
// A successful submit reloads the workspace, and the new revision remounts the form below, so the "saved" confirmation is held by the caller.
export function TaskDetail({task,workspace,run,busy,onOpen,savedAssignmentId,onSubmitted}:{task:Task;workspace:Workspace;manager:false;run:Run;busy:boolean;onOpen:(task:Task)=>void;savedAssignmentId?:string|null;onSubmitted?:(assignmentId:string|null)=>void}) {
  const timeZone=useTimeZone()
  const own=task.assignments.find(assignment=>assignment.memberId===workspace.memberId)
  return <section className="space-y-5 py-5">{task.projectId&&<p className="text-sm text-muted-foreground">Project · {task.project?.title??workspace.tasks.find(project=>project.id===task.projectId)?.title??"Related project"}</p>}{own?.groupLabel&&<p className="text-sm font-medium">Assigned group · {own.groupLabel}</p>}<h3 className="oc-card-heading">Instructions</h3><p className="whitespace-pre-wrap break-words text-sm leading-7">{task.description||"No additional instructions."}</p>{resources(task).length>0&&<ul aria-label="Task resources" className="space-y-2 rounded-xl border p-4 text-sm">{resources(task).map((resource,index)=><li key={index}><a className="break-words underline" href={resource.url} target="_blank" rel="noreferrer">{resource.label} <ArrowUpRight size={14} className="inline-block align-text-bottom" /></a></li>)}</ul>}{own&&task.kind==="TASK"&&<Submission key={`${own.id}-${own.revision}`} task={task} assignment={own} run={run} busy={busy} saved={savedAssignmentId===own.id} onSubmitted={onSubmitted}/>} {task.kind==="PROJECT"&&<div><h3 className="oc-card-heading">Related tasks</h3><ul className="mt-3 space-y-2">{workspace.tasks.filter(child=>child.projectId===task.id).map(child=><li key={child.id}><Button variant="ghost" onClick={()=>onOpen(child)}>{child.title}</Button><span className="text-xs text-muted-foreground">{taskDueLabel(child.dueAt,timeZone)}</span></li>)}</ul></div>}</section>
}
function Submission({
  task,
  assignment: a,
  run,
  busy,
  saved,
  onSubmitted,
}: {
  task: Task;
  assignment: Assignment;
  saved?: boolean;
  onSubmitted?: (assignmentId: string | null) => void;
  run: Run;
  busy: boolean;
}) {
  const demo = useDemoMode(),
    [files, setFiles] = useState(a.files),
    [uploading, setUploading] = useState(false),
    [error, setError] = useState("");
  const closed = !!a.reviewedAt || task.status === "DONE";
  const [submitted, setSubmitted] = useState(false);
  const [response,setResponse] = useState({ text: a.text ?? "", link: a.link ?? "" });
  const draftSave = useEditorDraft({ scope: { kind: "task-submission", clubId: task.clubId, resourceId: a.id }, value: response, restore: setResponse, enabled: !closed, base: String(a.revision) });

  return (
    <form
      data-autosave-editor="true" onBlur={draftSave.onBlur} data-unsaved={draftSave.dirty}
      data-task-uploading={uploading}
      data-saving={uploading || busy}
      className="oc-task-submission max-w-3xl space-y-5 rounded-xl border p-5"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        try { await draftSave.flush() } catch { return }
        setSubmitted(false);
        setError("");
        onSubmitted?.(null);
        // A refusal shows beside Submit, where the member is looking, not at the top of the drawer.
        const success = await run(() =>
          submitTask({
            assignmentId: a.id,
            revision: a.revision,
            text: String(data.get("text") || ""),
            link: String(data.get("link") || ""),
            fileIds: files.map((f) => f.id),
          }),
          { onError: setError },
        );
        if (success) { await draftSave.clear(); setSubmitted(true); onSubmitted?.(a.id); }
      }}
    >
      <AutosaveStatus save={draftSave} />
      <h3 className="oc-card-heading flex items-center gap-2"><FilePenLine size={20} />Your submission</h3>
      <p className="text-sm text-muted-foreground">
        {a.submittedAt
          ? `Submitted ${dateLabel(a.submittedAt)}${closed ? "" : " · You can update it until it is reviewed or the task closes."}`
          : "No submission yet. Late submissions are accepted while the task is open and are labeled late."}
      </p>
      {a.feedback && (
        <div role="note" className="whitespace-pre-wrap break-words rounded-xl border p-4 text-sm">
          <strong className="flex items-center gap-2"><CheckCircle2 size={16} />{a.revisionRequestedAt ? "Revisions requested" : "Review feedback"}</strong> {a.feedback}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Required:{" "}
        {task.requirements.length
          ? taskRequirementsSentence(task.requirements)
          : "text, a link, or a file"}
        .{" "}
        {closed
          ? "This submission is closed."
          : "Your private draft saves automatically. Submit when ready to share it."}
      </p>
      <label className="oc-task-submission-field">
        <span><FileText size={16} />Written response <small>{task.requirements.includes("TEXT") ? "Required" : "Optional"}</small></span>
        <Textarea
          name="text"
          rows={5}
          maxLength={30000}
          disabled={closed || busy || !draftSave.ready || draftSave.recovery != null}
          required={task.requirements.includes("TEXT")}
          value={response.text}
          onChange={event=>setResponse(current=>({...current,text:event.target.value}))}
        />
      </label>
      <label className="oc-task-submission-field">
        <span><Link2 size={16} />Website or document link <small>{task.requirements.includes("LINK") ? "Required" : "Optional"}</small></span>
        <Input
          name="link"
          type="url"
          maxLength={2000}
          disabled={closed || busy || !draftSave.ready || draftSave.recovery != null}
          required={task.requirements.includes("LINK")}
          value={response.link}
          onChange={event=>setResponse(current=>({...current,link:event.target.value}))}
          placeholder="https://…"
        />
      </label>
      <ul className="space-y-2">
        {files.map((file) => (
          <li
            key={file.id}
            className="flex flex-wrap items-center justify-between gap-2 text-sm"
          >
            <span className="break-all">
              {file.name} · {Math.ceil(file.size / 1024)} KB
              {a.files.some((f) => f.id === file.id) && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={async () => {
                    try {
                      const { url } = await downloadTaskFile(file.id);
                      window.location.assign(url);
                    } catch (e) {
                      setError(
                        userMessage(e, "Download failed."),
                      );
                    }
                  }}
                >
                  Download<span className="sr-only"> {file.name}</span>
                </Button>
              )}
            </span>
            {!closed && (
              <Button
                type="button"
                variant="ghost"
                disabled={busy || uploading}
                data-task-edit="true"
                onClick={() => setFiles(files.filter((f) => f.id !== file.id))}
              >
                Remove<span className="sr-only"> {file.name}</span>
              </Button>
            )}
          </li>
        ))}
      </ul>
      {!closed && (
        <label className="oc-task-submission-field oc-task-upload">
          <span><UploadCloud size={20} />File upload <small>{task.requirements.includes("FILE") ? "Required" : "Optional"}</small></span>
          <span className="text-muted-foreground">
            Up to 5, 10 MB each. PDF, images, text, or Office documents.
          </span>
          <Input
            type="file"
            multiple
            accept=".pdf,.txt,.png,.jpg,.jpeg,.docx,.pptx,.xlsx"
            disabled={
              busy || uploading || demo.isDemoEnabled || files.length >= 5
            }
            onChange={async (e) => {
              const selected = Array.from(e.target.files ?? []);
              e.target.value = "";
              setError("");
              if (selected.length + files.length > 5) {
                setError("Choose up to five files.");
                return;
              }
              setUploading(true);
              try {
                for (const file of selected) {
                  const upload = await uploadTaskFile({
                    assignmentId: a.id,
                    name: file.name,
                    size: file.size,
                    mime: file.type as "application/pdf",
                  });
                  const response = await fetch(upload.url, {
                    method: "PUT",
                    headers: { "Content-Type": file.type, "x-upsert": "false" },
                    body: file,
                  });
                  if (!response.ok)
                    throw new UserFacingError("Upload failed. Please try again.");
                  setFiles((current) => [
                    ...current,
                    { id: upload.id, name: file.name, size: file.size },
                  ]);
                }
              } catch (e) {
                setError(userMessage(e, "Upload failed."));
              } finally {
                setUploading(false);
              }
            }}
          />
        </label>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {uploading && (
        <p role="status" className="text-sm">
          Uploading securely… Keep this page open.
        </p>
      )}
      {(submitted || saved) && <p role="status" className="text-sm text-success">Your submission was saved.</p>}
      {!closed && (
        <Button className="w-full sm:w-auto" disabled={busy || uploading}>
          {busy
            ? "Submitting…"
            : a.submittedAt
              ? a.revisionRequestedAt ? "Resubmit revisions" : "Update submission"
              : "Submit work"}
        </Button>
      )}
    </form>
  );
}