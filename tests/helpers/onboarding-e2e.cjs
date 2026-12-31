const {unwrap}=require('./action-result.cjs');
const { termsAnswer } = require('./terms-answer.cjs')
const fs=require('node:fs');
const path=require('node:path');
const {createHmac,randomUUID}=require('node:crypto');
const {createServerClient}=require('@supabase/ssr');
const assert=require('node:assert/strict');
const {encodeReply}=require('next/dist/compiled/react-server-dom-webpack/client.node');

function totp(secret){
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';const bits=[...secret.toUpperCase().replace(/=+$/,'')].map(c=>alphabet.indexOf(c).toString(2).padStart(5,'0')).join('');
 const key=Buffer.from(bits.match(/.{8}/g).map(b=>parseInt(b,2)));const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
 const hash=createHmac('sha1',key).update(counter).digest();return String((hash.readUInt32BE(hash[19]&15)&0x7fffffff)%1000000).padStart(6,'0');
}
function readConfig(filename){
 const config=JSON.parse(fs.readFileSync(filename));
 const dashboards=config.suite==='dashboards',writing=config.suite==='application-writing',loading=config.suite==='loading',prefix=dashboards?(config.portPrefix||'593'):writing?'573':'553';
 assert.match(prefix,/^[1-5]\d{2}$|^6[0-4]\d$/);
 assert.equal(config.projectId,dashboards?'outclass-dashboards-e2e':writing?'outclass-application-writing-e2e':'outclass-onboarding-e2e');
 for(const [value,port] of [[config.appUrl,loading?'3147':dashboards?'3115':writing?'3109':'3107'],[config.status.API_URL,`${prefix}21`],[config.status.DB_URL,`${prefix}22`],[config.status.MAILPIT_URL,`${prefix}24`]]){
  const url=new URL(value);assert.ok(['localhost','127.0.0.1'].includes(url.hostname));assert.equal(url.port,port,'E2E requires dedicated local ports; never use an application/production URL');
 }
 return config;
}
// Hosted import needs no SMTP/MFA fixture. This explicit mode never changes
// the dedicated local onboarding guard and cannot target an arbitrary app URL.
function readStagingImportConfig(filename){
 const config=JSON.parse(fs.readFileSync(filename));
 assert.equal(config.projectId,'outclass-interview-staging');
 assert.equal(config.projectRef,'omfcozcbpmevwolshibh');
 assert.equal(config.status.API_URL,'https://omfcozcbpmevwolshibh.supabase.co');
 const app=new URL(config.appUrl);
 assert.ok(['localhost','127.0.0.1'].includes(app.hostname));
 assert.equal(app.port,'3111');
 assert.equal(app.protocol,'http:');
 assert.equal(new URL(config.status.DB_URL).hostname,'db.omfcozcbpmevwolshibh.supabase.co');
 assert.equal(path.resolve(config.buildDir),path.resolve(__dirname,'../../.next-publish'));
 return config;
}
async function confirmationMessage(config,email,subject=/^Welcome to OutClass\. Verify your email$/){
 for(let attempt=0;attempt<30;attempt++){
  const list=await(await fetch(config.status.MAILPIT_URL+'/api/v1/messages?limit=100')).json();
  const match=list.messages.find(m=>m.To.some(to=>to.Address===email)&&subject.test(m.Subject));
  if(match)return(await fetch(config.status.MAILPIT_URL+'/api/v1/message/'+match.ID)).json();
  await new Promise(resolve=>setTimeout(resolve,100));
 }
 throw Error('Local confirmation email was not captured');
}
// A loading boundary may flush HTTP 200 before Next emits its redirect meta tag.
/** Where a 307 or a Next streamed redirect (200 + __next-page-redirect meta refresh) points. Pages under a loading boundary stream their redirects. */
async function redirectDestination(response,appUrl){
 if(response.status===307)return new URL(response.headers.get('location'),appUrl);
 assert.equal(response.status,200,'Expected an HTTP or streamed temporary redirect');
 const body=await response.text(),tags=body.match(/<meta\b[^>]*>/gi)||[];
 const attributes=tag=>Object.fromEntries([...tag.matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map(([,key,value])=>[key.toLowerCase(),value]));
 const redirect=tags.map(attributes).find(a=>a.id==='__next-page-redirect'&&a['http-equiv']?.toLowerCase()==='refresh');
 const match=/^1;url=(.+)$/.exec(redirect?.content||'');assert.ok(match,'Missing redirect destination');
 return new URL(match[1].replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'"),appUrl);
}
async function assertProfileCompletionRedirect(response,appUrl,returnPath,protectedContent=[]){
 const body=await response.text();
 for(const content of protectedContent)assert.ok(!body.includes(content),`Protected content rendered before profile completion: ${content}`);
 let destination;
 if(response.status===307){
  destination=response.headers.get('location');
 }else{
  assert.equal(response.status,200,'Expected an HTTP or streamed temporary redirect');
  const tags=body.match(/<meta\b[^>]*>/gi)||[];
  const attributes=tag=>Object.fromEntries([...tag.matchAll(/([\w-]+)\s*=\s*["']([^"']*)["']/g)].map(([,key,value])=>[key.toLowerCase(),value]));
  const redirects=tags.map(attributes).filter(a=>a.id==='__next-page-redirect'&&a['http-equiv']?.toLowerCase()==='refresh');
  assert.equal(redirects.length,1,'Expected exactly one Next streamed redirect');
  const match=/^1;url=(.+)$/.exec(redirects[0].content||'');
  assert.ok(match,'Missing temporary redirect destination');
  destination=match[1].replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'");
 }
 assert.ok(destination,'Missing redirect destination');
 const url=new URL(destination,appUrl),expected=new URL(appUrl);
 assert.equal(url.origin,expected.origin,'Profile completion must stay on the local app');
 assert.equal(url.pathname,'/','Expected the onboarding entry point');
 assert.deepEqual([...url.searchParams],[['next',returnPath]],'Expected the exact preserved return destination');
 assert.equal(url.hash,'');
}
function actionSourceMatches(filename,file){const normalized=String(filename||'').replaceAll('\\','/');return normalized===file||normalized.endsWith('/'+file);}
class Actor {
 constructor(config){
  this.config=config;this.cookies=new Map();
  this.client=createServerClient(config.status.API_URL,config.status.PUBLISHABLE_KEY,{cookies:{getAll:()=>[...this.cookies].map(([name,value])=>({name,value})),setAll:values=>values.forEach(({name,value})=>this.cookies.set(name,value))}});
 }
 cookieHeader(){return [...this.cookies].map(([name,value])=>`${name}=${value}`).join('; ');}
 async request(url,options={}){
  const response=await fetch(new URL(url,this.config.appUrl),{...options,headers:{cookie:this.cookieHeader(),...options.headers},redirect:options.redirect||'manual'});
  for(const cookie of response.headers.getSetCookie()){
   const pair=cookie.split(';')[0],split=pair.indexOf('=');this.cookies.set(pair.slice(0,split),pair.slice(split+1));
  }
  return response;
 }
 async action(file,name,args,{params={},headers={}}={}){
  const manifest=JSON.parse(fs.readFileSync(path.join(this.config.buildDir,'server/server-reference-manifest.json')));
  const entry=Object.entries(manifest.node).find(([,value])=>actionSourceMatches(value.filename,file)&&value.exportedName===name);assert.ok(entry,`Action ${file}:${name} is in the production manifest`);
  const [actionId,definition]=entry;const workers=Object.keys(definition.workers);
  // Post to a page that owns the action: app/page if it does, else a static owning page, else one whose
  // dynamic segments the caller filled (params). No handler or Auth/DB mock is used.
  const toRoute=worker=>'/'+worker.replace(/^app\/?/,'').replace(/\/?page$/,'').split('/').filter(part=>part&&!/^\(.*\)$/.test(part)).map(part=>{const m=part.match(/^\[(.+)\]$/);return m?params[m[1]]:part}).join('/');
  const legacy=w=>w==='app/(workspace)/platform/page'?'/platform':w==='app/(workspace)/settings/organizations/page'?'/settings/organizations':'/';
  let route;
  if(!Object.keys(params).length){const w=workers.find(w=>w==='app/page')||workers[0];route=legacy(w);}
  else{const w=workers.find(w=>w==='app/page')||workers.find(w=>w.endsWith('/page')&&[...w.matchAll(/\[([^\]]+)\]/g)].every(m=>params[m[1]]));assert.ok(w,`Action ${name} has an owning page for params ${Object.keys(params)}: ${workers.join(', ')}`);route=w==='app/page'?'/':toRoute(w);}
  const body=args.some(value=>value instanceof FormData)?await encodeReply(args):JSON.stringify(args);
  const response=await this.request(route,{method:'POST',headers:{...headers,origin:this.config.appUrl,...(typeof body==='string'?{'content-type':'text/plain;charset=UTF-8'}:{}),'next-action':actionId,accept:'text/x-component'},body});
  const text=await response.text();
  const rows=new Map();for(const line of text.split('\n')){const match=line.match(/^([0-9a-f]+):(.*)$/);if(match)rows.set(match[1],match[2]);}
  const root=rows.get('0');if(!root)throw Error(`Server action ${name} returned HTTP ${response.status} without an action result`);
  const model=JSON.parse(root);const resultId=typeof model.a==='string'?model.a.replace(/^\$@/,''):null;
  const row=rows.get(resultId);if(!row)throw Error(`Server action ${name} result missing`);
  if(row.startsWith('E'))throw Error(`Server action ${name} rejected (HTTP ${response.status})`);
  if(row.startsWith('"$undefined"'))return undefined;
  // Converted actions return { ok, data | error, code }; a refusal becomes a `refused` error (tests/helpers/action-result.cjs).
  return unwrap(JSON.parse(row,(_key,value)=>typeof value==='string'&&value.startsWith('$D')?new Date(value.slice(2)):value==='$undefined'?undefined:value));
 }
 async signIn(email,password){const result=await this.client.auth.signInWithPassword({email,password});if(result.error)throw result.error;this.user=result.data.user;return this.user;}
 async signUp(name,identifier,year){
  const email=identifier+'@virginia.edu',password='Local-test-only!2026';const [firstName,...last]=name.split(' ');
  const result=await this.action('actions/onboarding.ts','registerStudent',[{firstName,lastName:last.join(' '),email,password},undefined,termsAnswer]);
  assert.ok(!result.error,result.error);assert.equal(result.authenticated,false);
  const message=await confirmationMessage(this.config,email),code=message.Text.match(/\b(\d{6})\b/)?.[1];assert.ok(code,'Local confirmation template supplies the OTP used by the existing wizard');
  const verified=await this.client.auth.verifyOtp({email,token:code,type:'email'});if(verified.error)throw verified.error;
  this.user=verified.data.user;assert.ok(this.user.confirmation_sent_at&&this.user.email_confirmed_at);
  this.credentials={email,password};this.year=year;return this.user;
 }
 // A new account accepts the current Terms before its profile exists, as the sign-up form does (actions/profile.ts refuses otherwise).
 async acceptTerms(){const result=await this.action('actions/terms.ts','acceptCurrentTerms',[termsAnswer]);assert.ok(!result?.error,result?.error);return result;}
 async profile(name,year,{availability=true}={}){await this.acceptTerms();const [firstName,...last]=name.split(' ');const profile=await this.action('actions/profile.ts','upsertStudentProfile',[{firstName,lastName:last.join(' '),computingId:'browser-spoof',major:'Economics',gradYear:year,phone:'434-555-0123',experiences:[]}]);if(availability)await this.availability();return profile;}
 // Weekly availability is required before the signed-in workspace (components/availability/availability-gate.tsx);
 // signed-up fixtures complete that step through the real action with "no regular free time", so no schedule is invented.
 async availability(){return this.action('actions/availability.ts','completeAvailabilityRequirement',[{noRegularTime:true}]);}
}
module.exports={Actor,totp,readConfig,readStagingImportConfig,confirmationMessage,randomUUID,assertProfileCompletionRedirect,redirectDestination,actionSourceMatches};
