"use client";
import {useRef,useState} from 'react';
import {useConfirm} from '@/components/ui/confirm-dialog';
import Link from 'next/link';
import {Button} from '@/components/ui/button';
import {cancelVotingSession} from '@/lib/voting-room-api';
import {meetingTime,type VotingMeeting} from '@/lib/voting-session-setup';
import {formatDateTime} from '@/lib/copy/terms';
import {useTimeZone} from '@/contexts/time-zone';
import {timeZoneName} from '@/lib/time-format';
export function SessionDetails({clubId,sessionId,revision,meeting,leader,demo,status,refresh}:{clubId:string;sessionId:string;revision:number;meeting:Omit<VotingMeeting,'announcedUserIds'>&{announced:boolean};leader:boolean;demo:boolean;status:string;refresh:()=>Promise<void>|undefined}){
 const confirm=useConfirm(),timeZone=useTimeZone();
 const [notify,setNotify]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),lock=useRef(false),pending=useRef<{clubId:string;sessionId:string;revision:number;requestId:string;notify:boolean}|null>(null);
 async function cancel(){if(lock.current)return;if(!pending.current&&!await confirm({title:'Cancel this voting session?',description:'It has not started. Applicant decisions and audit history are preserved.',confirmLabel:'Cancel this session',cancelLabel:'Keep session',tone:'danger'}))return;lock.current=true;setBusy(true);setError('');pending.current??={clubId,sessionId,revision,requestId:crypto.randomUUID(),notify};try{await cancelVotingSession(pending.current);pending.current=null;await refresh();}catch(e){setError(e instanceof Error?e.message:'Cancellation could not be confirmed. Retry the same request.');}finally{lock.current=false;setBusy(false);}}
 return <section aria-label="Session details" className="space-y-2 border-y py-4 my-4"><h2>{meeting.name}</h2><p>{meeting.status==='CANCELLED'?'Cancelled':!leader&&meeting.plannedAt&&status==='DRAFT'?`Scheduled start · ${formatDateTime(meeting.plannedAt,{timeZone})} ${timeZoneName(timeZone,meeting.plannedAt)}`:meetingTime({...meeting,announcedUserIds:[]})}{meeting.duration?` · ${meeting.duration} minutes expected`:''}</p>{meeting.location&&<p className="break-words">{meeting.location}</p>}{meeting.instructions&&<p className="whitespace-pre-wrap break-words">{meeting.instructions}</p>}{leader&&status==='DRAFT'&&meeting.status!=='CANCELLED'&&<><div className="vr-actions"><Link className="vr-link" href={`/voting/rooms/new?clubId=${clubId}&session=${sessionId}&draft=${sessionId}${demo?'&demo=1':''}`}>Edit session</Link><Button size="sm" variant="outline" disabled={busy} onClick={()=>void cancel()}>{busy?'Cancelling…':pending.current?'Retry cancellation':'Cancel session'}</Button></div>{meeting.announced&&<label><input type="checkbox" disabled={busy||!!pending.current} checked={notify} onChange={e=>setNotify(e.target.checked)}/> Notify previously announced voters of cancellation · In-app; existing email preferences apply{demo?' · Demo sends no real messages':''}</label>}</>}{error&&<p role="alert">{error}</p>}</section>;
}
