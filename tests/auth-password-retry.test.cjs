// A refused new password keeps its emailed link usable only in the same browser, only for that link,
// and only for a fixed window (lib/auth-password-retry.ts); Auth's refusals are named in our words
// (lib/provider-password-error.ts).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
function load(file) {
  const code = ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', code)(require, mod, mod.exports)
  return mod.exports
}
const retry = load('lib/auth-password-retry.ts')
const messages = load('lib/provider-password-error.ts')

const LINK = 'a'.repeat(56), OTHER = 'b'.repeat(56), NOW = 1_800_000_000_000
const session = { userId: 'user-1', access_token: 'access', refresh_token: 'refresh' }
function withSecret(value, run) {
  const before = { a: process.env.SUPABASE_SECRET_KEY, b: process.env.SUPABASE_SERVICE_ROLE_KEY }
  delete process.env.SUPABASE_SERVICE_ROLE_KEY
  if (value === undefined) delete process.env.SUPABASE_SECRET_KEY
  else process.env.SUPABASE_SECRET_KEY = value
  try { return run() } finally {
    for (const [name, old] of [['SUPABASE_SECRET_KEY', before.a], ['SUPABASE_SERVICE_ROLE_KEY', before.b]]) {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    }
  }
}

test('a sealed session opens only for its own link, kind and server secret, before it expires', () => withSecret('server-secret', () => {
  const sealed = retry.sealPasswordRetry('reset', LINK, session, NOW)
  assert.equal(typeof sealed, 'string')
  assert.doesNotMatch(sealed, /access|refresh|user-1/)
  const opened = retry.openPasswordRetry('reset', LINK, sealed, NOW + 1000)
  assert.deepEqual(opened, { ...session, exp: NOW + retry.PASSWORD_RETRY_SECONDS * 1000 })
  assert.equal(retry.openPasswordRetry('reset', OTHER, sealed, NOW), null)
  assert.equal(retry.openPasswordRetry('claim', LINK, sealed, NOW), null)
  assert.equal(retry.openPasswordRetry('reset', LINK, sealed, NOW + retry.PASSWORD_RETRY_SECONDS * 1000), null)
  withSecret('another-secret', () => assert.equal(retry.openPasswordRetry('reset', LINK, sealed, NOW), null))
}))

test('an altered, truncated or oversized cookie never opens', () => withSecret('server-secret', () => {
  const sealed = retry.sealPasswordRetry('claim', LINK, session, NOW)
  const bytes = Buffer.from(sealed, 'base64url')
  for (const index of [0, 12, 28, bytes.length - 1]) {
    const altered = Buffer.from(bytes); altered[index] ^= 1
    assert.equal(retry.openPasswordRetry('claim', LINK, altered.toString('base64url'), NOW), null, `byte ${index}`)
  }
  assert.equal(retry.openPasswordRetry('claim', LINK, sealed.slice(0, 30), NOW), null)
  assert.equal(retry.openPasswordRetry('claim', LINK, '', NOW), null)
  assert.equal(retry.openPasswordRetry('claim', LINK, undefined, NOW), null)
  assert.equal(retry.openPasswordRetry('claim', LINK, 'A'.repeat(8193), NOW), null)
}))

test('a second refusal keeps the first deadline, so the window never slides', () => withSecret('server-secret', () => {
  const first = retry.openPasswordRetry('reset', LINK, retry.sealPasswordRetry('reset', LINK, session, NOW), NOW)
  const later = NOW + 10 * 60 * 1000
  const again = retry.sealPasswordRetry('reset', LINK, first, later)
  assert.equal(retry.openPasswordRetry('reset', LINK, again, later).exp, first.exp)
  assert.equal(retry.passwordRetryMaxAge(first.exp, later), 5 * 60)
  assert.equal(retry.sealPasswordRetry('reset', LINK, { ...session, exp: later }, later), null)
}))

test('without a server secret, or with a session too large for a cookie, nothing is kept', () => {
  withSecret(undefined, () => {
    assert.equal(retry.passwordRetryAvailable('reset'), false)
    assert.equal(retry.sealPasswordRetry('reset', LINK, session, NOW), null)
  })
  withSecret('server-secret', () => {
    assert.equal(retry.passwordRetryAvailable('claim'), true)
    assert.equal(retry.sealPasswordRetry('claim', LINK, { ...session, access_token: 'x'.repeat(4000) }, NOW), null)
  })
})

test('the cookie stays HttpOnly, same-site and on the account routes', () => {
  const env = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try { assert.deepEqual(retry.passwordRetryCookieOptions(), { httpOnly: true, secure: true, sameSite: 'strict', path: '/api/auth', maxAge: retry.PASSWORD_RETRY_SECONDS }) }
  finally { if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env }
  assert.equal(retry.passwordRetryCookieOptions(0).maxAge, 0)
})

test("Auth's password refusals are named in our own words", () => {
  const weak = (reasons, message = 'private provider text') => ({ code: 'weak_password', status: 422, reasons, message })
  assert.equal(messages.providerPasswordIssue(weak(['pwned'])), messages.BREACHED_PASSWORD_MESSAGE)
  assert.equal(messages.providerPasswordIssue({ code: 'same_password', status: 422 }), messages.SAME_PASSWORD_MESSAGE)
  assert.equal(messages.providerPasswordIssue(weak(['characters'], 'Password should contain at least one character of each: abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ, 0123456789')),
    'Your password needs at least one letter and one number.')
  assert.equal(messages.providerPasswordIssue(weak(['characters'], 'Password should contain at least one character of each: abcdefghijklmnopqrstuvwxyz, ABCDEFGHIJKLMNOPQRSTUVWXYZ, 0123456789, !@#$%^&*()_+-=[]{};\':"|<>?,./`~')),
    'Your password needs at least one lowercase letter, one uppercase letter, one number and one symbol.')
  assert.match(messages.providerPasswordIssue(weak(['characters'])), /more kinds of characters/)
  assert.equal(messages.providerPasswordIssue(weak(['length'])), 'Use a longer password.')
  assert.doesNotMatch(messages.providerPasswordIssue(weak([])), /private provider text/)
  for (const other of [null, undefined, { code: 'otp_expired' }, { message: 'private provider text' }]) assert.equal(messages.providerPasswordIssue(other), null)
})
