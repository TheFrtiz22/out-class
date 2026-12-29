// The app-store reviewer's account (lib/app-review.ts): one exact address, only while the server switch is
// on, only on the native app's verified bearer requests, and in a school of its own.
const { test } = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), ts = require('typescript')
const { tokenFor, sessionFor } = require('./helpers/auth-session.cjs')
const root = path.join(__dirname, '..'), read = file => fs.readFileSync(path.join(root, file), 'utf8')
const REVIEWER = 'appreview@out-class.net'
const NEAR_MISSES = ['x@out-class.net', 'appreview+1@out-class.net', 'appreview@out-class.net.example.com', 'appreview@outclass.net', 'appreview@sub.out-class.net']
function loader(mocks = {}) {
  const cache = new Map()
  return function load(file) {
    if (cache.has(file)) return cache.get(file).exports
    const mod = { exports: {} }; cache.set(file, mod)
    const code = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    new Function('require', 'module', 'exports', code)(name => name in mocks ? mocks[name] : name.startsWith('@/') ? load(name.slice(2) + '.ts') : require(name), mod, mod.exports)
    return mod.exports
  }
}
const id = '00000000-0000-4000-8000-000000000001'
/** requireAuth as the website (cookie) or the app (bearer) calls it, for one signed-in Auth account. */
async function signedIn(email, { app, on, confirmed = true, live = true, disabled = false }) {
  const identity = { data: { user: { id, email, email_confirmed_at: confirmed ? '2026-01-01' : null } }, error: null }
  const load = loader({
    react: { cache: fn => fn },
    'next/headers': { headers: async () => new Headers(), cookies: async () => ({ has: () => false, get: () => undefined }) },
    'next/navigation': { redirect: () => { throw Error('Sign-in required') } },
    '@supabase/supabase-js': { createClient: () => ({ auth: { getUser: async () => identity } }) },
    './supabase/server': { createClient: async () => ({ auth: { getSession: async () => sessionFor(id), getUser: async () => identity } }) },
    '@/utils/platform-view-as': { platformViewSession: async () => null },
    './prisma': { prisma: { $queryRaw: async () => [{ live }], user: { findUnique: async () => ({ id, email, disabledAt: disabled ? new Date() : null }) } } },
  })
  const { requireAuth } = load('utils/auth.ts'), { runMobileRequest } = load('utils/mobile-request.ts')
  const before = process.env.OUTCLASS_APP_REVIEW
  if (on) process.env.OUTCLASS_APP_REVIEW = 'true'; else delete process.env.OUTCLASS_APP_REVIEW
  try { return (await (app ? runMobileRequest({ token: tokenFor(id), write: false }, requireAuth) : requireAuth())).user.email }
  finally { if (before === undefined) delete process.env.OUTCLASS_APP_REVIEW; else process.env.OUTCLASS_APP_REVIEW = before }
}

test('the reviewer signs in to the app while the switch is on, and nowhere else', async () => {
  assert.equal(await signedIn(REVIEWER, { app: true, on: true }), REVIEWER)
  await assert.rejects(signedIn(REVIEWER, { app: true, on: false }), /Sign-in required/, 'switch off')
  await assert.rejects(signedIn(REVIEWER, { app: false, on: true }), /Sign-in required/, 'website')
  for (const refused of [{ confirmed: false }, { live: false }, { disabled: true }])
    await assert.rejects(signedIn(REVIEWER, { app: true, on: true, ...refused }), /Sign-in required/, JSON.stringify(refused))
})
test('the switch admits no other address, and students are unaffected by it', async () => {
  for (const email of NEAR_MISSES) await assert.rejects(signedIn(email, { app: true, on: true }), /Sign-in required/, email)
  for (const app of [true, false]) for (const on of [true, false]) assert.equal(await signedIn('abc1de@virginia.edu', { app, on }), 'abc1de@virginia.edu')
})
test('only an explicit "true" turns the switch on', () => {
  const { isAppReviewAccount } = loader()('lib/app-review.ts')
  for (const value of [undefined, '', 'false', '0', '1', 'yes', '*']) assert.equal(isAppReviewAccount(REVIEWER, { OUTCLASS_APP_REVIEW: value }), false, String(value))
  assert.equal(isAppReviewAccount(' AppReview@Out-Class.net ', { OUTCLASS_APP_REVIEW: 'true' }), true)
})
test('sign-up, email codes and password recovery still take school addresses only', () => {
  const { isUvaEmail } = loader()('lib/auth.ts')
  assert.equal(isUvaEmail(REVIEWER), false)
  for (const file of ['lib/onboarding-schemas.ts', 'lib/password-recovery.ts', 'lib/mobile-api/auth.ts', 'app/api/auth/confirm-email/route.ts', 'app/auth/callback/route.ts'])
    assert.doesNotMatch(read(file), /app-review/, file)
})
test('the Auth trigger creates the reviewer and schools\' addresses, and refuses the rest', async () => {
  const { PGlite } = require('@electric-sql/pglite')
  const db = new PGlite()
  try {
    await db.exec(`CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, email text, created_at timestamptz);
      CREATE TYPE public."AppRole" AS ENUM ('STUDENT'); CREATE TABLE public."User"(id text PRIMARY KEY, email text UNIQUE, role public."AppRole", "createdAt" timestamptz);`)
    await db.exec(read('prisma/setup_auth_trigger.sql'))
    const add = email => db.query('INSERT INTO auth.users VALUES (gen_random_uuid(), $1, now())', [email])
    await add(REVIEWER); await add('abc1de@virginia.edu')
    for (const email of NEAR_MISSES) await assert.rejects(add(email), /Only @virginia\.edu/, email)
    assert.deepEqual((await db.query('SELECT email FROM public."User" ORDER BY email')).rows.map(row => row.email), ['abc1de@virginia.edu', REVIEWER])
  } finally { await db.close() }
})
test('the demonstration data stays in its own school and verifies nobody', () => {
  const sql = read('scripts/app-review/demo-school.sql')
  assert.ok(sql.includes(`email = '${REVIEWER}'`))
  assert.doesNotMatch(sql, /school-uva|virginia\.edu|EMAIL_LOCAL_PART|DELETE FROM/)
  assert.equal(sql.match(/'school-app-review', 'app-review', now\(\)/g).length, 2, 'both clubs')
})
