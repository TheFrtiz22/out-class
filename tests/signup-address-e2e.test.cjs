const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PrismaClient}=require('@prisma/client');
const { termsAnswer } = require('./helpers/terms-answer.cjs')
const {Actor,readConfig,randomUUID}=require('./helpers/onboarding-e2e.cjs');
const filename=process.env.OUTCLASS_ONBOARDING_E2E_CONFIG;

// Students share campus networks, and sign-up reaches Supabase Auth from OutClass's server.
// Auth's per-address allowance can only count each student if Auth is told the student's address.
// Auth records the address it saw for every sign-up in its audit log, which this test reads.
// The local stack does not enforce per-address sign-up limits, so the limits themselves are
// checked on the hosted staging project. Addresses are documentation ranges (RFC 5737).
test('sign-up passes each student address to Supabase Auth',{skip:!filename,timeout:120000},async t=>{
 const c=readConfig(filename),db=new PrismaClient({datasourceUrl:c.status.DB_URL});t.after(()=>db.$disconnect());
 const run=randomUUID().slice(0,8);
 const register=(email,forwardedFor)=>new Actor(c).action('actions/onboarding.ts','registerStudent',
  [{firstName:'Address',lastName:'Student',email,password:'Address-fixture!'+randomUUID()},undefined,termsAnswer],{headers:{'x-forwarded-for':forwardedFor}});
 const seenByAuth=async email=>(await db.$queryRaw`select ip_address from auth.audit_log_entries where payload->>'actor_username' = ${email} and payload->>'action' in ('user_signedup','user_confirmation_requested') order by created_at`).map(row=>row.ip_address);

 await t.test('Auth records each student address, not the server address',async()=>{
  const students=[1,2,3].map(n=>({email:`address.${run}.${n}@virginia.edu`,address:`198.51.100.${n}`}));
  for(const {email,address} of students)assert.deepEqual(await register(email,address),{authenticated:false});
  for(const {email,address} of students){
   const seen=await seenByAuth(email);
   assert.ok(seen.length>0,`Auth logged the sign-up of ${email}`);
   assert.deepEqual([...new Set(seen)],[address],`Auth saw ${seen.join(', ')} for a student on ${address}`);
  }
 });

 await t.test('only the first forwarded hop is passed on',async()=>{
  const email=`address.${run}.chain@virginia.edu`;
  assert.deepEqual(await register(email,'203.0.113.9, 192.0.2.44'),{authenticated:false});
  assert.deepEqual([...new Set(await seenByAuth(email))],['203.0.113.9']);
 });
});
