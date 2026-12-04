"use client";
import { ViewerTime } from "@/components/time-zone/viewer-time";
import { userMessage } from "@/lib/user-message"
import {AdditionalObservations} from '@/components/additional-observations';
import { LoadingState } from "@/components/ui/loading-state"
import { useEffect, useRef, useState } from "react";
import { Avatar, AvatarImage, AvatarFallback } from "@/components/ui/avatar";
import { getApplicantDisplay, saveApplicantObservation, deleteApplicantObservation, getApplicantDisplayConfiguration, saveApplicantDisplayConfiguration } from "@/lib/workspace-api";
import { applicantFields, fieldLabels, type ApplicantDisplay, type ApplicantDisplayConfig } from "@/lib/applicant-display";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Panel } from "@/components/ui/panel";
import { NativeSelect } from "@/components/ui/native-select"

export function ApplicantDisplayPanel({ clubId, applicationId, refreshKey = "", mode = "review", sessionId, previewConfig, layout = "detail", onFitChange, additionalObservations = true, embedded = false, onSummary }: { clubId: string; applicationId: string; refreshKey?: string; mode?: "review" | "interview" | "voting"; sessionId?: string; previewConfig?: ApplicantDisplayConfig; layout?: "detail" | "slide"; onFitChange?: (fits: boolean|null)=>void;
  /** Review mode: also render Additional observations (callers that gate eligibility render their own). */
  additionalObservations?: boolean;
  /** Inside a collapsible section that already names it: no card chrome or heading. */
  embedded?: boolean;
  /** Review mode: pros and cons count, and whether this viewer may add one (null while loading or on error). */
  onSummary?: (summary: { count: number; canAdd: boolean } | "error") => void }) {
  const [data, setData] = useState<ApplicantDisplay | null>(null), [error, setError] = useState(""), [revision, setRevision] = useState(0);
  const slideRef=useRef<HTMLElement|null>(null)
  const summarize=useRef(onSummary);summarize.current=onSummary
  // Settled states only: a failed load reports "error" so the caller keeps the section (and its retry) visible.
  useEffect(()=>{if(data)summarize.current?.({count:data.observations.filter(o=>o.kind==="PRO"||o.kind==="CON").length,canAdd:!data.anonymous});else if(error)summarize.current?.("error")},[data,error])
  const previewKey=JSON.stringify(previewConfig)
  const [body, setBody] = useState(""), [kind, setKind] = useState<"PRO" | "CON">("PRO"), [editing, setEditing] = useState<string | undefined>(), [editorOpen, setEditorOpen] = useState(false), [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    setData(null); setError(""); setBody(""); setEditing(undefined); setEditorOpen(false);
    getApplicantDisplay({ clubId, applicationId, sessionId, previewConfig:previewKey?JSON.parse(previewKey):undefined }).then(v => { if (current) setData(v) }).catch(e => { if (current) setError(userMessage(e, "Review information unavailable.")) });
    return () => { current = false };
  }, [clubId, applicationId, revision, refreshKey, sessionId, previewKey]);
  useEffect(()=>{
    if(layout!=="slide"||!onFitChange)return
    if(!data||error){onFitChange(null);return}
    const element=slideRef.current;if(!element)return
    // Reserve 200px for session header, controls and spacing at the 1280×720 desktop target.
    const measure=()=>{const children=Array.from(element.children) as HTMLElement[];const height=children.length?children[children.length-1].getBoundingClientRect().bottom-children[0].getBoundingClientRect().top:0;onFitChange(height<=(previewKey?520:Math.max(520,window.innerHeight-200)) && element.scrollWidth<=element.clientWidth)}
    measure();const observer=new ResizeObserver(measure);observer.observe(element)
    return()=>observer.disconnect()
  },[data,error,layout,onFitChange,previewKey])
  async function mutate(remove?: string) {
    setBusy(true); setError("");
    try {
      if (remove) await deleteApplicantObservation({ clubId, applicationId, id: remove });
      else await saveApplicantObservation({ clubId, applicationId, id: editing, kind, body });
      setRevision(v => v + 1);
    } catch (e) { setError(userMessage(e, "Could not save observation.")) }
    finally { setBusy(false) }
  }
  if(layout === "slide") return <section ref={slideRef} aria-label="Live candidate presentation" className="oc-voting-slide" aria-live="polite">
    {error && <p role="alert">{error} <Button onClick={()=>setRevision(v=>v+1)}>Reload</Button></p>}
    {!data&&!error&&<LoadingState label="Loading authorized candidate…" layout="form" rows={2} />}
    {data&&<>
      <ApplicantSlide data={data}/>
    </>}
  </section>;
  return <><section aria-label={`${mode} applicant information`} className={embedded ? "space-y-3" : mode === "review" ? "oc-review-observations space-y-3 rounded-lg border bg-card p-4" : "space-y-5 rounded-lg border bg-card p-5"}>
    <header className={embedded ? "sr-only" : undefined}><h3 className="oc-card-heading">{mode === "review" ? "Pros & cons" : "Applicant information"}</h3>{mode !== "review" && <p className="text-xs text-muted-foreground">Shared Interview and Voting display · filtered for your current review access.</p>}</header>
    {error && <p role="alert" className="text-sm text-destructive">{error} <Button type="button" variant="ghost" onClick={() => setRevision(v => v + 1)}>Reload</Button></p>}
    {!data && !error && <LoadingState label="Loading authorized review information…" layout="form" rows={2} />}
    {data && <>
      {mode !== "review" && <p className="text-xs text-muted-foreground">{data.configured.length} configured fields · {data.visible.length} available.{data.anonymous && " Anonymous review withholds identifying fields and free text."}</p>}
      {mode !== "review" && !!data.withheld.length && <p className="text-xs text-muted-foreground">Withheld: {data.withheld.map(f => fieldLabels[f]).join(", ")}</p>}
      {mode !== "review" && <div className="flex items-center gap-5">{!data.anonymous && data.visible.includes("photo") && <Avatar className="size-24 sm:size-28"><AvatarImage src={data.photo || undefined} alt="Applicant photo" /><AvatarFallback className="text-xl">{data.sections.find(s => s.field === "name")?.items[0]?.split(/\s+/).map(w => w[0]).slice(0,2).join("") || "?"}</AvatarFallback></Avatar>}{data.visible.includes("name") && <h3 className="min-w-0 break-words font-display text-2xl sm:text-3xl">{data.sections.find(s => s.field === "name")?.items[0]}</h3>}</div>}
      {mode !== "review" && !!data.links?.length && <nav aria-label="Applicant documents and profile" className="flex gap-4">{data.links.map(link => <a key={link.field} href={link.href} target="_blank" rel="noopener noreferrer" className="text-sm underline">{link.label}</a>)}</nav>}
      {mode === "review" ? <>
        {data.anonymous ? <p className="text-sm text-muted-foreground">Observations are withheld during anonymous review.</p> : <div className="grid gap-4 sm:grid-cols-2">{(["PRO", "CON"] as const).map(type => {
          const field = type === "PRO" ? "pros" : "cons", section = data.sections.find(item => item.field === field);
          if (!section) return null;
          const observations = data.observations.filter(observation => observation.kind === type);
          return <section key={type} className="min-w-0" aria-label={type === "PRO" ? "Pros" : "Cons"}><h4 className="mb-2 text-sm font-semibold">{type === "PRO" ? "Pros" : "Cons"}</h4>{observations.length ? <ul className="max-h-48 space-y-2 overflow-y-auto text-sm">{observations.map(observation => <li key={observation.id} className="border-l-2 border-border pl-2"><p className="whitespace-pre-wrap break-words">{observation.body}</p><div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span>{observation.author}</span>{observation.own && <><Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setEditing(observation.id); setBody(observation.body); setKind(type); setEditorOpen(true) }}>Edit</Button><Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void mutate(observation.id)}>Delete</Button></>}</div></li>)}</ul> : <p className="text-xs text-muted-foreground">None yet.</p>}</section>
        })}</div>}
        {data.sections.some(section => ["score", "feedback"].includes(section.field)) && <details className="border-t pt-2"><summary className="min-h-11 cursor-pointer py-2 text-sm">Scores & feedback</summary><div className="space-y-3 pb-2">{data.sections.filter(section => ["score", "feedback"].includes(section.field)).map(section => <section key={section.field}><h4 className="text-sm font-medium">{section.label}</h4><p className="mt-1 whitespace-pre-wrap text-sm text-muted-foreground">{section.items.join("\n") || (section.withheld ? "Withheld by feedback access policy." : "Not provided.")}</p>{!!section.items.length && section.withheld && <p className="text-xs text-muted-foreground">Additional feedback is withheld.</p>}</section>)}</div></details>}
      </> : <>
      {data.sections.filter(s => s.field !== "name").map(s => <section key={s.field} className={`space-y-2 border-t pt-4 ${s.field === "pros" ? "border-l-2 border-l-success pl-3" : s.field === "cons" ? "border-l-2 border-l-warning pl-3" : ""}`}><h4 className="text-sm font-medium">{s.label}</h4>{["pros", "cons"].includes(s.field) ? <>
        {data.observations.filter(o => o.kind === (s.field === "pros" ? "PRO" : "CON")).map(o => <div key={o.id} className="space-y-1 text-sm"><p className="whitespace-pre-wrap break-words">{o.body}</p><p className="text-xs text-muted-foreground">{o.author} · <ViewerTime value={o.createdAt} />{o.updatedAt !== o.createdAt && <> · Updated <ViewerTime value={o.updatedAt} /></>}</p></div>)}
        {!s.items.length && <p className="text-xs text-muted-foreground">No observations yet.</p>}
      </> : s.items.length ? <>{s.items.map((value, i) => <p key={i} className="whitespace-pre-wrap break-words text-sm">{value}</p>)}{s.withheld && <p className="text-xs text-muted-foreground">Additional feedback is withheld.</p>}</> : <p className="text-xs text-muted-foreground">{s.withheld ? "Withheld by feedback access policy." : "Not provided."}</p>}</section>)}
      </>}
      {mode === "review" && !data.anonymous && !editorOpen && <div className="flex gap-2 border-t pt-2"><Button type="button" size="sm" variant="ghost" onClick={() => { setKind("PRO"); setEditorOpen(true) }}>Add pro</Button><Button type="button" size="sm" variant="ghost" onClick={() => { setKind("CON"); setEditorOpen(true) }}>Add con</Button></div>}
      {mode === "review" && !data.anonymous && editorOpen && <form className="space-y-3 border-t pt-4" onSubmit={e => { e.preventDefault(); void mutate() }}>
        <label className="block text-sm">Observation type<NativeSelect className="ml-3" value={kind} disabled={busy} onChange={e => setKind(e.target.value as "PRO" | "CON")}><option value="PRO">Pro</option><option value="CON">Con</option></NativeSelect></label>
        <label className="block text-sm">{editing ? "Edit your observation" : "Add a reviewer observation"}<Textarea value={body} required maxLength={3000} disabled={busy} onChange={e => setBody(e.target.value)} /></label>
        <p className="text-xs text-muted-foreground">Separate from application answers, private interview notes, and overall evaluation feedback.</p>
        <Button disabled={busy || !body.trim()}>{editing ? "Save observation" : "Add observation"}</Button><Button type="button" variant="ghost" disabled={busy} onClick={() => { setEditing(undefined); setBody(""); setEditorOpen(false) }}>{editing ? "Cancel edit" : "Cancel"}</Button>
      </form>}
    </>}
  </section>
    {additionalObservations&&mode==='review'&&data&&!data.anonymous&&<AdditionalObservations key={applicationId} clubId={clubId} applicationId={applicationId}/>}
  </>;
}

export function ApplicantDisplaySettings({ clubId, roundId }: { clubId: string; roundId: string }) {
  const [value, setValue] = useState<{ config: ApplicantDisplayConfig; version: number } | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { let current = true; setValue(null); setError(""); getApplicantDisplayConfiguration(clubId, roundId).then(v => { if (current) setValue(v) }).catch(() => { if (current) setError("Display settings unavailable.") }); return () => { current = false }; }, [clubId, roundId]);
  return <details className="rounded-lg border p-4"><summary className="cursor-pointer font-medium">Applicant display · Round defaults</summary><p className="my-3 text-sm text-muted-foreground">Choose the shared fields for this round. Each reviewer receives only authorized fields; anonymous review still removes identity, observations, and free text. Voting sessions save their own display snapshot during setup; these defaults do not change an existing session.</p>
    {error && <p role="status" className="text-sm">{error}</p>}
    {value && <form onSubmit={async e => { e.preventDefault(); setBusy(true); setError(""); try { setValue(await saveApplicantDisplayConfiguration({ clubId, roundId, ...value })); setError("Display configuration saved.") } catch(e) { setError(userMessage(e, "Save failed.")) } finally { setBusy(false) } }}><fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">{applicantFields.map(f => <label key={f} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value.config.fields.includes(f)} onChange={e => setValue({ ...value, config: { version: 1, fields: e.target.checked ? [...value.config.fields, f] : value.config.fields.filter(v => v !== f) } })} />{fieldLabels[f]}</label>)}</fieldset><Button className="mt-4" disabled={busy}>Save display configuration</Button></form>}
  </details>;
}

/** Shared, pure slide layout for authorized ApplicantDisplay contracts (preview and live). */
export function ApplicantSlide({data}:{data:ApplicantDisplay}){
  return <>
      <div className="oc-voting-identity">
        {!data.anonymous&&data.visible.includes("photo")&&<Avatar className="size-28 shrink-0 sm:size-36"><AvatarImage src={data.photo||undefined} alt="Applicant photo"/><AvatarFallback className="text-3xl">{data.sections.find(s=>s.field==="name")?.items[0]?.split(/\s+/).map(w=>w[0]).slice(0,2).join("")||"?"}</AvatarFallback></Avatar>}
        {data.visible.includes("name")&&<h2 className="min-w-0 break-words font-display text-3xl sm:text-4xl">{data.sections.find(s=>s.field==="name")?.items[0]}</h2>}
        {data.anonymous&&<p className="text-sm text-muted-foreground">Anonymous candidate · identity and documents withheld</p>}
      </div>
      <div className="oc-voting-facts">
        {data.sections.filter(s=>s.field!=="name").map(s=><Panel as="section" key={s.field} className="min-w-0"><h3 className="text-sm text-muted-foreground">{s.label}</h3>{s.items.length?<>{s.items.map((item,i)=><p key={i} className="mt-2 whitespace-pre-wrap break-words text-xl">{item}</p>)}{s.withheld&&<p className="mt-2 text-sm text-muted-foreground">Additional feedback is withheld.</p>}</>:<p className="mt-2 text-lg text-muted-foreground">{s.withheld ? "Withheld by feedback access policy." : "Not provided"}</p>}</Panel>)}
        {data.links.map(link=><Panel as="section" key={link.field}><h3 className="text-sm text-muted-foreground">{link.label}</h3><a href={link.href} target="_blank" rel="noopener noreferrer" className="mt-2 inline-flex min-h-11 items-center text-xl underline">Open {link.label}</a></Panel>)}
        {data.visible.filter(f=>["resume","linkedin"].includes(f)&&!data.links.some(l=>l.field===f)).map(f=><Panel as="section" key={f}><h3 className="text-sm text-muted-foreground">{fieldLabels[f]}</h3><p className="mt-2 text-lg text-muted-foreground">Not provided</p></Panel>)}
      </div>
  </>
}
