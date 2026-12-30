const fs=require('node:fs'),path=require('node:path'),ts=require('typescript')
function bundle(entry,mocks={}){
 // pdf.js is loaded on demand (dynamic import) by resumé previews and pulls in Node-only
 // canvas bindings; these fixtures never render a PDF, so bundle it as an empty module.
 mocks={'pdfjs-dist':'module.exports={}',...mocks}
 // The shell removes this device's push subscription on sign-out through a server action
 // (dynamic import); fixtures have no server, so the action is a no-op.
 // Server actions are RPC stubs in Next's client bundle. The club website import action pulls in
 // Node-only code (DNS, sockets, sharp), so fixtures get a stub that fails like an unreachable server.
 mocks={'@/actions/club-website-import':`exports.importClubFromWebsite=async()=>{throw new Error('Fixture has no server.')}`,...mocks}
 // The interview schedule sheet's actions hash files with node:crypto; the Interviews tabs reach them.
 mocks={'@/actions/interview-schedule':`for(const name of ['previewInterviewSchedule','saveInterviewSchedule','getPendingInterviewSchedule','approveInterviewSchedule','discardInterviewSchedule'])exports[name]=async()=>{throw new Error('Fixture has no server.')}`,...mocks}
 // The account time zone context reads auth and saves through a server action (Node-only).
 // Fixtures read times in Eastern Time, as the hand-listed mocks do (shell-stubs.cjs), so they
 // read the same on any machine, and never save.
 mocks={'@/contexts/time-zone':"const zone='America/New_York';exports.useDeviceTimeZone=()=>zone;exports.useTimeZone=()=>zone;exports.useTimeZoneSetting=()=>({timeZone:zone,saved:zone,device:zone,canChange:false,change:async()=>null,adopt:()=>{}})",...mocks}
 mocks={'@/actions/timezone':'exports.saveTimezone=async zone=>({timezone:zone});exports.recordDetectedTimezone=async zone=>({timezone:zone})',...mocks}
 // Live interviewer chat reaches Supabase's client, which pulls in Node-only sockets; fixtures have no server.
 mocks={'@/lib/interview-chat-client':`const none=async()=>{throw new Error('Fixture has no server.')};exports.fetchInterviewChat=none;exports.postInterviewChatMessage=none;exports.joinInterviewChat=()=>({close(){}})`,...mocks}
 mocks={'@/actions/push-subscriptions':'exports.removePushSubscription=async()=>({ok:true})',...mocks}
// Applicant imports hash files with node:crypto on the server; fixtures fail like an unreachable server.
mocks={'@/actions/applicant-import':`const none=async()=>{throw new Error('Fixture has no server.')};for(const n of ['previewApplicantImport','confirmApplicantImport','listImportedApplications','scoreImportedApplication','withdrawImportedApplication','sendClaimEmails','getImportedApplication','startImportedApplication'])exports[n]=none`,...mocks}
// Sheet uploads hash files with node:crypto on the server; fixtures fail like an unreachable server.
mocks={'@/actions/attendance-sheet':`const none=async()=>{throw new Error('Fixture has no server.')};exports.previewAttendanceSheet=none;exports.confirmAttendanceSheet=none`,...mocks}
mocks={'@/actions/rsvp-sheet':`const none=async()=>{throw new Error('Fixture has no server.')};exports.previewRsvpSheet=none;exports.confirmRsvpSheet=none;exports.removeImportedRsvp=none`,...mocks}
mocks={'@/actions/score-import':`const none=async()=>{throw new Error('Fixture has no server.')};exports.previewScoreSheet=none;exports.confirmScoreSheet=none;exports.removeImportedScore=none`,...mocks}
 // The app mounts ConfirmProvider once in the root layout; give every fixture root the same
 // provider so components that call useConfirm() render as they do in the app.
 const client=JSON.stringify(require.resolve('react-dom/client'))
 mocks={'react-dom/client':`const real=require(${client}),React=require('react'),{ConfirmProvider}=require('@/components/ui/confirm-dialog');exports.hydrateRoot=real.hydrateRoot;exports.createRoot=(el,options)=>{const root=real.createRoot(el,options),render=root.render.bind(root);root.render=node=>render(React.createElement(ConfirmProvider,null,node));return root}`,...mocks}
 // Match the QR package's browser entry, as Next's client bundler does. The
 // Node entry imports fs/PNG streams and cannot run inside these browser fixtures.
 const modules=[],ids=new Map()
 function add(file,source){if(ids.has(file))return ids.get(file);const id=modules.length;ids.set(file,id);modules.push('')
  let code=source??fs.readFileSync(file,'utf8')
  if(file.endsWith('.css'))code='';
  if(/\.tsx?$/.test(file)||file.replaceAll('\\','/').includes('@phosphor-icons/react/dist/'))code=ts.transpileModule(code,{fileName:file,compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}}).outputText
  code=code.replace(/require\(["']([^"']+)["']\)/g,(_,name)=>{let resolved;if(name in mocks){resolved=path.resolve('tests/virtual/'+name.replaceAll('/','_')+'.js');return `require(${add(resolved,mocks[name])})`}if(name.startsWith('@/'))resolved=['','.ts','.tsx','.js'].map(ext=>path.resolve(name.slice(2)+ext)).find(candidate=>fs.existsSync(candidate)&&fs.statSync(candidate).isFile());else if(name.startsWith('.'))resolved=['','.ts','.tsx','.js'].map(ext=>path.resolve(path.dirname(file),name+ext)).find(candidate=>fs.existsSync(candidate)&&fs.statSync(candidate).isFile());else if(name.startsWith('@phosphor-icons/react/dist/ssr/'))resolved=path.join(path.dirname(require.resolve('@phosphor-icons/react/package.json')),`dist/ssr/${name.split('/').at(-1)}.es.js`);else if(name==='qrcode')resolved=path.join(path.dirname(require.resolve('qrcode/package.json')),'lib/browser.js');else resolved=require.resolve(name,{paths:[path.dirname(file)]});return `require(${add(resolved)})`})
  modules[id]=`function(require,module,exports){${code}\n}`;return id
 }
 const id=add(path.resolve('tests/autosave-fixture.tsx'),entry)
 return `(()=>{const process={env:{NODE_ENV:'production'}},modules=[${modules.join(',')}],cache={};function require(id){if(cache[id])return cache[id].exports;const module=cache[id]={exports:{}};modules[id](require,module,module.exports);return module.exports}require(${id})})()`
}
module.exports={bundle}
