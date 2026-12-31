const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function load(file, mocks = {}) {
  mocks = { "@/lib/platform-view-as": { PLATFORM_VIEW_COOKIE: "outclass-platform-view" }, ...mocks };
  const filename = path.resolve(__dirname, '..', file)
  const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(name => name in mocks ? mocks[name] : name.startsWith("@/lib/") ? load(name.slice(2) + ".ts") : require(name), mod, mod.exports)
  return mod.exports
}
const schemas = load('lib/onboarding-schemas.ts')
const account = { firstName: 'Test', lastName: 'Student', email: 'test@virginia.edu', password: 'a-valid-password' }
// The legal pages are public, so sign-up needs the clickwrap answer for the current versions.
const versions = load('lib/legal-versions.ts')
const terms = { acceptTerms: true, termsVersion: versions.TERMS_VERSION, privacyVersion: versions.PRIVACY_VERSION }

test('validates and normalizes account and academic fields', () => {
  assert.equal(schemas.registrationSchema.parse({ ...account, email: ' TEST@VIRGINIA.EDU ' }).email, 'test@virginia.edu')
  for (const data of [{ ...account, password: '' }, { ...account, email: 'test@virginia.edu.evil.com' }, { ...account, firstName: ' ' }]) {
    assert.equal(schemas.registrationSchema.safeParse(data).success, false)
  }
  for (const extra of [{ gpa: '3.5oops' }, { satScore: '1400x' }, { satScore: '1400.5' }]) {
    assert.equal(schemas.academicProfileSchema.safeParse({ gradYear: '2028', major: 'Math', ...extra }).success, false)
  }
  assert.equal(schemas.experienceAssetsSchema.safeParse({ linkedinUrl: 'https://notlinkedin.com/profile' }).success, false)
  assert.equal(schemas.experienceAssetsSchema.safeParse({ linkedinUrl: 'https://www.linkedin.com/in/student', experiences: [{ title: 'Member', subtitle: 'Club', period: '2026' }] }).success, true)
})

test('signup never bypasses confirmation, even with obsolete skip arguments and environment flag', async () => {
  process.env.ALLOW_UNVERIFIED_SIGNUP = 'true'
  const originalFetch = global.fetch
  let settings = { mailer_autoconfirm: false, external: { email: true } }, result = { data: { user: { id: 'new', identities: [{}] }, session: null }, error: null }
  const calls = []
  global.fetch = async () => ({ ok: true, json: async () => settings })
  const { registerStudent } = load('actions/onboarding.ts', {
    'next/headers': { cookies: async () => ({ has: () => false }) },
    '@/lib/onboarding-schemas': schemas,
    '@/lib/auth-email': load('lib/auth-email.ts', { '@/lib/auth': load('lib/auth.ts') }),
    '@/utils/admin-elevation': { forwardedAuthClient: () => { throw Error('sign-up is not forwarded without an address and a secret key') } },
    '@/utils/supabase/server': { createClient: async () => ({ auth: {
      signUp: async input => { calls.push(input); return result },
      signOut: async () => calls.push('signout'),
    } }) },
  })
  try {
    assert.deepEqual(await registerStudent(account, true, terms), { authenticated: false })
    assert.deepEqual(calls[0], { email: account.email, password: account.password, options: { data: { first_name: 'Test', last_name: 'Student' } } })
    for (const unsafe of [{ mailer_autoconfirm: true, external: { email: true } }, {}, { mailer_autoconfirm: false, external: { email: false } }]) {
      settings = unsafe; assert.ok((await registerStudent(account, undefined, terms)).error); assert.equal(calls.length, 1)
    }
    settings = { mailer_autoconfirm: false, external: { email: true } }
    result = { data: { user: { identities: [] }, session: null }, error: null }
    assert.deepEqual(await registerStudent(account, undefined, terms), { authenticated: false })
    result = { data: { user: { identities: [{}], email_confirmed_at: '2026-01-01' }, session: {} }, error: null }
    assert.ok((await registerStudent(account, undefined, terms)).error); assert.equal(calls.at(-1), 'signout')
    global.fetch = async () => { throw Error('offline') }
    assert.match((await registerStudent(account, undefined, terms)).error, /reach/)
  } finally { global.fetch = originalFetch; delete process.env.ALLOW_UNVERIFIED_SIGNUP }
})

test('OTP format, confirmed identity/session and safe errors are enforced', () => {
  const api = load('lib/auth-email.ts', { '@/lib/auth': load('lib/auth.ts') })
  for (const code of ['12345', '1234567', 'abcdef', '123 45', '１２３４５６']) assert.equal(schemas.otpVerifySchema.safeParse({ code }).success, false)
  assert.equal(schemas.otpVerifySchema.safeParse({ code: '012345' }).success, true)
  const user = { id: 'verified', email: account.email, email_confirmed_at: '2026-01-01' }
  assert.equal(api.confirmedEmailSession({ session: { user }, user }, account.email), true)
  for (const data of [{ session: null, user }, { session: { user }, user: { ...user, id: 'other' } }, { session: { user }, user: { ...user, email_confirmed_at: null } }, { session: { user }, user: { ...user, email: 'other@virginia.edu' } }]) assert.equal(api.confirmedEmailSession(data, account.email), false)
  assert.match(api.authEmailError({ status: 429 }, 'send'), /Too many/)
  assert.match(api.authEmailError({ code: 'otp_expired' }, 'verify'), /expired/)
  assert.ok(!api.authEmailError({ message: 'internal secret' }, 'verify').includes('internal secret'))
})

test('signup conceals existing-account outcomes while rejecting sessions and retaining operational errors', async t => {
  const originalFetch=global.fetch; t.after(()=>{global.fetch=originalFetch})
  global.fetch=async()=>({ok:true,json:async()=>({mailer_autoconfirm:false,external:{email:true}})})
  let result,signouts=0
  const {registerStudent}=load('actions/onboarding.ts',{
    'next/headers':{cookies:async()=>({has:()=>false})},
    '@/lib/onboarding-schemas':schemas,
    '@/utils/admin-elevation': { forwardedAuthClient: () => { throw Error('sign-up is not forwarded without an address and a secret key') } },
    '@/utils/supabase/server':{createClient:async()=>({auth:{signUp:async()=>result,signOut:async()=>{signouts++}}})},
  })
  for(const response of [
    {data:{user:{id:'new',identities:[{}]},session:null},error:null},
    {data:{user:{id:'obfuscated',identities:[]},session:null},error:null},
    {data:{user:{id:'obfuscated',identities:[],email_confirmed_at:'2026-01-01'},session:null},error:null},
    {data:{user:null,session:null},error:{code:'user_already_exists',status:422}},
    {data:{user:null,session:null},error:{code:'user_already_exists',status:400}},
  ]){result=response;assert.deepEqual(await registerStudent(account, undefined, terms),{authenticated:false})}
  assert.equal(signouts,0)
  for(const response of [
    {data:{user:{identities:[]},session:{}},error:null},
    {data:{user:null,session:{}},error:{code:'user_already_exists',status:422}},
    {data:{user:{identities:[{}],email_confirmed_at:'2026-01-01'},session:null},error:null},
  ]){result=response;assert.match((await registerStudent(account, undefined, terms)).error,/temporarily unavailable/)}
  assert.equal(signouts,3)
  for(const error of [{code:'user_already_exists',status:429},{code:'user_already_exists',status:500},{code:'email_exists',status:422},{code:'unexpected_failure',status:500,message:'sensitive provider detail'}]){
    result={data:{user:null,session:null},error};const response=await registerStudent(account, undefined, terms);assert.ok(response.error);assert.ok(!JSON.stringify(response).includes('sensitive provider detail'))
  }
  result={data:{user:null,session:null},error:null};assert.match((await registerStudent(account, undefined, terms)).error,/Unable to create/)
})

test('signup passes the student address to Auth on the secret-key client, and only then', async t => {
  const originalFetch = global.fetch, originalKey = process.env.SUPABASE_SECRET_KEY
  t.after(() => { global.fetch = originalFetch; if (originalKey === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = originalKey })
  global.fetch = async () => ({ ok: true, json: async () => ({ mailer_autoconfirm: false, external: { email: true } }) })
  let forwardedFor = '198.51.100.7, 10.0.0.1'
  const forwarded = [], cookieBound = [], turnstile = []
  const auth = calls => ({ auth: { signUp: async input => { calls.push(input); return { data: { user: { id: 'new', identities: [{}] }, session: null }, error: null } }, signOut: async () => {} } })
  const { registerStudent } = load('actions/onboarding.ts', {
    'next/headers': { cookies: async () => ({ has: () => false }), headers: async () => new Headers(forwardedFor === null ? {} : { 'x-forwarded-for': forwardedFor }) },
    '@/lib/onboarding-schemas': schemas,
    '@/lib/rate-limit-action': { limitAction: async () => ({ ok: true }) },
    '@/lib/turnstile': { ...load('lib/turnstile.ts'), authTurnstile: async (token, opts) => { turnstile.push(opts); return { ok: true, captcha: opts.verifier === 'outclass' ? {} : { captchaToken: token } } } },
    '@/utils/admin-elevation': { forwardedAuthClient: address => { forwarded.push(address); return auth(forwarded) } },
    '@/utils/supabase/server': { createClient: async () => auth(cookieBound) },
  })
  process.env.SUPABASE_SECRET_KEY = 'sb_secret_unit_test'
  assert.deepEqual(await registerStudent(account, 'tok', terms), { authenticated: false })
  assert.equal(forwarded[0], '198.51.100.7', 'the first forwarded hop is the student')
  assert.deepEqual(forwarded[1], { email: account.email, password: account.password, options: { data: { first_name: 'Test', last_name: 'Student' } } }, 'Supabase does not check a captcha on the secret-key call, so no token is sent')
  assert.deepEqual(turnstile[0], { action: 'signup', remoteIp: '198.51.100.7', verifier: 'outclass' }, 'OutClass verifies the bot check itself')
  assert.equal(cookieBound.length, 0)
  // No usable address, or no secret key: the browser-key client is used, as before.
  for (const [header, key] of [[null, 'sb_secret_unit_test'], ['not-an-address', 'sb_secret_unit_test'], ['198.51.100.7', 'legacy-service-role-jwt'], ['198.51.100.7', undefined]]) {
    forwardedFor = header; if (key === undefined) delete process.env.SUPABASE_SECRET_KEY; else process.env.SUPABASE_SECRET_KEY = key
    const before = forwarded.length
    assert.deepEqual(await registerStudent(account, 'tok', terms), { authenticated: false })
    assert.equal(forwarded.length, before, `not forwarded for ${header} / ${key}`)
    assert.equal(cookieBound.at(-1).options.captchaToken, 'tok')
    assert.equal(turnstile.at(-1).verifier, undefined)
  }
})

test('profile saving derives identity from session and persists experience', async () => {
  let saved
  const { upsertStudentProfile } = load('actions/profile.ts', {
    '@/lib/student-profile': load('lib/student-profile.ts'),
    '@/utils/terms-acceptance': { hasCurrentTermsAcceptance: async () => true } /* the account holder accepted the current Terms at sign-up */,
    '@/utils/graduation': require('./helpers/profile-transaction.cjs').graduation(),
    '@/utils/prisma': { prisma: require('./helpers/profile-transaction.cjs').withProfileTransaction({ studentProfile: { findUnique: async () => null, upsert: async data => { saved = data; return { id: 'profile' } } } }) },
    '@/utils/auth': { requireAuth: async () => ({ user: { id: 'authenticated-user', email: 'actual@virginia.edu' } }) },
    'next/cache': { revalidatePath() {} },
  })
  await assert.rejects(upsertStudentProfile({ firstName: 'Test', lastName: 'Student', computingId: 'spoofed', major: 'Math', gradYear: 2028 }))
  assert.equal(saved, undefined)
  await upsertStudentProfile({ firstName: 'Test', lastName: 'Student', computingId: 'spoofed', major: 'Math', gradYear: 2028, phone: '(434) 555-0123', bio: 'Bio', experiences: [{ title: 'Member', subtitle: 'Club', period: '2026' }] })
  assert.equal(saved.where.userId, 'authenticated-user')
  assert.equal(saved.create.computingId, 'actual')
  assert.equal(saved.create.phone, '+14345550123')
  assert.equal(saved.update.phone, '+14345550123')
  assert.equal(saved.create.experiences.create[0].title, 'Member')
})
