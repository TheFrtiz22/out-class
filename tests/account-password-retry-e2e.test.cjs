const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PrismaClient}=require('@prisma/client');
const {createClient}=require('@supabase/supabase-js');
const {termsAnswer}=require('./helpers/terms-answer.cjs');
const {satisfyAvailabilityRequirement}=require('./helpers/availability-requirement-fixture.cjs');
const {Actor,readConfig,totp,confirmationMessage,randomUUID}=require('./helpers/onboarding-e2e.cjs');
const filename=process.env.OUTCLASS_ONBOARDING_E2E_CONFIG;

// The disposable Auth fixture requires letters and digits (scripts/run-onboarding-e2e.cjs). This
// password meets OutClass's own rule (lib/password-policy.ts) but not that provider rule, so Supabase
// Auth itself refuses it, as hosted Auth does for a password found in a breach.
const PROVIDER_REFUSED='correct horse battery staple';
const REASON=/needs at least one letter and one number/;

test('a password Supabase Auth refuses names the reason and leaves the emailed link usable',{skip:!filename,timeout:120000},async t=>{
 const c=readConfig(filename),db=new PrismaClient({datasourceUrl:c.status.DB_URL});t.after(()=>db.$disconnect());
 const service=createClient(c.status.API_URL,c.status.SECRET_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
 const signsIn=async(email,password)=>!(await createClient(c.status.API_URL,c.status.PUBLISHABLE_KEY,{auth:{persistSession:false}}).auth.signInWithPassword({email,password})).error;

 async function account(label){
  const email=`retry.${label}.${randomUUID()}@virginia.edu`,password='Disposable-retry!'+randomUUID();
  const created=await service.auth.admin.createUser({email,password,email_confirm:true});assert.equal(created.error,null);
  await db.user.upsert({where:{id:created.data.user.id},create:{id:created.data.user.id,email},update:{}});await satisfyAvailabilityRequirement(db,created.data.user.id);
  return {id:created.data.user.id,email,password};
 }
 const recovery=actor=>body=>actor.request('/api/auth/password-recovery',{method:'POST',headers:{origin:c.appUrl.replace('127.0.0.1','localhost'),'content-type':'application/json'},body:JSON.stringify(body)});
 async function resetLink(f){
  assert.equal((await recovery(new Actor(c))({action:'request',email:f.email})).status,200);
  const message=await confirmationMessage(c,f.email,/Reset|Recovery/i),tokenHash=(message.HTML+' '+message.Text).match(/#token_hash=([a-f0-9]+)/i)?.[1];assert.ok(tokenHash);
  return tokenHash;
 }
 const reset=(actor,tokenHash,password)=>recovery(actor)({action:'reset',tokenHash,password,confirmation:password});

 await t.test('reset: a refused password names the reason and the same link then sets a valid one',async()=>{
  const f=await account('reset'),tokenHash=await resetLink(f),browser=new Actor(c),next='Recovered-retry!'+randomUUID();
  const refused=await reset(browser,tokenHash,PROVIDER_REFUSED),body=await refused.json();
  assert.equal(refused.status,400);assert.match(body.error,REASON);assert.equal(body.needsNewLink,undefined,'A refused password must not ask for a new link');
  assert.ok(await signsIn(f.email,f.password),'The refused password changed nothing');
  const accepted=await reset(browser,tokenHash,next);assert.equal(accepted.status,200,await accepted.clone().text());
  assert.ok(await signsIn(f.email,next));assert.ok(!(await signsIn(f.email,f.password)));
  assert.equal((await reset(browser,tokenHash,'Another-retry!'+randomUUID())).status,400,'A completed reset cannot be repeated');
 });

 await t.test('reset: choosing the current password names the reason and keeps the link',async()=>{
  const f=await account('same'),tokenHash=await resetLink(f),browser=new Actor(c),next='Recovered-same!'+randomUUID();
  const refused=await reset(browser,tokenHash,f.password),body=await refused.json();
  assert.equal(refused.status,400);assert.match(body.error,/different from your current password/);assert.equal(body.needsNewLink,undefined);
  assert.equal((await reset(browser,tokenHash,next)).status,200);assert.ok(await signsIn(f.email,next));
 });

 await t.test('reset: a kept link works only in the browser that used it',async()=>{
  const f=await account('bound'),tokenHash=await resetLink(f),browser=new Actor(c),stranger=new Actor(c);
  assert.equal((await reset(browser,tokenHash,PROVIDER_REFUSED)).status,400);
  const other=await reset(stranger,tokenHash,'Stranger-retry!'+randomUUID());assert.equal(other.status,400);assert.equal((await other.json()).needsNewLink,true);
  const next='Recovered-bound!'+randomUUID();assert.equal((await reset(browser,tokenHash,next)).status,200);assert.ok(await signsIn(f.email,next));
 });

 await t.test('invitation: a refused password names the reason and the same invitation then claims',async()=>{
  const admin=new Actor(c);await admin.signIn(c.admin.email,c.admin.password);
  const elevate=body=>admin.request('/api/platform/elevation',{method:'POST',headers:{origin:c.appUrl,'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await elevate({action:'password',password:c.admin.password})).status,200);assert.equal((await elevate({action:'verify',code:totp(c.admin.totpSecret)})).status,200);
  const email=`retry.claim.${randomUUID().replaceAll('-','').slice(0,10)}@virginia.edu`;
  const invited=await admin.action('actions/admin-workspace.ts','createAdminStudent',[{email,firstName:'Synthetic',lastName:'Retry',reason:'Verify a refused password keeps the invitation usable.'}]);assert.equal(invited.status,'INVITED');
  const message=await confirmationMessage(c,email,/Claim your OutClass/),tokenHash=message.Text.match(/token_hash=([a-f0-9]{56,64})/)?.[1];assert.ok(tokenHash);
  const claim=(actor,password)=>actor.request('/api/auth/student-claim',{method:'POST',headers:{origin:c.appUrl,'content-type':'application/json'},body:JSON.stringify({email,tokenHash,password,...termsAnswer})});
  const browser=new Actor(c),password='Claimed-retry!'+randomUUID();
  const refused=await claim(browser,PROVIDER_REFUSED);assert.equal(refused.status,400);assert.match((await refused.json()).error,REASON);
  assert.equal((await claim(new Actor(c),password)).status,400,'Another browser cannot finish this invitation');
  const accepted=await claim(browser,password);assert.equal(accepted.status,200,await accepted.clone().text());assert.deepEqual(await accepted.json(),{success:true});
  assert.ok(await signsIn(email,password));
  assert.equal(await db.auditLog.count({where:{targetId:invited.id,action:'student.invitation.claim'}}),1);
  assert.equal((await claim(browser,'Repeat-claim!'+randomUUID())).status,400,'A claimed invitation cannot be claimed again');
 });

 await t.test('sign-up: a refused password names the reason, not a sending failure',async()=>{
  const email=`retry.signup.${randomUUID()}@virginia.edu`;
  const result=await new Actor(c).action('actions/onboarding.ts','registerStudent',[{firstName:'Synthetic',lastName:'Signup',email,password:PROVIDER_REFUSED},undefined,termsAnswer]);
  assert.match(result?.error||'',REASON);
  const [{count}]=await db.$queryRaw`SELECT count(*)::int AS count FROM auth.users WHERE lower(email)=${email}`;assert.equal(count,0,'No account is created');
 });
});
