"use client";
import { ViewerTime } from "@/components/time-zone/viewer-time";
import { useEffect,useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/contexts/auth-context";
import { useDemoMode } from "@/contexts/demo-context";
import { hasPermission } from "@/lib/permissions";
import { listLiveVotingRooms,listVotingSetupDrafts,discardVotingSetupDraft,getLiveVotingSetup } from "@/lib/voting-room-api";
import { AlertDialog,AlertDialogCancel,AlertDialogContent,AlertDialogDescription,AlertDialogFooter,AlertDialogHeader,AlertDialogTitle } from "@/components/ui/alert-dialog";
import { liveRoomPath } from "@/lib/voting-room";
import { votingSessionGroup, type VotingSessionGroup } from "@/lib/decide";
import { legacyVotingHistoryHref, votingSessionHref, votingSessionStatusLabel, votingSetupHref } from "@/lib/voting-navigation";
import { Button } from "@/components/ui/button";
import { LoadingState } from "@/components/ui/loading-state";
import { TERMS, pluralize } from "@/lib/copy/terms"
import { canExport, clubExportHref } from "@/lib/club-exports-access"
import { isFeatureEnabled } from "@/lib/club-features"

/** One section per group from votingSessionGroup, so a session appears in exactly one list. */
const sessionHeadings:Record<VotingSessionGroup,string>={draft:"Not yet scheduled",scheduled:"Scheduled sessions",active:"Active sessions",past:"Past sessions"};

export function VotingRoomLanding({clubId}:{clubId:string}){
  const auth=useAuth(),demo=useDemoMode(),params=useSearchParams(),router=useRouter(),member=auth.user?.memberships.find(m=>m.clubId===clubId);
  const canRead=hasPermission(member,"applications.review")&&(["decisions.start","decisions.vote","decisions.view"] as const).some(p=>hasPermission(member,p));
  const canStart=hasPermission(member,"applications.review")&&hasPermission(member,"decisions.manage")&&hasPermission(member,"decisions.start");
  // Vote counts only (lib/club-exports.ts votingResultsExport); the club's csvExport switch and export access decide.
  const canExportResults=!demo.isDemoEnabled&&isFeatureEnabled(member?.club?.features,"csvExport")&&canExport(member,"voting-results");
  const cycleId=params.get("cycleId")||undefined,roundId=params.get("roundId")||undefined;
  const identity=`${auth.user?.id}:${clubId}:${cycleId}:${roundId}:${demo.isDemoEnabled}:${JSON.stringify(member?.permissions)}`;
  const [drafts,setDrafts]=useState<Awaited<ReturnType<typeof listVotingSetupDrafts>>>([]),[draftError,setDraftError]=useState('');
  const [snapshot,setSnapshot]=useState<{identity:string;rooms:Awaited<ReturnType<typeof listLiveVotingRooms>>}|null>(null),[error,setError]=useState(""),[retry,setRetry]=useState(0);
  useEffect(()=>{let current=true;setSnapshot(null);setError("");if(auth.loading||!demo.ready||!canRead)return;
    const load=()=>listLiveVotingRooms({clubId,cycleId,roundId}).then(rooms=>{if(current){setSnapshot({identity,rooms});setError("")}}).catch(()=>{if(current){setSnapshot(null);setError("Voting sessions could not be loaded. Check your current access and retry.")}});
    void load();if(canStart)listVotingSetupDrafts({clubId}).then(v=>{if(current){setDrafts(v);setDraftError('')}}).catch(()=>{if(current)setDraftError('Your setup drafts could not be loaded. Retry sessions.');});else setDrafts([]);const onFocus=()=>void load();window.addEventListener("focus",onFocus);window.addEventListener("storage",onFocus);
    return()=>{current=false;window.removeEventListener("focus",onFocus);window.removeEventListener("storage",onFocus)};
  },[identity,clubId,cycleId,roundId,canRead,auth.loading,demo.ready,retry,canStart]);
  // Old `decisionTab=voting&sessionId=…` links opened a board session here; they now open its read-only history.
  const legacyId=params.get("sessionId")&&snapshot?.identity===identity?snapshot.rooms.find(r=>r.id===params.get("sessionId")&&r.mode!=="LIVE")?.id:undefined;
  useEffect(()=>{if(legacyId)router.replace(legacyVotingHistoryHref(clubId,legacyId,demo.isDemoEnabled))},[legacyId,clubId,demo.isDemoEnabled,router]);
  // With no sessions yet, someone who can start one sees how many of this round's applicants are ready (the
  // setup read they would open next). Without a round in view, or if the read fails, the plain empty state stays.
  // Keyed on each session-list read (a new snapshot on every refresh), so focus and storage refreshes update it too.
  const emptyRead=snapshot?.identity===identity&&snapshot.rooms.length===0?snapshot:null;
  const [ready,setReady]=useState<{identity:string;count:number;round:string}|null>(null);
  useEffect(()=>{let current=true;if(!emptyRead||!canStart||!cycleId||!roundId)return;
    getLiveVotingSetup({clubId,cycleId,roundId}).then(s=>{if(current)setReady({identity,count:s.applicants.length,round:s.rounds.find(r=>r.id===roundId)?.name??"this round"})}).catch(()=>{});
    return()=>{current=false}},[emptyRead,canStart,clubId,cycleId,roundId,identity]);
  const readyNow=ready?.identity===identity?ready:null;
  const [discarding,setDiscarding]=useState<(typeof drafts)[number]|null>(null),[discardBusy,setDiscardBusy]=useState(false),[discardError,setDiscardError]=useState('');
  async function discard(){if(!discarding||discardBusy)return;setDiscardBusy(true);setDiscardError('');try{await discardVotingSetupDraft({clubId,draftId:discarding.id});const id=discarding.id;setDrafts(v=>v.filter(d=>d.id!==id));setDiscarding(null);}catch{setDiscardError('The draft could not be discarded. Check your connection and retry.');}finally{setDiscardBusy(false);}}
  if(!auth.loading&&demo.ready&&!canRead)return <p role="alert">Voting room is unavailable with your current access.</p>;
  const rooms=snapshot?.identity===identity?snapshot.rooms:null;
  const search=new URLSearchParams(params.toString());if(demo.isDemoEnabled)search.set("demo","1");
  return <div className="space-y-5"><header className="flex flex-wrap items-center justify-between gap-3"><h2 className="oc-section-heading">{TERMS.votingRoom}</h2><div className="flex flex-wrap items-center gap-3">{canStart&&!demo.isDemoEnabled&&<Link className="inline-flex min-h-11 items-center text-sm underline underline-offset-4" href={`/club/${encodeURIComponent(clubId)}/workspace?section=recruitment&tool=application#voting-rules`}>Default voting rules</Link>}{canStart&&<Button asChild><Link href={votingSetupHref(clubId,search.toString())}>{TERMS.startVotingSession}</Link></Button>}</div></header>
    {canStart&&draftError&&<p role="alert">{draftError}</p>}
    {canStart&&drafts.length>0&&<section aria-label="Setup drafts"><h3 className="font-medium">Drafts</h3><ul className="divide-y border-y">{drafts.map(d=><li key={d.id} className="flex flex-wrap justify-between gap-3 py-3"><div><p>{d.name}</p><p className="text-sm text-muted-foreground">{pluralize(d.applicantCount,"applicant")} selected</p></div><div className="flex flex-wrap items-center gap-2"><Button variant="ghost" size="sm" onClick={()=>{setDiscardError('');setDiscarding(d)}}>Discard draft<span className="sr-only"> · {d.name}</span></Button><Button asChild variant="outline" size="sm"><Link href={`/voting/rooms/new?clubId=${clubId}&draft=${encodeURIComponent(d.id)}${demo.isDemoEnabled?'&demo=1':''}`}>Continue setup<span className="sr-only"> · {d.name}</span></Link></Button></div></li>)}</ul></section>}
    <AlertDialog open={!!discarding} onOpenChange={open=>{if(!open&&!discardBusy)setDiscarding(null)}}><AlertDialogContent><AlertDialogHeader><AlertDialogTitle>Discard this setup draft?</AlertDialogTitle><AlertDialogDescription>{discarding?.name} will be removed from your drafts. Scheduled and past sessions are not affected.</AlertDialogDescription></AlertDialogHeader>{discardError&&<p role="alert" className="text-sm">{discardError}</p>}<AlertDialogFooter><AlertDialogCancel disabled={discardBusy}>Keep draft</AlertDialogCancel><Button variant="destructive" disabled={discardBusy} onClick={()=>void discard()}>{discardBusy?'Discarding…':'Discard draft'}</Button></AlertDialogFooter></AlertDialogContent></AlertDialog>
    {error?<div role="alert"><p>{error}</p><Button variant="outline" onClick={()=>setRetry(v=>v+1)}>Retry sessions</Button></div>:!rooms?<LoadingState label="Loading voting sessions…" layout="rows" rows={3}/>:!rooms.length?(readyNow?<div className="flex flex-wrap items-center justify-between gap-3 py-3" data-voting-empty><p className="text-sm text-muted-foreground">{readyNow.count?`${pluralize(readyNow.count,"applicant")} in ${readyNow.round} ${readyNow.count===1?"is":"are"} ready for a vote.`:`No applicants in ${readyNow.round} are ready for a vote yet.`}</p>{readyNow.count>0&&!demo.isDemoEnabled&&<Button asChild><Link href={votingSetupHref(clubId,search.toString())}>{TERMS.startVotingSession}</Link></Button>}</div>:<p className="py-3 text-sm text-muted-foreground" data-voting-empty>No voting sessions yet. Start one when applicants are ready for a vote.</p>):<>
      {(["draft","scheduled","active","past"] as const).map(kind=>{const past=kind==="past",group=rooms.filter(r=>votingSessionGroup(r)===kind);if(kind==="draft"&&!group.length)return null;return <section key={kind}><h3 className="mb-2 font-medium">{sessionHeadings[kind]}</h3>{!group.length?<p className="py-3 text-sm text-muted-foreground">{past?"No past sessions.":kind==="scheduled"?"No scheduled sessions.":"No active sessions."}</p>:<ul className="divide-y border-y">{group.map(r=><li key={r.id} className="flex flex-wrap items-center justify-between gap-3 py-3"><div><p className="font-medium">{r.meeting?.name??r.roundName}</p>{r.meeting?.plannedAt&&<p className="text-sm"><ViewerTime value={r.meeting.plannedAt} zone="long" /></p>}<p className="text-sm text-muted-foreground"><span className="font-medium text-foreground">{votingSessionStatusLabel(r)}</span> · {r.cycleName} · {r.roundName} · {pluralize(r.applicantCount,"applicant")}</p><p className="text-xs text-muted-foreground">Last activity <ViewerTime value={r.updatedAt??r.createdAt} /></p></div><div className="flex flex-wrap items-center gap-2">{canExportResults&&r.state!=="DRAFT"&&<a className="vr-link inline-flex min-h-11 items-center text-sm" href={clubExportHref(clubId,"voting-results",r.id)} download>Export results<span className="sr-only"> · {r.meeting?.name??r.roundName}</span></a>}{!past&&r.mode==="LIVE"&&r.view==="leader"&&!demo.isDemoEnabled&&<Link className="vr-link inline-flex min-h-11 items-center text-sm" href={`/voting/rooms/${encodeURIComponent(r.id)}/prepare?clubId=${encodeURIComponent(clubId)}`}>Prepare slides</Link>}<Button asChild variant="outline" size="sm"><Link scroll={false} href={r.mode==="LIVE"?`${liveRoomPath(clubId,r.id,r.view,demo.isDemoEnabled)}&cycleId=${encodeURIComponent(r.cycleId??"")}&roundId=${encodeURIComponent(r.roundId)}`:votingSessionHref(clubId,r,r.view,demo.isDemoEnabled)}>{past?r.meeting?.status==="CANCELLED"&&r.state!=="COMPLETED"?"View details":"View summary":kind!=="active"?"View details":r.view==="leader"?"Resume":r.view==="member"?"Join":TERMS.openSession}<span className="sr-only"> · {r.meeting?.name??r.roundName}</span></Link></Button></div></li>)}</ul>}</section>})}
    </>}
  </div>;
}
