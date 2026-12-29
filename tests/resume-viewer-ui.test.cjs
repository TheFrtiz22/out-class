const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), ts = require('typescript');
const { harness } = require('./helpers/interview-harness.cjs');
const flush = () => new Promise(r => setImmediate(r));
const nodes = n => !n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n, ...nodes(n.props?.children)];
const text = n => typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(text).join('') : n?.props ? text(n.props.children) : '';
const button = (t, label) => nodes(t).find(n => n.type === 'Button' && text(n) === label);
function ui(api, options={}) {
  const slots = [], effects = [], cleanups = []; let index = 0, poll;
  const changed = (a,b) => !a || b.some((v,i) => v !== a[i]);
  const react = {
    useState(value) { const i=index++; if(!(i in slots)) slots[i]=typeof value==='function'?value():value; return [slots[i], v => slots[i]=typeof v==='function'?v(slots[i]):v]; },
    useRef(value) { const i=index++; return slots[i] ||= {current:value}; },
    useMemo(fn,deps) { const i=index++; if(!slots[i] || changed(slots[i].deps,deps)) slots[i]={deps,value:fn()}; return slots[i].value; },
    useCallback(fn,deps) { return react.useMemo(()=>fn,deps); },
    useEffect(fn,deps) { const i=index++; if(changed(slots[i],deps)){slots[i]=deps; effects.push(()=>{cleanups[i]?.();cleanups[i]=fn();});} },
    useLayoutEffect(fn,deps) { react.useEffect(fn,deps); },
  };
  global.window={addEventListener(){},removeEventListener(){},confirm:()=>true,matchMedia:()=>({matches:true,addEventListener(){},removeEventListener(){}})};
  global.document={hidden:false,addEventListener(){},removeEventListener(){}};
  const previousFetch=global.fetch; global.fetch=()=>new Promise(()=>{});
  const code=ts.transpileModule(fs.readFileSync('components/interview-resume-viewer.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
  const m={exports:{}}, h=harness();
  class Resource { key='actor-context'; getPdf(){return options.pdf ? Promise.resolve(options.pdf) : new Promise(()=>{})} invalidate(){} }
  new Function('require','module','exports',code)(n=>n==='@/components/ui/loading-state'?require('./helpers/component-module.cjs').loadComponent('components/ui/loading-state.tsx'):n==='@/components/icons'?require('./helpers/icons.cjs'):n==='react'?react:n==='@/contexts/auth-context'?{useAuth:()=>({user:{id:'actor'}})}:n==='@/components/interview-resume-placeholder'?{InterviewResumePlaceholder:'Placeholder'}:n==='@/components/resume-area-highlights'?{AreaHighlightMarks:'AreaHighlightMarks',AreaSelector:'AreaSelector'}:n==='@/lib/interview-resume-resource'?{InterviewResumeResource:Resource,ResumeAccessError:Error}:n==='@/lib/workspace-api'?api:n.endsWith('.css')?{}:n==='@/components/ui/confirm-dialog'?require('./helpers/confirm-stub.cjs'):n.startsWith('@/components/ui/')?new Proxy({},{get:(_,key)=>key}):n.startsWith('@/lib/')?h.load(n.slice(2)+'.ts'):require(n),m,m.exports);
  let lost=0;
  const scope={clubId:'club',applicationId:'app',roundId:'round'};
  return { warm(){return m.exports.default({scope,documentId:'doc',isDemo:false,onAccessLost:()=>lost++,preloadOnly:true})},render(){index=0;const wrapper=m.exports.default({scope,documentId:'doc',isDemo:false,onAccessLost:()=>lost++,...(options.onAccessRevoked?{onAccessRevoked:options.onAccessRevoked}:{}),...(options.onDraftComment?{onDraftComment:options.onDraftComment}:{})});const tree=wrapper.type(wrapper.props);const original=setInterval;global.setInterval=fn=>{poll=fn;return 123};try{while(effects.length) effects.shift()();}finally{global.setInterval=original;}return tree;}, poll:()=>poll(), get lost(){return lost;}, close(){cleanups.forEach(c=>c?.());global.fetch=previousFetch;} };
}

test('code warming mounts no authorized viewer and performs no document/comment reads until opening',async()=>{
 let calls=0;const h=ui({getInterviewResumeAnnotations:async()=>{calls++;return{annotations:[]}}});assert.equal(h.warm(),null);await flush();assert.equal(calls,0);h.render();await flush();assert.equal(calls,1);h.close();
});
test('slow authorization refreshes are not superseded by overlapping polls and still detect revocation',async()=>{
 let calls=0,resolveRead,denied=false;
 const h=ui({getInterviewResumeAnnotations:()=>{calls++;return denied?Promise.reject(Error('Revoked')):new Promise(resolve=>{resolveRead=resolve;});}});
 h.render();h.poll();h.poll();await flush();assert.equal(calls,1);
 resolveRead({annotations:[]});await flush();let t=h.render();assert.match(text(t),/Shared comments up to date/);assert.equal(button(t,'Retry access'),undefined);
 denied=true;h.poll();await flush();t=h.render();assert.equal(calls,2);assert.equal(h.lost,1);assert.ok(button(t,'Retry access'));h.close();
});
test('failed comment saves retain text and creation ID; explicit retry saves once without replacing shared peers',async()=>{
  let fail=true; const calls=[], rows=[{id:'peer',kind:'GENERAL_NOTE',comment:'Peer comment',anchor:null,revision:0,authorName:'Other panelist',canEdit:false}];
  const api={getInterviewResumeAnnotations:async()=>({annotations:rows}),saveInterviewResumeAnnotation:async input=>{calls.push(input);if(fail)throw Error('Offline');rows.push({...input.content,id:input.id,revision:0,authorName:'Me',canEdit:true});},deleteInterviewResumeAnnotation:async()=>{throw Error('unexpected')}};
  const h=ui(api);h.render();await flush();let t=h.render();
  assert.equal(button(t,'Edit'),undefined);button(t,'Add general resumé note').props.onClick();t=h.render();
  nodes(t).find(n=>n.props?.id==='resume-comment').props.onChange({target:{value:'Unsaved note retained'}});t=h.render();
  await button(t,'Save comment').props.onClick();t=h.render();assert.equal(nodes(t).find(n=>n.props?.id==='resume-comment').props.value,'Unsaved note retained');assert.match(text(t),/not saved/);
  fail=false;await button(t,'Save comment').props.onClick();t=h.render();assert.equal(calls[0].id,calls[1].id);assert.equal(rows.length,2);assert.match(text(t),/Peer comment/);assert.match(text(t),/Unsaved note retained/);h.close();
});
test('polling preserves edit draft revision; concurrent changes require explicit conflict review; revocation clears shared content',async()=>{
  let denied=false, saves=0; const row={id:'own',kind:'GENERAL_NOTE',comment:'Original',anchor:null,revision:0,authorName:'Me',canEdit:true};
  const h=ui({getInterviewResumeAnnotations:async()=>{if(denied)throw Error('Denied');return{annotations:[{...row}]};},saveInterviewResumeAnnotation:async()=>saves++,deleteInterviewResumeAnnotation:async()=>{}});
  h.render();await flush();let t=h.render();button(t,'Edit').props.onClick();t=h.render();nodes(t).find(n=>n.props?.id==='resume-comment').props.onChange({target:{value:'My draft'}});t=h.render();
  row.revision=1;row.comment='Concurrent edit';h.poll();await flush();t=h.render();assert.equal(nodes(t).find(n=>n.props?.id==='resume-comment').props.value,'My draft');assert.equal(button(t,'Save comment').props.disabled,true);assert.match(text(t),/Latest: Concurrent edit/);assert.equal(saves,0);
  button(t,'Use latest revision with my draft').props.onClick();t=h.render();assert.equal(button(t,'Save comment').props.disabled,false);
  denied=true;h.poll();await flush();t=h.render();assert.equal(h.lost,1);assert.doesNotMatch(text(t),/Concurrent edit|Original/);assert.ok(button(t,'Retry access'));h.close();
});
test('lazy viewer failure stays inside overlay and retry creates a fresh loader without a page reload', () => {
  let attempt=0, lastAttempt, loader, created=0;
  const react={Component:require('react').Component,useState:()=>[attempt,fn=>attempt=fn(attempt)],useMemo:fn=>{if(lastAttempt!==attempt){loader=fn();lastAttempt=attempt;}return loader;}};
  const code=ts.transpileModule(fs.readFileSync('components/interview-resume-loader.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
  const m={exports:{}};
  new Function('require','module','exports',code)(n=>n==='@/components/ui/loading-state'?require('./helpers/component-module.cjs').loadComponent('components/ui/loading-state.tsx'):n==='@/components/icons'?require('./helpers/icons.cjs'):n==='react'?react:n.endsWith('.css')?{}:n==='next/dynamic'?{default:()=>{created++;return function LazyViewer(){};}}:n==='@/components/ui/button'?{Button:'Button'}:require(n),m,m.exports);
  const props={scope:{clubId:'c',applicationId:'a',roundId:'r'},documentId:'version',isDemo:false,onAccessLost(){}};
  const first=m.exports.InterviewResumeLoader(props), boundary=new first.type(first.props);
  boundary.state=first.type.getDerivedStateFromError(new Error('Chunk unavailable'));
  const fallback=boundary.render(); assert.match(text(fallback),/question draft is preserved/);
  button(fallback,'Retry viewer').props.onClick(); const second=m.exports.InterviewResumeLoader(props);
  assert.equal(created,2); assert.notEqual(first.props.children.type,second.props.children.type);assert.equal(second.props.children.props.documentId,'version');
});

test('single-page toolbar has zoom/download but no pagination or routine access refresh; multipage retains navigation',async()=>{
 for(const numPages of [1,3]){
  let calls=0;const h=ui({getInterviewResumeAnnotations:async()=>{calls++;return{annotations:[]}}},{pdf:{numPages}});h.render();await flush();h.render();await flush();const t=h.render();
  assert.equal(nodes(t).filter(n=>n.props?.['aria-label']==='Resumé page').length,numPages>1?1:0);
  assert.equal(nodes(t).filter(n=>n.props?.['aria-label']==='Previous page').length,numPages>1?1:0);
  assert.ok(nodes(t).find(n=>n.props?.['aria-label']==='Resumé zoom'));assert.ok(nodes(t).find(n=>n.props?.['aria-label']==='Download original PDF'));assert.equal(button(t,'Refresh access'),undefined);assert.equal(button(t,'Retry access'),undefined);assert.equal(calls,1);h.close();
 }
});
test('Applicants shows moderation only for active explicit presidents/VPs; Interviews never duplicates review destinations', () => {
  const h=harness(), code=ts.transpileModule(fs.readFileSync('components/interview-management-tabs.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText;
  let offices=[],status='ACTIVE'; const m={exports:{}};
  const mocks={'@/contexts/demo-context':{useDemoMode:()=>({ready:true,isDemoEnabled:false})},'@/components/interviews/schedule-sheet-tools':{InterviewScheduleSheetPanel:'ScheduleSheet'},'@/components/interviews/interview-read-scope':{InterviewReadScope:'InterviewReadScope'},'@/components/interviews/interview-rooms-list':{InterviewRoomsList:'InterviewRoomsList'},'@/components/availability/admin-overview':{AdminAvailabilityOverview:'Availability'},'@/components/interview-access-setup':{InterviewAccessSetup:'AccessSetup'},'@/components/interview-submitted-reviews':{InterviewSubmittedReviews:'Reviews'},react:{useState:v=>[v,()=>{}],useRef:v=>({current:v}),useEffect(){}},'@/contexts/auth-context':{useAuth:()=>({user:{memberships:[{clubId:'c',status,isOwner:true,permissions:['interviews.manage'],interviewOffices:offices}]}})},'@/lib/product-navigation':{canLeaveWorkspace:()=>true},'@/components/interview-kit-editor':{ClubInterviewKitSettings:'Kit'},'@/components/interview-resume-moderation':{InterviewResumeModeration:'Moderation'},'@/components/interviews/room-manager':{RoomManager:'Rooms'}};
  new Function('require','module','exports',code)(n=>n in mocks?mocks[n]:n==='@/components/icons'?require('./helpers/icons.cjs'):n.endsWith('.css')?{}:n==='@/components/ui/confirm-dialog'?require('./helpers/confirm-stub.cjs'):n.startsWith('@/components/ui/')?new Proxy({},{get:(_,key)=>key}):n.startsWith('@/lib/')?h.load(n.slice(2)+'.ts'):require(n),m,m.exports);
  const render=()=>m.exports.InterviewManagementTabs({clubId:'c',onInterview(){}});
  const menu=()=>h.load('lib/product-navigation.ts').managerNavigation({clubId:'c',status,isOwner:true,permissions:['interviews.manage'],interviewOffices:offices},'c','recruiting').map(i=>i.label).join(' ');
  assert.doesNotMatch(menu(),/Resumé moderation|Submitted reviews/); offices=['BOARD'];assert.match(menu(),/Submitted reviews/);assert.doesNotMatch(menu(),/Resumé moderation/);
  offices=['VICE_PRESIDENT'];assert.match(menu(),/Resumé moderation/); offices=['PRESIDENT'];assert.match(menu(),/Resumé moderation/);
  for(const office of [[],['BOARD'],['VICE_PRESIDENT'],['PRESIDENT']]){offices=office;assert.doesNotMatch(text(render()),/Resumé moderation|Submitted reviews/);}
  status='INACTIVE';assert.doesNotMatch(menu(),/Submitted reviews|Resumé moderation/);
});
// Removed from the panel while the resumé is open: the room's access-removed state takes over.
const revokedError=()=>{const {UserFacingError}=harness().load('lib/action-result.ts');return new UserFacingError('You no longer have access to this interview.','ACCESS_REVOKED')};
test('a comment save refused with ACCESS_REVOKED hands its text to the room once: no inline error, refresh or retry',async()=>{
  let reads=0,saves=0;const handed=[];
  const h=ui({getInterviewResumeAnnotations:async()=>{reads++;return{annotations:[]}},saveInterviewResumeAnnotation:async()=>{saves++;throw revokedError()},deleteInterviewResumeAnnotation:async()=>{}},{onAccessRevoked:c=>handed.push(c)});
  h.render();await flush();let t=h.render();button(t,'Add general resumé note').props.onClick();t=h.render();
  nodes(t).find(n=>n.props?.id==='resume-comment').props.onChange({target:{value:'Highlight comment typed before removal'}});t=h.render();
  const before=reads;await button(t,'Save comment').props.onClick();t=h.render();
  assert.equal(saves,1);assert.deepEqual(handed,['Highlight comment typed before removal'],'the room is told, with the text that was not saved');
  assert.doesNotMatch(text(t),/not saved/);assert.equal(reads,before,'no refresh after the refusal');assert.equal(h.lost,0);
  h.poll();await flush();assert.equal(reads,before,'polling stops');assert.equal(handed.length,1);h.close();
});
test('a poll or delete refused with ACCESS_REVOKED reports to the room (with any open draft) instead of the inline access message',async()=>{
  let denied=false;const handed=[];const row={id:'own',kind:'GENERAL_NOTE',comment:'Mine',anchor:null,revision:0,authorName:'Me',canEdit:true};
  const h=ui({getInterviewResumeAnnotations:async()=>{if(denied)throw revokedError();return{annotations:[{...row}]}},saveInterviewResumeAnnotation:async()=>{},deleteInterviewResumeAnnotation:async()=>{}},{onAccessRevoked:c=>handed.push(c)});
  h.render();await flush();let t=h.render();button(t,'Edit').props.onClick();t=h.render();nodes(t).find(n=>n.props?.id==='resume-comment').props.onChange({target:{value:'Edited draft'}});t=h.render();
  denied=true;h.poll();await flush();t=h.render();assert.deepEqual(handed,['Edited draft']);assert.equal(h.lost,0);assert.equal(button(t,'Retry access'),undefined);h.close();
  const removed=[];const d=ui({getInterviewResumeAnnotations:async()=>({annotations:[{...row}]}),saveInterviewResumeAnnotation:async()=>{},deleteInterviewResumeAnnotation:async()=>{throw revokedError()}},{onAccessRevoked:c=>removed.push(c)});
  d.render();await flush();t=d.render();await button(t,'Delete').props.onClick();await flush();t=d.render();assert.deepEqual(removed,[undefined]);assert.doesNotMatch(text(t),/not deleted/);d.close();
});
test('without a room handler a refused save keeps the existing inline message and text',async()=>{
  const h=ui({getInterviewResumeAnnotations:async()=>({annotations:[]}),saveInterviewResumeAnnotation:async()=>{throw revokedError()},deleteInterviewResumeAnnotation:async()=>{}});
  h.render();await flush();let t=h.render();button(t,'Add general resumé note').props.onClick();t=h.render();nodes(t).find(n=>n.props?.id==='resume-comment').props.onChange({target:{value:'Kept'}});t=h.render();
  await button(t,'Save comment').props.onClick();t=h.render();assert.match(text(t),/not saved/);assert.equal(nodes(t).find(n=>n.props?.id==='resume-comment').props.value,'Kept');h.close();
});
test('the open draft is reported to the room as it changes and cleared on close; a refusal arriving after close is not reported',async()=>{
  const drafts=[],handed=[];let rejectSave;
  const h=ui({getInterviewResumeAnnotations:async()=>({annotations:[]}),saveInterviewResumeAnnotation:()=>new Promise((_,reject)=>rejectSave=reject),deleteInterviewResumeAnnotation:async()=>{}},{onAccessRevoked:c=>handed.push(c),onDraftComment:c=>drafts.push(c)});
  h.render();await flush();let t=h.render();button(t,'Add general resumé note').props.onClick();t=h.render();
  nodes(t).find(n=>n.props?.id==='resume-comment').props.onChange({target:{value:'Draft text'}});t=h.render();
  assert.equal(drafts.at(-1),'Draft text');
  const saving=button(t,'Save comment').props.onClick();h.close();assert.equal(drafts.at(-1),undefined,'cleared when the viewer closes');
  rejectSave(revokedError());await saving;assert.deepEqual(handed,[],'a late refusal does not close a reopened room');
});
