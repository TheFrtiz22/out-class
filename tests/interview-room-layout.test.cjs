const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),ts=require('typescript');
const flush=()=>new Promise(r=>setImmediate(r));
const nodes=n=>!n||typeof n!=='object'?[]:Array.isArray(n)?n.flatMap(nodes):[n,...nodes(n.props?.children)];
const text=n=>typeof n==='string'?n:Array.isArray(n)?n.map(text).join(''):n?.props?text(n.props.children):'';
const actionResult=require('./helpers/communications-loader.cjs').loader({})('lib/action-result.ts');
const revokedError=()=>new actionResult.UserFacingError('You no longer have access to this interview.','ACCESS_REVOKED');
function harness(opts={}){
 const slots=[],effects=[],cleanups=[],storage=new Map(),confirmations=[],frames=[];let intervals=0;const cleared=[];let index=0,calls=0,denied=false,confirmationDenied=false,exits=0;
 const rows=['a','b','c'].map(id=>({id,name:id.toUpperCase(),roundId:'r',assignedRoundIds:['r'],completedRoundIds:[]}));
 let pipeline={rounds:[{id:'r',name:'Round 1',archived:false}],applications:rows}, deferred=null, sessionDenied=false;
 const depsChanged=(a,b)=>!a||b.some((v,i)=>v!==a[i]);
 const react={useState(v){const i=index++;if(!(i in slots))slots[i]=v;return[slots[i],x=>slots[i]=typeof x==='function'?x(slots[i]):x]},useRef(v){const i=index++;return slots[i]??={current:v}},useCallback(fn,deps){const i=index++;if(!slots[i]||depsChanged(slots[i].deps,deps))slots[i]={fn,deps};return slots[i].fn},useEffect(fn,deps){const i=index++;if(depsChanged(slots[i],deps)){slots[i]=deps;effects.push(()=>{cleanups[i]?.();cleanups[i]=fn()})}}};
 react.useLayoutEffect=react.useEffect;
 const queue=require('./helpers/demo-harness.cjs').harness().load('lib/interview-queue.ts');
 const mod={exports:{}};
 const code=ts.transpileModule(fs.readFileSync('components/views/interview-workspace-view.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
 const clear=()=>{};
 const location=new URL(opts.url||"https://out-class.net/club/club/interview?interviewTab=rooms"),history={state:null,replaceState(_s,_t,href){location.href=new URL(href,location).href}};
 const api={resolveInterviewRoomEntry:opts.resolveEntry||(async input=>input),getInterviewWorkspace:async()=>{calls++;if(denied)throw Error('revoked');return structuredClone(pipeline)},openInterviewSession:async scope=>{if(deferred)await deferred;if(sessionDenied)throw Error('panel revoked');return{id:scope.applicationId,completedAt:null,draft:{score:null},questions:[]}},getInterviewApplicantPanel:async scope=>({name:scope.applicationId,document:null})};
 api.prepareInterviewAdvance=async scope=>{if(denied)throw Error('revoked');const next=queue.nextInterviewApplicant(pipeline.applications,scope.roundId,scope.applicationId);return next?{moveId:'move',scope:{clubId:scope.clubId,roundId:scope.roundId,applicationId:next.id}}:null};
 api.confirmInterviewAdvance=async receipt=>{confirmations.push(receipt);if(confirmationDenied)throw typeof confirmationDenied==='function'?confirmationDenied():Error('disconnected');return{confirmed:true}};
 new Function('require','module','exports','window','sessionStorage','requestAnimationFrame','setInterval','clearInterval',code+';exports.TestSession=InterviewSession;')(n=>n==='react'?react:n.endsWith('.css')?{}:n==='@/components/shell/focus-frame-context'?{useFocusFrame:details=>frames.push(details)}:n==='@/lib/workspace-api'?api:n==='@/lib/interview-queue'?queue:n==='@/lib/application-state'?{useApplicationState:()=>({leaderFocus:null,clearLeaderFocus:clear})}:n==='@/components/ui/confirm-dialog'?require('./helpers/confirm-stub.cjs'):n==='@/lib/action-result'?actionResult:n.startsWith('@/')?new Proxy({},{get:(_,k)=>k}):require(n),mod,mod.exports,{location,history,addEventListener(){},removeEventListener(){},confirm:()=>true},{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},fn=>fn(),()=>++intervals,id=>cleared.push(id));
 const props={membership:{id:'member',clubId:'club',club:{name:'MII'}},onLock(){},onExit(){exits++}};
 return{intervals:()=>intervals,cleared,frames,storage,confirmations,exits:()=>exits,denyConfirmation:v=>confirmationDenied=v,calls:()=>calls,deny:()=>denied=true,denySession:v=>sessionDenied=v,defer:p=>deferred=p,fresh:p=>pipeline=p,rows,unmount(){cleanups.forEach(fn=>fn?.())},render(){index=0;const t=mod.exports.TestSession(props);while(effects.length)effects.shift()();return t}};
}
const kit=t=>nodes(t).find(n=>n.type==='InterviewKitSession');
test('selection controls exist only on the interview list; active and post-interview room has no strip or candidate navigation',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();
 assert.ok(nodes(t).find(n=>n.props?.id==='interview-round'));
 nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 assert.equal(nodes(t).find(n=>['select','NativeSelect'].includes(n.type?.name??n.type)),undefined);assert.equal(kit(t).props.applicationId,'a');
 assert.doesNotMatch(text(t),/evaluated by you|Previous candidate|Next candidate/);
 const toolbar=kit(t).props.toolbar(false);assert.equal(text(toolbar),'Interviews','the focus frame bar carries the club and round');assert.equal(h.frames.at(-1).task,'Interview · Round 1');assert.doesNotMatch(text(toolbar),/timer/i);
 assert.equal(text(kit(t).props.toolbar(true)),text(toolbar));
 nodes(toolbar).find(n=>n.type==='Button').props.onClick();t=h.render();assert.equal(h.exits(),1);assert.equal(h.storage.size,0);
});
test('a destination response after leaving the room cannot change selection or recovery state',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 let release;h.defer(new Promise(r=>release=r));const pending=kit(t).props.onNextApplicant();await flush();h.unmount();release();assert.equal(await pending,false);assert.match(h.storage.get('outclass-interview:club:member'),/"applicationId":"a"/);
});
test('advancement waits for destination authorization/data, guards duplicate clicks and preserves current screen on denial',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 let release;h.defer(new Promise(r=>release=r));const next=kit(t).props.onNextApplicant;const pending=next();assert.equal(await next(),false);await flush();t=h.render();assert.equal(kit(t).props.applicationId,'a');assert.ok(kit(t).props.advancing);
 h.denySession(true);release();await assert.rejects(pending,/panel revoked/);t=h.render();assert.equal(kit(t).props.applicationId,'a');assert.equal(kit(t).props.advancing,false);assert.equal(h.storage.get('outclass-interview:club:member'),'\{"roundId":"r","applicationId":"a"\}');
 h.defer(null);h.denySession(false);assert.equal(await kit(t).props.onNextApplicant(),true);t=h.render();t=h.render();assert.equal(kit(t).props.applicationId,'b');assert.equal(kit(t).props.initialSession.draft.score,null);assert.equal(kit(t).props.initialSession.draft.postInterview,undefined);assert.equal(kit(t).props.context.props.initialPanel.name,'b');
});
test('next applicant refreshes assignments, skips completed/revoked rows and changes the keyed session together',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 const old=kit(t);old.props.onComplete();t=h.render();t=h.render();assert.equal(kit(t).props.applicationId,'a');
 h.fresh({rounds:[{id:'r',name:'Round 1',archived:false}],applications:[{...h.rows[0],completedRoundIds:['r']},{...h.rows[1],assignedRoundIds:[]},h.rows[2]]});
 assert.equal(await kit(t).props.onNextApplicant(),true);t=h.render();t=h.render();assert.equal(kit(t).props.applicationId,'c');assert.notEqual(kit(t).key,old.key);assert.equal(h.calls(),2);
 h.deny();await assert.rejects(kit(t).props.onNextApplicant(),/revoked/);assert.equal(kit(h.render()).props.applicationId,'c');
});
test('failed arrival confirmation retains only its receipt and resumes after refresh',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 h.denyConfirmation(true);await kit(t).props.onNextApplicant('tab');h.render();h.render();await flush();t=h.render();assert.match(text(t),/Retry confirmation/);
 const saved=h.storage.get('outclass-interview:club:member');assert.deepEqual(JSON.parse(saved),{roundId:'r',applicationId:'b',moveId:'move',clientId:'tab'});h.unmount();
 const restored=harness();restored.storage.set('outclass-interview:club:member',saved);restored.render();await flush();restored.render();restored.render();await flush();t=restored.render();
 assert.equal(kit(t).props.applicationId,'b');assert.deepEqual(restored.confirmations,[{moveId:'move',clientId:'tab'}]);assert.deepEqual(JSON.parse(restored.storage.get('outclass-interview:club:member')),{roundId:'r',applicationId:'b'});
});

test('frame Exit from the interview room asks before discarding unsaved evaluation work',async()=>{
 const frames=[],exits=[],confirms=[];let state=[];
 const react={useState:v=>{const value=state.length?state.shift():v;return[value,()=>{}]},useRef:v=>({current:v}),useCallback:fn=>fn,useEffect(){},useLayoutEffect(){}};
 const member={id:'m',clubId:'club',club:{name:'MII',color:'#123456'},permissions:['applications.review']};
 const code=ts.transpileModule(fs.readFileSync('components/views/interview-workspace-view.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
 const mod={exports:{}};
 const mocks={react,'@/components/shell/focus-frame-context':{useFocusFrame:d=>frames.push(d)},'@/contexts/auth-context':{useAuth:()=>({user:{id:'u',memberships:[member]},loading:false,activeClubId:'club',selectClub(){}})},'@/lib/application-state':{useApplicationState:()=>({leaderFocus:null})},'@/lib/permissions':{isClubSuspended:m=>!!m.club?.suspendedAt,hasPermission:(m,p)=>m.permissions.includes(p)}};
 const win={confirm:message=>{confirms.push(message);return win.answer}};
 new Function('require','module','exports','window',code)(n=>mocks[n]||(n.endsWith('.css')?{}:n==='@/components/ui/confirm-dialog'?{useConfirm:()=>async options=>win.confirm(options.title)}:n.startsWith('@/')?new Proxy({},{get:(_,k)=>k}):require(n)),mod,mod.exports,win);
 const render=(locked,saving)=>{frames.length=0;state=[locked,saving];mod.exports.InterviewWorkspaceView({onExit:()=>exits.push('exit'),scoped:true});return frames[0]};
 assert.deepEqual(render(false,false).club,{name:'MII',color:'#123456'});
 render(false,false).onExit();assert.deepEqual(exits,['exit']);assert.deepEqual(confirms,[],'nothing unsaved: leave at once');
 win.answer=false;await render(true,false).onExit();assert.deepEqual(exits,['exit'],'unsaved and declined: stay');assert.equal(confirms.length,1);
 win.answer=true;await render(true,false).onExit();assert.deepEqual(exits,['exit','exit'],'unsaved and confirmed: leave');
 await render(true,true).onExit();assert.equal(exits.length,2,'a save in flight blocks leaving');
 assert.equal((frames.length=0,state=[false,false],mod.exports.InterviewWorkspaceView({scoped:true}),frames[0].onExit),undefined,'without an exit handler the frame keeps its Exit link');
});
test('an exact room link the server reports unavailable shows the cannot-open state and never opens a candidate',async()=>{
 const seen=[];const h=harness({url:'https://out-class.net/club/club/interview?interviewTab=rooms&applicationId=a&roundId=r',resolveEntry:async input=>{seen.push(input.applicationId);return{unavailable:'Current panel assignment or explicit leadership permission required.'}}});
 h.render();await flush();let t=h.render();t=h.render();
 assert.deepEqual(seen,['a']);assert.equal(kit(t),undefined);assert.match(text(t),/couldn.t open this interview/i);
 const ok=harness({url:'https://out-class.net/club/club/interview?interviewTab=rooms&applicationId=a&roundId=r'});ok.render();await flush();t=ok.render();t=ok.render();assert.equal(kit(t).props.applicationId,'a','an available exact entry still opens the linked candidate');
});
// The harness stubs "@/…" modules by name, so PANEL_WAITING_MESSAGE renders as its own name here; its text is
// asserted in tests/interview-panel-approval.test.cjs.
test('a room link whose only obstacle is the owner’s approval says so instead of the cannot-open state, and opens once approved',async()=>{
 let approved=false;const seen=[];
 const h=harness({url:'https://out-class.net/club/club/interview?interviewTab=rooms&applicationId=a&roundId=r',resolveEntry:async input=>{seen.push(input.applicationId);return approved?input:{unavailable:'Waiting',waitingForApproval:true}}});
 h.render();await flush();let t=h.render();t=h.render();
 assert.equal(kit(t),undefined,'no candidate opens while waiting');
 assert.match(text(t),/PANEL_WAITING_MESSAGE You can open this interview once they do\./);assert.doesNotMatch(text(t),/couldn.t open this interview/i);
 const again=nodes(t).find(n=>n.type==='Button');assert.equal(text(again),'Check again');
 // Still waiting: the same state, not the generic one.
 again.props.onClick();t=h.render();await flush();t=h.render();t=h.render();assert.match(text(t),/PANEL_WAITING_MESSAGE/);
 approved=true;nodes(t).find(n=>n.type==='Button').props.onClick();t=h.render();await flush();t=h.render();t=h.render();
 assert.equal(kit(t).props.applicationId,'a','the owner’s approval opens the linked interview');assert.deepEqual(seen,['a','a','a']);
});
test('a general failure after waiting returns to the cannot-open state',async()=>{
 let waiting=true;
 const h=harness({url:'https://out-class.net/club/club/interview?interviewTab=rooms&applicationId=a&roundId=r',resolveEntry:async()=>waiting?{unavailable:'Waiting',waitingForApproval:true}:{unavailable:'This interview isn’t available with your current access.'}});
 h.render();await flush();let t=h.render();t=h.render();assert.match(text(t),/PANEL_WAITING_MESSAGE/);
 waiting=false;nodes(t).find(n=>n.type==='Button').props.onClick();t=h.render();await flush();t=h.render();t=h.render();
 assert.match(text(t),/couldn.t open this interview/i);assert.doesNotMatch(text(t),/PANEL_WAITING_MESSAGE/);assert.equal(text(nodes(t).find(n=>n.type==='Button')),'Try again');
});
test('access that ends mid-interview because the room now waits for an owner shows the waiting message, keeping the unsaved-notes notice',async()=>{
 let waiting=false;const calls=[];
 const h=harness({resolveEntry:async input=>{calls.push(input);return waiting?{unavailable:'Waiting',waitingForApproval:true}:input}});
 h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 waiting=true;kit(t).props.onAccessRevoked(true);t=h.render();await flush();t=h.render();t=h.render();
 assert.equal(kit(t),undefined);assert.match(text(t),/PANEL_WAITING_MESSAGE/);assert.match(text(t),/Unsaved notes come back when you reopen this/);
 assert.deepEqual(calls.at(-1),{clubId:'club',applicationId:'a',roundId:'r'});
});
test('a waiting answer that arrives after Try again is dropped, so it cannot relabel a later failure',async()=>{
 let release;const late=new Promise(r=>release=r);
 const h=harness({resolveEntry:async()=>{await late;return{unavailable:'Waiting',waitingForApproval:true}}});
 h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 kit(t).props.onAccessRevoked(false);t=h.render();t=h.render();assert.match(text(t),/couldn.t open this interview/i);
 h.deny();nodes(t).find(n=>n.type==='Button').props.onClick();t=h.render();release();await flush();await flush();t=h.render();t=h.render();
 assert.match(text(t),/couldn.t open this interview/i);assert.doesNotMatch(text(t),/PANEL_WAITING_MESSAGE/);
});
// Production QA 2026-11-13: removed from the panel mid-interview.
test('an ACCESS_REVOKED refusal from the room switches to the access-removed state and stops entry validation until Try again',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 const armed=h.intervals();assert.ok(armed>=1,'entry validation polls while the room is open');
 kit(t).props.onAccessRevoked(true);t=h.render();t=h.render();
 assert.equal(kit(t),undefined,'the room (polling, autosave) unmounts');assert.match(text(t),/no longer have access/);assert.match(text(t),/Unsaved notes come back when you reopen this/,'unsaved notes are not lost silently');
 assert.ok(h.cleared.includes(armed),'the validation interval is cleared');t=h.render();assert.equal(h.intervals(),armed,'and not re-armed while access is removed');
 nodes(t).find(n=>n.type==='Button'&&text(n)==='Try again').props.onClick();h.render();await flush();h.render();assert.equal(h.intervals(),armed+1,'Try again re-checks access');
});
test('a refused arrival confirmation shows the access-removed state, drops the receipt and never reports the advance as confirmed',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 h.denyConfirmation(revokedError);await kit(t).props.onNextApplicant('tab');h.render();h.render();await flush();t=h.render();t=h.render();
 assert.equal(kit(t),undefined,'the destination room unmounts');assert.match(text(t),/no longer have access/);assert.doesNotMatch(text(t),/Retry confirmation|invitation could not be confirmed/);
 assert.deepEqual(JSON.parse(h.storage.get('outclass-interview:club:member')),{roundId:'r',applicationId:'b'},'the refused receipt is not kept for another confirmation');
 const sent=h.confirmations.length;assert.ok(sent>=1);h.denyConfirmation(false);
 nodes(t).find(n=>n.type==='Button'&&text(n)==='Try again').props.onClick();h.render();await flush();h.render();h.render();await flush();t=h.render();
 assert.equal(kit(t).props.applicationId,'b','Try again reopens the applicant if access is current');assert.equal(h.confirmations.length,sent,'without re-sending the refused receipt');
});
test('the applicant panel and resumé viewer report ACCESS_REVOKED through the room, with what was not saved',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 kit(t).props.onState(true,false);t=h.render();
 kit(t).props.context.props.onAccessRevoked('Strong leadership example on page 1');t=h.render();t=h.render();
 assert.equal(kit(t),undefined);assert.match(text(t),/no longer have access/);
 assert.match(text(t),/resumé comment wasn’t saved/);assert.match(text(t),/Strong leadership example on page 1/,'the refused comment is shown, not silently dropped');
 assert.match(text(t),/Unsaved notes come back when you reopen this/,'unsaved interview notes are reported too');
 nodes(t).find(n=>n.type==='Button'&&text(n)==='Try again').props.onClick();t=h.render();assert.doesNotMatch(text(t),/resumé comment wasn’t saved/);
 const empty=harness();empty.render();await flush();t=empty.render();t=empty.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=empty.render();
 kit(t).props.context.props.onAccessRevoked('');t=empty.render();t=empty.render();assert.match(text(t),/resumé highlight wasn’t saved/,'a highlight with no comment yet is still reported');
 const none=harness();none.render();await flush();t=none.render();t=none.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=none.render();
 kit(t).props.context.props.onAccessRevoked();t=none.render();t=none.render();assert.match(text(t),/no longer have access/);assert.doesNotMatch(text(t),/wasn’t saved|hadn’t saved/);
});
test('an open resumé comment is shown when another room part reports ACCESS_REVOKED first',async()=>{
 const h=harness();h.render();await flush();let t=h.render();t=h.render();nodes(t).find(n=>n.props?.id==='interview-candidate').props.onChange('a');t=h.render();
 kit(t).props.context.props.onDraftComment('Typed in the viewer');kit(t).props.onAccessRevoked(false);t=h.render();t=h.render();
 assert.match(text(t),/resumé comment wasn’t saved/);assert.match(text(t),/Typed in the viewer/);
});
