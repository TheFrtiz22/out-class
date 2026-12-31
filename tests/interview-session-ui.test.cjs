const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const ts=require('typescript')
const errorModules=require('./helpers/communications-loader.cjs').loader({})
const flush=()=>new Promise(resolve=>setImmediate(resolve))
const nodes=n=>!n||typeof n!=='object'?[]:Array.isArray(n)?n.flatMap(nodes):[n,...nodes(n.props?.children)]
const text=n=>typeof n==='number'?String(n):typeof n==='string'?n:Array.isArray(n)?n.map(text).join(''):n?.props?text(n.props.children):''
const button=(tree,label)=>nodes(tree).find(n=>n.type==='Button'&&text(n)===label)
// Submitting a review is final, so Submit review asks first: the confirm button states the score.
const confirmButton=tree=>nodes(tree).find(n=>n.type==='Button'&&/^Submit [0-9.]+ \/ 10$/.test(text(n)))
const reviewAndConfirm=(h,t)=>{button(t,'Submit review').props.onClick();return confirmButton(h.render())}
// The original-question form's submit; the header's "Add question" toggle is named "Add original question".
const submitOriginal=tree=>nodes(tree).find(n=>n.type==='Button'&&text(n)==='Add question'&&n.props?.['aria-label']!=='Add original question')
function harness(existing, overrides = {}){
 const slots=[],effects=[],cleanups=[],timers=new Map(),calls=[];let index=0,timerId=0,fail=false,defer=null,lost=false,recoveryOptions=null
 const record=existing || {id:'session',revision:0,completedAt:null,questions:[{id:'q1',prompt:'Snapshot question',guidance:'Listen carefully'}],draft:{questionNotes:[],additionalQuestions:[],overallReview:'',additionalNotes:'',applicantQuestions:'',completedQuestionIds:[],score:null}}
 const react={useState(initial){const i=index++;if(!(i in slots))slots[i]=initial;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(initial){const i=index++;return slots[i]??={current:initial}},useEffect(fn,deps){const i=index++;if(!slots[i]||deps.some((v,j)=>v!==slots[i][j])){slots[i]=deps;effects.push(()=>{cleanups[i]?.();cleanups[i]=fn()})}}}
 react.useLayoutEffect=react.useEffect
 const api={getPreviousInterviewScores:async()=>{if(overrides.historyError)throw overrides.historyError();return[]},openInterviewSession:async()=>{if(overrides.openError)throw overrides.openError();return structuredClone(record)},getInterviewKit:async()=>{calls.push(['library']);if(overrides.kitError)throw overrides.kitError();return{questions:[...record.questions,{id:'q2',prompt:'New kit question',guidance:'New guidance'}]}},saveInterviewSession:async input=>{calls.push(['save',structuredClone(input)]);if(overrides.saveError?.())throw overrides.saveError();if(defer)await defer;if(fail)throw Error('Revision changed. Retry before leaving.');if(input.complete && overrides.unacknowledged)return {session:structuredClone(record),evaluation:null};if(overrides.rejectRevision && input.revision!==record.revision)throw Error('Revision conflict');if(record.completedAt){if(!input.complete||input.revision!==record.revision-1||JSON.stringify(input.draft)!==JSON.stringify(record.draft))throw Error('Interview already completed.');return{session:structuredClone(record),evaluation:{id:'evaluation'}};}record.draft=structuredClone(input.draft);record.revision++;if(input.complete)record.completedAt='2026-09-27';if(lost){lost=false;throw Error('Response interrupted after commit');}return{session:structuredClone(record),evaluation:input.complete?{id:'evaluation'}:null}}}
 const mod={exports:{}}
 let sharedView=null;const collab={clientId:'tab',chat:{view:undefined,begin:()=>1,apply(){}},get view(){return sharedView},error:'',refresh:async()=>{},dismiss:overrides.dismiss||(async()=>{}),select:overrides.select || (async id=>({revision:1,question:[...record.questions,{id:'q2',prompt:'New kit question',guidance:'New guidance'}].find(q=>q.id===id)}))};
 const code=ts.transpileModule(fs.readFileSync('components/interview-kit-session.tsx','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022}}).outputText
 const motion={exports:{}};new Function('module','exports',ts.transpileModule(fs.readFileSync('lib/interview-question-motion.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(motion,motion.exports)
 new Function('require','module','exports','setTimeout','clearTimeout',code)(name=>name==='react'?react:name==='@/hooks/use-interview-offline-notes'?{useInterviewOfflineNotes:options=>{recoveryOptions=options;return {recovery:null,onBlur(){void options.flush().catch(()=>{})}}}}:name==='@/hooks/use-interview-workspace'?{useInterviewWorkspace:()=>collab}:name==='@/hooks/use-keep-focused-field-visible'?{useKeepFocusedFieldVisible(){},focusQuietly:node=>node.focus({preventScroll:true})}:name==='@/lib/demo/interview-collaboration'?{}:name==='@/lib/interview-question-motion'?motion.exports:name==='@/lib/autosave-store'?require('./helpers/interview-harness.cjs').harness().load('lib/autosave-store.ts'):name==='@/lib/composer-enter'?require('./helpers/interview-harness.cjs').harness().load('lib/composer-enter.ts'):name==='@/lib/workspace-api'?api:name==='@/lib/interview-final-thoughts'?require('./helpers/interview-harness.cjs').harness().load('lib/interview-final-thoughts.ts'):name==='@/lib/interview-kits'?{emptyInterviewDraft:{questionNotes:[],additionalQuestions:[],overallReview:'',score:null}}:name.startsWith('@/components/')?new Proxy({},{get:(_,key)=>key}):name==='@/lib/action-result'||name==='@/lib/user-message'?errorModules(name.slice(2)+'.ts'):require(name),mod,mod.exports,fn=>{timers.set(++timerId,fn);return timerId},id=>timers.delete(id))
 const props={clubId:'club',applicationId:'app',roundId:'round',formRef:{current:null},onState(){},onComplete(...args){calls.push(['complete',...args])}, ...overrides}
 return {calls,record,unmount(){cleanups.forEach(c=>c?.())},blur(){return recoveryOptions.flush()},shared(value){sharedView=value},fail(value){fail=value},loseResponse(){lost=true},defer(value){defer=value},render(){index=0;const tree=mod.exports.InterviewKitSession(props);while(effects.length)effects.shift()();return tree},tick(){const pending=[...timers.values()];timers.clear();pending.forEach(fn=>fn())}}
}
const select=(tree,label)=>nodes(tree).find(n=>n.type==='button'&&(text(n).startsWith(label)||nodes(n).some(c=>c.props?.className==='oc-completed-prompt'&&text(c).startsWith(label)))).props.onClick()
const edit=(tree,value)=>nodes(tree).find(n=>n.props?.id==='active-notes-q1').props.onChange({target:{value}})
test('loaded questions open before a slow sharing response; quick switches and saves keep notes under their own stable IDs',async()=>{
 let resolveFirst;const selected=[], first=new Promise(r=>resolveFirst=r);
 const record={id:'session',revision:0,completedAt:null,questions:[{id:'q1',prompt:'Snapshot question',guidance:''},{id:'q2',prompt:'Second question',guidance:''}],draft:{questionNotes:[],additionalQuestions:[],overallReview:'',score:null,completedQuestionIds:[]}};
 const h=harness(record,{select:async id=>{selected.push(id);if(selected.length===1)await first;return {revision:selected.length,question:record.questions.find(q=>q.id===id)}}});h.render();await flush();let t=h.render();
 select(t,'Snapshot question');t=h.render();assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.disabled,false);edit(t,'First private text');t=h.render();
 button(t,'Back to question bank').props.onClick();t=h.render();select(t,'Second question');t=h.render();const second=nodes(t).find(n=>n.props?.id==='active-notes-q2');assert.equal(second.props.disabled,false);second.props.onChange({target:{value:'Second private text'}});t=h.render();
 resolveFirst();await flush();t=h.render();assert.ok(nodes(t).find(n=>n.props?.id==='active-notes-q2'));assert.deepEqual(selected,['q1','q2']);h.tick();await flush();t=h.render();assert.equal(h.record.draft.questionNotes.find(q=>q.questionId==='q1').notes,'First private text');assert.equal(h.record.draft.questionNotes.find(q=>q.questionId==='q2').notes,'Second private text');assert.equal(h.record.draft.completedQuestionIds.length,0);
});
test('failed sharing keeps the loaded editable question and private draft, with an independent retry',async()=>{
 let fail=true;const h=harness(undefined,{select:async id=>{if(fail)throw Error('Denied');return {revision:1,question:{id,prompt:'Snapshot question',guidance:''}}}});h.render();await flush();let t=h.render();select(t,'Snapshot question');t=h.render();edit(t,'Keep even when sharing fails');t=h.render();await flush();t=h.render();assert.ok(button(t,'Retry sharing question'));assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Keep even when sharing fails');assert.equal(h.record.completedAt,null);fail=false;button(t,'Retry sharing question').props.onClick();await flush();t=h.render();assert.equal(button(t,'Retry sharing question'),undefined);assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Keep even when sharing fails');
});
test('incoming shared changes preserve typing and composition, wait for explicit opening, and never change closing phase',async()=>{
 const priorDocument=global.document;global.document={activeElement:null};
 try{
 const h=harness();h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'Still typing privately');t=h.render();
 h.shared({sessionId:'room',revision:2,participants:[],invitation:null,selection:{question:{id:'q2',prompt:'Other shared question',guidance:'Shared key'},by:'Peer',memberId:'peer'}});h.render();t=h.render();
 assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Still typing privately');assert.ok(button(t,'Open question'));
 nodes(t).find(n=>n.type==='form').props.onCompositionStart();button(t,'Open question').props.onClick();await flush();t=h.render();assert.ok(nodes(t).find(n=>n.props?.id==='active-notes-q1'));
 nodes(t).find(n=>n.type==='form').props.onCompositionEnd();button(t,'Open question').props.onClick();await flush();t=h.render();assert.equal(h.record.draft.questionNotes[0].notes,'Still typing privately');assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q2').props.value,'');assert.equal(h.record.draft.completedQuestionIds.length,0);
 button(t,'End current interview').props.onClick();await flush();t=h.render();h.shared({sessionId:'room',revision:3,participants:[],invitation:null,selection:{question:{id:'q1',prompt:'Snapshot question',guidance:''},by:'Peer',memberId:'peer'}});h.render();t=h.render();assert.ok(nodes(t).find(n=>n.props?.['aria-label']==='Post-interview'));assert.equal(h.record.draft.score,null);
 }finally{global.document=priorDocument;}
});
test('Proceed never submits an unfinished review and Stay here leaves private content and phase untouched',async()=>{
 const h=harness();h.render();await flush();h.shared({sessionId:'room',revision:0,participants:[],selection:null,invitation:{id:'invite',sender:'Peer',candidate:'Destination'}});let t=h.render();t=h.render();
 button(t,'Proceed').props.onClick();await flush();t=h.render();assert.match(text(t),/Finish your current review before joining/);assert.equal(h.calls.filter(c=>c[0]==='save').length,0);assert.equal(h.record.draft.score,null);assert.equal(h.record.draft.postInterview,undefined);button(t,'Stay here').props.onClick();await flush();assert.equal(h.record.completedAt,null);
});
test('fresh and legacy drafts stay in interview until explicit ending; saved phase belongs only to that personal record',async()=>{
 const h=harness();h.record.draft.score=8.5;h.record.draft.applicantQuestions='Legacy discussion';h.record.draft.additionalNotes='Keep legitimate notes';h.render();await flush();let t=h.render();
 assert.ok(button(t,'End current interview'));assert.equal(scoreInput(t),undefined);assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts'),undefined);assert.doesNotMatch(text(t),/Your previous five/);assert.equal(button(t,'Next candidate'),undefined);
 const before=harness(structuredClone(h.record));before.render();await flush();assert.ok(button(before.render(),'End current interview'));
 button(t,'End current interview').props.onClick();await flush();t=h.render();assert.equal(h.record.draft.postInterview,true);assert.equal(h.record.completedAt,null);
 const resumed=harness(structuredClone(h.record));resumed.render();await flush();t=resumed.render();assert.ok(scoreInput(t));assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.value,'');assert.match(text(t),/Questions the applicant asked · HistoricalLegacy discussion/);
 const fresh=harness();fresh.render();await flush();assert.ok(button(fresh.render(),'End current interview'));assert.equal(fresh.record.draft.score,null);assert.equal(scoreInput(fresh.render()),undefined);
 const prepared=harness(structuredClone(h.record),{initialSession:structuredClone(h.record)});t=prepared.render();assert.ok(scoreInput(t));assert.equal(nodes(t).find(n=>n.props?.id==='additional-interview-notes').props.value,'Keep legitimate notes');
});

test('final thoughts counter preserves over-limit pasted drafts through save and reload, blocks finish, and never repurposes historical questions',async()=>{
 const h=harness();h.record.draft.applicantQuestions='Historical applicant question';h.render();await flush();let t=h.render();
 assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts'),undefined);
 button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'8.5'}});t=h.render();
 for(const count of [0,199,200,201]){
  const value=Array.from({length:count},(_,i)=>`word${i}`).join('\n');
  nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.onChange({target:{value}});t=h.render();
  assert.match(text(t),new RegExp(`${count} / 200 words`));assert.equal(button(t,'Submit review').props.disabled,count>200);
  assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.maxLength,undefined);
 }
 h.tick();await flush();t=h.render();assert.equal(h.record.draft.finalInterviewThoughts.split('\n').length,201);assert.equal(h.record.draft.applicantQuestions,'Historical applicant question');assert.equal(h.record.completedAt,null);
 const reload=harness(structuredClone(h.record));reload.render();await flush();t=reload.render();assert.match(text(t),/201 \/ 200 words/);assert.equal(button(t,'Submit review').props.disabled,true);
 nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.onChange({target:{value:'Latest assessment.'}});t=reload.render();reviewAndConfirm(reload,t).props.onClick();await flush();t=reload.render();assert.equal(reload.record.draft.finalInterviewThoughts,'Latest assessment.');assert.equal(reload.record.draft.applicantQuestions,'Historical applicant question');assert.ok(reload.record.completedAt);assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts'),undefined);assert.match(text(t),/Latest assessment/);
});
test('completion requires acknowledged Save and close; failed text stays open with retry',async()=>{
 const h=harness();h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'Private answer');t=h.render()
 assert.deepEqual(h.record.draft.completedQuestionIds,[])
 h.fail(true);button(t,'Save & close').props.onClick();await flush();t=h.render()
 assert.match(text(t),/Your interview could not be saved/);assert.doesNotMatch(text(t),/Revision changed/);assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Private answer');assert.deepEqual(h.record.draft.completedQuestionIds,[])
 h.fail(false);button(t,'Save & close').props.onClick();await flush();t=h.render()
 assert.deepEqual(h.record.draft.completedQuestionIds,['q1']);assert.equal(h.record.draft.questionNotes[0].notes,'Private answer');assert.match(text(t),/Question saved and moved/);assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1'),undefined)
 select(t,'Snapshot question');await flush();t=h.render();button(t,'Reopen question').props.onClick();t=h.render();edit(t,'Revised private answer');t=h.render();button(t,'Save & close').props.onClick();await flush();assert.equal(h.record.draft.questionNotes[0].notes,'Revised private answer')
})
test('two interviewer UIs remain independent and reload restores only acknowledged personal completion',async()=>{
 const a=harness(),b=harness();a.render();b.render();await flush();let t=a.render();select(t,'Snapshot question');await flush();t=a.render();edit(t,'Only A');t=a.render();button(t,'Save & close').props.onClick();await flush();a.render()
 assert.deepEqual(b.record.draft.completedQuestionIds,[]);assert.doesNotMatch(text(b.render()),/Only A/)
 const reload=harness(structuredClone(a.record));reload.render();await flush();t=reload.render();assert.match(text(t),/Completed questions\s+1/);select(t,'Snapshot question');await flush();t=reload.render();assert.equal(nodes(t).find(n=>n.props?.id==='review-notes-q1').props.value,'Only A')
})
test('assigned interviewer browses current bank without editing; session wording and stable IDs survive kit changes',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'Question bank').props.onClick();h.render();await flush();t=h.render();assert.deepEqual(h.calls,[['library']]);assert.equal(button(t,'Save kit'),undefined)
 button(t,'Use question').props.onClick();await flush();t=h.render();assert.match(text(t),/Club answer key/);assert.doesNotMatch(text(t),/Off-script<|Off-script$/);button(t,'Save & close').props.onClick();await flush();t=h.render();assert.equal(h.record.questions[0].prompt,'Snapshot question');assert.equal(h.record.draft.additionalQuestions[0].id,'q2');assert.deepEqual(h.record.draft.completedQuestionIds,['q2'])
})
test('plus button adds an original question to this interview (shared with the room, never the master kit): saved before it opens, blank and double submits blocked, failures keep text with retry',async()=>{
 const plus=t=>nodes(t).find(n=>n.type==='Button'&&n.props?.['aria-label']==='Add original question');const field=t=>nodes(t).find(n=>n.props?.id==='new-interview-question');
 const saves=h=>h.calls.filter(c=>c[0]==='save'&&c[1].draft.additionalQuestions?.length).length;
 const shared=[];const h=harness(undefined,{select:async id=>{shared.push(id);return{revision:1,question:{id,prompt:'Follow-up',guidance:''}}}});h.render();await flush();let t=h.render();
 assert.ok(plus(t));assert.equal(field(t),undefined);assert.equal(button(t,'+ Off-script question'),undefined,'the old entry point is replaced');
 plus(t).props.onClick();t=h.render();assert.ok(field(t));assert.equal(plus(t).props['aria-expanded'],true);
 await submitOriginal(t).props.onClick();t=h.render();assert.match(text(t),/Enter a question before adding it/);assert.equal(saves(h),0);
 field(t).props.onChange({target:{value:'Follow-up'}});t=h.render();h.fail(true);
 const add=submitOriginal(t).props.onClick;const first=add(),second=add();await Promise.all([first,second]);await flush();t=h.render();
 assert.equal(saves(h),1,'repeated clicks send one save');assert.equal(h.record.draft.additionalQuestions.length,0);
 assert.equal(field(t).props.value,'Follow-up','the typed question survives a failed save');assert.match(text(t),/Couldn.t save your question/);assert.doesNotMatch(text(t),/Original question added/);
 assert.equal(nodes(t).find(n=>n.props?.['aria-label']==='Active question'),undefined,'nothing opens before the save succeeds');assert.deepEqual(shared,[],'nothing is shared before the save succeeds');
 const attemptId=h.calls.filter(c=>c[0]==='save').at(-1)[1].draft.additionalQuestions[0].id;
 h.fail(false);nodes(t).find(n=>n.props?.id==='additional-interview-notes').props.onChange({target:{value:'Unsaved misc note'}});t=h.render();
 await button(t,'Retry').props.onClick();await flush();t=h.render();
 const saved=h.record.draft.additionalQuestions;assert.equal(saved.length,1);assert.equal(saved[0].question,'Follow-up');assert.equal(saved[0].id,attemptId,'retry reuses the same question id');assert.equal(saved[0].bankQuestion,undefined,'no answer key is invented');
 assert.equal(field(t),undefined);assert.ok(nodes(t).find(n=>n.props?.['aria-label']==='Active question'),'the new question opens for private notes');assert.match(text(t),/Original question added/);assert.deepEqual(shared,[saved[0].id],'the saved original question is shared with the room');h.tick();await flush();const after=h.calls.filter(c=>c[0]==='save').map(c=>c[1].draft.additionalQuestions.map(q=>q.id));const firstWith=after.findIndex(ids=>ids.includes(saved[0].id));assert.ok(firstWith>=0&&after.slice(firstWith).every(ids=>ids.includes(saved[0].id)),'no follow-up save drops the just-added question: '+JSON.stringify(after));
 assert.deepEqual(h.calls.filter(c=>c[0]==='library'),[],'the master kit is not read or changed');
 button(t,'Save & close').props.onClick();await flush();assert.equal(h.record.draft.completedQuestionIds[0],saved[0].id);
 const c=harness();c.render();await flush();t=c.render();plus(t).props.onClick();t=c.render();field(t).props.onChange({target:{value:'Never mind'}});t=c.render();button(t,'Cancel').props.onClick();t=c.render();
 assert.equal(field(t),undefined);assert.equal(saves(c),0);assert.equal(c.record.draft.additionalQuestions.length,0);
 const done=harness({id:'session',revision:2,completedAt:new Date().toISOString(),questions:[{id:'q1',prompt:'Snapshot question',guidance:''}],draft:{questionNotes:[],additionalQuestions:[],overallReview:'',additionalNotes:'',applicantQuestions:'',completedQuestionIds:['q1'],score:8}});done.render();await flush();t=done.render();
 assert.match(text(t),/Submitted · Read only/);assert.equal(plus(t),undefined,'submitted reviews cannot add questions');assert.equal(field(t),undefined);
})
test('End interview opens a nullable-score draft, and explicit half-point slider selection enables final submission',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();await flush();assert.ok(button(t,'Submit review').props.disabled);assert.equal(h.record.draft.score,null);assert.equal(h.record.completedAt,null)
 nodes(t).find(n=>n.props?.type==='range').props.onChange({currentTarget:{value:'8.5'}});t=h.render();reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();assert.equal(h.record.draft.score,8.5);assert.ok(h.record.completedAt);assert.equal(button(t,'End current interview'),undefined)
})
test('edits during an in-flight autosave use the acknowledged next revision',async()=>{
 const h=harness();h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();let release;h.defer(new Promise(resolve=>release=resolve));edit(t,'First');t=h.render();h.tick();t=h.render();edit(t,'Latest');t=h.render();h.tick();release();await flush();h.defer(null);t=h.render();h.tick();await flush();h.render()
 assert.equal(h.record.draft.questionNotes[0].notes,'Latest');assert.deepEqual(h.calls.filter(c=>c[0]==='save').map(c=>c[1].revision),[0,1])
})
const scoreInput=t=>nodes(t).find(n=>n.props?.type==='range');
test('repeated Save & close clicks issue one acknowledged completion and retain private text on failure',async()=>{
 const h=harness();h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'Latest personal text');t=h.render();let release;h.defer(new Promise(r=>release=r));
 const save=button(t,'Save & close');save.props.onClick();save.props.onClick();h.fail(true);release();await flush();t=h.render();assert.equal(h.calls.filter(c=>c[0]==='save').length,1);assert.deepEqual(h.record.draft.completedQuestionIds,[]);assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Latest personal text');
 h.fail(false);h.defer(null);button(t,'Save & close').props.onClick();await flush();t=h.render();assert.deepEqual(h.record.draft.completedQuestionIds,['q1']);assert.equal(h.record.draft.questionNotes[0].notes,'Latest personal text');assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1'),undefined);
});
test('discussion has no score or submission; pointer and touch select unchanged lower endpoint and exact upper endpoint',async()=>{
 for(const [event,value] of [['pointer','1'],['touch','10']]){
  const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();await flush();t=h.render();
  assert.match(text(t),/Not scored/);assert.equal(scoreInput(t).props.value,1);assert.equal(h.calls.filter(c=>c[0]==='save'&&c[1].complete).length,0);
  scoreInput(t).props.onPointerUp({pointerType:event,currentTarget:{value}});t=h.render();assert.equal(button(t,'Submit review').props.disabled,false);reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();assert.equal(h.record.draft.score,Number(value));assert.equal(scoreInput(t),undefined);
 }
});
test('keyboard focus alone is unscored; Home, End and whole-point arrow interactions explicitly score',async()=>{
 for(const [key,value] of [['Home','1'],['End','10'],['ArrowRight','2']]){
  const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onKeyDown({key:'Tab',preventDefault(){throw Error('Tab must retain native focus navigation')}});t=h.render();assert.ok(button(t,'Submit review').props.disabled);
  let prevented=false;scoreInput(t).props.onKeyDown({key,currentTarget:{value:'1'},preventDefault(){prevented=true}});t=h.render();assert.equal(prevented,true);assert.equal(scoreInput(t).props['aria-valuetext'],`${value} out of 10`);
 }
});
test('keyboard scoring clamps endpoints and steps from current draft despite a stale native input value',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();
 for(const [key,value,shiftKey=false] of [['ArrowLeft',1],['ArrowRight',2],['End',10],['ArrowUp',10],['ArrowLeft',9],['ArrowDown',8],['PageDown',7],['PageUp',8],['ArrowLeft',7.5,true],['ArrowRight',8,true],['ArrowUp',8.5,true],['ArrowUp',9.5],['Home',1],['ArrowDown',1]]){
  let prevented=false;scoreInput(t).props.onKeyDown({key,shiftKey,currentTarget:{value:'10'},preventDefault(){prevented=true}});t=h.render();assert.equal(prevented,true);assert.equal(scoreInput(t).props.value,value);
 }
 scoreInput(t).props.onKeyDown({key:'ArrowRight',ctrlKey:true,preventDefault(){throw Error('Browser shortcut must remain native')}});t=h.render();assert.equal(scoreInput(t).props.value,1);assert.equal(h.record.completedAt,null);
});
test('finish flushes latest text after autosave and double clicks create one final request',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();nodes(t).find(n=>n.props?.id==='additional-interview-notes').props.onChange({target:{value:'Discussion draft'}});t=h.render();h.tick();await flush();t=h.render();
 nodes(t).find(n=>n.props?.id==='additional-interview-notes').props.onChange({target:{value:'Latest consensus, own assessment'}});t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'7.5'}});t=h.render();let release;h.defer(new Promise(resolve=>release=resolve));const finish=reviewAndConfirm(h,t);finish.props.onClick();finish.props.onClick();t=h.render();assert.ok(button(t,'Submitting…').props.disabled);h.tick();release();await flush();
 assert.equal(h.record.draft.additionalNotes,'Latest consensus, own assessment');assert.equal(h.calls.filter(c=>c[0]==='save'&&c[1].complete).length,1);assert.equal(h.record.draft.score,7.5);
});
test('failed finish retains closing text and exposes explicit final retry',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.onChange({target:{value:'What happens next?'}});t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'8.5'}});t=h.render();h.fail(true);reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.value,'What happens next?');assert.equal(h.record.completedAt,null);
 h.fail(false);button(t,'Retry end post-interview').props.onClick();await flush();assert.equal(h.record.draft.finalInterviewThoughts,'What happens next?');assert.ok(h.record.completedAt);
});
test('lost successful response retries the identical final revision and locks without duplicate completion',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'10'}});t=h.render();h.loseResponse();reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();assert.match(text(t),/Your interview could not be saved/);assert.doesNotMatch(text(t),/Response interrupted/);assert.equal(h.record.revision,2);assert.ok(h.record.completedAt);button(t,'Retry end post-interview').props.onClick();await flush();t=h.render();assert.equal(h.record.revision,2);assert.equal(button(t,'Submit review'),undefined);assert.equal(h.calls.filter(c=>c[0]==='complete').length,1);assert.deepEqual(h.calls.filter(c=>c[0]==='save'&&c[1].complete).map(c=>c[1].revision),[1,1]);
});


test('post-interview replaces only the middle, keeps side nodes and notes, and restores its saved screen on reload', async () => {
 const context = {type:'ApplicantPanel',props:{children:'Applicant · Scholar · Resumé'}};
 const h = harness(undefined, {context}); h.render(); await flush(); let t = h.render();
 select(t,'Snapshot question'); await flush(); t=h.render(); edit(t,'Keep my question draft'); t=h.render();
 const side = nodes(t).find(n=>n.props?.id==='interview-completed');
 button(t,'End current interview').props.onClick(); await flush(); t=h.render();
 assert.ok(nodes(t).includes(context)); assert.equal(nodes(t).find(n=>n.props?.id==='interview-completed').type,side.type);assert.equal(nodes(t).find(n=>n.props?.id==='additional-interview-notes').props.value,'');assert.match(text(nodes(t).find(n=>n.props?.id==='interview-completed')),/Used · Not marked complete/);
 assert.equal(nodes(t).some(n=>n.props?.['aria-label']==='Available questions'),false);
 assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1'),undefined);
 nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.onChange({target:{value:'Can I join a project?'}}); t=h.render();
 h.tick();await flush();t=h.render();assert.equal(h.record.draft.postInterview,true);assert.equal(h.record.draft.score,null);
 const reload=harness(structuredClone(h.record),{context});reload.render();await flush();t=reload.render();assert.ok(button(t,'Submit review').props.disabled);assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.value,'Can I join a project?');
 button(t,'Keep interviewing').props.onClick();t=reload.render();assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1'),undefined);select(t,'Snapshot question');await flush();t=reload.render();assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Keep my question draft');
});

test('completion stays locked, next failures retry without duplicate requests, and empty queue is explicit', async () => {
 let attempts=0, fail=true, release;
 const h=harness(undefined,{onNextApplicant:async()=>{attempts++;if(fail)throw Error('access');await new Promise(r=>release=r);return false;},onReturnToList(){}});
 h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'6.5'}});t=h.render();
 reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();assert.match(text(t),/Interview complete/);assert.equal(scoreInput(t),undefined);assert.equal(nodes(t).find(n=>n.type==='fieldset').props.disabled,true);
 button(t,'Next candidate').props.onClick();await flush();t=h.render();assert.match(text(t),/Could not load the next applicant/);assert.ok(h.record.completedAt);
 fail=false;const next=button(t,'Next candidate');next.props.onClick();next.props.onClick();t=h.render();assert.ok(button(t,'Loading next candidate…').props.disabled);release();await flush();t=h.render();
 assert.equal(attempts,2);assert.match(text(t),/No more applicants/);assert.ok(button(t,'Return to interview list'));assert.equal(h.calls.filter(c=>c[0]==='complete').length,1);
});

test('bank browsing keeps unsaved personal notes and does not mark completion; autosave is the only routine save', async () => {
 const h=harness();h.render();await flush();let t=h.render();
 assert.equal(button(t,'Save draft'),undefined);assert.equal(nodes(t).find(n=>n.props?.id==='new-interview-question'),undefined);
 select(t,'Snapshot question');await flush();t=h.render();edit(t,'Retained while browsing');t=h.render();
 button(t,'Question bank').props.onClick();h.render();await flush();t=h.render();
 assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Retained while browsing');
 assert.deepEqual(h.record.draft.completedQuestionIds,[]);
 button(t,'Back to question bank').props.onClick();t=h.render();select(t,'Snapshot question');await flush();t=h.render();
 assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Retained while browsing');
 h.tick();await flush();t=h.render();assert.equal(h.record.draft.questionNotes[0].notes,'Retained while browsing');
 assert.deepEqual(h.record.draft.completedQuestionIds,[]);assert.match(text(t),/All changes saved/);
 button(t,'Save & close').props.onClick();await flush();t=h.render();
 assert.equal(text(nodes(t).find(n=>n.props?.className==='oc-note-preview')),'Retained while browsing');
});

test('one header save indicator shows pending, failure and acknowledged retry without clearing notes', async () => {
 const h=harness();h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'Keep this');t=h.render();
 const header=()=>nodes(t).find(n=>n.type==='header');assert.match(text(header()),/Saving…/);
 h.fail(true);h.tick();await flush();t=h.render();assert.match(text(header()),/Couldn’t save/);
 assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Keep this');
 h.fail(false);button(t,'Retry').props.onClick();await flush();t=h.render();assert.match(text(header()),/All changes saved/);
 assert.deepEqual(h.record.draft.completedQuestionIds,[]);
});

test('miscellaneous notes occupy one persistent right-panel slot; used questions keep keys without false completion', async () => {
 const h=harness();h.render();await flush();let t=h.render();
 const right=()=>nodes(t).find(n=>n.props?.id==='interview-completed');
 const field=()=>nodes(t).find(n=>n.props?.id==='additional-interview-notes');
 assert.ok(nodes(right()).includes(field()));const ref=field().props.ref;
 field().props.onChange({target:{value:'Keep throughout'}});t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'Used, still unfinished');t=h.render();
 button(t,'End current interview').props.onClick();button(t,'End current interview').props.onClick();await flush();t=h.render();
 assert.equal(field().props.ref,ref);assert.equal(field().props.value,'Keep throughout');assert.equal(nodes(t).filter(n=>n.props?.id==='additional-interview-notes').length,1);
 assert.deepEqual(h.record.draft.completedQuestionIds,[]);assert.match(text(right()),/Used · Not marked complete/);
 select(t,'Snapshot question');await flush();t=h.render();assert.equal(nodes(t).find(n=>n.props?.id==='review-notes-q1').props.value,'Used, still unfinished');assert.match(text(right()),/Club answer keyListen carefully/);
 assert.ok(nodes(t).find(n=>n.props?.['aria-label']==='Post-interview'));assert.equal(h.calls.filter(c=>c[0]==='save').length,2); // Private text flushes before shared selection, then phase saves independently.
 const reload=harness(structuredClone(h.record));reload.render();await flush();t=reload.render();assert.equal(field().props.value,'Keep throughout');
});

test('End interview waits for a pending save, preserves late miscellaneous edits and remains active on failure', async () => {
 const h=harness();h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'First');t=h.render();
 let release;h.defer(new Promise(r=>release=r));h.tick();t=h.render();button(t,'End current interview').props.onClick();t=h.render();
 assert.equal(nodes(t).some(n=>n.props?.['aria-label']==='Post-interview'),false);
 nodes(t).find(n=>n.props?.id==='additional-interview-notes').props.onChange({target:{value:'Latest during pending save'}});t=h.render();release();await flush();h.defer(null);t=h.render();
 assert.equal(h.record.draft.additionalNotes,'Latest during pending save');assert.equal(h.record.draft.postInterview,true);assert.equal(h.record.completedAt,null);
 const bad=harness();bad.render();await flush();t=bad.render();bad.fail(true);button(t,'End current interview').props.onClick();await flush();t=bad.render();assert.ok(button(t,'End current interview'));assert.equal(bad.record.draft.postInterview,undefined);assert.match(text(t),/could not be saved/);
});

test('finish waits for autosave and submits the latest miscellaneous notes exactly once', async () => {
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'6.5'}});t=h.render();
 const field=()=>nodes(t).find(n=>n.props?.id==='additional-interview-notes');field().props.onChange({target:{value:'First'}});t=h.render();let release;h.defer(new Promise(r=>release=r));h.tick();t=h.render();
 field().props.onChange({target:{value:'Latest'}});t=h.render();const finish=reviewAndConfirm(h,t);assert.equal(finish.props.disabled,false);finish.props.onClick();finish.props.onClick();t=h.render();assert.equal(field().props.disabled,true);release();await flush();h.defer(null);t=h.render();
 assert.equal(h.record.draft.additionalNotes,'Latest');assert.equal(h.calls.filter(c=>c[0]==='save'&&c[1].complete).length,1);assert.ok(h.record.completedAt);
});

test('desktop renders an inert flight, preserves notes above its stable landing and uses an unscaled 1040ms crossfade',async()=>{
 const priorWindow=global.window,priorDocument=global.document;
 global.window={matchMedia:()=>({matches:true,addEventListener(){},removeEventListener(){}}),addEventListener(){},removeEventListener(){}};
 global.document={activeElement:null};
 try {
  const h=harness();h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'Used');t=h.render();
  nodes(t).find(n=>n.props?.['aria-label']==='Active question').props.ref({animate(){},getBoundingClientRect:()=>({left:300,top:150,width:600,height:400})});
  button(t,'End current interview').props.onClick();await flush();t=h.render();
  const flight=nodes(t).find(n=>n.props?.className==='oc-question-flight');assert.ok(flight);assert.equal(flight.props['aria-hidden'],'true');assert.equal(flight.props.inert,true);assert.equal(nodes(flight).some(n=>['button','Button','Textarea','input'].includes(n.type)),false);
  const calls=[],animate=(frames,options)=>{calls.push({frames,options});return{finished:new Promise(()=>{}),cancel(){}};};
  flight.props.ref({animate});const row=nodes(t).find(n=>n.type==='li'&&n.props?.style?.opacity===0);row.props.ref({animate,getBoundingClientRect:()=>({left:1000,top:330,width:280,height:150})});
  await flush();assert.equal(calls[0].options.duration,1040);assert.equal(calls[1].options.duration,320);assert.equal(calls[1].options.delay,720);assert.equal(calls[2].options.delay,720);
  assert.ok(calls[0].frames.every(frame=>!frame.transform.includes('scale')));assert.equal(calls[0].frames.at(-1).transform,'translate(700px,180px)');assert.equal(calls[0].frames.at(-1).width,'280px');assert.deepEqual(calls[1].frames,[{opacity:1},{opacity:0}]);
  assert.deepEqual(h.record.draft.completedQuestionIds,[]);assert.equal(h.record.draft.score,null);
 } finally {global.window=priorWindow;global.document=priorDocument;}
});


test('explicit finish owns the save queue when blur and finish await the same autosave',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();
 scoreInput(t).props.onChange({currentTarget:{value:'8'}});t=h.render();
 let release;h.defer(new Promise(resolve=>release=resolve));h.tick();
 nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.onChange({target:{value:'Latest question, entered while saving'}});t=h.render();
 nodes(t).find(n=>n.props?.id==='additional-interview-notes').props.onChange({target:{value:'Latest discussion'}});t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'9.5'}});t=h.render();
 const blur=h.blur();const finish=reviewAndConfirm(h,t);const first=finish.props.onClick();finish.props.onClick();
 release();await blur;await first;await flush();t=h.render();
 assert.ok(h.record.completedAt,'one explicit click must submit rather than silently return to editing');
 assert.equal(h.record.draft.score,9.5);assert.equal(h.record.draft.finalInterviewThoughts,'Latest question, entered while saving');assert.equal(h.record.draft.additionalNotes,'Latest discussion');
 assert.equal(h.calls.filter(c=>c[0]==='save'&&c[1].complete).length,1);assert.equal(h.calls.filter(c=>c[0]==='complete').length,1);
 assert.deepEqual(h.calls.filter(c=>c[0]==='save').map(c=>c[1].revision),[0,1,2]);
});


test('revision conflict preserves the latest closing review and retry refreshes only its revision',async()=>{
 const h=harness(undefined,{rejectRevision:true});h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();
 scoreInput(t).props.onChange({currentTarget:{value:'9.5'}});t=h.render();nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.onChange({target:{value:'Retain the latest answer'}});t=h.render();
 h.record.revision++;reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();
 assert.equal(h.record.completedAt,null);assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.value,'Retain the latest answer');assert.equal(scoreInput(t).props.value,9.5);assert.equal(h.calls.filter(c=>c[0]==='complete').length,0);
 button(t,'Load latest version, keep my text').props.onClick();await flush();t=h.render();button(t,'Retry end post-interview').props.onClick();await flush();t=h.render();
 assert.ok(h.record.completedAt);assert.equal(h.record.draft.finalInterviewThoughts,'Retain the latest answer');assert.equal(h.record.draft.score,9.5);assert.equal(h.calls.filter(c=>c[0]==='complete').length,1);
});

test('failed pending autosave cannot consume finish; failed submission retains input for explicit retry',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'7.5'}});t=h.render();
 let release;h.defer(new Promise(r=>release=r));h.fail(true);h.tick();
 nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.onChange({target:{value:'Keep this on failure'}});t=h.render();const blur=h.blur().catch(()=>{});reviewAndConfirm(h,t).props.onClick();release();await blur;await flush();t=h.render();
 assert.equal(h.record.completedAt,null);assert.ok(button(t,'Retry end post-interview'));assert.equal(nodes(t).find(n=>n.props?.id==='final-interview-thoughts').props.value,'Keep this on failure');assert.equal(h.calls.filter(c=>c[0]==='save'&&c[1].complete).length,1);
 h.fail(false);button(t,'Retry end post-interview').props.onClick();await flush();assert.ok(h.record.completedAt);assert.equal(h.record.draft.finalInterviewThoughts,'Keep this on failure');assert.equal(h.calls.filter(c=>c[0]==='complete').length,1);
});


test('an unacknowledged submission never unlocks Next or reports completion',async()=>{
 const h=harness(undefined,{unacknowledged:true});h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'6.5'}});t=h.render();reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();
 assert.equal(h.record.completedAt,null);assert.ok(button(t,'Retry end post-interview'));assert.equal(h.calls.filter(c=>c[0]==='complete').length,0);assert.equal(button(t,'Next candidate'),undefined);assert.equal(scoreInput(t).props.value,6.5);
});
// Production QA 2026-11-13: an interviewer removed from the panel mid-interview saw "Couldn't save".
const revokedError=()=>{const {UserFacingError}=errorModules('lib/action-result.ts');return new UserFacingError('You no longer have access to this interview.','ACCESS_REVOKED')}
test('an autosave refused with ACCESS_REVOKED hands the room its access-removed state: no "Couldn’t save", no retry, notes kept', async () => {
 let revoked=false,removed=0;const flags=[];const h=harness(undefined,{saveError:()=>revoked&&revokedError(),onAccessRevoked:unsaved=>{removed++;flags.push(unsaved)}});h.render();await flush();let t=h.render();select(t,'Snapshot question');await flush();t=h.render();edit(t,'Unsaved private note');t=h.render();
 revoked=true;h.tick();await flush();t=h.render();
 assert.equal(removed,1,'the room is told access was removed');assert.deepEqual(flags,[true],'with unsaved notes');
 const header=nodes(t).find(n=>n.type==='header');assert.doesNotMatch(text(header),/Couldn’t save|Couldn’t reach/);assert.equal(button(t,'Retry'),undefined,'no save retry is offered');
 assert.equal(nodes(t).find(n=>n.props?.id==='active-notes-q1').props.value,'Unsaved private note','the text stays in the editor until the room unmounts (the device copy then keeps it)');
 const saves=h.calls.filter(c=>c[0]==='save').length;h.tick();await flush();h.render();assert.equal(h.calls.filter(c=>c[0]==='save').length,saves,'no automatic retry');
});
test('opening an interview refused with ACCESS_REVOKED shows the room access state instead of an inline error', async () => {
 let removed=0;const h=harness(undefined,{openError:revokedError,onAccessRevoked:()=>removed++});h.render();await flush();const t=h.render();
 assert.equal(removed,1);assert.doesNotMatch(text(t),/no longer have access|Could not open interview/);
});
test('a Next candidate refused with ACCESS_REVOKED hands the room its access-removed state: no "Could not load", no advance', async () => {
 let attempts=0;const flags=[];const h=harness(undefined,{onNextApplicant:async()=>{attempts++;throw revokedError()},onReturnToList(){},onAccessRevoked:unsaved=>flags.push(unsaved)});
 h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();scoreInput(t).props.onChange({currentTarget:{value:'6.5'}});t=h.render();
 reviewAndConfirm(h,t).props.onClick();await flush();t=h.render();
 button(t,'Next candidate').props.onClick();await flush();t=h.render();
 assert.equal(attempts,1);assert.deepEqual(flags,[false],'reported once; the submitted review left nothing unsaved');
 assert.doesNotMatch(text(t),/Could not load the next applicant|No more applicants/);assert.ok(button(t,'Next candidate'),'not shown as advanced or empty');
});
test('the question library refused with ACCESS_REVOKED hands the room its access-removed state instead of "Current kit unavailable"', async () => {
 let removed=0;const h=harness(undefined,{kitError:revokedError,onAccessRevoked:()=>removed++});h.render();await flush();let t=h.render();
 button(t,'Question bank').props.onClick();h.render();await flush();t=h.render();
 assert.equal(removed,1);assert.doesNotMatch(text(t),/Current kit unavailable/);
});
test('score history refused with ACCESS_REVOKED hands the room its access-removed state instead of "Score history unavailable"', async () => {
 let removed=0;const h=harness(undefined,{historyError:revokedError,onAccessRevoked:()=>removed++});h.render();await flush();let t=h.render();
 button(t,'End current interview').props.onClick();await flush();t=h.render();await flush();t=h.render();
 assert.equal(removed,1);assert.doesNotMatch(text(t),/Score history unavailable/);assert.equal(button(t,'Retry history'),undefined);
 const plain=harness(undefined,{historyError:revokedError});plain.render();await flush();t=plain.render();button(t,'End current interview').props.onClick();await flush();t=plain.render();await flush();t=plain.render();
 assert.match(text(t),/Score history unavailable/,'without a room handler the inline message stays');
});
test('sharing a question refused with ACCESS_REVOKED hands off once and stops: no "could not be shared" or Retry sharing', async () => {
 let sends=0;const flags=[];const h=harness(undefined,{select:async()=>{sends++;throw revokedError()},onAccessRevoked:unsaved=>flags.push(unsaved)});h.render();await flush();let t=h.render();
 select(t,'Snapshot question');t=h.render();await flush();t=h.render();
 assert.equal(sends,1);assert.equal(flags.length,1);assert.doesNotMatch(text(t),/could not be shared/);assert.equal(button(t,'Retry sharing question'),undefined);
});
test('Stay here refused with ACCESS_REVOKED hands the room its access-removed state instead of "Could not dismiss"', async () => {
 let removed=0;const h=harness(undefined,{dismiss:async()=>{throw revokedError()},onAccessRevoked:()=>removed++});h.render();await flush();
 h.shared({sessionId:'room',revision:0,participants:[],selection:null,invitation:{id:'invite',sender:'Peer',candidate:'Destination'}});let t=h.render();t=h.render();
 button(t,'Stay here').props.onClick();await flush();t=h.render();
 assert.equal(removed,1);assert.doesNotMatch(text(t),/Could not dismiss/);
});
test('the timer, round score and earlier rounds get the room handoff only when the room handles ACCESS_REVOKED; a late widget report after close is ignored', async () => {
 const done={id:'session',revision:1,completedAt:'2026-09-27',questions:[{id:'q1',prompt:'Snapshot question',guidance:''}],draft:{questionNotes:[],additionalQuestions:[],overallReview:'',additionalNotes:'',applicantQuestions:'',completedQuestionIds:[],score:7}};
 const flags=[];const h=harness(structuredClone(done),{onAccessRevoked:unsaved=>flags.push(unsaved)});h.render();await flush();let t=h.render();
 assert.equal(nodes(t).find(n=>n.type==='InterviewTimer'),undefined,'the shared timer is hidden once your review is submitted');
 const live=harness({...structuredClone(done),completedAt:null},{onAccessRevoked:()=>{}});live.render();await flush();assert.equal(typeof nodes(live.render()).find(n=>n.type==='InterviewTimer')?.props.onAccessRevoked,'function','InterviewTimer');live.unmount();
 const widgets=['RoundScore','EarlierRounds'].map(type=>nodes(t).find(n=>n.type===type));
 widgets.forEach((w,i)=>assert.equal(typeof w?.props.onAccessRevoked,'function',['RoundScore','EarlierRounds'][i]));
 widgets[0].props.onAccessRevoked();assert.deepEqual(flags,[false],'reported through the room with the unsaved-notes flag');
 h.unmount();widgets[1].props.onAccessRevoked();assert.deepEqual(flags,[false],'a report after the session closed is ignored');
 const plain=harness(structuredClone(done));plain.render();await flush();t=plain.render();
 for(const type of ['RoundScore','EarlierRounds'])assert.equal(nodes(t).find(n=>n.type===type).props.onAccessRevoked,undefined,`${type} keeps its inline message outside the room`);
 const plainLive=harness({...structuredClone(done),completedAt:null});plainLive.render();await flush();assert.equal(nodes(plainLive.render()).find(n=>n.type==='InterviewTimer').props.onAccessRevoked,undefined,'InterviewTimer keeps its inline message outside the room');plainLive.unmount();
});
test('Submit review asks first and states the score; nothing locks until the interviewer confirms it',async()=>{
 const h=harness();h.render();await flush();let t=h.render();button(t,'End current interview').props.onClick();await flush();t=h.render();
 // Home, then seven presses meant to reach 8 now do reach 8.
 scoreInput(t).props.onKeyDown({key:'Home',preventDefault(){}});t=h.render()
 for(let i=0;i<7;i++){scoreInput(t).props.onKeyDown({key:'ArrowRight',preventDefault(){}});t=h.render()}
 assert.equal(scoreInput(t).props.value,8)
 button(t,'Submit review').props.onClick();await flush();t=h.render()
 assert.equal(h.record.completedAt,null,'pressing Submit review alone never submits')
 assert.match(text(t),/Submit a score of 8 \/ 10\? You can.t change your score or final thoughts after you submit\./)
 assert.ok(confirmButton(t));assert.equal(text(confirmButton(t)),'Submit 8 / 10')
 // Change score closes the question; so does moving the slider after asking.
 button(t,'Change score').props.onClick();t=h.render();assert.equal(confirmButton(t),undefined);assert.equal(h.record.completedAt,null)
 button(t,'Submit review').props.onClick();t=h.render();assert.ok(confirmButton(t))
 scoreInput(t).props.onKeyDown({key:'ArrowLeft',shiftKey:true,preventDefault(){}});t=h.render()
 assert.equal(scoreInput(t).props.value,7.5);assert.equal(confirmButton(t),undefined,'a changed score needs a new confirm')
 // Confirming submits the score it named, once.
 button(t,'Submit review').props.onClick();t=h.render();assert.equal(text(confirmButton(t)),'Submit 7.5 / 10')
 confirmButton(t).props.onClick();await flush();t=h.render()
 assert.equal(h.record.draft.score,7.5);assert.ok(h.record.completedAt);assert.equal(h.calls.filter(c=>c[0]==='complete').length,1)
})
