// Two-step sign-in in the native app (lib/mobile-api/two-step.ts): the website's rules
// (lib/two-step-core.ts, covered by user-two-step.test.cjs) run with the app's bearer session. These
// tests pin the app's side: the pending-session gate in utils/mobile-api.ts, the operations, the
// bearer-session provider client (real supabase-js, network mocked) and the refusal codes.
const { test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const z = require('zod')

const root = path.join(__dirname, '..')
function loader(mocks = {}) {
  const cache = new Map()
  const resolve = name => {
    for (const ext of ['.ts', '.tsx', '/index.ts']) { const file = path.join(root, name.slice(2) + ext); if (fs.existsSync(file)) return file }
    throw new Error(`cannot resolve ${name}`)
  }
  const load = file => {
    if (cache.has(file)) return cache.get(file).exports
    const mod = { exports: {} }; cache.set(file, mod)
    const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    const req = name => {
      if (Object.hasOwn(mocks, name)) return mocks[name]
      if (name.startsWith('@/')) return load(resolve(name))
      if (name.startsWith('.')) return load(resolve('@/' + path.relative(root, path.resolve(path.dirname(file), name))))
      return require(require.resolve(name, { paths: [root] }))
    }
    new Function('require', 'module', 'exports', '__filename', '__dirname', code)(req, mod, mod.exports, file, path.dirname(file))
    return mod.exports
  }
  return name => load(resolve(name))
}

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = claims => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(claims)}.c2lnbmF0dXJl`
const USER = { id: '11111111-1111-4111-8111-111111111111', email: 'student@virginia.edu', app_metadata: { provider: 'email', providers: ['email'] }, factors: [{ id: 'factor-1', status: 'verified', factor_type: 'totp' }] }
const TOKEN = jwt({ sub: USER.id, aal: 'aal1', exp: Math.floor(Date.now() / 1000) + 3600, session_id: 'session-1' })
const NEW_TOKEN = jwt({ sub: USER.id, aal: 'aal2', exp: Math.floor(Date.now() / 1000) + 3600, session_id: 'session-1' })

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co'
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_test'
/** Dependencies of lib/mobile-api/two-step.ts that these tests don't exercise (each has its own tests). */
const light = {
  '@/lib/two-step-core': { isPlatformAdmin: () => false, runTwoStep: async () => { throw Error('unused') } },
  '@/utils/auth': { AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE', AUTH_UNAVAILABLE_MESSAGE: 'auth unavailable', getSessionState: async () => { throw Error('unused') } },
}
const savedFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = savedFetch; delete process.env.OUTCLASS_USER_MFA })

/** The provider's MFA endpoints. Every request is recorded with its Authorization header. */
function provider({ verifyOk = true } = {}) {
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const headers = new Headers(init.headers)
    calls.push({ method: init.method ?? 'GET', path: url.pathname + url.search, auth: headers.get('authorization'), body: init.body ? JSON.parse(init.body) : null })
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    if (url.pathname === '/auth/v1/user') return reply(USER)
    if (/\/factors\/[^/]+\/challenge$/.test(url.pathname)) return reply({ id: 'challenge-1', type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 })
    if (/\/factors\/[^/]+\/verify$/.test(url.pathname)) return verifyOk
      ? reply({ access_token: NEW_TOKEN, refresh_token: 'refresh-new', expires_in: 3600, token_type: 'bearer', user: USER })
      : reply({ code: 'mfa_verification_failed', msg: 'Invalid TOTP code entered' }, 422)
    if (url.pathname === '/auth/v1/factors') return reply({ id: 'factor-new', type: 'totp', totp: { qr_code: '<svg></svg>', secret: 'ABCDEFGH', uri: 'otpauth://totp/OutClass:student?secret=ABCDEFGH' } })
    return reply({ msg: 'unexpected ' + url.pathname }, 500)
  }
  return calls
}

test('the bearer-session client sends the app\'s own token to the provider, never refreshes, and reads back the verified session', async () => {
  const calls = provider()
  const { bearerSessionClient } = loader(light)('@/lib/mobile-api/two-step')
  const session = bearerSessionClient(TOKEN, USER)
  const factors = await session.client.auth.mfa.listFactors()
  assert.equal(factors.error, null)
  assert.deepEqual(factors.data.totp.map(f => f.id), ['factor-1'])
  assert.equal(session.issued(), null, 'nothing new before a code is verified')
  const verified = await session.client.auth.mfa.challengeAndVerify({ factorId: 'factor-1', code: '123456' })
  assert.equal(verified.error, null)
  assert.deepEqual(session.issued(), { accessToken: NEW_TOKEN, refreshToken: 'refresh-new', expiresAt: session.issued().expiresAt })
  assert.ok(calls.length >= 3)
  for (const call of calls) assert.equal(call.auth, `Bearer ${TOKEN}`, `${call.path} is sent as the app's session`)
  assert.ok(!calls.some(call => /\/token/.test(call.path)), 'no refresh token is ever used on the server')
  assert.deepEqual(calls.find(call => /verify$/.test(call.path)).body, { challenge_id: 'challenge-1', code: '123456' })
})

test('a token close to expiry is still used as sent: the server never tries to refresh it', async () => {
  const calls = provider()
  const { bearerSessionClient } = loader(light)('@/lib/mobile-api/two-step')
  const soon = jwt({ sub: USER.id, aal: 'aal1', exp: Math.floor(Date.now() / 1000) + 60, session_id: 'session-1' })
  const session = bearerSessionClient(soon, USER)
  assert.equal((await session.client.auth.mfa.listFactors()).error, null)
  const verified = await session.client.auth.mfa.challengeAndVerify({ factorId: 'factor-1', code: '123456' })
  assert.equal(verified.error, null)
  assert.equal(session.issued().accessToken, NEW_TOKEN)
  for (const call of calls) assert.equal(call.auth, `Bearer ${soon}`)
  assert.ok(!calls.some(call => /\/token/.test(call.path)))
})

test('a refused code leaves no new session; a missing configuration builds no client', async () => {
  provider({ verifyOk: false })
  const { bearerSessionClient } = loader(light)('@/lib/mobile-api/two-step')
  const session = bearerSessionClient(TOKEN, USER)
  const verified = await session.client.auth.mfa.challengeAndVerify({ factorId: 'factor-1', code: '000000' })
  assert.ok(verified.error)
  assert.equal(session.issued(), null)
  assert.equal(bearerSessionClient(TOKEN, USER, {}), null)
})

/** lib/mobile-api/two-step.ts with the shared rules replaced by `rules` (they are tested in user-two-step.test.cjs). */
function operation({ pending = false, allow = true, rules } = {}) {
  const calls = []
  const state = pending ? { identity: { data: { user: null } }, secondFactorPending: true, pendingUser: USER } : { identity: { data: { user: USER } }, secondFactorPending: false }
  const mod = loader({
    '@/lib/two-step-core': {
      isPlatformAdmin: id => id === 'admin',
      runTwoStep: async (input, given, client) => { calls.push(['rules', input.action, given === state]); return rules(input, client) },
    },
    '@/utils/auth': { AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE', getSessionState: async () => state },
    '@/utils/mobile-request': { mobileRequest: () => ({ token: TOKEN, write: true }) },
    '@/lib/rate-limit': {
      RATE_LIMITS: { twoStep: 'two-step-limit' }, RATE_LIMIT_MESSAGE: 'Too many requests.', nodeIsIp: () => true,
      rateLimitKey: ({ forwardedFor }) => `ip:${forwardedFor}`,
      rateLimiter: { check: (limit, key) => { calls.push(['limit', limit, key]); return { ok: allow } } },
    },
  })('@/lib/mobile-api/two-step')
  const request = new Request('https://www.out-class.net/api/mobile/v1/auth.twoStep', { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9' } })
  return { calls, run: input => mod.mobileTwoStep(input, request), status: () => mod.mobileTwoStepStatus() }
}
const refused = async (promise, code, message) => assert.rejects(promise, error => { assert.equal(error.name, 'ActionError'); assert.equal(error.code, code); if (message) assert.match(error.message, message); return true })

test('flag off: no limit, no rules, NOT_FOUND; flag on: the website\'s per-address limit comes first', async () => {
  let h = operation({ rules: () => { throw Error('unreachable') } })
  await refused(h.run({ action: 'challenge', code: '123456' }), 'NOT_FOUND')
  assert.deepEqual(h.calls, [])
  process.env.OUTCLASS_USER_MFA = '1'
  h = operation({ allow: false, rules: () => { throw Error('unreachable') } })
  await refused(h.run({ action: 'challenge', code: '123456' }), 'RATE_LIMITED')
  assert.deepEqual(h.calls, [['limit', 'two-step-limit', 'ip:203.0.113.9']])
})

test('the code at sign-in: the shared rules run with the pending state and the verified session goes back to the app', async () => {
  process.env.OUTCLASS_USER_MFA = '1'
  provider()
  const h = operation({ pending: true, rules: async (input, client) => {
    const result = await client.auth.mfa.challengeAndVerify({ factorId: 'factor-1', code: input.code })
    return result.error ? { status: 400, body: { error: "That code didn't work. Try the current one." } } : { status: 200, body: { success: true } }
  } })
  const answer = await h.run({ action: 'challenge', code: '123456' })
  assert.deepEqual(h.calls.map(call => call.slice(0, 2)), [['limit', 'two-step-limit'], ['rules', 'challenge']])
  assert.equal(h.calls[1][2], true, 'the verified session state is passed through unchanged')
  assert.equal(answer.session.accessToken, NEW_TOKEN)
  assert.equal(answer.session.refreshToken, 'refresh-new')
  assert.equal(answer.message, undefined)
})

test('every refusal of the shared rules keeps its words and maps to a code that is never a 401', async () => {
  process.env.OUTCLASS_USER_MFA = '1'
  const cases = [
    [400, "That code didn't work. Try the current one.", 'CODE_REJECTED'],
    [400, 'Set-up expired. Start again.', 'SETUP_EXPIRED'],
    [401, 'Sign in to continue.', 'SIGN_IN_AGAIN'],
    [403, 'The security check expired. Please submit again.', 'CAPTCHA_REQUIRED'],
    [403, 'That password isn’t right.', 'TWO_STEP_REFUSED'],
    [403, 'Platform administrators must keep an authenticator.', 'TWO_STEP_REFUSED'],
    [409, 'Two-step sign-in is already on.', 'CONFLICT'],
    [429, 'Too many attempts. Try again in 15 minutes.', 'RATE_LIMITED'],
    [503, 'Two-step sign-in is temporarily unavailable.', 'AUTH_UNAVAILABLE'],
  ]
  for (const [status, error, code] of cases) {
    const h = operation({ rules: () => ({ status, body: { error } }) })
    await refused(h.run({ action: 'disable', code: '123456' }), code, new RegExp(error.replace(/[.?*+()[\]]/g, '\\$&')))
  }
  // The app's API client refreshes and re-sends on a 401; none of these codes is one (utils/mobile-api.ts statusByCode).
  const source = fs.readFileSync(path.join(root, 'utils/mobile-api.ts'), 'utf8')
  for (const code of ['CODE_REJECTED', 'SETUP_EXPIRED', 'SIGN_IN_AGAIN', 'CAPTCHA_REQUIRED', 'TWO_STEP_REFUSED']) assert.doesNotMatch(source, new RegExp(`${code}: 401`))
})

test('turning on returns the provider\'s set-up, otpauth link included; turning on and off say so', async () => {
  process.env.OUTCLASS_USER_MFA = '1'
  let h = operation({ rules: () => ({ status: 200, body: { factorId: 'factor-new', qr: 'data:image/svg+xml;utf-8,<svg/>', secret: 'ABCDEFGH', uri: 'otpauth://totp/OutClass?secret=ABCDEFGH' } }) })
  assert.deepEqual(await h.run({ action: 'enroll', password: 'pw' }), { setup: { factorId: 'factor-new', qr: 'data:image/svg+xml;utf-8,<svg/>', secret: 'ABCDEFGH', uri: 'otpauth://totp/OutClass?secret=ABCDEFGH' } })
  h = operation({ rules: () => ({ status: 200, body: { factorId: 'factor-new' } }) })
  await refused(h.run({ action: 'enroll' }), 'AUTH_UNAVAILABLE')
  h = operation({ rules: () => ({ status: 200, body: { success: true } }) })
  assert.deepEqual(await h.run({ action: 'confirm', factorId: 'factor-new', code: '123456' }), { message: 'Two-step sign-in is on.' })
  assert.deepEqual(await h.run({ action: 'disable', code: '123456' }), { message: 'Two-step sign-in is off.' })
})

test('status: factors from the verified Auth user; pending sessions can read it; admins are marked required', async () => {
  process.env.OUTCLASS_USER_MFA = '1'
  assert.deepEqual(await operation({ pending: true }).status(), { available: true, pending: true, enabled: true, required: false, passwordAccount: true })
  delete process.env.OUTCLASS_USER_MFA
  assert.equal((await operation().status()).available, false)
})

// ---- utils/mobile-api.ts: what a session that has not passed its code may reach ------------------
function boundary({ pending, maintenance = true }) {
  const calls = { writable: 0 }
  const { runMobileRequest, mobileRequest } = loader()('@/utils/mobile-request')
  const api = loader({
    'next/headers': { cookies: async () => ({ get: () => undefined, has: () => false, getAll: () => [] }), headers: async () => new Headers() },
    '@/utils/mobile-request': { runMobileRequest, mobileRequest },
    '@/utils/auth': {
      AUTH_UNAVAILABLE: 'AUTH_UNAVAILABLE', AUTH_UNAVAILABLE_MESSAGE: 'auth unavailable',
      getSessionState: async () => pending ? { identity: { data: { user: null }, error: null }, secondFactorPending: true, pendingUser: USER } : { identity: { data: { user: USER }, error: null }, secondFactorPending: false },
    },
    '@/utils/site-settings': { assertSiteWritable: async () => { calls.writable++; if (maintenance) { const e = new Error('Maintenance.'); e.name = 'MaintenanceModeError'; throw e } } },
    '@/utils/verified-email-policy': { UniversityVerificationError: class extends Error {} },
  })('@/utils/mobile-api')
  const send = (name, method = 'POST') => new Request(`https://www.out-class.net/api/mobile/v1/${name}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7' }, ...(method === 'POST' ? { body: '{}' } : {}) })
  return { api, calls, send }
}

test('a pending session reaches only the code step; everything else stays TWO_STEP_REQUIRED', async () => {
  const { api, calls, send } = boundary({ pending: true })
  let ran = 0
  const ops = {
    'auth.twoStep': { method: 'POST', input: z.any(), run: async () => { ran++; return { ok: true } }, secondFactor: true },
    me: { method: 'GET', input: z.any(), run: async () => { ran += 100; return {} } },
    write: { method: 'POST', input: z.any(), run: async () => { ran += 100; return {} } },
  }
  for (const [name, method] of [['me', 'GET'], ['write', 'POST']]) {
    const response = await api.handleMobileRequest(send(name, method), name, ops)
    assert.equal(response.status, 401)
    assert.equal(JSON.parse(await response.text()).error.code, 'TWO_STEP_REQUIRED')
  }
  const allowed = await api.handleMobileRequest(send('auth.twoStep'), 'auth.twoStep', ops)
  assert.equal(allowed.status, 200)
  assert.equal(ran, 1)
  assert.equal(calls.writable, 0, 'finishing sign-in is not a product write, so maintenance mode never blocks it')
})

test('a signed-in session: the security operation skips the maintenance refusal; product writes keep it', async () => {
  const { api, calls, send } = boundary({ pending: false })
  const ops = {
    'auth.twoStep': { method: 'POST', input: z.any(), run: async () => ({ ok: true }), secondFactor: true },
    write: { method: 'POST', input: z.any(), run: async () => ({ ok: true }) },
  }
  assert.equal((await api.handleMobileRequest(send('auth.twoStep'), 'auth.twoStep', ops)).status, 200)
  assert.equal(calls.writable, 0)
  assert.equal((await api.handleMobileRequest(send('write'), 'write', ops)).status, 503)
  assert.equal(calls.writable, 1)
})

test('the operations: both are private, marked for the code step, and refuse anything but the website\'s request shapes', () => {
  const ops = loader({ ...light, 'next/headers': { cookies: async () => ({}), headers: async () => new Headers() }, '@/utils/site-settings': {}, '@/utils/verified-email-policy': { UniversityVerificationError: class extends Error {} } })('@/lib/mobile-api/operations').mobileOperations
  for (const name of ['auth.twoStep', 'auth.twoStep.status']) {
    assert.equal(ops[name].secondFactor, true, name)
    assert.ok(!ops[name].public, `${name} needs the app's session`)
  }
  assert.equal(ops['auth.twoStep'].method, 'POST'); assert.equal(ops['auth.twoStep.status'].method, 'GET')
  const schema = ops['auth.twoStep'].input
  assert.ok(schema.safeParse({ action: 'challenge', code: '123456' }).success)
  for (const bad of [{ action: 'challenge', code: '12345' }, { action: 'challenge', code: '12345a' }, { action: 'challenge', code: '123456', userId: USER.id }, { action: 'confirm', code: '123456' }, { action: 'unenroll', factorId: 'x' }])
    assert.equal(schema.safeParse(bad).success, false, JSON.stringify(bad))
  // Only these two may run while the code is pending.
  assert.deepEqual(Object.keys(ops).filter(name => ops[name].secondFactor).sort(), ['auth.twoStep', 'auth.twoStep.status'])
})
