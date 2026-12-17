const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PrismaClient}=require('@prisma/client');
const { termsAnswer } = require('./helpers/terms-answer.cjs')
const {Actor,readConfig,randomUUID}=require('./helpers/onboarding-e2e.cjs');
const filename=process.env.OUTCLASS_ONBOARDING_E2E_CONFIG;

// Students share campus networks, and sign-up reaches Supabase Auth from OutClass's server.
// Auth's per-address sign-up allowance must count each student's address, not the server's.
// Local Auth limits per address only for calls that forward one (it has no trusted proxy header,
// and its audit log leaves the address blank on sign-up), so the limit itself is the evidence.
// Addresses are reserved documentation ranges (RFC 5737); no real network is named.
const AUTH_LIMIT_MESSAGE='Too many attempts. Wait a few minutes before trying again.';
const OUTCLASS_LIMIT_MESSAGE='Too many requests. Please wait a moment and try again.';
// The disposable stack keeps supabase/config.toml's sign_in_sign_ups allowance (30 per 5 minutes per address).
const AUTH_ALLOWANCE=30,ATTEMPTS=AUTH_ALLOWANCE+6;

test('sign-up passes each student address to Supabase Auth',{skip:!filename,timeout:240000},async t=>{
 const c=readConfig(filename),db=new PrismaClient({datasourceUrl:c.status.DB_URL});t.after(()=>db.$disconnect());
 const run=randomUUID().slice(0,8);
 const register=(email,address)=>new Actor(c).action('actions/onboarding.ts','registerStudent',
  [{firstName:'Address',lastName:'Student',email,password:'Address-fixture!'+randomUUID()},undefined,termsAnswer],{headers:{'x-forwarded-for':address}});
 const accounts=prefix=>db.$queryRaw`select count(*)::int as n from auth.users where email like ${prefix+'%'}`.then(([row])=>row.n);

 await t.test('students on different addresses are not refused by one shared server allowance',async()=>{
  const prefix=`address.spread.${run}.`,results=[];
  for(let n=0;n<ATTEMPTS;n++)results.push(await register(`${prefix}${n}@virginia.edu`,`198.51.100.${n+1}`));
  const refused=results.filter(result=>result.error);
  assert.deepEqual(refused,[],`${refused.length} of ${ATTEMPTS} sign-ups from different addresses were refused`);
  assert.equal(await accounts(prefix),ATTEMPTS);
 });

 await t.test('Auth counts sign-ups from one shared address against that address',async()=>{
  // A fresh shared address per run keeps OutClass's own hourly allowance out of a local rerun.
  const prefix=`address.shared.${run}.`,address=`203.0.113.${1+Math.floor(Math.random()*254)}`,results=[];
  for(let n=0;n<ATTEMPTS;n++)results.push(await register(`${prefix}${n}@virginia.edu`,address));
  const accepted=results.filter(result=>result.authenticated===false&&!result.error).length;
  const byAuth=results.filter(result=>result.error===AUTH_LIMIT_MESSAGE).length;
  const byOutClass=results.filter(result=>result.error===OUTCLASS_LIMIT_MESSAGE).length;
  assert.equal(byOutClass,0,'OutClass allows more sign-ups per address than Auth, so its own limit must not answer first');
  assert.ok(byAuth>0,`Auth refused none of ${ATTEMPTS} sign-ups from one address`);
  assert.equal(accepted+byAuth,ATTEMPTS,'Every attempt is either accepted or refused by Auth');
  assert.equal(await accounts(prefix),accepted);
  // A different address still has its own allowance right after the shared one ran out.
  assert.deepEqual(await register(`${prefix}after@virginia.edu`,'192.0.2.250'),{authenticated:false});
 });
});
